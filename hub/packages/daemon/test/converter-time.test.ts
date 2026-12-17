import { describe, it, expect } from 'vitest'
import { harnessConverter } from '../src/mirror.js'

// A mirrored event must carry the time its transcript line was written, not the time the daemon uploaded it:
// history uploaded on pairing would otherwise all show the pairing time.
describe('harnessConverter: event time', () => {
  it("uses a Claude Code line's own timestamp", () => {
    const line = JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-03-04T05:06:07.890Z', message: { role: 'user', content: 'hi' } })
    const out = harnessConverter.convert('claude-code', [{ line, offset: 0 }])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ nativeOffset: 0, at: '2026-03-04T05:06:07.890Z', body: { kind: 'message', role: 'user' } })
  })

  it("uses a Codex rollout line's own timestamp", () => {
    const line = JSON.stringify({ timestamp: '2026-03-04T05:06:07.890Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } })
    const out = harnessConverter.convert('codex', [{ line, offset: 7 }])
    expect(out.length).toBeGreaterThan(0)
    expect(out[0]).toMatchObject({ nativeOffset: 7, at: '2026-03-04T05:06:07.890Z' })
  })

  it('leaves the time out when the line has none or it is not a date', () => {
    const none = JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } })
    const bad = JSON.stringify({ type: 'user', uuid: 'u2', timestamp: 'yesterday', message: { role: 'user', content: 'hi' } })
    const out = harnessConverter.convert('claude-code', [{ line: none, offset: 0 }, { line: bad, offset: 50 }])
    expect(out).toHaveLength(2)
    expect(out.every((e) => !('at' in e))).toBe(true)
  })
})
