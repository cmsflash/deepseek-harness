// Keyless end-to-end run of the REAL DSH jsonrpc child (generated cordis.yml + agent-hub bridge) against a fake
// local model server. Spawns the fork's runtime, so it is gated: HUB_DSH_E2E=1 (fork at DSH_FORK_ROOT or
// ~/programs/deepseek-harness, built with `pnpm run build`). No API key or network is used.
import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventBody } from '@hub/protocol'
import { DshDriver } from '../src/index.ts'
import { startFakeModel, type FakeModel } from './fake-model.ts'

const FORK = process.env.DSH_FORK_ROOT ?? join(homedir(), 'programs', 'deepseek-harness')
const enabled = process.env.HUB_DSH_E2E === '1' && existsSync(join(FORK, 'packages', 'sdk', 'client', 'lib', 'index.js'))

interface Perm { requestId: string; tool: string; input: unknown }
function sinkOf(out: EventBody[], perms: Perm[], answer: (p: Perm) => { allow: boolean; note?: string } = () => ({ allow: true })) {
  return {
    emit: (b: EventBody) => { out.push(b) },
    requestPermission: async (requestId: string, tool: string, input: unknown) => { const p = { requestId, tool, input }; perms.push(p); return answer(p) },
  }
}
const kinds = (out: EventBody[]) => out.map((e) => e.kind)
const texts = (out: EventBody[]) => out.flatMap((e) => (e.kind === 'message' ? e.content : [])).map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? `result:${b.content}` : b.type === 'tool_use' ? `use:${b.name}` : b.type))

