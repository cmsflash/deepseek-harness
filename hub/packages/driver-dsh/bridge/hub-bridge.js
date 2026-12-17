// Agent Hub bridge for DeepSeek Harness (DSH).
//
// A Cordis plugin that the driver-dsh child loads in place of `@deepseek-ai/dsh-sdk-jsonrpc-server`.
// It speaks the same newline-delimited JSON-RPC 2.0 over stdio (`initialize`, `session/prompt`, `shutdown`;
// `session.event`, `session.status`, `subagent.started` notifications), so the DSH TypeScript SDK client
// (`HarnessClient`) drives it unchanged, and adds what the stock server lacks:
//
//   session/prompt   also takes {provider, model, maxTokens, cwd}; a session that is not live but is persisted
//                    is resumed with ctx.agents.resume (the stock server calls create and hits an id collision);
//                    a live session asked for another route is disposed and resumed on the new route.
//   session/cancel   agent.cancel({kind: 'user'})
//   session/close    dispose the live agent (the persisted log stays)
//   session/list     ctx.sessionPersistence.list() headers + live ids
//   approval/respond answer an approval.requested notification
//   approval.requested / approval.withdrawn notifications: this plugin is the `approval/request` answerer for
//                    the sessions it owns (and their subagents), and a `tools/pre-execute` gate that turns calls
//                    to `askTools` into `ask` decisions, so ctx.approval (dsh-user-approval) logs the
//                    approval/asked + approval/decided pair and the tool runs only after the hub user allows it.
//
// Plain ESM JavaScript: no build step and no import from DSH at load time. `createUserMessage` is loaded lazily
// from `config.llmModule` (a file URL the driver resolves inside the fork). Stdout carries only JSON-RPC frames.

import { randomUUID } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export const name = 'agent-hub-dsh-bridge'
// Only the agent factory is required; persistence, approval and llm are read with ctx.get() when used.
export const inject = ['agents']

export const SERVER_NAME = 'agent-hub-dsh-bridge'
export const SERVER_VERSION = '1'
export const CAPABILITIES = ['resume', 'list', 'cancel', 'close', 'approval', 'route']
const DEFAULT_ASK_TOOLS = ['bash', 'write', 'edit']
const MAX_REMEMBERED_ARGS = 256

/** Minimal newline-delimited JSON-RPC 2.0 peer (same framing and error codes as dsh-sdk-protocol). */
export class LineRpc {
  constructor(input, output) {
    this.input = input
    this.output = output
    this.buffer = ''
    this.decoder = new StringDecoder('utf8')
    this.started = false
    this.requestHandler = undefined
    this.onData = (chunk) => {
      this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
      this.drain()
    }
    this.onEnd = () => {
      this.buffer += this.decoder.end()
      this.drain()
    }
  }

  start() {
    if (this.started) return
    this.started = true
    this.input.on('data', this.onData)
    this.input.on('end', this.onEnd)
  }

  close() {
    this.input.off('data', this.onData)
    this.input.off('end', this.onEnd)
  }

  onRequest(handler) { this.requestHandler = handler }

  notify(method, params) {
    this.write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params })
  }

  flush() {
    return new Promise((resolve, reject) => { this.output.write('', (err) => (err ? reject(err) : resolve())) })
  }

  drain() {
    for (;;) {
      const nl = this.buffer.indexOf('\n')
      if (nl < 0) return
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line) void this.handleLine(line)
    }
  }

  async handleLine(line) {
    let frame
    try { frame = JSON.parse(line) } catch { return } // malformed peer lines are ignored, as in dsh-sdk-protocol
    if (!frame || typeof frame !== 'object') return
    const { id, method } = frame
    const params = frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params) ? frame.params : {}
    if ((typeof id === 'string' || typeof id === 'number') && typeof method === 'string') {
      if (!this.requestHandler) { this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }); return }
      try {
        const result = await this.requestHandler(method, params)
        this.write({ jsonrpc: '2.0', id, result: result ?? {} })
      } catch (err) {
        this.write({ jsonrpc: '2.0', id, error: { code: err && err.code === -32601 ? -32601 : -32603, message: err instanceof Error ? err.message : String(err) } })
      }
    }
    // Responses and client notifications are not used by this protocol.
  }

  write(message) { this.output.write(`${JSON.stringify(message)}\n`) }
}

const methodNotFound = (method) => Object.assign(new Error(`unknown agent-hub DSH bridge method: ${method}`), { code: -32601 })

function requireString(v, what) {
  if (typeof v !== 'string' || v === '') throw new TypeError(`${what} must be a non-empty string`)
  return v
}

function positiveInt(v, what) {
  if (v === undefined || v === null) return undefined
  if (!Number.isSafeInteger(v) || v <= 0) throw new TypeError(`${what} must be a positive safe integer`)
  return v
}

