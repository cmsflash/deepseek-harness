import WebSocket from 'ws'
import { hostname, platform } from 'node:os'
import type { DaemonToHub, HubToDaemon, HarnessDriver, HarnessKind, MachineId, NativeRef, ThreadId, EventBody, MachineInfo } from '@hub/protocol'
import { ToolHost, type ToolsConfig, type McpConnector } from './toolhost.js'
import { Mirror, harnessConverter, rawFileName, type Converter } from './mirror.js'

export const DAEMON_VERSION = '0.1.0'

export interface DaemonOptions {
  hubUrl: string // ws(s)://host[:port][/daemon]; "/daemon" is appended when no path is given
  token: string
  machineName?: string
  machineId?: MachineId // default m_<slug(machineName)>
  drivers: HarnessDriver[]
  toolsConfig?: ToolsConfig
  mcpConnector?: McpConnector // test injection
  converter?: Converter
  mirror?: {
    intervalMs?: number; discoverEveryMs?: number; checkpointPath?: string; maxChunkBytes?: number; disabled?: boolean
    maxInFlightBytes?: number // unconfirmed raw bytes per file before tailing waits for raw_ack (default 4 MiB)
    useWatch?: boolean; maxWatched?: number // fs.watch the most recently active transcripts (default on, 64 files)
    resetQuietMs?: number // pause after a transcript is rewritten while chunks are unconfirmed (default 5 s)
    cacheDir?: string; maxOpenCompressed?: number // decompressed copies of `.jsonl.zst` transcripts (default: private temp dir, 2 at a time)
    maxBacklogBytes?: number // bytes queued on the hub socket before the mirror waits (default 16 MiB; Infinity: no cap)
  }
  backoff?: { initialMs?: number; maxMs?: number; lockedMs?: number } // lockedMs: retry delay while the hub is locked (423/503, default 15s)
  fetch?: typeof fetch
  log?: (msg: string) => void
  maxQueued?: number // outbound frames buffered while disconnected
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'machine'

export class Daemon {
  readonly machineId: MachineId
  readonly machineName: string
  readonly tools: ToolHost
  readonly mirror: Mirror
  private ws?: WebSocket
  private stopped = false
  private attempt = 0
  private reconnectTimer?: NodeJS.Timeout
  private outbox: string[] = []
  private ready = false
  private running = new Map<ThreadId, AbortController>()
  private creating = new Map<string, number>() // harness -> running turns that are creating a native session
  private pendingPerm = new Map<string, (r: { allow: boolean; note?: string }) => void>()
  private resume: Record<ThreadId, number> = {}
  private released = new Set<ThreadId>() // threads whose writer lock moved away; never rebind until hub binds again
  private started = false
  private _locked = false
  onWelcome?: (m: Extract<HubToDaemon, { t: 'welcome' }>) => void

  constructor(private o: DaemonOptions) {
    this.machineName = o.machineName ?? hostname()
    this.machineId = o.machineId ?? `m_${slug(this.machineName)}`
    this.tools = new ToolHost(o.toolsConfig ?? {}, o.mcpConnector)
    this.mirror = new Mirror({
      drivers: o.drivers,
      // raw/events are acknowledged and resent by the mirror itself: never park them in the outbox, where they
      // would be flushed after the next welcome, behind (and duplicating) the mirror's own resend.
      send: (m) => (m.t === 'raw' || m.t === 'events' ? this.sendNow(m) : (this.send(m), true)),
      converter: o.converter ?? harnessConverter,
      intervalMs: o.mirror?.intervalMs,
      discoverEveryMs: o.mirror?.discoverEveryMs,
      deferNew: (harness) => (this.creating.get(harness) ?? 0) > 0,
      checkpointPath: o.mirror?.checkpointPath,
      maxChunkBytes: o.mirror?.maxChunkBytes,
      maxInFlightBytes: o.mirror?.maxInFlightBytes,
      useWatch: o.mirror?.useWatch,
      maxWatched: o.mirror?.maxWatched,
      resetQuietMs: o.mirror?.resetQuietMs,
      cacheDir: o.mirror?.cacheDir,
      maxOpenCompressed: o.mirror?.maxOpenCompressed,
      // what the socket has not handed to the network yet: a slow uplink must not pile transcripts up in memory
      backlog: () => (this.ws && this.ws.readyState === WebSocket.OPEN ? this.ws.bufferedAmount : 0),
      maxBacklogBytes: o.mirror?.maxBacklogBytes,
      suppressEvents: (id) => this.running.has(id),
      online: () => this.ready && this.ws?.readyState === WebSocket.OPEN,
      log: (m) => this.log(m),
    })
  }

