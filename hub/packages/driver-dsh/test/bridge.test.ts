import { describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'
import { CAPABILITIES, HubBridge, LineRpc, apply } from '../bridge/hub-bridge.js'

// A fake Cordis context with just what the bridge touches.
function fakeCtx(opts: { persisted?: string[]; approval?: boolean; providers?: string[] } = {}) {
  const listeners: Record<string, ((...a: any[]) => any)[]> = {}
  const live = new Map<string, any>()
  const persisted = new Set(opts.persisted ?? [])
  const log: string[] = []
  const makeHandle = (id: string, agentOptions: any, how: string, cwd?: string) => {
    const agent: any = {
      id, options: agentOptions, status: 'idle', followups: [] as any[], cancels: [] as any[],
      session: { id, header: { id, cwd: cwd ?? '/persisted', createdAt: 'x' } },
      followup(m: any) { this.followups.push(m) },
      cancel(c: any) { this.cancels.push(c); this.status = 'idle' },
    }
    live.set(id, agent)
    persisted.add(id) // like JSONL persistence after the first append
    log.push(`${how}:${id}:${agentOptions.provider}/${agentOptions.model}`)
    return { agent, dispose: async () => { live.delete(id); log.push(`dispose:${id}`) } }
  }
  const services: Record<string, any> = {
    sessionPersistence: {
      list: async () => [...persisted].map((id) => ({ id, createdAt: 't', cwd: '/w' })),
      locate: (h: any) => ({ kind: 'jsonl', path: `/root/${h.id}/session.jsonl` }),
    },
    llm: { listProviders: () => (opts.providers ?? ['deepseek-official']).map((id) => ({ id })) },
    ...(opts.approval === false ? {} : { approval: {} }),
  }
  const ctx: any = {
    on(ev: string, fn: (...a: any[]) => any) { (listeners[ev] ??= []).push(fn); return () => { listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== fn) } },
    get: (name: string) => services[name],
    effect(fn: () => any) { return fn() },
    root: { fiber: { dispose: async () => { log.push('root-dispose') } } },
    agents: {
      create: async ({ sessionId, meta, agentOptions }: any) => makeHandle(sessionId, agentOptions, 'create', meta.cwd),
      resume: async ({ resumeSessionId, agentOptions }: any) => makeHandle(resumeSessionId, agentOptions, 'resume'),
      get: (id: string) => live.get(id),
    },
  }
  const fire = (ev: string, ...a: any[]) => (listeners[ev] ?? []).map((f) => f(...a))
  return { ctx, listeners, live, persisted, log, fire, services }
}
function rpcSpy() {
  const notes: { method: string; params: any }[] = []
  return { notes, rpc: { notify: (method: string, params: any) => { notes.push({ method, params }) } } }
}

