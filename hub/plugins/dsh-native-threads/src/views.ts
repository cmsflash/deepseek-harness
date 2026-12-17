/**
 * Native threads straight in the harness's thread store.
 *
 * For each native thread the hub knows (Claude Code, Codex: started anywhere, including the official apps), this puts
 * one live thread into `ctx.sessions`, built from the native transcript. The harness lists and shows live threads it
 * did not create, so the native thread appears in the normal list and opens in the normal conversation view.
 *
 * Nothing is wrapped around the native session: the harness runs no agent for it, sends it no prompt of its own, and
 * stores no copy (these threads are never handed to the harness's persistence; they are rebuilt from the hub when the
 * harness starts). New entries in the native transcript are appended as they reach the hub.
 *
 * A thread started from the harness begins as an empty live thread in a group; the native session is created on its
 * machine by the first message, and from then on the same live thread follows that session.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { NativeConverter, type Draft, type HubEvent } from './convert.ts'

export interface ViewsOptions {
  /** Plugin context that carries `sessions` and `workspaceRegistry`. */
  scoped: any
  hub: (method: string, path: string, body?: unknown) => Promise<any>
  /** Harness data folder; stand-in workspace folders are made under it. */
  home: string
  /** Native harness kinds to show. */
  harnesses: string[]
  /** How many threads to load in full at start, newest activity first. */
  maxThreads: number
  /** How many further threads to list with only the end of their transcript; each loads in full when opened. */
  maxListed: number
  /** At most this many of a thread's latest hub events are loaded in full. */
  maxEvents: number
  /** How many of a thread's latest hub events a listed-only thread holds. */
  listedEvents: number
  pollMs: number
  /** A turn with no end mark is closed after this long without new entries. */
  quietMs: number
  /** A thread whose history arrived late is rebuilt once nothing more has arrived for this long. */
  settleMs: number
  log: (m: string) => void
  /**
   * Put an approval request of a native thread to the people who have the thread open in the harness. Resolves
   * `allowed-once` or `rejected` with their decision, `cancelled` when withdrawn, `unavailable` when nobody was
   * shown it. Absent on a harness that cannot do this; requests then wait for an answer in the hub.
   */
  askApproval?: (sessionId: string, request: { toolName: string; reason?: string; signal: AbortSignal }) => Promise<string>
}

/** What a group of native threads stands for: one harness kind in one folder on one machine. */
export interface Group { machineId: string; machineName: string; harness: string; cwd: string }

interface View {
  /** Hub thread id; missing while a thread started in the harness has not sent its first message. */
  threadId?: string
  sessionId: string
  session: any
  conv: NativeConverter
  lastHubSeq: number
  changedAt: number
  title: string
  group: Group
  /** The group's stand-in folder as the harness knows it. */
  dir: string
  /** Messages sent from the harness and not yet seen in the transcript: the harness's request id and the text. */
  sent: { requestId: string; text: string }[]
  /** Request ids already handed to the hub, so a retried request is not sent twice. */
  requestIds: Set<string>
  /** Creation of the hub thread by the first message, while it is under way. */
  binding?: Promise<void>
  /** False while the thread holds only the end of its transcript. */
  full: boolean
  /** Loading of the full transcript, while it is under way. */
  loading?: Promise<void>
  /** Latest row the hub gave for the thread. */
  row?: any
  /** Set while history is arriving late: when to rebuild the thread, and the hub's event count last seen. */
  rebuildAt?: number
  seenSeq?: number
  /** Takes the live thread out of the harness's store. */
  remove: () => unknown
  /** Approval requests the native session is waiting on, by the hub's request id. `abort` is set while one is being asked. */
  asks: Map<string, { tool: string; input: unknown; abort?: AbortController }>
}

