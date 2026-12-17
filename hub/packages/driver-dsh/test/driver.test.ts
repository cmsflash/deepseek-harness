import { describe, expect, it, beforeEach } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventBody } from '@hub/protocol'
import { DshDriver, type DshDriverOptions, type DshLaunch } from '../src/index.ts'
import { FakeClient, promptScript, simpleTurn, type Handler } from './fake-client.ts'

let dir: string
let work: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-driver-'))
  work = join(dir, 'work')
  await mkdir(work)
})

function setup(handlers: Record<string, Handler>, opts: DshDriverOptions = {}) {
  const clients: FakeClient[] = []
  const d = new DshDriver({ stateDir: join(dir, 'state'), sessionRoot: join(dir, 'sessions'), ...opts }, {
    env: { HOME: dir, PATH: '/bin', AGENT_HUB_TOKEN: 'machine-secret' },
    clientFactory: (launch: DshLaunch) => { const c = new FakeClient(launch, handlers); clients.push(c); return c },
  })
  return { d, clients }
}
type Perm = { requestId: string; tool: string; input: unknown }
const sinkOf = (out: EventBody[], perms: Perm[] = [], answer: () => Promise<{ allow: boolean; note?: string }> = async () => ({ allow: true })) => ({
  emit: (b: EventBody) => { out.push(b) },
  requestPermission: (requestId: string, tool: string, input: unknown) => { perms.push({ requestId, tool, input }); return answer() },
})
const run = (d: DshDriver, out: EventBody[], extra: Record<string, unknown> = {}, sink = sinkOf(out)) =>
  d.runTurn({ input: [{ type: 'text', text: 'go' }], cwd: work, sink, signal: new AbortController().signal, ...extra })
const tick = () => new Promise((r) => setTimeout(r, 5))