describe('HubBridge protocol', () => {
  it('initialize reports the bridge and validates maxTokens', async () => {
    const { ctx } = fakeCtx(); const { rpc } = rpcSpy()
    const b = new HubBridge(ctx, rpc)
    expect(await b.handle('initialize', { cwd: '/w', provider: 'deepseek-official', model: 'm' })).toEqual({ serverInfo: { name: 'agent-hub-dsh-bridge', version: '1' }, capabilities: CAPABILITIES })
    await expect(b.handle('initialize', { maxTokens: -1 })).rejects.toThrow(/positive/)
    await expect(b.handle('session/fork', {})).rejects.toThrow(/unknown/)
  })

  it('creates, reuses, resumes persisted sessions and swaps routes', async () => {
    const f = fakeCtx({ persisted: ['old'] }); const { rpc } = rpcSpy()
    const b = new HubBridge(f.ctx, rpc)
    await b.handle('initialize', { cwd: '/w', provider: 'deepseek-official', model: 'flash' })
    const r1 = await b.handle('session/prompt', { sessionId: 'new', contentBlocks: [{ type: 'text', text: 'hi' }] })
    expect(r1).toMatchObject({ mode: 'created', path: '/root/new/session.jsonl' })
    const agent = f.live.get('new')
    expect(agent.session.header.cwd).toBe('/w')
    expect(agent.followups[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' }, id: r1.messageId })
    expect(Object.isFrozen(agent.followups[0])).toBe(true)
    expect(await b.handle('session/prompt', { sessionId: 'new', contentBlocks: [] })).toMatchObject({ mode: 'live' })
    expect(await b.handle('session/prompt', { sessionId: 'old', contentBlocks: [] })).toMatchObject({ mode: 'resumed' })
    // route change: dispose + resume on the new model
    expect(await b.handle('session/prompt', { sessionId: 'new', contentBlocks: [], model: 'pro' })).toMatchObject({ mode: 'resumed' })
    expect(f.log).toEqual(['create:new:deepseek-official/flash', 'resume:old:deepseek-official/flash', 'dispose:new', 'resume:new:deepseek-official/pro'])
    // not while running
    f.live.get('new').status = 'running'
    await expect(b.handle('session/prompt', { sessionId: 'new', contentBlocks: [], model: 'flash' })).rejects.toThrow(/running/)
    await expect(b.handle('session/prompt', { sessionId: 'x', contentBlocks: [], provider: 'openrouter' })).rejects.toThrow(/no adapter registered for provider "openrouter"/)
    await expect(b.handle('session/prompt', { sessionId: '', contentBlocks: [] })).rejects.toThrow(/sessionId/)
  })

  it('cancel, close, list', async () => {
    const f = fakeCtx(); const { rpc } = rpcSpy()
    const b = new HubBridge(f.ctx, rpc)
    await b.handle('session/prompt', { sessionId: 's', contentBlocks: [] })
    f.live.get('s').status = 'running'
    expect(await b.handle('session/cancel', { sessionId: 's' })).toEqual({ cancelled: true })
    expect(f.live.get('s').cancels).toEqual([{ kind: 'user' }])
    expect(await b.handle('session/cancel', { sessionId: 'ghost' })).toEqual({ cancelled: false })
    expect(await b.handle('session/list', {})).toEqual({ sessions: [{ id: 's', createdAt: 't', cwd: '/w' }], live: ['s'] })
    expect(await b.handle('session/close', { sessionId: 's' })).toEqual({ closed: true })
    expect(await b.handle('session/close', { sessionId: 's' })).toEqual({ closed: false })
    expect((await b.handle('session/list', {})).live).toEqual([])
  })

  it('forwards session events, status and subagent lineage', async () => {
    const f = fakeCtx(); const { rpc, notes } = rpcSpy()
    new HubBridge(f.ctx, rpc)
    f.fire('session/event', { id: 's' }, { type: 'turn/start', seq: 1, time: 0, data: { turn: 1 } })
    f.fire('agent/status', { agent: { session: { id: 's' } }, status: 'running' })
    f.fire('session/created', { id: 'c', header: { parentSession: 's' } })
    f.fire('session/created', { id: 'top', header: {} })
    expect(notes).toEqual([
      { method: 'session.event', params: { sessionId: 's', event: { type: 'turn/start', seq: 1, time: 0, data: { turn: 1 } } } },
      { method: 'session.status', params: { sessionId: 's', status: 'running' } },
      { method: 'subagent.started', params: { parentSessionId: 's', childSessionId: 'c' } },
    ])
  })
})

describe('HubBridge idle durability', () => {
  it('flushes an owned session before reporting idle, keeping status order', async () => {
    const f = fakeCtx(); const { rpc, notes } = rpcSpy()
    let release!: () => void
    const flushed: string[] = []
    f.services.sessions = { flush: (s: any) => new Promise<void>((r) => { release = () => { flushed.push(s.id); r() } }) }
    const b = new HubBridge(f.ctx, rpc, { flushTimeoutMs: 1000 })
    await b.handle('session/prompt', { sessionId: 's', contentBlocks: [] })
    const agent = f.live.get('s')
    f.fire('agent/status', { agent, status: 'running' })
    f.fire('agent/status', { agent, status: 'idle' })
    f.fire('agent/status', { agent, status: 'running' })
    f.fire('agent/status', { agent: { session: { id: 'other' } }, status: 'idle' })
    const statuses = () => notes.filter((n) => n.method === 'session.status').map((n) => `${n.params.sessionId}:${n.params.status}`)
    expect(statuses()).toEqual(['s:running', 'other:idle'])
    await new Promise((r) => setTimeout(r, 5))
    release()
    await new Promise((r) => setTimeout(r, 5))
    expect(flushed).toEqual(['s'])
    expect(statuses()).toEqual(['s:running', 'other:idle', 's:idle', 's:running'])
  })
  it('a hung flush delays idle by at most flushTimeoutMs', async () => {
    const f = fakeCtx(); const { rpc, notes } = rpcSpy()
    f.services.sessions = { flush: () => new Promise(() => {}) }
    const b = new HubBridge(f.ctx, rpc, { flushTimeoutMs: 20 })
    await b.handle('session/prompt', { sessionId: 's', contentBlocks: [] })
    f.fire('agent/status', { agent: f.live.get('s'), status: 'idle' })
    await new Promise((r) => setTimeout(r, 60))
    expect(notes.filter((n) => n.method === 'session.status')).toEqual([{ method: 'session.status', params: { sessionId: 's', status: 'idle' } }])
  })
})

describe('HubBridge approvals', () => {
  async function owned(opts: Parameters<typeof fakeCtx>[0] = {}, config: any = {}) {
    const f = fakeCtx(opts); const spy = rpcSpy()
    const b = new HubBridge(f.ctx, spy.rpc, config)
    await b.handle('session/prompt', { sessionId: 's', contentBlocks: [] })
    const agent = f.live.get('s')
    const gate = (exec: any, next: () => Promise<any> = async () => ({ kind: 'allow' })) => f.listeners['tools/pre-execute']![0]!(exec, next)
    const answer = (req: any, next: () => Promise<any> = async () => 'unavailable') => f.listeners['approval/request']![0]!(req, next)
    return { f, b, agent, gate, answer, ...spy }
  }

  it('gate: allow -> ask for askTools on owned sessions only; keeps other decisions', async () => {
    const { gate, agent } = await owned()
    expect(await gate({ name: 'bash', callId: 'k1', arguments: { command: 'ls' }, agent })).toEqual({ kind: 'ask', reason: 'Agent Hub: bash needs approval' })
    expect(await gate({ name: 'read', callId: 'k2', arguments: {}, agent })).toEqual({ kind: 'allow' })
    expect(await gate({ name: 'bash', callId: 'k3', arguments: {}, agent }, async () => ({ kind: 'deny', reason: 'policy' }))).toEqual({ kind: 'deny', reason: 'policy' })
    expect(await gate({ name: 'bash', callId: 'k4', arguments: {}, agent: { session: { id: 'stranger' } } })).toEqual({ kind: 'allow' })
    const none = await owned({ approval: false })
    expect(await none.gate({ name: 'bash', callId: 'k', arguments: {}, agent: none.agent })).toEqual({ kind: 'allow' })
    const all = await owned({}, { askTools: 'all' })
    expect((await all.gate({ name: 'read', callId: 'k', arguments: {}, agent: all.agent })).kind).toBe('ask')
    const never = await owned({}, { askTools: [] })
    expect((await never.gate({ name: 'bash', callId: 'k', arguments: {}, agent: never.agent })).kind).toBe('allow')
  })

  it('answer: notifies with the gated arguments and settles from approval/respond', async () => {
    const { gate, answer, agent, notes, b } = await owned()
    await gate({ name: 'bash', callId: 'k1', arguments: { command: 'ls -la' }, agent })
    const p = answer({ agent, toolName: 'bash', callId: 'k1', reason: 'Agent Hub: bash needs approval' })
    const n = notes.find((x) => x.method === 'approval.requested')!
    expect(n.params).toMatchObject({ sessionId: 's', rootSessionId: 's', toolName: 'bash', callId: 'k1', input: { command: 'ls -la' }, reason: 'Agent Hub: bash needs approval' })
    expect(n.params.requestId).toMatch(/^apr_/)
    expect(await b.handle('approval/respond', { requestId: n.params.requestId, allow: true })).toEqual({ ok: true })
    expect(await p).toBe('allowed-once')
    expect(await b.handle('approval/respond', { requestId: n.params.requestId, allow: true })).toEqual({ ok: false })
    const p2 = answer({ agent, toolName: 'write' })
    const n2 = notes.filter((x) => x.method === 'approval.requested')[1]!
    await b.handle('approval/respond', { requestId: n2.params.requestId, allow: false })
    expect(await p2).toBe('rejected')
  })

  it('answer: abort withdraws; subagent requests route to the root; strangers delegate', async () => {
    const { answer, agent, notes, f } = await owned()
    const ac = new AbortController()
    const p = answer({ agent, toolName: 'bash', signal: ac.signal })
    ac.abort()
    expect(await p).toBe('cancelled')
    expect(notes.at(-1)).toMatchObject({ method: 'approval.withdrawn', params: { sessionId: 's' } })
    const pre = new AbortController(); pre.abort()
    expect(await answer({ agent, toolName: 'bash', signal: pre.signal })).toBe('cancelled')
    f.fire('session/created', { id: 'kid', header: { parentSession: 's' } })
    void answer({ agent: { session: { id: 'kid' } }, toolName: 'edit' })
    expect(notes.at(-1)).toMatchObject({ method: 'approval.requested', params: { sessionId: 'kid', rootSessionId: 's' } })
    expect(await answer({ agent: { session: { id: 'stranger' } }, toolName: 'bash' }, async () => 'unavailable')).toBe('unavailable')
  })

  it('shutdown cancels pending approvals and disposes owned agents', async () => {
    const { answer, agent, b, f } = await owned()
    const p = answer({ agent, toolName: 'bash' })
    expect(await b.handle('shutdown', {})).toEqual({})
    expect(await p).toBe('cancelled')
    expect(f.log).toContain('dispose:s')
    await expect(b.handle('session/prompt', { sessionId: 's', contentBlocks: [] })).rejects.toThrow(/shutting down/)
  })
})

describe('LineRpc and apply()', () => {
  function wire() {
    const input = new PassThrough(); const output = new PassThrough()
    const frames: any[] = []
    let buf = ''
    output.on('data', (c) => { buf += c.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { frames.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } })
    const send = (o: unknown) => input.write(JSON.stringify(o) + '\n')
    const waitFor = async (pred: (f: any) => boolean) => { for (let i = 0; i < 200; i++) { const f = frames.find(pred); if (f) return f; await new Promise((r) => setTimeout(r, 5)) } throw new Error('timeout') }
    return { input, output, frames, send, waitFor }
  }
  it('frames responses and errors like dsh-sdk-protocol', async () => {
    const w = wire()
    const rpc = new LineRpc(w.input, w.output)
    rpc.onRequest(async (m) => { if (m === 'boom') throw new Error('kaput'); if (m === 'missing') throw Object.assign(new Error('nope'), { code: -32601 }); return { echo: m } })
    rpc.start()
    w.input.write('not json\n')
    w.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
    w.send({ jsonrpc: '2.0', id: 2, method: 'boom' })
    w.send({ jsonrpc: '2.0', id: 3, method: 'missing' })
    rpc.notify('hello', { a: 1 })
    expect(await w.waitFor((f) => f.id === 1)).toEqual({ jsonrpc: '2.0', id: 1, result: { echo: 'ping' } })
    expect(await w.waitFor((f) => f.id === 2)).toEqual({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'kaput' } })
    expect(await w.waitFor((f) => f.id === 3)).toMatchObject({ error: { code: -32601 } })
    expect(w.frames).toContainEqual({ jsonrpc: '2.0', method: 'hello', params: { a: 1 } })
  })
  it('apply() serves initialize and exits 0 after shutdown', async () => {
    const w = wire()
    const f = fakeCtx()
    let exitCode: number | undefined
    let loaderAwaited = false
    f.services.loader = { await: async () => { loaderAwaited = true } }
    apply(f.ctx, { input: w.input, output: w.output, exit: (c) => { exitCode = c } })
    w.send({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: { cwd: '/w', provider: 'deepseek-official', model: 'm' } })
    expect((await w.waitFor((x) => x.id === 'i')).result.serverInfo.name).toBe('agent-hub-dsh-bridge')
    expect(loaderAwaited).toBe(true)
    w.send({ jsonrpc: '2.0', id: 's', method: 'shutdown' })
    expect(await w.waitFor((x) => x.id === 's')).toEqual({ jsonrpc: '2.0', id: 's', result: {} })
    for (let i = 0; i < 100 && exitCode === undefined; i++) await new Promise((r) => setTimeout(r, 5))
    expect(exitCode).toBe(0)
    expect(f.log).toContain('root-dispose')
  })
})