  private log(m: string) { this.o.log?.(`[daemon ${this.machineId}] ${m}`) }

  get connected() { return this.ready }
  /** True while the hub refuses the upgrade as locked (423, or 503 from round 4 hubs) until the owner signs in.
   *  The mirror stays offline meanwhile, so no offsets move. */
  get locked() { return this._locked }

  async start(): Promise<void> {
    if (!this.started) {
      this.started = true
      await this.tools.start()
      for (const [n, e] of Object.entries(this.tools.errors)) this.log(`mcp ${n} failed: ${e}`)
    }
    this.stopped = false
    this.connect()
    if (!this.o.mirror?.disabled) this.mirror.start()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    for (const ac of this.running.values()) ac.abort()
    this.ws?.close()
    await this.mirror.stop() // flushes checkpoints
    await this.tools.stop()
  }

  /** Remember a thread's last known seq; sent in hello.resume on every (re)connect. */
  setResume(threadId: ThreadId, seq: number) { this.resume[threadId] = seq }

  private wsUrl() {
    const u = new URL(this.o.hubUrl)
    if (u.pathname === '/' || u.pathname === '') u.pathname = '/daemon'
    return u.toString()
  }
  private httpBase() {
    const u = new URL(this.o.hubUrl)
    u.protocol = u.protocol === 'wss:' ? 'https:' : u.protocol === 'ws:' ? 'http:' : u.protocol
    u.pathname = '/'
    return u
  }

