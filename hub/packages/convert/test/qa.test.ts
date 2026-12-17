import { describe, it, expect } from 'vitest'
import { toClaudeJsonl } from '../src/claude-writer.ts'
import { claudeTranscriptToEvents, buildClaudeChain, parseClaudeFile } from '../src/claude.ts'
import { codexTranscriptToEvents } from '../src/codex.ts'
import { seedPrompt } from '../src/seed.ts'
import type { EventBody } from '@hub/protocol'

const parse = (s: string) => s.trim().split('\n').map((l) => JSON.parse(l))
const pairs = (recs: any[]) => {
  // every tool_use must be answered by a tool_result in the next user record
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]
    if (r.type !== 'assistant') continue
    const ids = r.message.content.filter((c: any) => c.type === 'tool_use').map((c: any) => c.id)
    if (!ids.length) continue
    // skip later assistant records sharing the same message.id (merged by Claude Code)
    let j = i + 1
    while (recs[j]?.type === 'assistant' && recs[j].message.id === r.message.id) { ids.push(...recs[j].message.content.filter((c: any) => c.type === 'tool_use').map((c: any) => c.id)); j++ }
    const next = recs[j]
    expect(next?.type).toBe('user')
    const got = (next.message.content as any[]).filter((c) => c.type === 'tool_result').map((c) => c.tool_use_id)
    for (const id of ids) expect(got).toContain(id)
    i = j - 1
  }
}

describe('QA: claude writer edge cases', () => {
  it('starts with a user record when history begins with assistant', () => {
    const recs = parse(toClaudeJsonl([{ kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] }], { sessionId: 's', cwd: '/c' }))
    expect(recs[0].type).toBe('user')
    expect(recs[1].parentUuid).toBe(recs[0].uuid)
  })

  it('dedupes repeated tool ids and keeps results paired', () => {
    const ev: EventBody[] = [
      { kind: 'message', role: 'user', content: [{ type: 'text', text: 'go' }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } }] },
      { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_1', content: 'a' }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'pwd' } }] },
      { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_1', content: 'b' }] },
    ]
    const recs = parse(toClaudeJsonl(ev, { sessionId: 's', cwd: '/c' }))
    const ids = recs.flatMap((r) => (r.type === 'assistant' ? r.message.content.filter((c: any) => c.type === 'tool_use').map((c: any) => c.id) : []))
    expect(new Set(ids).size).toBe(2)
    pairs(recs)
    const results = recs.flatMap((r) => (r.type === 'user' && Array.isArray(r.message.content) ? r.message.content.filter((c: any) => c.type === 'tool_result') : []))
    expect(results.map((r: any) => r.content)).toEqual(['a', 'b'])
  })

  it('parallel codex calls (separate tool-only messages) share one message id and keep real results', () => {
    const ev: EventBody[] = [
      { kind: 'message', role: 'user', content: [{ type: 'text', text: 'go' }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'mcp__x__a', input: {} }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'mcp__x__b', input: {} }] },
      { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'c1', content: 'r1' }] },
      { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'c2', content: 'r2' }] },
    ]
    const recs = parse(toClaudeJsonl(ev, { sessionId: 's', cwd: '/c' }))
    const asst = recs.filter((r) => r.type === 'assistant')
    expect(asst[0].message.id).toBe(asst[1].message.id)
    expect(JSON.stringify(recs)).not.toContain('no result recorded')
  })

  it('timestamps are ISO and monotonic even with offset-form or bad input', () => {
    const recs = parse(toClaudeJsonl([
      { body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'a' }] }, at: '2026-11-21T10:00:00+08:00' },
      { body: { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'b' }] }, at: 'not a date' },
      { body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'c' }] }, at: '2026-11-21T01:00:00Z' },
    ], { sessionId: 's', cwd: '/c', startTime: '2026-11-21T00:00:00Z' }))
    for (const r of recs) expect(r.timestamp).toMatch(/Z$/)
    for (let i = 1; i < recs.length; i++) expect(recs[i].timestamp >= recs[i - 1].timestamp).toBe(true)
  })

  it('codex fixture -> claude jsonl -> claude parser keeps every tool pairing', () => {
    const fs = require('node:fs') as typeof import('node:fs')
    const { events } = codexTranscriptToEvents(fs.readFileSync(__dirname + '/fixtures/codex-rollout.jsonl', 'utf8'))
    const out = toClaudeJsonl(events, { sessionId: 's', cwd: '/c' })
    const recs = parse(out)
    pairs(recs)
    const chain = buildClaudeChain(parseClaudeFile(out).map((p) => p.record))
    expect(chain.length).toBe(recs.filter((r) => r.type !== 'custom-title').length)
  })
})

describe('QA: claude meta + seed', () => {
  it('custom-title wins over a later summary record', () => {
    const text = [
      JSON.stringify({ type: 'custom-title', customTitle: 'Mine', sessionId: 's' }),
      JSON.stringify({ type: 'summary', summary: 'Auto', leafUuid: 'x' }),
    ].join('\n')
    expect(claudeTranscriptToEvents(text).meta.title).toBe('Mine')
    expect(claudeTranscriptToEvents(JSON.stringify({ type: 'summary', summary: 'Auto' })).meta.title).toBe('Auto')
  })

  it('seed with empty history and with zero budget is bounded', () => {
    expect(seedPrompt([], 1000)).toContain('Handoff')
    expect(seedPrompt([{ kind: 'message', role: 'user', content: [{ type: 'text', text: 'x'.repeat(5000) }] }], 300).length).toBeLessThanOrEqual(300)
  })
})