/** Normalize the askTools option: 'all' | string[] | undefined (default DEFAULT_ASK_TOOLS). */
export function normalizeAskTools(v) {
  if (v === 'all' || v === '*') return 'all'
  if (Array.isArray(v)) return new Set(v.map(String))
  return new Set(DEFAULT_ASK_TOOLS)
}

function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const k of Object.keys(v)) deepFreeze(v[k])
  }
  return v
}

/** Protocol state and handlers. Exported for unit tests (driven with a fake Cordis context). */
export class HubBridge {
  constructor(ctx, rpc, config = {}) {
    this.ctx = ctx
    this.rpc = rpc
    this.config = config
    this.cwd = process.cwd()
    this.provider = 'deepseek-official'
    this.model = 'deepseek-v4-flash'
    this.maxTokens = undefined
    this.askTools = normalizeAskTools(config.askTools)
    this.sessions = new Map() // sessionId -> { handle, route }
    this.chains = new Map() // sessionId -> tail promise (per-session serialization)
    this.parents = new Map() // child session id -> parent session id (from session/created)
    this.pending = new Map() // approval requestId -> { settle, sessionId }
    this.callArgs = new Map() // tool callId -> parsed arguments, for approval.requested.input
    this.statusChains = new Map() // sessionId -> tail of in-order session.status sends
    this.disposers = []
    this.shuttingDown = false
    this.shutdownTask = undefined
    this.messageFactory = undefined

    this.disposers.push(ctx.on('session/event', (session, event) => {
      this.rpc.notify('session.event', { sessionId: String(session.id), event })
    }))
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => this.status(agent, status)))
    this.disposers.push(ctx.on('session/created', (session) => {
      const parent = session.header && session.header.parentSession
      if (parent === undefined) return
      this.parents.set(String(session.id), String(parent))
      this.rpc.notify('subagent.started', { parentSessionId: String(parent), childSessionId: String(session.id) })
    }))
    this.disposers.push(ctx.on('tools/pre-execute', (exec, next) => this.gate(exec, next)))
    this.disposers.push(ctx.on('approval/request', (req, next) => this.answer(req, next)))
  }

  /**
   * Forward agent/status. For a session this bridge owns, `idle` is sent only after ctx.sessions.flush (bounded by
   * flushTimeoutMs, default 5 s), so when the driver sees idle the log is on disk. Notifications for one session
   * stay in order through a per-session chain.
   */
  status(agent, status) {
    const sessionId = String(agent.session.id)
    const send = () => this.rpc.notify('session.status', { sessionId, status })
    const prev = this.statusChains.get(sessionId)
    if (!prev && !(status === 'idle' && this.sessions.has(sessionId))) { send(); return }
    const flush = status === 'idle' && this.sessions.has(sessionId) ? () => this.flush(agent.session) : () => {}
    const next = (prev ?? Promise.resolve()).then(flush).then(send, send)
    this.statusChains.set(sessionId, next)
    void next.then(() => { if (this.statusChains.get(sessionId) === next) this.statusChains.delete(sessionId) })
  }

  async flush(session) {
    const store = this.ctx.get('sessions')
    if (!store || typeof store.flush !== 'function') return
    let timer
    try {
      await Promise.race([
        Promise.resolve().then(() => store.flush(session)),
        new Promise((resolve) => { timer = setTimeout(resolve, this.config.flushTimeoutMs ?? 5000) }),
      ])
    } catch { /* a failed flush is DSH's to log; idle is still reported */ } finally { clearTimeout(timer) }
  }

  /** Root session id of a (possibly subagent) session, following session/created lineage. */
  rootOf(sessionId) {
    let cur = sessionId
    const seen = new Set()
    while (this.parents.has(cur) && !seen.has(cur)) { seen.add(cur); cur = this.parents.get(cur) }
    return cur
  }

  owns(sessionId) { return this.sessions.has(this.rootOf(sessionId)) }

  shouldAsk(toolName) {
    return this.askTools === 'all' || this.askTools.has(toolName)
  }

  /** tools/pre-execute waterfall: keep downstream decisions, upgrade an `allow` for a gated tool to `ask`. */
  async gate(exec, next) {
    const decision = await next()
    if (!decision || decision.kind !== 'allow') return decision
    if (!exec || !exec.agent || !this.shouldAsk(exec.name)) return decision
    if (this.ctx.get('approval') === undefined) return decision // no approval service: `ask` would always deny
    if (!this.owns(String(exec.agent.session.id))) return decision
    if (exec.callId !== undefined) {
      this.callArgs.set(String(exec.callId), exec.arguments)
      if (this.callArgs.size > MAX_REMEMBERED_ARGS) this.callArgs.delete(this.callArgs.keys().next().value)
    }
    return { kind: 'ask', reason: `Agent Hub: ${exec.name} needs approval` }
  }

  /** approval/request waterfall answerer for owned sessions: ask the hub over JSON-RPC and wait. */
  answer(req, next) {
    const sessionId = String(req.agent.session.id)
    if (!this.owns(sessionId) || this.shuttingDown) return next()
    if (req.signal && req.signal.aborted) return Promise.resolve('cancelled')
    const requestId = `apr_${randomUUID().replaceAll('-', '')}`
    const callId = req.callId === undefined ? undefined : String(req.callId)
    return new Promise((resolve) => {
      const onAbort = () => {
        if (settle('cancelled')) this.rpc.notify('approval.withdrawn', { requestId, sessionId })
      }
      const settle = (outcome) => {
        if (!this.pending.delete(requestId)) return false
        if (req.signal) req.signal.removeEventListener('abort', onAbort)
        if (callId !== undefined) this.callArgs.delete(callId)
        resolve(outcome)
        return true
      }
      if (req.signal) req.signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, { settle, sessionId })
      const input = callId !== undefined && this.callArgs.has(callId) ? this.callArgs.get(callId) : undefined
      this.rpc.notify('approval.requested', {
        requestId, sessionId, rootSessionId: this.rootOf(sessionId), toolName: req.toolName,
        ...(callId !== undefined ? { callId } : {}),
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
        ...(input !== undefined ? { input } : {}),
      })
    })
  }

  async handle(method, params) {
    switch (method) {
      case 'initialize': return this.initialize(params)
      case 'session/prompt': return this.prompt(params)
      case 'session/cancel': return this.cancel(params)
      case 'session/close': return this.close(params)
      case 'session/list': return this.list()
      case 'approval/respond': return this.respond(params)
      case 'shutdown': return this.shutdown()
      default: throw methodNotFound(method)
    }
  }

  async initialize(params) {
    this.maxTokens = positiveInt(params.maxTokens, 'initialize maxTokens')
    if (typeof params.cwd === 'string' && params.cwd) this.cwd = resolvePath(params.cwd)
    if (typeof params.provider === 'string' && params.provider) this.provider = params.provider
    if (typeof params.model === 'string' && params.model) this.model = params.model
    await this.messages() // fail the handshake, not the first prompt, when llmModule is wrong
    return { serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }, capabilities: CAPABILITIES }
  }

  async messages() {
    if (!this.messageFactory) {
      this.messageFactory = (async () => {
        if (this.config.llmModule) {
          const mod = await import(this.config.llmModule)
          if (typeof mod.createUserMessage !== 'function') throw new Error(`${this.config.llmModule} has no createUserMessage export`)
          return (content) => mod.createUserMessage({ content, source: { kind: 'user' } })
        }
        // Same result as dsh-llm createUserMessage (a frozen user message with a fresh UUID id).
        return (content) => deepFreeze({ content, source: { kind: 'user' }, role: 'user', id: randomUUID() })
      })()
      this.messageFactory.catch(() => { this.messageFactory = undefined })
    }
    return this.messageFactory
  }

  routeOf(params) {
    return {
      provider: typeof params.provider === 'string' && params.provider ? params.provider : this.provider,
      model: typeof params.model === 'string' && params.model ? params.model : this.model,
      maxTokens: positiveInt(params.maxTokens, 'maxTokens') ?? this.maxTokens,
    }
  }

  assertAdapter(provider) {
    const llm = this.ctx.get('llm')
    if (llm && typeof llm.listProviders === 'function' && !llm.listProviders().some((p) => p.id === provider)) {
      throw new Error(`no adapter registered for provider "${provider}"`)
    }
  }

  /** Run `fn` after every earlier operation on the same session settled. */
  serialize(sessionId, fn) {
    const prev = this.chains.get(sessionId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(() => {}, () => {})
    this.chains.set(sessionId, tail)
    void tail.then(() => { if (this.chains.get(sessionId) === tail) this.chains.delete(sessionId) })
    return run
  }

  async persisted(sessionId) {
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence) return false
    const headers = await persistence.list()
    return headers.some((h) => String(h.id) === sessionId)
  }

  locate(agent) {
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence || typeof persistence.locate !== 'function') return undefined
    try { return persistence.locate(agent.session.header)?.path } catch { return undefined }
  }

  async open(sessionId, route, cwd) {
    this.assertAdapter(route.provider)
    const agentOptions = { provider: route.provider, model: route.model, ...(route.maxTokens !== undefined ? { maxTokens: route.maxTokens } : {}) }
    let handle
    let mode
    if (await this.persisted(sessionId)) {
      handle = await this.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })
      mode = 'resumed'
    } else {
      handle = await this.ctx.agents.create({ sessionId, meta: { cwd: resolvePath(cwd ?? this.cwd) }, agentOptions })
      mode = 'created'
    }
    const rec = { handle, route }
    this.sessions.set(sessionId, rec)
    return { rec, mode }
  }

  async prompt(params) {
    if (this.shuttingDown) throw new Error('bridge is shutting down')
    const sessionId = requireString(params.sessionId, 'sessionId')
    if (!Array.isArray(params.contentBlocks)) throw new TypeError('contentBlocks must be an array')
    const route = this.routeOf(params)
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined
    const make = await this.messages()
    return this.serialize(sessionId, async () => {
      let rec = this.sessions.get(sessionId)
      let mode = 'live'
      if (rec && this.ctx.agents.get(rec.handle.agent.id) !== rec.handle.agent) {
        this.sessions.delete(sessionId) // disposed outside the bridge (plugin reload): reopen from persistence
        rec = undefined
      }
      if (rec && (rec.route.provider !== route.provider || rec.route.model !== route.model || rec.route.maxTokens !== route.maxTokens)) {
        if (rec.handle.agent.status === 'running') throw new Error(`session ${sessionId} is running; the model can change after this turn`)
        this.sessions.delete(sessionId)
        await rec.handle.dispose()
        rec = undefined
      }
      if (!rec) ({ rec, mode } = await this.open(sessionId, route, cwd))
      const message = make(params.contentBlocks)
      rec.handle.agent.followup(message)
      const path = this.locate(rec.handle.agent)
      return { messageId: message.id, mode, ...(path ? { path } : {}) }
    })
  }

  cancel(params) {
    const rec = this.sessions.get(requireString(params.sessionId, 'sessionId'))
    if (!rec) return { cancelled: false }
    const running = rec.handle.agent.status === 'running'
    rec.handle.agent.cancel({ kind: 'user' })
    return { cancelled: running }
  }

  async close(params) {
    const sessionId = requireString(params.sessionId, 'sessionId')
    return this.serialize(sessionId, async () => {
      const rec = this.sessions.get(sessionId)
      if (!rec) return { closed: false }
      this.sessions.delete(sessionId)
      await rec.handle.dispose()
      return { closed: true }
    })
  }

  async list() {
    const persistence = this.ctx.get('sessionPersistence')
    const headers = persistence ? await persistence.list() : []
    return {
      sessions: headers.map((h) => ({
        id: String(h.id), createdAt: h.createdAt,
        ...(h.cwd !== undefined ? { cwd: h.cwd } : {}),
        ...(h.parentSession !== undefined ? { parentSession: String(h.parentSession) } : {}),
      })),
      live: [...this.sessions.keys()],
    }
  }

  respond(params) {
    const p = this.pending.get(requireString(params.requestId, 'requestId'))
    if (!p) return { ok: false }
    p.settle(params.allow === true ? 'allowed-once' : 'rejected')
    return { ok: true }
  }

  shutdown() {
    this.shutdownTask ??= (async () => {
      this.shuttingDown = true
      for (const p of [...this.pending.values()]) p.settle('cancelled')
      while (this.disposers.length) {
        try { this.disposers.pop()() } catch { /* listener already disposed with its fiber */ }
      }
      const recs = [...this.sessions.values()]
      this.sessions.clear()
      const results = await Promise.allSettled(recs.map((r) => Promise.resolve().then(() => r.handle.dispose())))
      const failures = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'bridge teardown failed')
      return {}
    })()
    return this.shutdownTask
  }
}