export interface NativeViews {
  stop(): void
  tick(): Promise<void>
  /** Whether the harness thread is one of ours. */
  owns(sessionId: string): boolean
  /** What runs the thread, e.g. "Claude Code on mac"; shown by the harness where its own threads show a model. */
  label(sessionId: string): string | undefined
  /**
   * Send a user message to the thread's native session; the first message of a thread started in the harness creates
   * that session. `requestId` is the harness's id for the request: the harness shows a sent message at once and
   * replaces that copy when a message carrying the same id arrives, so the id is put on the matching message when it
   * comes back in the transcript. A request id already sent is ignored.
   */
  send(sessionId: string, requestId: string, text: string): Promise<void>
  /** Ask the native session to stop its running turn. */
  interrupt(sessionId: string): Promise<void>
  /** Start an empty thread in a group's stand-in folder; `undefined` when `cwd` is not such a folder. */
  create(cwd: string): string | undefined
  /**
   * Make sure the thread holds its full transcript (up to `maxEvents`). A thread listed with only the end of its
   * transcript is replaced, under the same id, by one built from the full transcript; the harness calls this before
   * it serves the thread's history.
   */
  prepare(sessionId: string): Promise<void>
}

const PAGE = 5000
const OPEN_PER_PASS = 40
const ASK_AFTER_OPEN_MS = 1500
/** An entry this much older than now is history arriving late, not something happening now. */
const LATE_MS = 120_000
const MARKER = '.native-group.json'
const LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'root'
// Case-insensitive: Codex can record a macOS folder as "/users/...".
const homeShort = (p: string) => p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/i, '~')
const clipTitle = (s: unknown) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim() || 'Untitled'; return t.length > 120 ? `${t.slice(0, 119)}…` : t }

/** The harness thread id for a hub thread. */
export const sessionIdFor = (threadId: string) => `native-${slug(threadId)}`

/** Title of a group's workspace, e.g. "mac: ~/programs (Claude Code)". */
export const groupTitle = (g: Group) => `${g.machineName}: ${g.cwd ? homeShort(g.cwd) : 'no folder'} (${LABEL[g.harness] ?? g.harness})`