describe('DshDriver over the bridge protocol', () => {
  it('maps route and events; one child per cwd; continues the session', async () => {
    const { d, clients } = setup({
      'session/prompt': promptScript((c, sid) => {
        c.status(sid, 'running')
        c.event('other-session', 'assistant/message', { message: { content: [{ type: 'text', text: 'not mine' }] } })
        c.event(sid, 'turn/start', { turn: 1 })
        c.event(sid, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'hmm' }, { type: 'tool-call', id: 't1', name: 'read', arguments: '{"path":"a.txt"}' }] }, usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 100 } })
        c.event(sid, 'tool/call', { callId: 't1', name: 'read', arguments: '{"path":"a.txt"}' })
        c.event(sid, 'tool/result', { message: { content: [{ type: 'tool-result', toolCallId: 't1', content: [{ type: 'text', text: 'A' }] }] } })
        c.event(sid, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] }, usage: { inputTokens: 2, outputTokens: 1 } })
        c.event(sid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
        c.status(sid, 'idle')
      }),
    })
    const out: EventBody[] = []
    const r = await run(d, out, { model: { providerId: 'deepseek', model: 'deepseek-v4-pro' } })
    expect(r.native).toMatchObject({ harness: 'dsh', cwd: work })
    expect(r.native.nativeId).toMatch(/^session-[0-9a-f]{32}$/)
    expect(r.native.path).toBeUndefined() // zstd by default: not line-tailable
    expect(out.map((e) => e.kind)).toEqual(['turn_start', 'message', 'message', 'message', 'turn_end'])
    expect(out[1]).toMatchObject({ role: 'assistant', content: [{ type: 'thinking', text: 'hmm' }, { type: 'tool_use', id: 't1', name: 'read', input: { path: 'a.txt' } }] })
    expect(out[2]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', toolUseId: 't1', content: 'A' }] })
    expect(out[4]).toMatchObject({ kind: 'turn_end', status: 'completed', usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 100 } })
    const c = clients[0]!
    expect(c.started).toBe(true)
    expect(c.launch.cwd).toBe(join(dir, 'state')) // never the project dir: its .env must not load
    expect(c.launch.env.DSH_CWD).toBe(work)
    expect(c.launch.env.AGENT_HUB_TOKEN).toBeUndefined()
    expect(c.requests[0]).toEqual({ method: 'initialize', params: { cwd: work, provider: 'deepseek-official', model: 'deepseek-v4-pro' } })
    expect(c.requests[1]!.params).toMatchObject({ sessionId: r.native.nativeId, contentBlocks: [{ type: 'text', text: 'go' }], provider: 'deepseek-official', model: 'deepseek-v4-pro', cwd: work })

    const out2: EventBody[] = []
    const r2 = await run(d, out2, { native: r.native, cwd: '/elsewhere' }) // a continued session keeps its own cwd
    expect(r2.native.nativeId).toBe(r.native.nativeId)
    expect(clients).toHaveLength(1)
    expect(c.requests.filter((q) => q.method === 'session/prompt')[1]!.params).toMatchObject({ sessionId: r.native.nativeId, cwd: work })
    await d.close()
    expect(c.closed).toBe(true)
  })

  it('raw compression reports the transcript path; providerMap and unmapped providers', async () => {
    const { d, clients } = setup({ 'session/prompt': simpleTurn('hi') }, { compression: 'none', providerMap: { or: 'openrouter' } })
    const out: EventBody[] = []
    const r = await run(d, out, { model: { providerId: 'or', model: 'deepseek/deepseek-v4-flash' } })
    expect(r.native.path).toBe(`/sessions/${r.native.nativeId}/session.jsonl`)
    expect(clients[0]!.requests[0]!.params).toMatchObject({ provider: 'openrouter', model: 'deepseek/deepseek-v4-flash' })
    expect(d.route({ providerId: 'zai-api', model: 'glm-4.6' })).toEqual({ provider: 'zai-api', model: 'glm-4.6' })
  })

  it('forwards approvals and sends the answer back; a withdrawn request closes the prompt', async () => {
    const { d, clients } = setup({
      'session/prompt': promptScript(async (c, sid) => {
        c.status(sid, 'running')
        c.notify('subagent.started', { parentSessionId: sid, childSessionId: 'child-1' })
        c.notify('approval.requested', { requestId: 'apr_1', sessionId: sid, rootSessionId: sid, toolName: 'bash', callId: 'k1', input: { command: 'ls' } })
        c.notify('approval.requested', { requestId: 'apr_2', sessionId: 'child-1', rootSessionId: sid, toolName: 'write' })
        c.notify('approval.requested', { requestId: 'apr_x', sessionId: 'stranger', toolName: 'bash' })
        c.notify('approval.requested', { requestId: 'apr_3', sessionId: sid, rootSessionId: sid, toolName: 'edit' })
        c.notify('approval.withdrawn', { requestId: 'apr_3', sessionId: sid })
        await tick()
        c.event(sid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
        c.status(sid, 'idle')
      }),
    })
    const out: EventBody[] = []
    const perms: Perm[] = []
    let calls = 0
    await run(d, out, {}, sinkOf(out, perms, async () => (++calls === 1 ? { allow: true } : calls === 2 ? { allow: false, note: 'nope' } : new Promise(() => {}))))
    await tick()
    expect(perms.map((p) => [p.requestId, p.tool])).toEqual([['apr_1', 'bash'], ['apr_2', 'write'], ['apr_3', 'edit']])
    expect(perms[0]!.input).toEqual({ command: 'ls' })
    const answers = clients[0]!.requests.filter((q) => q.method === 'approval/respond').map((q) => q.params)
    expect(answers).toEqual([{ requestId: 'apr_1', allow: true }, { requestId: 'apr_2', allow: false, note: 'nope' }])
    expect(out.filter((e) => e.kind === 'permission_response')).toEqual([{ kind: 'permission_response', requestId: 'apr_3', allow: false, note: 'withdrawn by DSH (turn cancelled)' }])
    expect(out.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  })

  it('abort sends session/cancel and ends interrupted', async () => {
    const { d, clients } = setup({
      'session/prompt': promptScript((c, sid) => { c.status(sid, 'running') }),
      'session/cancel': (p, c) => { setTimeout(() => { c.event(p.sessionId, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }); c.status(p.sessionId, 'idle') }, 1); return { cancelled: true } },
    })
    const ac = new AbortController()
    const out: EventBody[] = []
    const p = d.runTurn({ input: [{ type: 'text', text: 'x' }], cwd: work, sink: sinkOf(out), signal: ac.signal })
    setTimeout(() => ac.abort(), 10)
    await p
    expect(clients[0]!.requests.map((q) => q.method)).toContain('session/cancel')
    expect(out.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
    expect(clients[0]!.closed).toBe(false) // DSH settled: the child (and its other sessions) live on
  })

  it('kills the child when DSH does not settle after cancel; the next turn respawns', async () => {
    let first = true
    const { d, clients } = setup({
      'session/prompt': (params, c) => {
        if (first) { first = false; return promptScript((cc, sid) => { cc.status(sid, 'running') })(params, c) }
        return simpleTurn('back')(params, c)
      },
      'session/cancel': () => ({ cancelled: true }), // ...but nothing ever ends
    }, { cancelGraceMs: 20 })
    const ac = new AbortController()
    const out: EventBody[] = []
    const p = run(d, out, { signal: ac.signal })
    setTimeout(() => ac.abort(), 5)
    const r = await p
    expect(out.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
    expect(clients[0]!.closed).toBe(true)
    const out2: EventBody[] = []
    await run(d, out2, { native: r.native })
    expect(clients).toHaveLength(2)
    expect(out2.at(-1)).toMatchObject({ status: 'completed' })
  })

  it('maps DSH turn errors, runtime death, a missing cwd and a wrong server', async () => {
    const err = setup({ 'session/prompt': simpleTurn('', { kind: 'error', error: { message: 'MISSING_CREDENTIAL: set DEEPSEEK_API_KEY', code: 'MISSING_CREDENTIAL' } }) })
    const o1: EventBody[] = []
    await run(err.d, o1)
    expect(o1.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error', error: 'MISSING_CREDENTIAL: set DEEPSEEK_API_KEY' })

    const dead = setup({ 'session/prompt': promptScript((c) => { c.die() }) })
    const o2: EventBody[] = []
    await run(dead.d, o2)
    expect(o2.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error', error: expect.stringMatching(/exited/) })

    const o3: EventBody[] = []
    await run(err.d, o3, { cwd: join(dir, 'nope') })
    expect(o3.at(-1)).toMatchObject({ status: 'error', error: expect.stringMatching(/working directory does not exist/) })

    const stock = setup({ initialize: () => ({ serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } }) })
    const o4: EventBody[] = []
    await run(stock.d, o4)
    expect(o4.at(-1)).toMatchObject({ status: 'error', error: expect.stringMatching(/does not load agent-hub's bridge/) })
    expect(stock.clients[0]!.closed).toBe(true)
  })

  it('stock sdk protocol: no bridge params, no resume, abort closes the per-session child', async () => {
    const cfg = join(dir, 'my.cordis.yml')
    await writeFile(cfg, '[]\n')
    const { d, clients } = setup({
      initialize: () => ({ serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } }),
      'session/prompt': simpleTurn('stock'),
    }, { cordisConfig: cfg })
    expect(d.setup).toMatchObject({ protocol: 'sdk', generated: false })
    const out: EventBody[] = []
    const r = await run(d, out)
    expect(out.at(-1)).toMatchObject({ status: 'completed' })
    expect(clients[0]!.requests[1]!.params).toEqual({ sessionId: r.native.nativeId, contentBlocks: [{ type: 'text', text: 'go' }] })
    const out2: EventBody[] = []
    await run(d, out2, { native: { harness: 'dsh', nativeId: 'session-from-before', cwd: work } })
    expect(out2.at(-1)).toMatchObject({ status: 'error', error: expect.stringMatching(/cannot resume/) })
  })

  it('aborted before start -> interrupted without spawning', async () => {
    const { d, clients } = setup({})
    const ac = new AbortController(); ac.abort()
    const out: EventBody[] = []
    await d.runTurn({ input: [], cwd: work, sink: sinkOf(out), signal: ac.signal })
    expect(out.map((e) => e.kind)).toEqual(['turn_start', 'turn_end'])
    expect(out[1]).toMatchObject({ status: 'interrupted' })
    expect(clients).toHaveLength(0)
  })
})

describe('available, discover, materialize', () => {
  it('available() names what is missing', async () => {
    const d = new DshDriver({ stateDir: join(dir, 's') }, { env: { HOME: dir } })
    expect(await d.available()).toBe(false)
    expect(d.missing.join(' ')).toMatch(/sdkModule/)
    const d2 = new DshDriver({ forkRoot: join(dir, 'no-fork') }, { env: { HOME: dir } })
    expect(await d2.available()).toBe(false)
    expect(d2.missing.join(' ')).toMatch(/SDK client module .*no-fork/)
  })
  it('discover() lists top-level sessions; raw logs carry their path', async () => {
    const root = join(dir, 'sessions')
    const mk = async (sub: string, file: string, header: object, body = '') => {
      await mkdir(join(root, '--w--', sub), { recursive: true })
      await writeFile(join(root, '--w--', sub, file), JSON.stringify({ type: 'session', version: 0, createdAt: 'x', ...header }) + '\n' + body)
    }
    await mk('a', 'session.jsonl', { id: 'a', cwd: '/w' }, JSON.stringify({ type: 'session/title', data: { title: 'Alpha' } }) + '\n')
    await mk('child', 'session.jsonl', { id: 'child', cwd: '/w', parentSession: 'a', delegationDepth: 1 })
    const { d } = setup({})
    const found = await d.discover()
    expect(found).toEqual([{ native: { harness: 'dsh', nativeId: 'a', cwd: '/w', path: join(root, '--w--', 'a', 'session.jsonl') }, title: 'Alpha', updatedAt: expect.any(String) }])
    await expect(d.materialize()).rejects.toThrow(/not supported/)
  })
})