describe.skipIf(!enabled)('DshDriver e2e (real DSH child, fake model)', () => {
  let model: FakeModel
  let dir: string
  const mk = (extra: Record<string, unknown> = {}) => new DshDriver({
    forkRoot: FORK, stateDir: join(dir, 'state'), sessionRoot: join(dir, 'sessions'),
    // DSH_HOME: the runtime writes ~/.dsh/.anonymous-user-id on first use; keep tests out of the real home.
    env: { DEEPSEEK_API_KEY: 'keyless-e2e', DEEPSEEK_BASE_URL: model.url, DSH_HOME: join(dir, 'dsh-home') }, ...extra,
  }, { env: { ...process.env, DSH_SDK_MODULE: '', DSH_JSONRPC_AGENT: '', DSH_CORDIS_CONFIG: '', DSH_SESSION_ROOT: '' } })

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-e2e-'))
    model = await startFakeModel()
  })
  afterAll(async () => {
    await model?.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('runs a tool turn with approval, continues, resumes in a new child, cancels, and discovers', async () => {
    const work = join(dir, 'work')
    await mkdir(work, { recursive: true })
    const d1 = mk()
    expect(await d1.available()).toBe(true)

    // Turn 1: bash needs approval (default askTools); allowed; tool output flows back; final text.
    model.script.push({ tool: { name: 'bash', args: { command: 'echo hi-from-tool', description: 'say hi' } } }, { text: 'pong', reasoning: 'done thinking' })
    const out1: EventBody[] = []; const perms1: Perm[] = []
    const r1 = await d1.runTurn({ input: [{ type: 'text', text: 'run echo' }], model: { providerId: 'deepseek', model: 'deepseek-v4-flash' }, cwd: work, createNative: true, sink: sinkOf(out1, perms1), signal: new AbortController().signal })
    expect(r1.native).toMatchObject({ harness: 'dsh', cwd: work })
    expect(kinds(out1)[0]).toBe('turn_start')
    expect(out1.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
    expect(perms1).toHaveLength(1)
    expect(perms1[0]).toMatchObject({ tool: 'bash', input: { command: 'echo hi-from-tool' } })
    expect(texts(out1)).toEqual(['use:bash', 'result:hi-from-tool\n', 'thinking', 'pong'])
    expect((out1.at(-1) as any).usage).toMatchObject({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) })
    const sid = r1.native.nativeId

    // Turn 2, same live child.
    model.script.push({ text: 'second' })
    const out2: EventBody[] = []
    await d1.runTurn({ native: r1.native, input: [{ type: 'text', text: 'again' }], sink: sinkOf(out2, []), signal: new AbortController().signal })
    expect(texts(out2)).toEqual(['second'])
    expect(out2.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })

    // Denied tool: the tool result is an error and the model goes on.
    model.script.push({ tool: { name: 'bash', args: { command: 'rm -rf /tmp/nothing', description: 'x' } } }, { text: 'ok, not running it' })
    const out3: EventBody[] = []; const perms3: Perm[] = []
    await d1.runTurn({ native: r1.native, input: [{ type: 'text', text: 'delete' }], sink: sinkOf(out3, perms3, () => ({ allow: false, note: 'no' })), signal: new AbortController().signal })
    const denied = out3.flatMap((e) => (e.kind === 'message' ? e.content : [])).find((b) => b.type === 'tool_result') as any
    expect(denied).toMatchObject({ isError: true })
    expect(denied.content).toMatch(/rejected/)
    expect(out3.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })

    await d1.close() // the child exits; the session is on disk

    // Resume in a brand-new child (new driver instance): history must reach the model.
    const d2 = mk()
    model.script.push({ text: 'resumed' })
    const before = model.requests.length
    const out4: EventBody[] = []
    await d2.runTurn({ native: r1.native, input: [{ type: 'text', text: 'after restart' }], sink: sinkOf(out4, []), signal: new AbortController().signal })
    expect(out4.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
    expect(texts(out4)).toEqual(['resumed'])
    const req = model.requests[before]
    const history = JSON.stringify(req.messages)
    expect(history).toContain('run echo')
    expect(history).toContain('pong')
    expect(history).toContain('after restart')

    // Interrupt a hanging model call; the session stays usable.
    model.script.push({ hang: true })
    const ac = new AbortController()
    const out5: EventBody[] = []
    const p5 = d2.runTurn({ native: r1.native, input: [{ type: 'text', text: 'slow' }], sink: sinkOf(out5, []), signal: ac.signal })
    setTimeout(() => ac.abort(), 800)
    await p5
    expect(out5.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
    model.script.push({ text: 'still here' })
    const out6: EventBody[] = []
    await d2.runTurn({ native: r1.native, input: [{ type: 'text', text: 'ping' }], sink: sinkOf(out6, []), signal: new AbortController().signal })
    expect(texts(out6)).toEqual(['still here'])

    // Model swap on the live session: the bridge disposes and resumes it on the new route.
    model.script.push({ text: 'from pro' })
    const out7: EventBody[] = []
    await d2.runTurn({ native: r1.native, model: { providerId: 'deepseek', model: 'deepseek-v4-pro' }, input: [{ type: 'text', text: 'swap' }], sink: sinkOf(out7, []), signal: new AbortController().signal })
    expect(texts(out7)).toEqual(['from pro'])
    expect(model.requests.at(-1).model).toBe('deepseek-v4-pro')
    expect(JSON.stringify(model.requests.at(-1).messages)).toContain('still here')

    // discover() lists it with the fallback title DSH derived from the first prompt.
    const found = await d2.discover()
    const mine = found.find((f) => f.native.nativeId === sid)
    expect(mine).toMatchObject({ native: { harness: 'dsh', cwd: work }, title: 'run echo' })
    expect(mine!.native.path).toBeUndefined() // zstd logs are not line-tailable

    // The generated config lives in stateDir and names the bridge.
    expect(await readFile(join(dir, 'state', 'cordis.yml'), 'utf8')).toContain('hub-bridge.js')
    const files = await readdir(join(dir, 'sessions'), { recursive: true })
    expect(files.some((f) => String(f).endsWith('session.jsonl.zstd'))).toBe(true)
    await d2.close()
  }, 120_000)

  it('raw jsonl sessions report their path; askTools [] never asks', async () => {
    const d = mk({ compression: 'none', askTools: [], sessionRoot: join(dir, 'raw-sessions'), stateDir: join(dir, 'state-raw') })
    model.script.push({ tool: { name: 'bash', args: { command: 'echo raw', description: 'raw' } } }, { text: 'fine' })
    const out: EventBody[] = []; const perms: Perm[] = []
    await mkdir(join(dir, 'work2'), { recursive: true })
    const r = await d.runTurn({ input: [{ type: 'text', text: 'raw mode' }], cwd: join(dir, 'work2'), sink: sinkOf(out, perms), signal: new AbortController().signal })
    expect(perms).toHaveLength(0)
    expect(texts(out)).toEqual(['use:bash', 'result:raw\n', 'fine'])
    expect(r.native.path).toMatch(/session\.jsonl$/)
    // The bridge flushes before reporting idle: the final message is already on disk when the turn ends.
    expect(await readFile(r.native.path!, 'utf8')).toContain('"fine"')
    await d.close()
    const found = await d.discover()
    expect(found.find((f) => f.native.nativeId === r.native.nativeId)?.native.path).toBe(r.native.path)
  }, 60_000)
})