  private connect() {
    if (this.stopped) return
    const ws = new WebSocket(this.wsUrl(), { headers: { Authorization: `Bearer ${this.o.token}` } })
    this.ws = ws
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 423 || res.statusCode === 503) { // 503: round 4 hubs refuse /daemon while the vault is locked
        if (!this._locked) this.log(`hub is locked (${res.statusCode}); waiting for the owner to sign in`)
        this._locked = true
      } else this.log(`hub refused connection: HTTP ${res.statusCode}`)
      res.resume()
      ws.terminate()
    })
    ws.on('open', () => {
      this.attempt = 0
      this._locked = false
      this.log('connected')
      ws.send(JSON.stringify(this.hello()))
    })
    ws.on('message', (data) => {
      let msg: HubToDaemon
      try { msg = JSON.parse(data.toString()) } catch { return }
      this.handle(msg).catch((e) => this.log(`handler error: ${(e as Error).message}`))
    })
    ws.on('close', () => {
      const wasReady = this.ready
      this.ready = false
      if (this.ws === ws) this.ws = undefined
      if (wasReady) this.mirror.onDisconnect() // unconfirmed raw is re-read and resent after the next welcome
      this.scheduleReconnect()
    })
    ws.on('error', (e) => { this.log(`ws error: ${e.message}`) })
  }

  private scheduleReconnect() {
    if (this.stopped) return
    const init = this.o.backoff?.initialMs ?? 500
    const max = this.o.backoff?.maxMs ?? 30_000
    const delay = this._locked
      ? (this.o.backoff?.lockedMs ?? 15_000) * (0.75 + Math.random() * 0.5)
      : Math.min(max, init * 2 ** this.attempt++) * (0.75 + Math.random() * 0.5)
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
  }

  private hello(): DaemonToHub {
    const os = platform()
    const machine: Omit<MachineInfo, 'online' | 'lastSeen'> = {
      id: this.machineId,
      name: this.machineName,
      os: os === 'darwin' || os === 'linux' || os === 'win32' ? os : 'other',
      harnesses: [...new Set(this.o.drivers.map((d) => d.kind))].filter((k) => k !== 'server') as HarnessKind[],
      tools: this.tools.list(),
      daemonVersion: DAEMON_VERSION,
    }
    return { t: 'hello', machine, resume: { ...this.resume } }
  }

  /** Send now if connected+welcomed, else buffer (bounded). hello is sent directly on open. */
  send(msg: DaemonToHub) {
    if (this.sendNow(msg)) return
    this.outbox.push(JSON.stringify(msg))
    const max = this.o.maxQueued ?? 10_000
    if (this.outbox.length > max) this.outbox.splice(0, this.outbox.length - max)
  }
  /** Write to the socket if connected+welcomed; false (nothing buffered) otherwise. */
  sendNow(msg: DaemonToHub): boolean {
    if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(msg))
    return true
  }

  private flush() {
    const ws = this.ws
    if (!ws) return
    const q = this.outbox
    this.outbox = []
    for (const s of q) ws.send(s)
  }

  /** The driver for a harness: by `kind` ('dsh' -> the driver whose kind is 'dsh'). Sessions that round-3
   *  driver-dsh recorded as harness 'acp' with `agent: 'dsh'` go to a 'dsh' driver when one is loaded. */
  driverFor(harness: HarnessKind, native?: NativeRef): HarnessDriver | undefined {
    const byKind = (k: HarnessKind) => this.o.drivers.find((d) => d.kind === k)
    if (harness === 'acp' && native?.agent === 'dsh') { const d = byKind('dsh'); if (d) return d }
    return byKind(harness)
  }

  async handle(msg: HubToDaemon): Promise<void> {
    switch (msg.t) {
      case 'welcome':
        this.ready = true
        this.flush()
        this.mirror.onWelcome(msg.rawEnds)
        this.onWelcome?.(msg)
        return
      case 'raw_ack':
        this.mirror.onRawAck(msg)
        return
      case 'raw_nack':
        this.mirror.onRawNack(msg)
        return
      case 'ping':
        this.send({ t: 'pong' })
        return
      case 'thread_bind':
        this.released.delete(msg.threadId)
        this.mirror.bind(msg.threadId, msg.native)
        return
      case 'run_turn':
        return this.runTurn(msg)
      case 'interrupt': {
        const ac = this.running.get(msg.threadId)
        if (ac) ac.abort()
        this.send({ t: 'ack', reqId: msg.reqId, ok: !!ac, error: ac ? undefined : 'no running turn' })
        return
      }
      case 'permission_response': {
        const k = `${msg.threadId}:${msg.requestId}`
        const r = this.pendingPerm.get(k)
        if (r) { this.pendingPerm.delete(k); r({ allow: msg.allow, note: msg.note }) }
        return
      }
      case 'tool_call': {
        try {
          const output = await this.tools.call(msg.tool, msg.input)
          this.send({ t: 'tool_result', callId: msg.callId, ok: true, output })
        } catch (e) {
          this.send({ t: 'tool_result', callId: msg.callId, ok: false, error: (e as Error).message })
        }
        return
      }
      case 'materialize':
        return this.materialize(msg)
      case 'release': {
        this.released.add(msg.threadId)
        this.running.get(msg.threadId)?.abort()
        this.mirror.unbind(msg.threadId)
        this.send({ t: 'ack', reqId: msg.reqId, ok: true })
        return
      }
    }
  }

  private async runTurn(msg: Extract<HubToDaemon, { t: 'run_turn' }>) {
    const d = this.driverFor(msg.harness, msg.native)
    if (!d) { this.send({ t: 'ack', reqId: msg.reqId, ok: false, error: `no driver for ${msg.harness}` }); return }
    if (this.running.has(msg.threadId)) { this.send({ t: 'ack', reqId: msg.reqId, ok: false, error: 'turn already running' }); return }
    this.released.delete(msg.threadId)
    const ac = new AbortController()
    this.running.set(msg.threadId, ac)
    const threadId = msg.threadId
    let n = 0 // idempotency key "<reqId>#<n>": the n-th event this turn emitted
    const emit = (body: EventBody, nativeOffset?: number) =>
      this.send({ t: 'events', threadId, events: [{ at: new Date().toISOString(), body, nativeOffset, key: `${msg.reqId}#${n++}` }] })
    const sink = {
      emit,
      requestPermission: (requestId: string, tool: string, input: unknown) =>
        new Promise<{ allow: boolean; note?: string }>((resolve) => {
          const k = `${threadId}:${requestId}`
          if (ac.signal.aborted) { resolve({ allow: false, note: 'interrupted' }); return }
          this.pendingPerm.set(k, resolve)
          ac.signal.addEventListener('abort', () => {
            if (this.pendingPerm.delete(k)) resolve({ allow: false, note: 'interrupted' })
          }, { once: true })
          emit({ kind: 'permission_request', requestId, tool, input })
        }),
    }
    this.send({ t: 'ack', reqId: msg.reqId, ok: true, data: { accepted: true } })
    // A turn without a session creates one. Until its `:done` ack (which carries the session) is on the wire, the
    // mirror must not announce that session as a discovery of its own (Mirror `deferNew`).
    const creates = msg.createNative === true || !msg.native
    if (creates) this.creating.set(msg.harness, (this.creating.get(msg.harness) ?? 0) + 1)
    try {
      const { native } = await d.runTurn({ native: msg.native, input: msg.input, model: msg.model, cwd: msg.cwd, createNative: msg.createNative, sink, signal: ac.signal })
      this.bindAfterTurn(threadId, native)
      this.send({ t: 'ack', reqId: `${msg.reqId}:done`, ok: true, data: { native, threadId } })
    } catch (e) {
      const err = (e as Error).message
      emit({ kind: 'turn_end', turnId: msg.reqId, status: ac.signal.aborted ? 'interrupted' : 'error', error: err })
      this.send({ t: 'ack', reqId: `${msg.reqId}:done`, ok: false, error: err })
    } finally {
      this.running.delete(threadId)
      if (creates) { const n = (this.creating.get(msg.harness) ?? 1) - 1; if (n > 0) this.creating.set(msg.harness, n); else this.creating.delete(msg.harness) }
    }
  }

  /** After a hub-driven turn the driver already emitted events; skip them in the mirror but keep raw. */
  private bindAfterTurn(threadId: ThreadId, native: NativeRef) {
    if (this.released.has(threadId)) return // released mid-turn: another machine owns it now
    this.mirror.turnEnded(threadId, native)
  }

  private async materialize(msg: Extract<HubToDaemon, { t: 'materialize' }>) {
    const d = this.driverFor(msg.harness, msg.native)
    if (!d) { this.send({ t: 'ack', reqId: msg.reqId, ok: false, error: `no driver for ${msg.harness}` }); return }
    this.released.delete(msg.threadId)
    try {
      const f = this.o.fetch ?? fetch
      const files: { file: string; data: string }[] = []
      const hubBytes = new Map<string, number>()
      for (const { file, fromSeqRawUrl } of msg.files) {
        const url = new URL(fromSeqRawUrl, this.httpBase())
        const res = await f(url, { headers: { Authorization: `Bearer ${this.o.token}` } })
        if (!res.ok) throw new Error(`fetch ${file}: HTTP ${res.status}`)
        const buf = Buffer.from(await res.arrayBuffer())
        hubBytes.set(file, buf.length)
        files.push({ file, data: buf.toString('utf8') })
      }
      const native = await d.materialize({ native: msg.native, files, cwd: msg.cwd })
      // The hub already has these bytes: mirror only what is appended after them. If the driver changed the
      // file's length (e.g. rewrote cwd), local offsets are mapped onto the hub's copy from here on.
      this.mirror.materialized(msg.threadId, native, hubBytes.get(rawFileName(native)))
      this.send({ t: 'materialized', reqId: msg.reqId, native })
      this.send({ t: 'ack', reqId: msg.reqId, ok: true, data: { native } })
    } catch (e) {
      this.send({ t: 'ack', reqId: msg.reqId, ok: false, error: (e as Error).message })
    }
  }
}
