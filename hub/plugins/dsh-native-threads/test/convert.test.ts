import { describe, expect, it } from 'vitest'
import { NativeConverter, type Draft, type HubEvent } from '../src/convert.ts'

const at = (n: number) => new Date(Date.UTC(2026, 10, 27, 12, 0, n)).toISOString()
let seq = 0
const ev = (n: number, body: any): HubEvent => ({ seq: ++seq, at: at(n), body })
const user = (n: number, text: string) => ev(n, { kind: 'message', role: 'user', content: [{ type: 'text', text }] })
const asst = (n: number, ...content: any[]) => ev(n, { kind: 'message', role: 'assistant', content })
const result = (n: number, toolUseId: string, content: string, isError = false) =>
  ev(n, { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId, content, ...(isError ? { isError } : {}) }] })
const conv = () => new NativeConverter({ idPrefix: 't1', provider: 'claude-code', model: 'mac' })
const run = (c: NativeConverter, events: HubEvent[]): Draft[] => [...events.flatMap((e) => c.feed(e)), ...c.flush()]
const types = (d: Draft[]) => d.map((x) => x.type)

describe('NativeConverter', () => {
  it('makes one turn with one step from a question and a plain answer', () => {
    const c = conv()
    const d = [...run(c, [user(1, 'hi'), asst(2, { type: 'text', text: 'hello' })]), ...c.close(c.lastTime)]
    expect(types(d)).toEqual(['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    expect(d[1]!.data).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    expect(d[1]!.surfaceOp).toBe('append')
    expect(d[3]!.data).toMatchObject({ turn: 1, step: 1, stream: [], message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }], source: { kind: 'model', provider: 'claude-code', model: 'mac' } } })
    expect(d[5]!.data).toEqual({ turn: 1, reason: { kind: 'completed' } })
    expect(c.open).toBe(false)
  })

  it('joins the separate lines of one model message and keeps the step open until every tool result is in', () => {
    const c = conv()
    const d = run(c, [
      user(1, 'list files'),
      asst(2, { type: 'thinking', text: 'look around' }),
      asst(2, { type: 'text', text: 'Checking.' }),
      asst(2, { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }),
      asst(2, { type: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'x' } }),
      result(3, 'a', 'x\ny'),
      result(4, 'b', 'boom', true),
      asst(5, { type: 'text', text: 'Two files.' }),
    ])
    expect(types(d)).toEqual([
      'turn/start', 'user/message',
      'step/start', 'assistant/message', 'tool/call', 'tool/call', 'tool/result', 'tool/result', 'step/end',
      'step/start', 'assistant/message', 'step/end',
    ])
    expect(d[3]!.data.message.content).toEqual([
      { type: 'reasoning', text: 'look around' }, { type: 'text', text: 'Checking.' },
      { type: 'tool-call', id: 'a', name: 'Bash', arguments: '{"command":"ls"}' },
      { type: 'tool-call', id: 'b', name: 'Read', arguments: '{"file_path":"x"}' },
    ])
    expect(d[6]!.data).toMatchObject({ turn: 1, step: 1, message: { role: 'tool', toolCallId: 'a', source: { kind: 'tool', callId: 'a' }, content: [{ type: 'text', text: 'x\ny' }] } })
    expect(d[6]!.data.message.isError).toBeUndefined()
    expect(d[7]!.data.message.isError).toBe(true)
    expect(d[10]!.data).toMatchObject({ turn: 1, step: 2 })
    expect(c.open).toBe(true) // no end mark yet: the caller closes it after a quiet period
  })

  it('starts a new turn at the next user message and numbers turns and steps from 1', () => {
    const c = conv()
    const d = run(c, [user(1, 'one'), asst(2, { type: 'text', text: 'A' }), user(3, 'two'), asst(4, { type: 'text', text: 'B' })])
    expect(types(d)).toEqual([
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end',
    ])
    expect(d[6]!.data).toEqual({ turn: 2 })
    expect(d[8]!.data).toEqual({ turn: 2, step: 1 })
    // A turn ended by the next user message ended at its own last entry, not when that message came.
    expect(d[5]!.time).toBe(d[3]!.time)
    expect(d[6]!.time).toBeGreaterThan(d[5]!.time)
  })

  it("maps the hub's turn end, and drops a tool result whose call was not loaded", () => {
    const c = conv()
    const d = run(c, [
      result(1, 'gone', 'late'),
      user(2, 'go'),
      asst(3, { type: 'tool_use', id: 'a', name: 'Bash', input: 'ls' }),
      ev(4, { kind: 'turn_end', turnId: 'x', status: 'interrupted' }),
    ])
    expect(types(d)).toEqual(['turn/start', 'user/message', 'step/start', 'assistant/message', 'tool/call', 'step/end', 'turn/end'])
    expect(d[3]!.data.message.content[0].arguments).toBe('ls')
    expect(d[6]!.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'legacy' } })
    expect(c.close(0)).toEqual([])
  })

  it('opens a turn when the loaded part begins with the assistant, and keeps time from going backwards', () => {
    const c = conv()
    const d = run(c, [asst(5, { type: 'text', text: 'tail' }), user(1, 'earlier clock')])
    expect(types(d)).toEqual(['turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end', 'turn/start', 'user/message'])
    expect(d[6]!.time).toBe(d[0]!.time)
  })

  it("does not take a time from the hub's own entries, which carry the time the hub stored them", () => {
    const c = conv()
    const d = run(c, [
      user(1, 'old question'),
      ev(50, { kind: 'native_raw', lines: 2 }), // stamped at upload, long after the conversation
      ev(50, { kind: 'state', state: 'idle' }),
      asst(2, { type: 'text', text: 'old answer' }),
    ])
    expect(types(d)).toEqual(['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end'])
    expect(d[3]!.time - d[1]!.time).toBe(1000)
    expect(c.lastTime).toBe(d[3]!.time)
  })

  it('ignores empty text, system messages and marker events', () => {
    const c = conv()
    const d = run(c, [
      ev(1, { kind: 'native_raw', lines: 3 }), ev(1, { kind: 'message', role: 'system', content: [{ type: 'text', text: 's' }] }),
      ev(1, { kind: 'message', role: 'user', content: [{ type: 'text', text: '  ' }] }), ev(1, { kind: 'state', state: 'idle' }),
    ])
    expect(d).toEqual([])
    expect(c.open).toBe(false)
  })
})
