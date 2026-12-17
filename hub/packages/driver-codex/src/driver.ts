// HarnessDriver 'codex' backed by `codex app-server` (stdio JSON-RPC).
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { join, basename, sep } from 'node:path'
import { homedir } from 'node:os'
import type { ContentBlock, DiscoveredSession, EventBody, HarnessDriver, ModelSelection, NativeRef, TurnSink } from '@hub/protocol'
import { AppServerClient, type AppServerSpawnOptions, type ClientInfo } from './client.ts'
import { mapItemCompleted, mapItemStarted, mapTurnStatus, mapTurnUsage, mapUsage, threadToEvents, toUserInput, turnErrorText } from './map.ts'

export const ALL_SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'] as const

/**
 * Variables of a Claude Code session that the daemon may have been started from (its identity, its effort level, and
 * the host app's messaging socket and token). They mean nothing to codex, and codex writes the shell environment to
 * CODEX_HOME/shell_snapshots/<thread>.*.sh (mode 0644), which put the parent session's messaging token on disk in the
 * live test. Dropped from the app-server env unless `spawn.env` sets them explicitly.
 */
export const PARENT_AGENT_SESSION_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_PID', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT',
  'CLAUDE_CODE_INVOKED_SKILLS', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH', 'CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH', 'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_AGENT_SDK_VERSION',
] as const

/** Env for the app-server: `base` minus PARENT_AGENT_SESSION_ENV, then `extra` (explicit values win). */
export function appServerEnv(base: NodeJS.ProcessEnv, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base }
  for (const k of PARENT_AGENT_SESSION_ENV) delete out[k]
  return { ...out, ...extra }
}

export interface CodexDriverOptions {
  /** CODEX_HOME for the app-server and for materialize(); default $CODEX_HOME or ~/.codex */
  codexHome?: string
  spawn?: AppServerSpawnOptions
  clientInfo?: ClientInfo
  /**
   * Passed to thread/start and thread/resume when set (daemon.json driverOptions.codex.approvalPolicy, e.g.
   * "untrusted" or "on-request"). Unset (the default, owner decision D9 A): the machine's config.toml decides.
   * Whatever the policy asks reaches the hub through sink.requestPermission.
   */
  approvalPolicy?: string
  sandbox?: string
  /** include subagent / exec threads in discover() (default true) */
  allSources?: boolean
  /**
   * Also discover threads archived in Codex (~/.codex/archived_sessions), reported with `archived: true` (owner
   * decision D12 B). Default true.
   */
  includeArchived?: boolean
  /**
   * How often archived threads are listed with Codex's full rollout scan (default 10 min; about 7 s for 1,743 threads
   * on the owner's Mac). In between, Codex's index is asked (about 40 ms; it can lack a few old files) and merged with
   * the last full listing.
   */
  archivedScanEveryMs?: number
  /**
   * Also report rollout files under CODEX_HOME/sessions and archived_sessions that no listed thread points to (default
   * true): thread-spawn subagent rollouts Codex does not list (24 on the owner's Mac), and further rollout files of a
   * listed thread. Described with thread/read (cached for `archivedScanEveryMs`).
   */
  scanFiles?: boolean
  pageSize?: number
  /** clock (tests) */
  now?: () => number
  /** custom client factory (tests) */
  connect?: () => Promise<AppServerClient>
}

interface ActiveTurn {
  threadId: string
  turnId?: string
  sink: TurnSink
  deltas: Map<string, string>
  done: (status: 'completed' | 'interrupted' | 'error', error?: string) => void
  usage?: ReturnType<typeof mapUsage>
  firstTokenUsage?: any // first thread/tokenUsage/updated of this turn (baseline for mapTurnUsage)
  buffered: any[] // notifications seen before turnId known
  signal: AbortSignal
}

export class CodexDriver implements HarnessDriver {
  readonly kind = 'codex' as const
  private client: AppServerClient | undefined
  private connecting: Promise<AppServerClient> | undefined
  private active = new Map<string, ActiveTurn>() // threadId -> turn
  private loaded = new Set<string>() // threads resumed/started on the current connection
  readonly codexHome: string

  constructor(private readonly opts: CodexDriverOptions = {}) {
    this.codexHome = opts.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
  }

  async available(): Promise<boolean> {
    try { await this.getClient(); return true } catch { return false }
  }

