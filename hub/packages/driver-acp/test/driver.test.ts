import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EventBody, TurnSink } from '@hub/protocol'
import { AcpDriver, UpdateMapper, TerminalManager, readTextFile } from '../src/index.ts'

const FAKE = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url))

function setup(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-test-'))
  const read = join(dir, 'in.txt')
  writeFileSync(read, 'one\ntwo\nthree\n')
  const env = { FAKE_STATE: join(dir, 'state.json'), FAKE_READ: read, FAKE_WRITE: join(dir, 'out', 'w.txt'), HOME: dir, ...extraEnv }
  const driver = new AcpDriver({ agents: [{ name: 'fake', command: process.execPath, args: [FAKE] }], env, defaultCwd: dir })
  return { dir, env, driver }
}

function sink(allow = true) {
  const events: EventBody[] = []
  const perms: { requestId: string; tool: string; input: unknown }[] = []
  const s: TurnSink = {
    emit: (b) => events.push(b),
    requestPermission: async (requestId, tool, input) => {
      perms.push({ requestId, tool, input })
      return { allow }
    },
  }
  return { s, events, perms }
}

describe('AcpDriver', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })

  it('available() finds the agent command', async () => {
    expect(await ctx.driver.available()).toBe(true)
    const none = new AcpDriver({ agents: [{ name: 'x', command: 'definitely-not-a-real-acp-cmd' }] })
    expect(await none.available()).toBe(false)
  })

  it('runs a new-session turn: chunks, tool call, permission, fs, terminal', async () => {
    const { s, events, perms } = sink(true)
    const res = await ctx.driver.runTurn({ input: [{ type: 'text', text: 'hi' }], createNative: true, sink: s, signal: new AbortController().signal })
    expect(res.native).toMatchObject({ harness: 'acp', nativeId: 'sess_1', agent: 'fake', cwd: ctx.dir })
    expect(events[0]!.kind).toBe('turn_start')
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
    const msgs = events.filter((e) => e.kind === 'message') as Extract<EventBody, { kind: 'message' }>[]
    expect(msgs[0]).toEqual({ kind: 'message', role: 'assistant', content: [{ type: 'thinking', text: 'think hard' }] })
    expect(msgs[1]).toEqual({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hello you said: hi' }] })
    expect(msgs[2]!.content[0]).toMatchObject({ type: 'tool_use', id: 'tc1', name: 'Read file' })
    expect(msgs[3]!.content[0]).toEqual({ type: 'tool_result', toolUseId: 'tc1', content: 'line2=two;exit=0;out=term-ok', isError: undefined })
    expect(msgs[4]!.content[0]).toEqual({ type: 'text', text: 'done' })
    expect(perms).toHaveLength(1)
    expect(perms[0]!.tool).toBe('Read file')
    expect(readFileSync(ctx.env.FAKE_WRITE, 'utf8')).toBe('written:two')
  })

  it('denied permission yields failed tool_result', async () => {
    const { s, events } = sink(false)
    await ctx.driver.runTurn({ input: [{ type: 'text', text: 'hi' }], sink: s, signal: new AbortController().signal })
    const tr = events.find((e) => e.kind === 'message' && e.content[0]?.type === 'tool_result') as Extract<EventBody, { kind: 'message' }>
    expect(tr.content[0]).toMatchObject({ isError: true, content: 'denied' })
  })

  it('continues a session with session/load, ignoring replayed history', async () => {
    const a = sink()
    const r1 = await ctx.driver.runTurn({ input: [{ type: 'text', text: 'first' }], sink: a.s, signal: new AbortController().signal })
    const b = sink()
    const r2 = await ctx.driver.runTurn({ native: r1.native, input: [{ type: 'text', text: 'second' }], sink: b.s, signal: new AbortController().signal })
    expect(r2.native.nativeId).toBe(r1.native.nativeId)
    const texts = JSON.stringify(b.events)
    expect(texts).not.toContain('REPLAY')
    expect(texts).toContain('you said: second')
  })

  it('errors clearly when agent cannot load sessions', async () => {
    const c = setup({ FAKE_NO_LOAD: '1' })
    const { s, events } = sink()
    await expect(
      c.driver.runTurn({ native: { harness: 'acp', nativeId: 'sess_9', agent: 'fake' }, input: [{ type: 'text', text: 'x' }], sink: s, signal: new AbortController().signal }),
    ).rejects.toThrow(/neither session\/load nor session\/resume/)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error' })
  })

  it('interrupt via AbortSignal sends session/cancel', async () => {
    const { s, events } = sink()
    const ac = new AbortController()
    const p = ctx.driver.runTurn({ input: [{ type: 'text', text: 'slow' }], sink: s, signal: ac.signal })
    setTimeout(() => ac.abort(), 300)
    await p
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
  })

  it('discover() lists sessions via session/list with pagination', async () => {
    const { s } = sink()
    await ctx.driver.runTurn({ input: [{ type: 'text', text: 'a' }], sink: s, signal: new AbortController().signal })
    await ctx.driver.runTurn({ input: [{ type: 'text', text: 'b' }], sink: s, signal: new AbortController().signal })
    const found = await ctx.driver.discover()
    expect(found.map((f) => f.native.nativeId)).toEqual(['sess_1', 'sess_2'])
    expect(found[0]).toMatchObject({ title: 'Fake sess_1', native: { harness: 'acp', agent: 'fake', cwd: ctx.dir } })
  })

  it('discover() returns [] without list capability', async () => {
    const c = setup({ FAKE_NO_LIST: '1' })
    expect(await c.driver.discover()).toEqual([])
  })

  it('unknown agent and spawn failure produce errors', async () => {
    const { s } = sink()
    await expect(ctx.driver.runTurn({ native: { harness: 'acp', nativeId: 'x', agent: 'nope' }, input: [], sink: s, signal: new AbortController().signal })).rejects.toThrow(/unknown agent/)
    const bad = new AcpDriver({ agents: [{ name: 'bad', command: '/nonexistent/acp-bin' }] })
    const b = sink()
    await expect(bad.runTurn({ input: [{ type: 'text', text: 'x' }], sink: b.s, signal: new AbortController().signal })).rejects.toThrow()
    expect(b.events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error' })
  })

  it('agent crash mid-turn ends the turn with error instead of hanging', async () => {
    const { s, events } = sink()
    await expect(ctx.driver.runTurn({ input: [{ type: 'text', text: 'crash' }], sink: s, signal: new AbortController().signal })).rejects.toThrow(/exited.*boom/s)
    expect(JSON.stringify(events)).toContain('partial') // streamed text before the crash is not lost
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error' })
  }, 10000)

  it('abort during session setup never sends the prompt', async () => {
    const c = setup({ FAKE_SLOW_NEW: '400' })
    const { s, events } = sink()
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 150)
    await c.driver.runTurn({ input: [{ type: 'text', text: 'should-not-run' }], sink: s, signal: ac.signal })
    expect(events.map((e) => e.kind)).toEqual(['turn_start', 'turn_end'])
    expect(events.at(-1)).toMatchObject({ status: 'interrupted' })
    await new Promise((r) => setTimeout(r, 400))
    const st = existsSync(c.env.FAKE_STATE) ? readFileSync(c.env.FAKE_STATE, 'utf8') : ''
    expect(st).not.toContain('should-not-run')
  }, 10000)

  it('agent ignoring session/cancel is killed after the grace period', async () => {
    const d = new AcpDriver({ agents: [{ name: 'fake', command: process.execPath, args: [FAKE] }], env: ctx.env, defaultCwd: ctx.dir, cancelGraceMs: 200 })
    const { s, events } = sink()
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 300)
    const t0 = Date.now()
    await d.runTurn({ input: [{ type: 'text', text: 'stubborn' }], sink: s, signal: ac.signal })
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
  }, 10000)

  it('discover() times out on a hung agent and kills it', async () => {
    const hang = join(ctx.dir, 'hang.mjs')
    writeFileSync(hang, 'process.stdin.resume(); setInterval(() => {}, 1000)\n')
    const d = new AcpDriver({ agents: [{ name: 'hang', command: process.execPath, args: [hang] }], discoverTimeoutMs: 200 })
    const t0 = Date.now()
    expect(await d.discover()).toEqual([])
    expect(Date.now() - t0).toBeLessThan(3000)
  }, 10000)

  it('materialize throws a clear error', async () => {
    await expect(ctx.driver.materialize({ native: { harness: 'acp', nativeId: 'x' }, files: [], cwd: '/' })).rejects.toThrow(/not supported/)
  })
})

