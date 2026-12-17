// @hub/hub core: thread routing, daemon sockets (/daemon), client sockets (/ws), REST handlers, tools, migration, /mcp.
// It has no listener and no authentication of its own: HubServer (gate.ts) owns the HTTP server, signs people and
// machines in, and hands authenticated requests and sockets to this class. One Hub exists per unlocked period of the
// vault; locking the hub shuts it down (shutdown()) and a fresh one is built on the next unlock.
import type http from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import type {
  ClientToHub, ContentBlock, DaemonToHub, Decision, EventBody, HarnessDriver, HarnessKind, HubToClient, HubToDaemon,
  MachineId, MachineInfo, MigrateRequest, ModelSelection, ProviderProfile, NativeRef, QAItem, RawChunk, Thread, ThreadEvent, ThreadId, ToolDescriptor,
} from '@hub/protocol'
import { type NewEvent, type Store, newId } from './store.ts'
import { handleMcp } from './mcp.ts'
import { HttpError, readJson, sendJson } from './http-util.ts'
import type { KvLike } from './auth-store.ts'

/** A string-keyed map kept in the (encrypted) kv when one is given, else in memory. */
class KvMap<T> {
  private mem = new Map<string, T>()
  constructor(private kv: KvLike | undefined, private ns: string) {}
  get(k: string): T | undefined { return this.kv ? (this.kv.kvGet(this.ns, k) as T | undefined) : this.mem.get(k) }
  set(k: string, v: T) { if (this.kv) this.kv.kvSet(this.ns, k, v); else this.mem.set(k, v) }
  delete(k: string) { if (this.kv) this.kv.kvDelete(this.ns, k); else this.mem.delete(k) }
}

export { HttpError } from './http-util.ts'

export const HUB_ID: MachineId = 'm_hub'
export const HUB_VERSION = '0.4.0'
export const HARNESS_KINDS: readonly HarnessKind[] = ['server', 'claude-code', 'codex', 'acp', 'dsh']
export const isHarnessKind = (v: unknown): v is HarnessKind => typeof v === 'string' && (HARNESS_KINDS as readonly string[]).includes(v)

/** Who sent a request: the signed-in owner (session handle) or a paired machine (machine key). */
export type Principal = { kind: 'user'; session: string } | { kind: 'machine'; machineId: MachineId }

/** Builds the first-turn seed for a cross-harness / ->server migration (implemented by @hub/convert). */
export interface Seeder {
  seed(args: { events: ThreadEvent[]; from: Thread; toHarness: HarnessKind }): Promise<string> | string
}
export const defaultSeeder: Seeder = {
  seed({ events, from }) {
    const lines = [`Continuing thread "${from.title}" migrated from ${from.harness} on ${from.machineId}. Prior conversation:`]
    for (const e of events) {
      if (e.body.kind !== 'message') continue
      const text = e.body.content.map(b => (b.type === 'text' ? b.text : b.type === 'tool_use' ? `[tool ${b.name}]` : '')).filter(Boolean).join('\n')
      if (text) lines.push(`${e.body.role.toUpperCase()}: ${text}`)
    }
    return lines.join('\n\n')
  },
}

export interface HubOptions {
  store: Store
  serverDriver?: HarnessDriver // kind 'server', runs in-process on m_hub
  seeder?: Seeder
  toolTimeoutMs?: number
  ackTimeoutMs?: number
  appendUserMessage?: boolean // server threads: hub appends the user message (default true); false when the driver emits it
  pingMs?: number // daemon keepalive (default 25s)
  providers?: ProviderProfile[] // initial catalog for GET /api/providers
  maxBodyBytes?: number // JSON request bodies (default 16 MiB)
  kv?: KvLike // when set, pending migration seeds and thread cwds survive lock/restart (namespaces hub.seeds, hub.cwd)
  log?: (msg: string) => void
}

interface DaemonConn { ws: WebSocket; machineId: MachineId; chain: Promise<void>; ping: NodeJS.Timeout }
interface ClientConn { ws: WebSocket; session?: string; subs: Set<ThreadId>; index: boolean; sent: Map<ThreadId, number>; loading: Map<ThreadId, ThreadEvent[]> }

const errCode = (e: unknown) => (e as { code?: unknown })?.code

export class Hub {
  store: Store
  daemons = new Map<MachineId, DaemonConn>()
  providers = new Map<string, ProviderProfile>()
  private clients = new Set<ClientConn>()
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private serverRuns = new Map<ThreadId, AbortController>()
  private turnThreads = new Map<string, ThreadId>() // run_turn reqId -> thread (fallback when a daemon's :done ack has no threadId)
  private permWaiters = new Map<string, (r: { allow: boolean; note?: string }) => void>()
  private seeds: KvMap<string>
  private pendingCwd: KvMap<string>
  private appendChains = new Map<ThreadId, Promise<unknown>>()
  private opts: HubOptions
  private log: (msg: string) => void
  closed = false

  constructor(opts: HubOptions) {
    this.opts = opts
    this.store = opts.store
    this.log = opts.log ?? (m => console.error(m))
    this.seeds = new KvMap(opts.kv, 'hub.seeds')
    this.pendingCwd = new KvMap(opts.kv, 'hub.cwd')
    for (const p of opts.providers ?? []) this.providers.set(p.id, p)
  }