  async getClient(): Promise<AppServerClient> {
    if (this.client && !this.client.isClosed) return this.client
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      const c = this.opts.connect
        ? await this.opts.connect()
        : AppServerClient.spawn({ ...this.opts.spawn, env: appServerEnv(process.env, { ...this.opts.spawn?.env, CODEX_HOME: this.codexHome }) })
      c.onNotification((m, p) => this.onNotification(m, p))
      c.setServerRequestHandler((m, p, id) => this.onServerRequest(m, p, id))
      if (!c.initializeResult) await c.initialize(this.opts.clientInfo ?? { name: 'agent_hub', title: 'Agent Hub', version: '0.1.0' })
      this.loaded.clear()
      this.client = c
      return c
    })()
    try { return await this.connecting } finally { this.connecting = undefined }
  }

  close() { this.client?.close(); this.client = undefined }

  // ---------- discovery / reading ----------
  async listThreads(params: Record<string, unknown> = {}): Promise<any[]> {
    const c = await this.getClient()
    const out: any[] = []
    let cursor: string | null = null
    for (let page = 0; page < 1000; page++) {
      const res: any = await c.request('thread/list', {
        limit: this.opts.pageSize ?? 100, sortKey: 'updated_at',
        ...(this.opts.allSources === false ? {} : { sourceKinds: [...ALL_SOURCE_KINDS] }),
        ...params, cursor,
      })
      out.push(...(res?.data ?? []))
      cursor = res?.nextCursor ?? null
      if (!cursor) break
    }
    return out
  }

  /**
   * Active threads first, then the ones archived in Codex (`archived: true`), then rollout files Codex does not list.
   * One entry per thread id: Codex keeps some threads in several rollout files (a continuation starts a new file whose
   * `history_base` points into the old one) and lists each; the newest is the thread's file, the others go in
   * `extraFiles`. The same file name in two folders is one file being moved (archived or unarchived): the first counts.
   */
  async discover(): Promise<DiscoveredSession[]> {
    const out = new Map<string, DiscoveredSession>()
    const add = (t: any, archived: boolean, path: string | undefined = t.path ?? undefined) => {
      const cur = out.get(t.id)
      if (!cur) { out.set(t.id, discovered(t, archived, path)); return }
      if (!path || !cur.native.path || basename(path) === basename(cur.native.path)) return
      if (cur.extraFiles?.some((x) => x.path === path)) return
      ;(cur.extraFiles ??= []).push({ path, file: basename(path) })
    }
    for (const t of await this.listThreads()) if (!t.ephemeral) add(t, false)
    if (this.opts.includeArchived !== false) {
      let archived: any[] = []
      try { archived = await this.archivedThreads() } catch { /* keep the active list */ }
      for (const t of archived) if (!t.ephemeral) add(t, true)
    }
    if (this.opts.scanFiles !== false) {
      try {
        for (const { thread, path } of await this.unlistedRollouts(out)) add(thread, path.includes(`${sep}archived_sessions${sep}`), path)
      } catch { /* the listings stand */ }
    }
    return [...out.values()]
  }

  private unlisted = new Map<string, any>() // plain rollout path -> thread/read result (null: not readable)
  private unlistedAt = 0
  /** Rollout files on disk that no listed entry points to, each with the thread/read description of its id. */
  private async unlistedRollouts(found: Map<string, DiscoveredSession>): Promise<{ thread: any; path: string }[]> {
    const now = (this.opts.now ?? Date.now)()
    if (now - this.unlistedAt >= (this.opts.archivedScanEveryMs ?? 10 * 60_000)) { this.unlisted.clear(); this.unlistedAt = now }
    const covered = new Set<string>()
    for (const d of found.values()) {
      if (d.native.path) covered.add(d.native.path)
      for (const x of d.extraFiles ?? []) covered.add(x.path)
    }
    const res: { thread: any; path: string }[] = []
    for (const path of await rolloutFiles(this.codexHome)) {
      if (covered.has(path)) continue
      const id = ROLLOUT_RE.exec(basename(path))?.[7]
      if (!id) continue
      let t = this.unlisted.get(path)
      if (t === undefined) {
        try { t = (await this.readThread(id, false)) ?? null } catch { t = null }
        this.unlisted.set(path, t)
      }
      if (t && !t.ephemeral && t.id === id) res.push({ thread: t, path })
    }
    return res
  }

  private archivedScan?: { at: number; threads: any[] }
  private async archivedThreads(): Promise<any[]> {
    const now = (this.opts.now ?? Date.now)()
    const every = this.opts.archivedScanEveryMs ?? 10 * 60_000
    if (!this.archivedScan || now - this.archivedScan.at >= every) {
      const threads = await this.listThreads({ archived: true })
      this.archivedScan = { at: now, threads }
      return threads
    }
    // between full scans: Codex's index (quick; has threads archived since the scan) plus what the scan found
    const indexed = await this.listThreads({ archived: true, useStateDbOnly: true })
    const ids = new Set(indexed.map((t) => t.id))
    return [...indexed, ...this.archivedScan.threads.filter((t) => !ids.has(t.id))]
  }

  /** thread/resume; a thread archived in Codex is unarchived first (Codex refuses to resume it otherwise and moves the
   *  rollout back to sessions/ when unarchived). The PWA says so before sending. */
  private async resumeThread(c: AppServerClient, threadId: string, common: Record<string, unknown>): Promise<any> {
    try {
      return (await c.request<any>('thread/resume', { threadId, ...common })).thread
    } catch (e) {
      if (!/\barchived\b/i.test((e as Error).message ?? '')) throw e
      await c.request('thread/unarchive', { threadId })
      return (await c.request<any>('thread/resume', { threadId, ...common })).thread
    }
  }

  async readThread(threadId: string, includeTurns = true): Promise<any> {
    const c = await this.getClient()
    const res: any = await c.request('thread/read', { threadId, includeTurns })
    return res?.thread
  }

  /** Normalized history of a stored thread (for import/mirroring without the rollout file). */
  async readEvents(threadId: string): Promise<EventBody[]> {
    return threadToEvents(await this.readThread(threadId, true))
  }

  // ---------- turns ----------
  async runTurn(args: { native?: NativeRef; input: ContentBlock[]; model?: ModelSelection; cwd?: string; createNative?: boolean; sink: TurnSink; signal: AbortSignal }): Promise<{ native: NativeRef }> {
    const c = await this.getClient()
    const common: Record<string, unknown> = {}
    if (this.opts.approvalPolicy) common.approvalPolicy = this.opts.approvalPolicy // unset: config.toml decides (D9 A)
    if (this.opts.sandbox) common.sandbox = this.opts.sandbox
    if (args.model?.model) common.model = args.model.model
    const cwd = args.cwd ?? args.native?.cwd
    if (cwd) common.cwd = cwd

    let thread: any
    if (args.createNative || !args.native) {
      thread = (await c.request<any>('thread/start', common)).thread
    } else if (!this.loaded.has(args.native.nativeId)) {
      thread = await this.resumeThread(c, args.native.nativeId, common)
    } else thread = { id: args.native.nativeId, cwd, path: args.native.path }
    const threadId: string = thread.id
    this.loaded.add(threadId)
    const native: NativeRef = { harness: 'codex', nativeId: threadId, cwd: thread.cwd ?? cwd, path: thread.path ?? args.native?.path ?? undefined }

    if (this.active.has(threadId)) throw new Error(`codex thread ${threadId} already has a running turn`)
    let finish!: (s: 'completed' | 'interrupted' | 'error', e?: string) => void
    const finished = new Promise<{ status: 'completed' | 'interrupted' | 'error'; error?: string }>((res) => { finish = (status, error) => res({ status, error }) })
    const turn: ActiveTurn = { threadId, sink: args.sink, deltas: new Map(), done: (s, e) => finish(s, e), buffered: [], signal: args.signal }
    this.active.set(threadId, turn)

    const onAbort = () => {
      if (turn.turnId) c.request('turn/interrupt', { threadId, turnId: turn.turnId }).catch(() => {})
    }
    args.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const turnParams: Record<string, unknown> = { threadId, input: toUserInput(args.input) }
      if (args.model?.model) turnParams.model = args.model.model
      if (args.model?.effort) turnParams.effort = args.model.effort === 'max' ? 'xhigh' : args.model.effort
      // Contract (same order as the other drivers): turn_start, the user's input, ..., turn_end.
      const started = (id: string) => {
        args.sink.emit({ kind: 'turn_start', turnId: id, ...(args.model ? { model: args.model } : {}) })
        args.sink.emit({ kind: 'message', role: 'user', content: args.input })
      }
      let res: any
      try { res = await c.request('turn/start', turnParams) }
      catch (e) {
        const id = `local_${Date.now()}`
        started(id)
        args.sink.emit({ kind: 'turn_end', turnId: id, status: 'error', error: (e as Error).message })
        return { native }
      }
      turn.turnId = res?.turn?.id
      started(turn.turnId ?? 'unknown')
      if (args.signal.aborted) onAbort()
      for (const n of turn.buffered.splice(0)) this.handleTurnNotification(turn, n.method, n.params)
      const closed = new Promise<{ status: 'error'; error: string }>((res) => {
        const iv = setInterval(() => { if (c.isClosed) { clearInterval(iv); res({ status: 'error', error: 'app-server connection lost' }) } }, 200)
        finished.finally(() => clearInterval(iv))
      })
      const r = await Promise.race([finished, closed])
      args.sink.emit({ kind: 'turn_end', turnId: turn.turnId ?? 'unknown', status: r.status, error: r.error, usage: turn.usage })
      // A fresh thread may not report its rollout path at thread/start; ask once the turn has written it.
      if (!native.path && !c.isClosed) {
        try { const t = await this.readThread(threadId, false); if (typeof t?.path === 'string' && t.path) native.path = t.path } catch { /* keep unknown */ }
      }
      return { native }
    } finally {
      args.signal.removeEventListener('abort', onAbort)
      this.active.delete(threadId)
    }
  }

  private onNotification(method: string, params: any) {
    const threadId = params?.threadId ?? params?.thread?.id
    if (!threadId) return
    const turn = this.active.get(threadId)
    if (!turn) return
    if (!turn.turnId) { turn.buffered.push({ method, params }); return }
    this.handleTurnNotification(turn, method, params)
  }

  private handleTurnNotification(turn: ActiveTurn, method: string, p: any) {
    const turnId = p?.turnId ?? p?.turn?.id
    if (turnId && turn.turnId && turnId !== turn.turnId) return
    switch (method) {
      case 'item/started':
        for (const b of mapItemStarted(p.item)) turn.sink.emit(b)
        break
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
      case 'item/plan/delta':
        turn.deltas.set(p.itemId, (turn.deltas.get(p.itemId) ?? '') + (p.delta ?? ''))
        break
      case 'item/completed':
        for (const b of mapItemCompleted(p.item, { deltaText: turn.deltas.get(p.item?.id) })) turn.sink.emit(b)
        turn.deltas.delete(p.item?.id)
        break
      case 'thread/tokenUsage/updated':
        turn.firstTokenUsage ??= p.tokenUsage
        turn.usage = mapTurnUsage(turn.firstTokenUsage, p.tokenUsage)
        break
      case 'error':
        if (p?.willRetry) break
        turn.sink.emit({ kind: 'state', state: 'error', detail: turnErrorText(p?.error) })
        break
      case 'turn/completed':
        turn.done(mapTurnStatus(p.turn?.status), turnErrorText(p.turn?.error))
        break
    }
  }

  private async onServerRequest(method: string, p: any, id: number | string): Promise<unknown> {
    // v2 requests carry threadId; legacy v1 (execCommandApproval/applyPatchApproval) carry conversationId.
    const tid = p?.threadId ?? p?.conversationId
    const turn = tid ? this.active.get(tid) : undefined
    const requestId = `codex_${String(id)}`
    // The sink owns the permission_request / permission_response events (the daemon's sink emits the request and
    // the hub records the answer), as with every other driver; emitting them here too showed each prompt twice.
    const ask = async (tool: string, input: unknown): Promise<{ allow: boolean; note?: string; cancelled?: boolean }> => {
      if (!turn) return { allow: false, note: 'no active hub turn' }
      if (turn.signal.aborted) return { allow: false, note: 'turn aborted', cancelled: true }
      // An abort while waiting must not leave the server blocked on an unanswered approval.
      let offAbort: () => void = () => {}
      const aborted = new Promise<{ allow: boolean; note?: string; cancelled?: boolean }>((res) => {
        const h = () => res({ allow: false, note: 'turn aborted', cancelled: true })
        turn.signal.addEventListener('abort', h, { once: true })
        offAbort = () => turn.signal.removeEventListener('abort', h)
      })
      try {
        return await Promise.race([turn.sink.requestPermission(requestId, tool, input), aborted])
      } catch (e) {
        return { allow: false, note: `permission error: ${(e as Error).message}` }
      } finally { offAbort() }
    }
    const v2 = (r: { allow: boolean; cancelled?: boolean }) => ({ decision: r.allow ? 'accept' : r.cancelled ? 'cancel' : 'decline' })
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const r = await ask('shell', { command: p.command, cwd: p.cwd, reason: p.reason, network: p.networkApprovalContext })
        return v2(r)
      }
      case 'item/fileChange/requestApproval': {
        const r = await ask('apply_patch', { itemId: p.itemId, reason: p.reason, grantRoot: p.grantRoot })
        return v2(r)
      }
      case 'item/permissions/requestApproval': {
        const r = await ask('request_permissions', { permissions: p.permissions, reason: p.reason, cwd: p.cwd })
        return r.allow ? { permissions: p.permissions ?? {}, scope: 'turn' } : { permissions: {} }
      }
      // legacy v1 approval names
      case 'execCommandApproval':
      case 'applyPatchApproval': {
        const r = await ask(method === 'execCommandApproval' ? 'shell' : 'apply_patch', p)
        // ReviewDecision: "approved" | { denied: { rejection } } | "abort" | ...  (a bare "denied" string is invalid)
        if (r.allow) return { decision: 'approved' }
        return { decision: r.cancelled ? 'abort' : { denied: { rejection: r.note ?? 'denied by agent-hub user' } } }
      }
      default:
        throw new Error(`agent-hub does not handle ${method}`)
    }
  }

  // ---------- materialize ----------
  async materialize(args: { native: NativeRef; files: { file: string; data: string }[]; cwd: string }): Promise<NativeRef> {
    let mainPath: string | undefined
    for (const f of args.files) {
      const target = rolloutTargetPath(this.codexHome, f.file, f.data, args.native.nativeId)
      await mkdir(join(target, '..'), { recursive: true })
      const data = f.data.endsWith('\n') || f.data === '' ? f.data : f.data + '\n'
      // Never truncate a local rollout that already holds everything we were sent plus more lines.
      const existing = await readFile(target, 'utf8').catch(() => undefined)
      if (existing === undefined || !(existing.length > data.length && existing.startsWith(data))) await writeFile(target, data)
      if (!mainPath || basename(target).includes(args.native.nativeId)) mainPath = target
    }
    this.loaded.delete(args.native.nativeId)
    return { harness: 'codex', nativeId: args.native.nativeId, cwd: args.cwd, path: mainPath }
  }
}