describe('UpdateMapper', () => {
  it('aggregates chunks and maps tool calls that arrive completed', () => {
    const out: EventBody[] = []
    const m = new UpdateMapper((b) => out.push(b))
    m.handle({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } })
    m.handle({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' } })
    m.handle({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'Run', status: 'completed', rawOutput: { ok: 1 } })
    m.handle({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed' }) // duplicate completion ignored
    m.handle({ sessionUpdate: 'usage_update', used: 1, size: 2 })
    m.flush()
    expect(out).toHaveLength(3)
    expect(out[0]).toMatchObject({ content: [{ type: 'text', text: 'ab' }] })
    expect(out[2]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', toolUseId: 't', content: '{"ok":1}' }] })
  })
})

describe('local client', () => {
  it('readTextFile honours line/limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-fs-'))
    const p = join(dir, 'f.txt')
    writeFileSync(p, 'a\nb\nc\nd')
    expect(await readTextFile(p, 2, 2)).toBe('b\nc')
    expect(await readTextFile(p)).toBe('a\nb\nc\nd')
  })

  it('TerminalManager truncates output from the start', async () => {
    const tm = new TerminalManager()
    const id = tm.create({ command: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(50) + "END")'], outputByteLimit: 10 })
    const exit = await tm.waitForExit(id)
    expect(exit.exitCode).toBe(0)
    const o = tm.output(id)
    expect(o.truncated).toBe(true)
    expect(o.output).toBe('xxxxxxxEND')
    tm.release(id)
  })
})