export function startNativeViews(o: ViewsOptions): NativeViews {
  const views = new Map<string, View>() // by hub thread id
  const bySession = new Map<string, View>()
  const emptyByDir = new Map<string, View>() // the still-empty thread started in a group, if any
  const failed = new Map<string, number>() // hub thread id -> lastSeq at the failed attempt
  const root = join(o.home, 'native-threads')
  let current: Promise<void> | undefined
  let stopped = false
  let creating = 0 // first messages that are creating a hub thread right now
  let drafts = 0

  const events = async (threadId: string, after: number): Promise<HubEvent[]> => {
    const all: HubEvent[] = []
    for (;;) {
      const page = (await o.hub('GET', `/api/threads/${encodeURIComponent(threadId)}/events?after=${after}&limit=${PAGE}`)) as HubEvent[]
      all.push(...page)
      if (page.length < PAGE) return all
      after = page[page.length - 1]!.seq
    }
  }

  const append = (v: View, d: Draft) => {
    if (d.type === 'user/message' && v.sent.length) {
      const text = (d.data.content as any[]).map((c) => c.text).join('\n')
      const at = v.sent.findIndex((m) => m.text === text)
      if (at >= 0) d = { ...d, data: { ...d.data, source: { kind: 'user', rpcId: v.sent.splice(at, 1)[0]!.requestId } } }
    }
    if (d.surfaceOp) v.session.append(d.type, d.data, { surfaceOp: d.surfaceOp })
    else v.session.append(d.type, d.data)
  }

  const idle = (t: any) => t.state !== 'running' && t.state !== 'waiting_input'

  // The harness groups threads by workspace, and a workspace must be a folder on the server. A native thread's real
  // folder is on its machine, so each group gets an empty stand-in folder named after it. A marker file in the
  // folder says what it stands for, so a thread can be started in the group after a harness restart too.
  const groupDir = (g: Group): string => {
    const dir = join(root, slug(g.machineName), slug(g.harness), slug(g.cwd || 'no-folder'))
    mkdirSync(dir, { recursive: true })
    const marker = join(dir, MARKER)
    if (!existsSync(marker)) writeFileSync(marker, JSON.stringify(g, null, 1), { mode: 0o600 })
    return dir
  }

  /** The group a folder stands for; `undefined` unless it is one of our stand-in folders. */
  const groupOf = (cwd: string): Group | undefined => {
    try {
      if (!existsSync(root)) return undefined
      const real = realpathSync(cwd)
      if (!real.startsWith(realpathSync(root) + sep)) return undefined
      const g = JSON.parse(readFileSync(join(real, MARKER), 'utf8'))
      return typeof g?.machineId === 'string' && typeof g?.harness === 'string' && typeof g?.cwd === 'string' ? g : undefined
    } catch {
      return undefined
    }
  }

  const attach = async (v: View) => {
    try {
      const workspace = await o.scoped.workspaceRegistry.create(v.dir, groupTitle(v.group))
      // The registry learns a live thread's folder only when the thread is newly attached; a membership kept from
      // an earlier run of the harness would otherwise leave the thread under "Ungrouped".
      await workspace.detachSession(v.sessionId).catch(() => {})
      await workspace.attachSession(v.sessionId)
    } catch (e: any) {
      o.log(`workspace for ${v.sessionId}: ${String(e?.message ?? e)}`)
    }
  }

  /**
   * Put a live thread into the harness's store, keeping the means to take it out again. `known` runs before the
   * harness hears of the thread: the harness asks whether the thread is ours while it announces it, so the thread
   * has to be in our own tables by then.
   */
  const put = (sessionId: string, options: any, known?: (session: any) => void): { session: any; remove: () => unknown } => {
    const store = o.scoped.sessions
    const session = store.prepare(sessionId, options)
    known?.(session)
    const remove = o.scoped.effect(() => {
      const detach = store.enter(session)
      store.announce(session)
      return detach
    }, 'native-threads: thread')
    return { session, remove }
  }

  /** The harness thread for a hub thread, built from at most its latest `limit` hub events. */
  const build = async (t: any, machineName: string, limit: number) => {
    const after = Math.max(0, Number(t.lastSeq ?? 0) - limit)
    const hubEvents = await events(t.id, after)
    const conv = new NativeConverter({ idPrefix: slug(t.id), provider: t.harness, model: machineName })
    // The harness orders its list by the later of this and the last user message, so it must be the transcript's
    // start, not the time the hub first saw the thread.
    // (the first message's time: the hub's own entries carry the time the hub stored them)
    const firstMessage = hubEvents.find((e) => e.body?.kind === 'message')
    const first = firstMessage ? Date.parse(firstMessage.at) : NaN
    const created = Date.parse(t.createdAt)
    const createdAt = Math.min(Number.isFinite(first) ? first : Infinity, Number.isFinite(created) ? created : Infinity, Date.now())
    const title = clipTitle(t.title)
    // A title with source `user` keeps the harness from asking a model for one.
    const drafted: Draft[] = [{ type: 'session/title', time: createdAt, data: { title, messageSeqs: [], source: { kind: 'user' } } }]
    for (const e of hubEvents) drafted.push(...conv.feed(e))
    drafted.push(...conv.flush())
    if (idle(t)) drafted.push(...conv.close(conv.lastTime || createdAt))
    const seed = drafted.map((d, seq) => ({ type: d.type, seq, time: d.time, data: d.data, ...(d.surfaceOp ? { surfaceOp: d.surfaceOp } : {}) }))
    return { seed, conv, createdAt, title, hubEvents, whole: after === 0, lastHubSeq: hubEvents.length ? hubEvents[hubEvents.length - 1]!.seq : Number(t.lastSeq ?? 0) }
  }

  const open = async (t: any, machineName: string, full: boolean): Promise<View> => {
    const b = await build(t, machineName, full ? o.maxEvents : o.listedEvents)
    const group: Group = { machineId: t.machineId, machineName, harness: t.harness, cwd: String(t.native?.cwd ?? '') }
    const dir = groupDir(group)
    const sessionId = sessionIdFor(t.id)
    const v: View = {
      threadId: t.id, sessionId, session: undefined, remove: () => {}, conv: b.conv, group, dir, title: b.title, lastHubSeq: b.lastHubSeq, row: t,
      full: full || b.whole, changedAt: Date.now(), sent: [], requestIds: new Set(), asks: new Map(),
    }
    // A request still open in the loaded part is asked when someone opens the thread (see `prepare`).
    if (t.state === 'waiting_input') approvals(v, b.hubEvents, false)
    try {
      v.remove = put(sessionId, { seed: b.seed, meta: { cwd: dir, createdAt: b.createdAt } }, (session) => {
        v.session = session
        views.set(t.id, v)
        bySession.set(sessionId, v)
      }).remove
    } catch (e) {
      if (views.get(t.id) === v) views.delete(t.id)
      if (bySession.get(sessionId) === v) bySession.delete(sessionId)
      throw e
    }
    await attach(v)
    return v
  }

  /** Replace the live thread, under the same id, by one built afresh from the hub's events. */
  const rebuild = async (v: View, full: boolean) => {
    const t = v.row
    const b = await build(t, v.group.machineName, full ? o.maxEvents : o.listedEvents)
    await v.remove()
    const { session, remove } = put(v.sessionId, { seed: b.seed, meta: { cwd: v.dir, createdAt: b.createdAt } })
    Object.assign(v, { session, remove, conv: b.conv, title: b.title, lastHubSeq: b.lastHubSeq, full: full || b.whole, changedAt: Date.now(), rebuildAt: undefined, seenSeq: undefined })
    if (t.state === 'waiting_input') approvals(v, b.hubEvents, false)
  }

  /** Replace a thread that holds only the end of its transcript by one built from the full transcript. */
  const load = (v: View) => rebuild(v, true)

  /** What an approval request would do, in a line: the command or file for the common tools, else the input. */
  const describe = (input: unknown): string | undefined => {
    const i = input as any
    const text = typeof i === 'string' ? i
      : typeof i?.command === 'string' ? i.command
        : typeof i?.file_path === 'string' ? i.file_path
          : i === undefined || i === null ? '' : JSON.stringify(i)
    return text ? (text.length > 600 ? `${text.slice(0, 599)}…` : text) : undefined
  }

  /** Ask the people watching the thread, and carry their decision to the hub. Unanswered requests stay for later. */
  const ask = async (v: View, requestId: string) => {
    const a = v.asks.get(requestId)
    if (!a || a.abort || !o.askApproval || !v.threadId) return
    const abort = a.abort = new AbortController()
    try {
      const reason = describe(a.input)
      const outcome = await o.askApproval(v.sessionId, { toolName: a.tool, ...(reason ? { reason } : {}), signal: abort.signal })
      if (v.asks.get(requestId) !== a || abort.signal.aborted) return // answered elsewhere meanwhile
      if (outcome === 'allowed-once' || outcome === 'rejected') {
        await o.hub('POST', `/api/threads/${encodeURIComponent(v.threadId)}/permissions/${encodeURIComponent(requestId)}`, { allow: outcome === 'allowed-once' })
        v.asks.delete(requestId)
      }
    } catch (e: any) {
      o.log(`approval ${requestId}: ${String(e?.message ?? e)}`)
    } finally {
      if (a.abort === abort) a.abort = undefined
    }
  }

  /** Follow the approval requests and answers among a thread's hub events. */
  const approvals = (v: View, hubEvents: HubEvent[], askNow: boolean) => {
    for (const e of hubEvents) {
      const b = e.body ?? {}
      if (b.kind === 'permission_request' && typeof b.requestId === 'string') {
        if (!v.asks.has(b.requestId)) v.asks.set(b.requestId, { tool: String(b.tool ?? 'tool'), input: b.input })
        if (askNow) void ask(v, b.requestId)
      } else if (b.kind === 'permission_response' && typeof b.requestId === 'string') {
        v.asks.get(b.requestId)?.abort?.abort()
        v.asks.delete(b.requestId)
      } else if (b.kind === 'turn_end') {
        for (const a of v.asks.values()) a.abort?.abort()
        v.asks.clear()
      }
    }
  }

  const sync = async (v: View, t: any) => {
    v.row = t
    if (v.loading) return // being replaced by its full transcript; the next pass picks up from there
    if (v.rebuildAt !== undefined) {
      // History is arriving late: wait until it stops, then rebuild.
      if (t.lastSeq !== v.seenSeq) { v.seenSeq = t.lastSeq; v.rebuildAt = Date.now() + o.settleMs }
      else if (Date.now() >= v.rebuildAt) await rebuild(v, v.full)
      return
    }
    if (Number(t.lastSeq ?? 0) > v.lastHubSeq) {
      // History that arrives late (the first upload of a session, or turns made while its daemon was off) must not
      // be appended: the harness stamps an appended entry with the present time, and a long upload would pile up
      // in memory. Such a thread is rebuilt from the hub once the upload has stopped. Only the first new entry is
      // looked at before deciding: what arrived can be a whole history, too much to fetch just to find that out.
      const late = (e: HubEvent | undefined) => e !== undefined && Date.parse(e.at) < Date.now() - LATE_MS
      const wait = () => { v.seenSeq = t.lastSeq; v.rebuildAt = Date.now() + o.settleMs }
      const first = ((await o.hub('GET', `/api/threads/${encodeURIComponent(t.id)}/events?after=${v.lastHubSeq}&limit=1`)) as HubEvent[])[0]
      if (late(first)) return wait()
      const fresh = await events(t.id, v.lastHubSeq)
      if (fresh.some(late)) return wait()
      for (const e of fresh) for (const d of v.conv.feed(e)) append(v, d)
      for (const d of v.conv.flush()) append(v, d)
      if (fresh.length) { v.lastHubSeq = fresh[fresh.length - 1]!.seq; v.changedAt = Date.now() }
      approvals(v, fresh, true)
    }
    if (v.conv.open && idle(t) && Date.now() - v.changedAt > o.quietMs) for (const d of v.conv.close(Date.now())) append(v, d)
    const title = clipTitle(t.title)
    if (title !== v.title) {
      v.title = title
      append(v, { type: 'session/title', time: Date.now(), data: { title, messageSeqs: [], source: { kind: 'user' } } })
    }
  }

  const pass = async () => {
    if (stopped) return
    try {
      const [threads, machines] = await Promise.all([o.hub('GET', '/api/threads?archived=0&limit=10000'), o.hub('GET', '/api/machines')]) as [any[], any[]]
      const names = new Map<string, string>(machines.map((m) => [m.id, String(m.name ?? m.id)]))
      const native = threads
        .filter((t) => o.harnesses.includes(t.harness) && !t.archived && t.state !== 'archived')
        .sort((a, b) => Date.parse(b.activityAt ?? b.updatedAt) - Date.parse(a.activityAt ?? a.updatedAt))
        .slice(0, o.maxThreads + o.maxListed)
      const inFull = new Set(native.slice(0, o.maxThreads).map((t) => t.id))
      let opened = 0
      // Oldest first: a newly attached thread goes to the top of its workspace.
      for (const t of native.reverse()) {
        if (stopped) return
        try {
          const v = views.get(t.id)
          if (v) await sync(v, t)
          // While a first message is creating a hub thread, a thread not seen before may be that one: it is bound to
          // its harness thread a moment later, so it must not be opened as a second one here.
          else if (creating === 0 && failed.get(t.id) !== t.lastSeq) {
            // A long list is opened over several passes, the threads loaded in full first.
            if (opened >= OPEN_PER_PASS && !inFull.has(t.id)) continue
            opened++
            await open(t, names.get(t.machineId) ?? t.machineId, inFull.has(t.id))
          }
        } catch (e: any) {
          failed.set(t.id, t.lastSeq)
          o.log(`thread ${t.id}: ${String(e?.stack ?? e?.message ?? e)}`)
        }
      }
    } catch (e: any) {
      o.log(`hub not reachable: ${String(e?.message ?? e)}`)
    }
  }

  /** One pass over the hub's threads. A call during a pass waits for that pass instead of starting another. */
  const tick = (): Promise<void> => (current ??= pass().finally(() => { current = undefined }))

  /** Create the hub thread for a thread started in the harness; its native session comes with the first turn. */
  const bind = (v: View): Promise<void> => {
    if (v.threadId) return Promise.resolve()
    v.binding ??= (async () => {
      creating++
      try {
        const t = await o.hub('POST', '/api/threads', { harness: v.group.harness, machineId: v.group.machineId, cwd: v.group.cwd })
        v.threadId = String(t.id)
        views.set(v.threadId, v)
        if (emptyByDir.get(v.dir) === v) emptyByDir.delete(v.dir)
      } finally {
        creating--
        v.binding = undefined
      }
    })()
    return v.binding
  }

  const timer = setInterval(() => void tick(), o.pollMs)
  void tick()
  return {
    stop() { stopped = true; clearInterval(timer) },
    tick,
    owns: (sessionId) => bySession.has(sessionId),
    label: (sessionId) => {
      const g = bySession.get(sessionId)?.group
      return g && `${LABEL[g.harness] ?? g.harness} on ${g.machineName}`
    },
    async send(sessionId, requestId, text) {
      const v = bySession.get(sessionId)
      if (!v) throw new Error('this native thread is no longer loaded')
      if (v.requestIds.has(requestId)) return
      v.requestIds.add(requestId)
      v.sent.push({ requestId, text })
      try {
        await bind(v)
        await o.hub('POST', `/api/threads/${encodeURIComponent(v.threadId!)}/messages`, { content: text })
      } catch (e) {
        v.requestIds.delete(requestId)
        v.sent = v.sent.filter((m) => m.requestId !== requestId)
        throw e
      }
      void tick()
    },
    async interrupt(sessionId) {
      const v = bySession.get(sessionId)
      if (v?.threadId) await o.hub('POST', `/api/threads/${encodeURIComponent(v.threadId)}/interrupt`, {})
    },
    create(cwd) {
      const group = groupOf(cwd)
      if (!group) return undefined
      const waiting = emptyByDir.get(cwd)
      if (waiting && !waiting.threadId && !waiting.binding) return waiting.sessionId
      const sessionId = `native-new-${Date.now().toString(36)}-${++drafts}`
      // `cwd` is the folder as the harness named it (canonical), which is what the workspace compares against.
      const v: View = {
        sessionId, session: undefined, remove: () => {}, group, dir: cwd, title: '', lastHubSeq: 0, full: true, changedAt: Date.now(), sent: [], requestIds: new Set(), asks: new Map(),
        conv: new NativeConverter({ idPrefix: slug(sessionId), provider: group.harness, model: group.machineName }),
      }
      try {
        v.remove = put(sessionId, { meta: { cwd, createdAt: Date.now() } }, (session) => {
          v.session = session
          bySession.set(sessionId, v)
        }).remove
      } catch (e) {
        if (bySession.get(sessionId) === v) bySession.delete(sessionId)
        throw e
      }
      emptyByDir.set(cwd, v)
      return sessionId
    },
    async prepare(sessionId) {
      const v = bySession.get(sessionId)
      if (!v) return
      // Someone is opening the thread: put to them, once their view is up, what the thread is still waiting on.
      if (v.asks.size) setTimeout(() => { for (const id of [...v.asks.keys()]) void ask(v, id) }, ASK_AFTER_OPEN_MS)
      if ((v.full && v.rebuildAt === undefined) || !v.row) return
      v.loading ??= load(v).finally(() => { v.loading = undefined })
      await v.loading
    },
  }
}