/**
 * Serve the bridge on stdio (or config.input/output in tests). `shutdown` answers, flushes, disposes the root
 * context and exits 0, like dsh-sdk-jsonrpc-server; stdin EOF and signals belong to the jsonrpc-demo bin.
 */
export function apply(ctx, config = {}) {
  const input = config.input ?? process.stdin
  const output = config.output ?? process.stdout
  const exit = config.exit ?? ((code) => process.exit(code))
  const rpc = new LineRpc(input, output)
  const bridge = new HubBridge(ctx, rpc, config)
  const rootFiber = ctx.root.fiber
  let exitTask
  const disposeAndExit = () => {
    exitTask ??= (async () => {
      await rpc.flush().catch(() => {})
      await Promise.allSettled([Promise.resolve().then(() => rootFiber.dispose())])
      exit(0)
    })()
    return exitTask
  }
  rpc.onRequest(async (method, params) => {
    // Like the stock server: do not report ready before async sibling Loader entries settled.
    if (method === 'initialize') { const loader = ctx.get('loader'); if (loader) await loader.await() }
    const result = await bridge.handle(method, params)
    if (method === 'shutdown') setImmediate(() => { void disposeAndExit() })
    return result
  })
  ctx.effect(() => {
    rpc.start()
    return async () => {
      await bridge.shutdown().catch(() => {})
      rpc.close()
    }
  }, 'agent-hub-bridge.serve')
}