function discovered(t: any, archived: boolean, path: string | undefined = t.path ?? undefined): DiscoveredSession & { archived: boolean } {
  return {
    native: { harness: 'codex', nativeId: t.id, cwd: t.cwd ?? undefined, path },
    title: (t.name || t.preview || t.id).toString().slice(0, 200),
    updatedAt: new Date((t.updatedAt ?? t.createdAt ?? 0) * 1000).toISOString(),
    archived,
  }
}

/** Plain paths (`.zst` stripped) of the rollout files under CODEX_HOME/sessions/YYYY/MM/DD and archived_sessions. */
async function rolloutFiles(home: string): Promise<string[]> {
  const list = async (dir: string, wantDirs: boolean) => {
    try { return (await readdir(dir, { withFileTypes: true })).filter((e) => (wantDirs ? e.isDirectory() : e.isFile())).map((e) => e.name) } catch { return [] }
  }
  const out = new Set<string>()
  const take = (dir: string, names: string[]) => { for (const n of names) if (/^rollout-.*\.jsonl(\.zst)?$/.test(n)) out.add(join(dir, n.replace(/\.zst$/, ''))) }
  const sessions = join(home, 'sessions')
  for (const y of await list(sessions, true)) {
    for (const m of await list(join(sessions, y), true)) {
      for (const d of await list(join(sessions, y, m), true)) take(join(sessions, y, m, d), await list(join(sessions, y, m, d), false))
    }
  }
  take(join(home, 'archived_sessions'), await list(join(home, 'archived_sessions'), false))
  return [...out]
}