  // ---------- lifecycle ----------
  /** Stops accepting work (idempotent). Socket handlers become no-ops; shutdown() finishes the job. */
  beginShutdown() { this.closed = true }
  /** Closes daemon sockets, aborts server turns and pending waits, and waits (briefly) for in-flight store writes. */
  async shutdown(opts: { code?: number; reason?: string; settleMs?: number } = {}) {
    this.closed = true
    for (const d of this.daemons.values()) {
      clearInterval(d.ping)
      try { d.ws.close(opts.code ?? 4002, opts.reason ?? 'hub locked') } catch { /* gone */ }
      setTimeout(() => d.ws.terminate(), 500).unref()
    }
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('hub shutting down')); this.pending.delete(id) }
    for (const ac of this.serverRuns.values()) ac.abort()
    for (const [k, w] of this.permWaiters) { this.permWaiters.delete(k); w({ allow: false, note: 'hub locked' }) }
    const busy = [...[...this.daemons.values()].map(d => d.chain), ...this.appendChains.values()]
    this.daemons.clear()
    await Promise.race([Promise.allSettled(busy), new Promise(r => setTimeout(r, opts.settleMs ?? 2000).unref())])
  }
  /** Client sockets currently attached (the gate notifies them and takes them over when the hub locks). */
  clientSockets(): WebSocket[] { return [...this.clients].map(c => c.ws) }
  detachClient(ws: WebSocket) { for (const c of this.clients) if (c.ws === ws) this.clients.delete(c) }
  /** Closes client sockets of one session (sign-out / revoked session). */
  closeSessionSockets(session: string, code = 4003, reason = 'session ended') {
    for (const c of [...this.clients]) if (c.session === session) { this.clients.delete(c); try { c.ws.close(code, reason) } catch { /* gone */ } }
  }
  /** Drops a daemon connection (machine key revoked). */
  disconnectMachine(machineId: MachineId, code = 4003, reason = 'machine key revoked') {
    const d = this.daemons.get(machineId)
    if (d) { try { d.ws.close(code, reason) } catch { /* gone */ } setTimeout(() => d.ws.terminate(), 500).unref() }
  }

  // ---------- daemons ----------
  sendDaemon(machineId: MachineId, msg: HubToDaemon): boolean {
    const d = this.daemons.get(machineId)
    if (!d || d.ws.readyState !== WebSocket.OPEN) return false
    d.ws.send(JSON.stringify(msg))
    return true
  }
  isOnline(machineId: MachineId) { return this.daemons.get(machineId)?.ws.readyState === WebSocket.OPEN }

  private waitFor<T>(id: string, ms: number): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('hub shutting down'))
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout waiting for ${id}`)) }, ms)
      this.pending.set(id, { resolve, reject, timer })
    })
  }
  private settle(id: string, ok: boolean, v: unknown, err?: string) {
    const p = this.pending.get(id)
    if (!p) return
    clearTimeout(p.timer); this.pending.delete(id)
    ok ? p.resolve(v) : p.reject(new Error(err ?? 'failed'))
  }

  /** Takes over an authenticated daemon socket (the gate checked the machine key). */
  attachDaemon(ws: WebSocket, machineId: MachineId) {
    ws.on('error', () => { /* socket errors end in 'close' */ })
    if (this.closed) { ws.close(4002, 'hub locked'); return }
    const prev = this.daemons.get(machineId)
    if (prev) { clearInterval(prev.ping); prev.ws.close(4000, 'replaced') }
    const conn: DaemonConn = { ws, machineId, chain: Promise.resolve(), ping: setInterval(() => this.sendDaemon(machineId, { t: 'ping' }), this.opts.pingMs ?? 25_000) }
    this.daemons.set(machineId, conn)
    ws.on('message', data => {
      if (this.closed) return
      let msg: DaemonToHub
      try { msg = JSON.parse(String(data)) } catch { return }
      if (!msg || typeof msg !== 'object') return
      conn.chain = conn.chain.then(() => (this.closed ? undefined : this.onDaemonMsg(conn, msg))).catch(err => this.log(`[hub] daemon ${machineId} ${msg.t} failed: ${(err as Error)?.message ?? err}`))
    })
    ws.on('close', () => {
      clearInterval(conn.ping)
      if (this.daemons.get(machineId) !== conn) return
      this.daemons.delete(machineId)
      if (this.closed) return
      conn.chain = conn.chain.then(async () => {
        if (this.closed || this.daemons.has(machineId)) return // reconnected before this ran: do not mark the new session offline
        const m = await this.store.getMachine(machineId)
        if (m) { const n = { ...m, online: false, lastSeen: new Date().toISOString() }; await this.store.upsertMachine(n); this.broadcastMachine(n) }
        for (const t of await this.store.listThreads({ machine: machineId, limit: 100_000 })) {
          if (this.closed || this.daemons.has(machineId)) return
          if (t.harness !== 'server' && (t.state === 'idle' || t.state === 'running' || t.state === 'waiting_input')) await this.setState(t.id, 'offline')
        }
      }).catch(err => this.log(`[hub] daemon ${machineId} close handling failed: ${(err as Error)?.message ?? err}`))
    })
  }

  /** Stored raw end offsets of the native threads this machine writes (sent in `welcome` so the daemon resumes there). */
  async rawEndsFor(machineId: MachineId): Promise<{ [threadId: string]: { [file: string]: number } }> {
    const out: { [threadId: string]: { [file: string]: number } } = {}
    for (const t of await this.store.listThreads({ machine: machineId, limit: 100_000 })) {
      if (t.harness === 'server' || !t.native) continue
      const holder = await this.store.getLock(t.id)
      if (holder && holder !== machineId) continue
      out[t.id] = Object.fromEntries((await this.store.rawFiles(t.id)).map(f => [f.file, f.size]))
    }
    return out
  }

  private async onDaemonMsg(conn: DaemonConn, msg: DaemonToHub) {
    const mid = conn.machineId
    const reply = (m: HubToDaemon) => { if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(m)) }
    switch (msg.t) {
      case 'hello': {
        const m = (msg.machine ?? {}) as Partial<MachineInfo>
        const os: MachineInfo['os'] = m.os === 'darwin' || m.os === 'linux' || m.os === 'win32' ? m.os : 'other'
        const info: MachineInfo = {
          ...m, id: mid, name: typeof m.name === 'string' && m.name ? m.name : mid, os,
          harnesses: Array.isArray(m.harnesses) ? m.harnesses.filter(isHarnessKind) : [],
          tools: Array.isArray(m.tools) ? m.tools.filter(t => t && typeof t.name === 'string') : [],
          daemonVersion: String(m.daemonVersion ?? ''), online: true, lastSeen: new Date().toISOString(),
        }
        await this.store.upsertMachine(info)
        reply({ t: 'welcome', machineId: mid, hubVersion: HUB_VERSION, rawEnds: await this.rawEndsFor(mid) })
        this.broadcastMachine(info)
        for (const t of await this.store.listThreads({ machine: mid, state: 'offline', limit: 100_000 })) await this.setState(t.id, 'idle')
        for (let q of await this.store.drainQueue(mid)) {
          if (q.t === 'run_turn') { // the native ref may have been learned since the message was queued
            const t = await this.store.getThread(q.threadId)
            if (t?.native) { const { createNative: _c, ...rest } = q; q = { ...rest, native: t.native, ...(t.native.cwd ? { cwd: t.native.cwd } : {}) } }
          }
          if (!this.sendDaemon(mid, q)) { await this.store.enqueue(mid, q); continue }
          if (q.t === 'run_turn') await this.setState(q.threadId, 'running')
        }
        return
      }
      case 'native_discovered': {
        if (!msg.native || !isHarnessKind(msg.native.harness) || (msg.native.harness as string) === 'server' || typeof msg.native.nativeId !== 'string') return
        // D12 B: archived in the native app (daemons that predate it send nothing: unchanged), and the session's own
        // last activity, which orders the lists (history uploaded today must not sort as today's work)
        const archived = typeof msg.archived === 'boolean' ? msg.archived : undefined
        const activityAt = typeof msg.updatedAt === 'string' && msg.updatedAt && !Number.isNaN(Date.parse(msg.updatedAt)) ? new Date(msg.updatedAt).toISOString() : undefined
        let t = msg.threadId ? await this.store.getThread(msg.threadId) : undefined
        t ??= await this.store.findThreadByNative(msg.native.harness, msg.native.nativeId)
        if (t) {
          const holder = await this.store.getLock(t.id)
          if (holder && holder !== mid) return // stale copy on a machine the thread migrated away from: keep the writer's native ref
          const patch: Partial<Thread> = { title: msg.title || t.title, native: { ...t.native, ...msg.native } }
          if (archived !== undefined) patch.archived = archived
          if (activityAt && (!t.activityAt || activityAt > t.activityAt)) patch.activityAt = activityAt
          t = await this.store.updateThread(t.id, patch)
        } else {
          t = await this.store.createThread({
            title: msg.title || msg.native.nativeId, harness: msg.native.harness, machineId: mid, native: msg.native, state: 'idle', origin: 'mirrored',
            ...(archived ? { archived: true } : {}), ...(activityAt ? { activityAt } : {}),
          })
          await this.store.setLock(t.id, mid)
        }
        reply({ t: 'thread_bind', threadId: t.id, native: t.native! })
        this.broadcastThread(t)
        return
      }
      case 'raw': return this.onRaw(mid, msg.chunk, reply)
      case 'events': {
        if (typeof msg.threadId !== 'string' || !Array.isArray(msg.events)) return
        const t = await this.store.getThread(msg.threadId)
        if (!t) return
        const lock = await this.store.getLock(t.id)
        if (lock && lock !== mid) return // not the writer
        const evs: NewEvent[] = []
        for (const e of msg.events) {
          if (!e || typeof e !== 'object' || !e.body || typeof (e.body as { kind?: unknown }).kind !== 'string') continue
          const n: NewEvent = { body: e.body }
          if (typeof e.at === 'string' && e.at) n.at = e.at
          if (typeof e.nativeOffset === 'number') n.nativeOffset = e.nativeOffset
          if (typeof e.key === 'string' && e.key) n.key = e.key
          evs.push(n)
        }
        if (evs.length) await this.append(t.id, evs)
        return
      }
      case 'tool_result': return this.settle(msg.callId, msg.ok, msg.output, msg.error)
      case 'ack':
        if (typeof msg.reqId === 'string' && msg.reqId.endsWith(':done')) await this.onTurnDone(mid, msg.reqId.slice(0, -':done'.length), msg.ok, msg.data)
        return this.settle(msg.reqId, msg.ok, msg.data, msg.error)
      case 'materialized': return this.settle(msg.reqId, true, msg.native)
      case 'pong': return
    }
  }

  /**
   * A daemon finished a run_turn (`ack {reqId: "<reqId>:done", data: {native, threadId}}`). Record the native session
   * ref it reports, so the next turn resumes that session instead of creating a new one (createNative). Only the
   * machine that owns the thread may set it, and only for the thread's own harness.
   */
  private async onTurnDone(mid: MachineId, reqId: string, ok: boolean, data: unknown) {
    const d = (data && typeof data === 'object' ? data : {}) as { native?: Partial<NativeRef>; threadId?: unknown }
    const threadId = typeof d.threadId === 'string' ? d.threadId : this.turnThreads.get(reqId)
    if (!threadId) return
    const t = await this.store.getThread(threadId)
    if (!t || t.harness === 'server' || t.machineId !== mid) return // only the thread's own machine may answer for it
    const n = d.native
    const valid = ok && !!n && typeof n.nativeId === 'string' && !!n.nativeId && n.harness === t.harness
    if ((valid || !ok) && this.turnThreads.get(reqId) === threadId) this.turnThreads.delete(reqId)
    if (!valid || !n) return
    const holder = await this.store.getLock(t.id)
    if (holder && holder !== mid) return
    const native = { ...t.native, ...n } as NativeRef
    if (t.native && JSON.stringify(t.native) === JSON.stringify(native)) return
    const updated = await this.store.updateThread(t.id, { native })
    if (!holder) await this.store.setLock(t.id, mid)
    if (native.cwd) this.pendingCwd.delete(t.id)
    if (updated) this.broadcastThread(updated)
  }

  /** Stores a raw chunk and answers raw_ack (stored or duplicate) or raw_nack (gap / overlap) with the stored end. */
  private async onRaw(mid: MachineId, c: RawChunk | undefined, reply: (m: HubToDaemon) => void) {
    if (!c || typeof c.threadId !== 'string' || typeof c.file !== 'string' || !c.file || typeof c.data !== 'string' || !Number.isSafeInteger(c.startOffset) || c.startOffset < 0) return
    if (!(await this.store.getThread(c.threadId))) return
    const holder = await this.store.getLock(c.threadId)
    if (holder && holder !== mid) return // released machine may not rewrite the native file mirror (no nack: it must not re-send)
    const endOffset = c.startOffset + Buffer.byteLength(c.data, 'utf8')
    const ack = () => reply({ t: 'raw_ack', threadId: c.threadId, file: c.file, endOffset })
    try {
      await this.store.appendRaw(c)
      return ack()
    } catch (e) {
      const code = errCode(e)
      // Overlap = the native file now differs from the hub's copy (rewritten or corrupted locally). The hub keeps its
      // copy (it may be the only good one) and nacks; the daemon stops mirroring that file. No automatic reset.
      if (code === 'raw_gap' || code === 'raw_overlap' || code === 'invalid') {
        reply({ t: 'raw_nack', threadId: c.threadId, file: c.file, expected: await this.store.rawEnd(c.threadId, c.file), error: String(code) })
        return
      }
      throw e
    }
  }

  // ---------- events ----------
  /** Appends are serialized per thread so state patches and fan-out stay in seq order even with async stores. */
  append(threadId: ThreadId, evs: NewEvent[]): Promise<ThreadEvent[]> {
    if (this.closed) return Promise.resolve([])
    const prev = this.appendChains.get(threadId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(() => (this.closed ? [] : this.appendNow(threadId, evs)))
    const tail = run.catch(() => undefined)
    this.appendChains.set(threadId, tail)
    void tail.then(() => { if (this.appendChains.get(threadId) === tail) this.appendChains.delete(threadId) })
    return run
  }
  private async appendNow(threadId: ThreadId, evs: NewEvent[]): Promise<ThreadEvent[]> {
    const out = await this.store.appendEvents(threadId, evs)
    if (!out.length) return out // every event was a duplicate (idempotency key already stored)
    let patch: Partial<Thread> | undefined
    for (const e of out) {
      const b = e.body
      if (b.kind === 'turn_start') patch = { ...patch, state: 'running' }
      else if (b.kind === 'turn_end') patch = { ...patch, state: b.status === 'error' ? 'error' : 'idle' }
      else if (b.kind === 'state') patch = { ...patch, state: b.state }
      else if (b.kind === 'model_changed') patch = { ...patch, model: b.model }
      else if (b.kind === 'permission_request') patch = { ...patch, state: 'waiting_input' }
      else if (b.kind === 'decision') await this.store.upsertDecision({ ...b.decision, threadId })
      else if (b.kind === 'qa') await this.store.upsertQA({ ...b.qa, threadId })
    }
    const t = patch ? await this.store.updateThread(threadId, patch) : await this.store.getThread(threadId)
    this.fanout(threadId, out)
    if (t) this.broadcastThread(t)
    // Reports: when a child thread finishes a turn, post its last assistant text to the Manager thread.
    const end = out.find(e => e.body.kind === 'turn_end')
    if (end && t?.parentId && end.body.kind === 'turn_end') {
      const all = await this.store.listEvents(threadId, Math.max(0, end.seq - 200), 200)
      const last = [...all].reverse().find(e => e.body.kind === 'message' && e.body.role === 'assistant')
      const text = last && last.body.kind === 'message' ? last.body.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n') : `(turn ${end.body.status})`
      if (await this.store.getThread(t.parentId)) await this.append(t.parentId, [{ body: { kind: 'report_update', childId: threadId, text, done: end.body.status !== 'interrupted' } }])
    }
    return out
  }
  private async setState(threadId: ThreadId, state: Thread['state'], detail?: string) {
    await this.append(threadId, [{ body: detail ? { kind: 'state', state, detail } : { kind: 'state', state } }])
  }

  // ---------- clients ----------
  /** Takes over an authenticated client socket (the gate checked the session and sent hub_state). */
  attachClient(ws: WebSocket, session?: string) {
    ws.on('error', () => { /* ends in 'close' */ })
    const c: ClientConn = { ws, subs: new Set(), index: false, sent: new Map(), loading: new Map(), ...(session ? { session } : {}) }
    this.clients.add(c)
    ws.on('close', () => this.clients.delete(c))
    ws.on('message', data => {
      if (this.closed || !this.clients.has(c)) return
      let m: ClientToHub
      try { m = JSON.parse(String(data)) } catch { return }
      this.onClientMsg(c, m).catch(err => this.log(`[hub] client message failed: ${(err as Error)?.message ?? err}`))
    })
  }
  private async onClientMsg(c: ClientConn, m: ClientToHub) {
    if (!m || typeof m !== 'object') return
    if (m.t === 'subscribe' && typeof m.threadId === 'string') {
      const tid = m.threadId
      const after = Number.isFinite(Number(m.afterSeq)) ? Number(m.afterSeq) : 0
      c.subs.add(tid)
      c.sent.set(tid, after)
      c.loading.set(tid, []) // buffer live events while history loads
      const evs = await this.store.listEvents(tid, after, 100000)
      const buffered = c.loading.get(tid) ?? []
      c.loading.delete(tid)
      this.sendEvents(c, tid, [...evs, ...buffered])
    } else if (m.t === 'unsubscribe' && typeof m.threadId === 'string') { c.subs.delete(m.threadId); c.sent.delete(m.threadId); c.loading.delete(m.threadId) }
    else if (m.t === 'subscribe_index') {
      c.index = true
      for (const mi of await this.store.listMachines()) this.sendClient(c, { t: 'machine', machine: { ...mi, online: this.machineOnline(mi.id) } })
    }
  }
  private sendClient(c: ClientConn, m: HubToClient) { if (!this.closed && c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(m)) }
  private fanout(threadId: ThreadId, events: ThreadEvent[]) {
    if (!events.length) return
    for (const c of this.clients) {
      if (!c.subs.has(threadId)) continue
      const buf = c.loading.get(threadId)
      if (buf) buf.push(...events)
      else this.sendEvents(c, threadId, events)
    }
  }
  private sendEvents(c: ClientConn, threadId: ThreadId, events: ThreadEvent[]) {
    let last = c.sent.get(threadId) ?? 0
    const fresh: ThreadEvent[] = []
    for (const e of [...events].sort((a, b) => a.seq - b.seq)) if (e.seq > last) { fresh.push(e); last = e.seq }
    c.sent.set(threadId, last)
    if (fresh.length) this.sendClient(c, { t: 'events', threadId, events: fresh })
  }
  private broadcastThread(thread: Thread) { for (const c of this.clients) if (c.index || c.subs.has(thread.id)) this.sendClient(c, { t: 'thread', thread }) }
  private broadcastMachine(machine: MachineInfo) { for (const c of this.clients) if (c.index) this.sendClient(c, { t: 'machine', machine }) }
  private machineOnline(id: MachineId) { return this.isOnline(id) || (id === HUB_ID && !!this.opts.serverDriver) }

  // ---------- tools ----------
  async listTools(): Promise<ToolDescriptor[]> {
    const out: ToolDescriptor[] = []
    for (const m of await this.store.listMachines()) {
      if (!this.isOnline(m.id)) continue
      for (const t of m.tools) out.push({ ...t, name: `${m.id}/${t.name}` })
    }
    return out
  }
  async callTool(addr: string, input: unknown, threadId?: ThreadId): Promise<unknown> {
    const i = addr.indexOf('/')
    if (i < 0) throw new HttpError(400, `bad tool address ${addr}`)
    const machineId = addr.slice(0, i), name = addr.slice(i + 1)
    const callId = newId('call')
    const p = this.waitFor<unknown>(callId, this.opts.toolTimeoutMs ?? 120_000)
    const msg: HubToDaemon = threadId ? { t: 'tool_call', callId, tool: name, input, threadId } : { t: 'tool_call', callId, tool: name, input }
    if (!this.sendDaemon(machineId, msg)) { this.settle(callId, false, undefined, `machine ${machineId} offline`) }
    return p
  }

  // ---------- turns ----------
  async postMessage(t: Thread, content: ContentBlock[], model?: ModelSelection): Promise<{ queued: boolean; reqId: string }> {
    if (this.closed) throw new HttpError(423, 'locked')
    if (t.harness === 'server' && this.serverRuns.has(t.id)) throw new HttpError(409, 'a turn is already running on this thread; interrupt it first')
    const reqId = newId('req')
    const seed = this.seeds.get(t.id)
    let input = content
    if (seed) { input = [{ type: 'text', text: seed }, ...content]; this.seeds.delete(t.id) }
    if (model && t.harness === 'server') t = await this.swapModel(t, model)
    if (t.harness === 'server') {
      if (!this.opts.serverDriver) throw new HttpError(501, 'no server driver configured')
      if (this.opts.appendUserMessage !== false) await this.append(t.id, [{ body: { kind: 'message', role: 'user', content, ...(model ?? t.model ? { model: model ?? t.model } : {}) } }])
      this.runServerTurn(t, input, model ?? t.model)
      return { queued: false, reqId }
    }
    // a thread ordered by its native activity moves up now, not at the next discovery
    if (t.activityAt) t = await this.store.updateThread(t.id, { activityAt: new Date().toISOString() })
    const msg: HubToDaemon = {
      t: 'run_turn', reqId, threadId: t.id, harness: t.harness, input,
      ...(t.native ? { native: t.native } : { createNative: true }),
      ...(model ?? t.model ? { model: model ?? t.model } : {}),
    }
    const cwd = t.native?.cwd ?? this.pendingCwd.get(t.id)
    if (cwd && msg.t === 'run_turn') msg.cwd = cwd
    this.turnThreads.set(reqId, t.id)
    if (this.turnThreads.size > 10_000) this.turnThreads.delete(this.turnThreads.keys().next().value!)
    if (this.sendDaemon(t.machineId, msg)) {
      await this.setState(t.id, 'running')
      return { queued: false, reqId }
    }
    await this.store.enqueue(t.machineId, msg)
    await this.setState(t.id, 'queued', `machine ${t.machineId} offline`)
    return { queued: true, reqId }
  }

  private runServerTurn(t: Thread, input: ContentBlock[], model?: ModelSelection) {
    const driver = this.opts.serverDriver!
    const ac = new AbortController()
    this.serverRuns.set(t.id, ac)
    const logErr = (err: unknown) => { if (!this.closed) this.log(`[hub] server turn ${t.id}: ${(err as Error)?.message ?? err}`) }
    const sink = {
      emit: (body: EventBody) => { this.append(t.id, [{ body }]).catch(logErr) },
      requestPermission: (requestId: string, tool: string, inp: unknown) => new Promise<{ allow: boolean; note?: string }>(resolve => {
        if (this.closed) return resolve({ allow: false, note: 'hub locked' })
        this.permWaiters.set(`${t.id}/${requestId}`, resolve)
        this.append(t.id, [{ body: { kind: 'permission_request', requestId, tool, input: inp } }]).catch(logErr)
      }),
    }
    const args: Parameters<HarnessDriver['runTurn']>[0] & { threadId: ThreadId } = { threadId: t.id, input, sink, signal: ac.signal, ...(t.native ? { native: t.native } : {}), ...(model ? { model } : {}) }
    Promise.resolve()
      .then(() => driver.runTurn(args))
      .then(async r => { if (r?.native && !t.native && !this.closed) await this.store.updateThread(t.id, { native: r.native }) })
      .catch(err => this.append(t.id, [{ body: { kind: 'turn_end', turnId: 'server', status: 'error', error: String(err?.message ?? err) } }]))
      .catch(logErr)
      .finally(() => { if (this.serverRuns.get(t.id) === ac) this.serverRuns.delete(t.id) })
  }

  async swapModel(t: Thread, model: ModelSelection): Promise<Thread> {
    if (t.model?.providerId === model.providerId && t.model?.model === model.model && t.model?.effort === model.effort) return t
    await this.append(t.id, [{ body: { kind: 'model_changed', model } }])
    return (await this.store.getThread(t.id))!
  }

  async createThread(b: { title?: string; harness?: HarnessKind; machineId?: MachineId; model?: ModelSelection; parentId?: ThreadId; reportsTo?: ThreadId | 'HUMAN'; cwd?: string }): Promise<Thread> {
    const harness: HarnessKind = b.harness ?? 'server'
    if (!isHarnessKind(harness)) throw new HttpError(400, `unknown harness ${String(harness)} (one of ${HARNESS_KINDS.join(', ')})`)
    const machineId: MachineId = harness === 'server' ? HUB_ID : (b.machineId ?? HUB_ID)
    const t = await this.store.createThread({
      title: b.title ?? 'New thread', harness, machineId, state: 'idle', origin: 'hub',
      ...(b.model ? { model: b.model } : {}), ...(b.parentId ? { parentId: b.parentId } : {}), ...(b.reportsTo ? { reportsTo: b.reportsTo } : {}),
    })
    if (typeof b.cwd === 'string' && b.cwd) this.pendingCwd.set(t.id, b.cwd)
    await this.store.setLock(t.id, machineId)
    if (t.parentId) await this.append(t.parentId, [{ body: { kind: 'report_spawned', childId: t.id, brief: t.title } }]).catch(() => undefined)
    this.broadcastThread(t)
    return t
  }

  // ---------- migration ----------
  async migrate(t: Thread, req: MigrateRequest): Promise<{ newThreadId: ThreadId }> {
    if (!isHarnessKind(req.toHarness)) throw new HttpError(400, `unknown harness ${String(req.toHarness)}`)
    const toMachine = req.toHarness === 'server' ? HUB_ID : req.toMachineId
    const ackMs = this.opts.ackTimeoutMs ?? 30_000
    if (req.toHarness === t.harness && t.harness !== 'server' && t.native) {
      // same harness: release, materialize from raw chunks, move writer lock
      if (this.isOnline(t.machineId) && t.machineId !== toMachine) {
        const reqId = newId('req')
        const p = this.waitFor(reqId, ackMs).catch(() => undefined)
        this.sendDaemon(t.machineId, { t: 'release', reqId, threadId: t.id })
        await p
      }
      const cwd = req.cwd ?? t.native.cwd ?? '.'
      // Relative URLs: the daemon resolves them against the hub URL it is connected to (works behind any proxy).
      const files = (await this.store.rawFiles(t.id)).map(({ file }) => ({
        file, fromSeqRawUrl: `/api/threads/${encodeURIComponent(t.id)}/raw?file=${encodeURIComponent(file)}&from=0`,
      }))
      const reqId = newId('req')
      const mat: HubToDaemon = { t: 'materialize', reqId, threadId: t.id, harness: t.harness, native: t.native, files, cwd }
      const from = { threadId: t.id, harness: t.harness, machineId: t.machineId, atSeq: t.lastSeq }
      await this.store.setLock(t.id, toMachine)
      const moved = await this.takeQueued(t.machineId, t.id, toMachine)
      if (this.isOnline(toMachine)) {
        const p = this.waitFor<NativeRef>(reqId, ackMs)
        this.sendDaemon(toMachine, mat)
        const native = await p
        await this.store.updateThread(t.id, { machineId: toMachine, native: { ...t.native, ...native }, migratedFrom: [...(t.migratedFrom ?? []), from] })
        await this.setState(t.id, 'idle', `migrated to ${toMachine}`)
        const nt = (await this.store.getThread(t.id))!
        for (const q of moved) await this.postMessage(nt, q.input, q.model) // replay messages queued for the old machine
      } else {
        await this.store.enqueue(toMachine, mat)
        for (const q of moved) await this.store.enqueue(toMachine, { ...q, native: { ...t.native, cwd }, cwd })
        await this.store.updateThread(t.id, { machineId: toMachine, native: { ...t.native, cwd }, migratedFrom: [...(t.migratedFrom ?? []), from] })
        await this.setState(t.id, 'queued', `materialize pending on ${toMachine}`)
      }
      return { newThreadId: t.id }
    }
    if (t.harness === 'server' && req.toHarness === 'server') {
      if (req.toModel) await this.swapModel(t, req.toModel)
      return { newThreadId: t.id }
    }
    // cross-harness or -> server: new thread seeded from normalized history
    const events = await this.store.listEvents(t.id, 0, 1_000_000)
    const seed = await (this.opts.seeder ?? defaultSeeder).seed({ events, from: t, toHarness: req.toHarness })
    const nt = await this.store.createThread({
      title: t.title, harness: req.toHarness, machineId: toMachine, state: 'idle', origin: 'hub',
      ...(req.toModel ? { model: req.toModel } : {}), ...(t.parentId ? { parentId: t.parentId } : {}), ...(t.reportsTo ? { reportsTo: t.reportsTo } : {}),
      migratedFrom: [...(t.migratedFrom ?? []), { threadId: t.id, harness: t.harness, machineId: t.machineId, atSeq: t.lastSeq }],
    })
    if (typeof req.cwd === 'string' && req.cwd) this.pendingCwd.set(nt.id, req.cwd)
    this.seeds.set(nt.id, seed)
    await this.store.setLock(nt.id, toMachine)
    await this.append(nt.id, [{ body: { kind: 'message', role: 'system', content: [{ type: 'text', text: seed }] } }])
    await this.append(t.id, [{ body: { kind: 'migrated', to: { threadId: nt.id, harness: req.toHarness, machineId: toMachine } } }, { body: { kind: 'state', state: 'archived', detail: `migrated to ${nt.id}` } }])
    return { newThreadId: nt.id }
  }
  /** Removes this thread's queued run_turns from a machine queue (keeps the rest) so they are not run by a machine that lost the lock. */
  private async takeQueued(machineId: MachineId, threadId: ThreadId, toMachine: MachineId): Promise<Extract<HubToDaemon, { t: 'run_turn' }>[]> {
    if (machineId === toMachine) return []
    const all = await this.store.drainQueue(machineId)
    const mine: Extract<HubToDaemon, { t: 'run_turn' }>[] = []
    for (const q of all) {
      if (q.t === 'run_turn' && q.threadId === threadId) mine.push(q)
      else await this.store.enqueue(machineId, q)
    }
    return mine
  }

  // ---------- http ----------
  private body(req: http.IncomingMessage) { return readJson(req, this.opts.maxBodyBytes ?? 16 * 1024 * 1024) }
  private json(res: http.ServerResponse, status: number, v: unknown) { sendJson(res, status, v) }
  private async thread(id: string): Promise<Thread> {
    const t = await this.store.getThread(id)
    if (!t) throw new HttpError(404, `no thread ${id}`)
    return t
  }

  /** Every /api route except the gate's auth/pairing routes, plus /mcp. `who` is already authenticated. */
  async handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, who: Principal) {
    if (this.closed) throw new HttpError(423, 'locked')
    const p = url.pathname
    const method = req.method ?? 'GET'
    const rawMatch = /^\/api\/threads\/([^/]+)\/raw$/.exec(p)
    // machine keys: raw reads of threads they write (materialize) and /mcp (native agents use other machines' tools)
    if (who.kind === 'machine' && !(rawMatch && method === 'GET') && p !== '/mcp') throw new HttpError(403, 'machine keys may only read raw transcripts and use /mcp')
    if (p === '/mcp') return handleMcp(this, req, res)
    return this.route(method, p, url, req, res, who)
  }

  private async route(method: string, p: string, url: URL, req: http.IncomingMessage, res: http.ServerResponse, who: Principal) {
    let seg: string[]
    try { seg = p.split('/').slice(2).map(decodeURIComponent) } catch { throw new HttpError(400, 'bad path') } // after /api
    const [a, id, sub, sub2, sub3] = seg
    if (a === 'threads') {
      if (!id) {
        if (method === 'GET') {
          const f: { state?: any; machine?: string; q?: string; archived?: boolean; limit?: number } = {}
          for (const k of ['state', 'machine', 'q'] as const) { const v = url.searchParams.get(k); if (v) f[k] = v }
          const ar = url.searchParams.get('archived')
          if (ar !== null && ar !== '') {
            if (ar === '1' || ar === 'true') f.archived = true
            else if (ar === '0' || ar === 'false') f.archived = false
            else throw new HttpError(400, 'archived must be 0 or 1')
          }
          const lim = url.searchParams.get('limit')
          if (lim !== null && lim !== '') {
            const n = Number(lim)
            if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'limit must be a positive integer')
            f.limit = Math.min(n, 10_000)
          }
          return this.json(res, 200, await this.store.listThreads(f))
        }
        if (method === 'POST') {
          const b = await this.body(req)
          if (b.harness !== undefined && !isHarnessKind(b.harness)) throw new HttpError(400, `unknown harness ${String(b.harness)} (one of ${HARNESS_KINDS.join(', ')})`)
          const t = await this.createThread(b)
          return this.json(res, 200, t)
        }
      } else {
        const t = await this.thread(id)
        if (!sub && method === 'GET') return this.json(res, 200, t)
        if (sub === 'events' && method === 'GET') {
          const after = Number(url.searchParams.get('after') ?? 0), limit = Number(url.searchParams.get('limit') ?? 1000)
          return this.json(res, 200, await this.store.listEvents(t.id, Number.isFinite(after) ? after : 0, Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100_000) : 1000))
        }
        if (sub === 'raw' && method === 'GET') {
          if (who.kind === 'machine') {
            const holder = (await this.store.getLock(t.id)) ?? t.machineId
            if (holder !== who.machineId) throw new HttpError(403, 'only the machine that writes this thread may read its raw transcript')
          }
          const file = url.searchParams.get('file')
          if (file === null) return this.json(res, 200, (await this.store.rawFiles(t.id)).map(f => f.file))
          return this.streamRaw(t.id, file, Number(url.searchParams.get('from') ?? 0), res)
        }
        if (sub === 'messages' && method === 'POST') {
          const b = await this.body(req)
          const content: ContentBlock[] = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : b.content
          if (!Array.isArray(content)) throw new HttpError(400, 'content required')
          const r = await this.postMessage(t, content, b.model)
          return this.json(res, 200, r)
        }
        if (sub === 'interrupt' && method === 'POST') {
          if (t.harness === 'server') this.serverRuns.get(t.id)?.abort()
          else this.sendDaemon(t.machineId, { t: 'interrupt', reqId: newId('req'), threadId: t.id })
          return this.json(res, 200, { ok: true })
        }
        if (sub === 'model' && method === 'POST') {
          const b = await this.body(req)
          if (!b.model) throw new HttpError(400, 'model required')
          return this.json(res, 200, await this.swapModel(t, b.model))
        }
        if (sub === 'migrate' && method === 'POST') {
          const b = (await this.body(req)) as MigrateRequest
          if (!b.toHarness || (!b.toMachineId && b.toHarness !== 'server')) throw new HttpError(400, 'toMachineId and toHarness required')
          return this.json(res, 200, await this.migrate(t, b))
        }
        if (sub === 'permissions' && sub2 && method === 'POST') {
          const b = await this.body(req)
          const r = { allow: !!b.allow, ...(b.note ? { note: String(b.note) } : {}) }
          await this.append(t.id, [{ body: { kind: 'permission_response', requestId: sub2, ...r } }, { body: { kind: 'state', state: 'running' } }])
          const w = this.permWaiters.get(`${t.id}/${sub2}`)
          if (w) { this.permWaiters.delete(`${t.id}/${sub2}`); w(r) }
          else this.sendDaemon(t.machineId, { t: 'permission_response', threadId: t.id, requestId: sub2, ...r })
          return this.json(res, 200, { ok: true })
        }
        if (sub === 'decisions') {
          if (!sub2 && method === 'GET') return this.json(res, 200, await this.store.listDecisions(t.id))
          if (sub2 && sub3 === 'answer' && method === 'POST') {
            const b = await this.body(req)
            const d = (await this.store.listDecisions(t.id)).find(x => x.number === Number(sub2))
            if (!d) throw new HttpError(404, `no D${sub2}`)
            const nd: Decision = { ...d, status: 'decided', answer: String(b.answer ?? ''), decidedAt: new Date().toISOString() }
            await this.append(t.id, [{ body: { kind: 'decision', decision: nd } }])
            if (t.harness !== 'server' || !this.serverRuns.has(t.id)) {
              await this.postMessage((await this.store.getThread(t.id))!, [{ type: 'text', text: `D${nd.number}: ${nd.answer}` }]).catch(() => undefined)
            }
            return this.json(res, 200, nd)
          }
        }
        if (sub === 'qa') {
          if (method === 'GET') return this.json(res, 200, await this.store.listQA(t.id))
          if (method === 'POST') {
            const b = await this.body(req)
            const existing = await this.store.listQA(t.id)
            const top = existing.map(q => Number(q.number.split('.')[0])).reduce((m, n) => Math.max(m, n), 0)
            const q: QAItem = { threadId: t.id, number: String(b.number ?? top + 1), question: String(b.question ?? ''), at: new Date().toISOString() }
            await this.append(t.id, [{ body: { kind: 'qa', qa: q } }])
            return this.json(res, 200, q)
          }
        }
      }
    }
    if (a === 'machines' && !id && method === 'GET') {
      const ms = await this.store.listMachines()
      return this.json(res, 200, ms.map(m => ({ ...m, online: this.machineOnline(m.id) })))
    }
    if (a === 'tools' && !id && method === 'GET') return this.json(res, 200, await this.listTools())
    if (a === 'tools' && id === 'call' && method === 'POST') {
      const b = await this.body(req)
      try { return this.json(res, 200, { output: await this.callTool(String(b.tool), b.input, b.threadId) }) }
      catch (e: any) { throw e instanceof HttpError ? e : new HttpError(502, String(e?.message ?? e)) }
    }
    if (a === 'providers') {
      if (method === 'GET' && !id) return this.json(res, 200, [...this.providers.values()])
      if (method === 'PUT' && id) { const b = await this.body(req); this.providers.set(id, { ...b, id }); return this.json(res, 200, { ...b, id }) }
    }
    throw new HttpError(404, `no route ${method} ${p}`)
  }

  /** Streams stored raw bytes [from, end) with backpressure; Content-Length and X-Raw-End are the end at request time. */
  private async streamRaw(threadId: ThreadId, file: string, fromParam: number, res: http.ServerResponse) {
    if (!Number.isSafeInteger(fromParam) || fromParam < 0) throw new HttpError(400, 'from must be a byte offset >= 0')
    const end = await this.store.rawEnd(threadId, file)
    const from = Math.min(fromParam, end)
    const total = end - from
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(total), 'x-raw-end': String(end) })
    let sent = 0
    try {
      for await (const chunk of this.store.readRawIter(threadId, file, from)) {
        if (res.destroyed || sent >= total) break
        const part = chunk.length > total - sent ? chunk.subarray(0, total - sent) : chunk
        if (!part.length) continue
        sent += part.length
        if (!res.write(part)) await new Promise<void>(r => { const done = () => { res.off('drain', done); res.off('close', done); r() }; res.on('drain', done); res.on('close', done) })
      }
    } catch (e) {
      this.log(`[hub] raw read ${threadId}/${file} failed: ${(e as Error)?.message ?? e}`)
      res.destroy(); return
    }
    if (sent < total) { res.destroy(); return } // short read: abort so the client sees an incomplete body, not a silent truncation
    res.end()
  }
}

export { randomUUID }