const ROLLOUT_RE = /rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(.+)\.jsonl$/

/** Where a rollout file belongs: CODEX_HOME/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDThh-mm-ss-<id>.jsonl */
export function rolloutTargetPath(codexHome: string, file: string, data: string, nativeId: string): string {
  const name = basename(file)
  const m = ROLLOUT_RE.exec(name)
  if (m) return join(codexHome, 'sessions', m[1]!, m[2]!, m[3]!, name)
  // derive from session_meta timestamp, else now (local time like codex)
  let d = new Date()
  const first = data.slice(0, data.indexOf('\n') >= 0 ? data.indexOf('\n') : undefined)
  try {
    const j = JSON.parse(first)
    const ts = j?.payload?.timestamp ?? j?.timestamp
    if (ts && !Number.isNaN(Date.parse(ts))) d = new Date(ts)
  } catch {}
  const p2 = (n: number) => String(n).padStart(2, '0')
  const Y = String(d.getFullYear()), M = p2(d.getMonth() + 1), D = p2(d.getDate())
  const stamp = `${Y}-${M}-${D}T${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`
  return join(codexHome, 'sessions', Y, M, D, `rollout-${stamp}-${nativeId}.jsonl`)
}

/** Read a rollout file (for the daemon's mirror) — convenience. */
export async function readRollout(path: string): Promise<string> { return readFile(path, 'utf8') }
