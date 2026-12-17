import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseClaudeLine, parseClaudeFile, buildClaudeChain, claudeTranscriptToEvents, claudeProjectDirName,
  parseCodexLine, codexTranscriptToEvents, toClaudeJsonl, seedPrompt,
} from '../src/index.ts'
import type { EventBody } from '@hub/protocol'

const fx = (n: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', n), 'utf8')
const claudeText = fx('claude-session.jsonl')
const codexText = fx('codex-rollout.jsonl')
const msg = (b: EventBody) => (b.kind === 'message' ? b : undefined)

describe('claude parser', () => {
  it('parses single lines and ignores junk', () => {
    expect(parseClaudeLine('not json')).toEqual([])
    expect(parseClaudeLine('{"type":"file-history-snapshot"}')).toEqual([])
    const ev = parseClaudeLine(JSON.stringify({ type: 'assistant', uuid: 'a', message: { model: 'claude-x', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }))
    expect(ev).toEqual([{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }], model: { providerId: 'anthropic', model: 'claude-x' } }])
    const tr = parseClaudeLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }], is_error: true }] } }))
    expect(tr[0]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', toolUseId: 't1', content: 'ok', isError: true }] })
  })

  it('builds the active chain across rewinds and compaction, excluding sidechains', () => {
    const recs = parseClaudeFile(claudeText).map((p) => p.record)
    const chain = buildClaudeChain(recs).map((r) => r.uuid)
    expect(chain).toEqual(['u01', 'u02', 'u03', 'u04', 'u05', 'u06', 'u09', 'u10', 'u11', 'u12', 'u13', 'u14'])
    expect(buildClaudeChain(recs, { acrossCompaction: false }).map((r) => r.uuid)).toEqual(['u11', 'u12', 'u13', 'u14'])
    expect(buildClaudeChain(recs, { includeSidechains: true }).at(-1)?.uuid).toBe('s01')
  })

  it('converts a transcript to events with meta and offsets', () => {
    const { events, meta } = claudeTranscriptToEvents(claudeText)
    expect(meta).toMatchObject({ title: 'Fix greet typo', sessionId: '11111111-2222-4333-8444-555555555555', cwd: '/tmp/demo-project', model: 'claude-haiku-4-5' })
    const texts = events.map((e) => msg(e.body)).filter(Boolean).flatMap((m) => m!.content.map((c) => c.type + ':' + ((c as any).text ?? (c as any).name ?? (c as any).toolUseId ?? (c as any).mediaType)))
    expect(texts).toEqual([
      'text:List the files in src and fix the typo in greet.ts', 'thinking:Need to look at src first.', 'tool_use:Bash', 'tool_result:toolu_01',
      'text:There are two files. Fixing greet.ts now.', 'text:Also add a test', 'image:image/png', 'text:[conversation compacted]',
      'text:This session is being continued. Summary: fixed typo; adding test.', 'text:and run the tests', 'text:Test added and passing.',
    ])
    expect(texts.join()).not.toContain('abandoned')
    const off = events[0]!.nativeOffset!
    expect(claudeText.slice(off, off + 20)).toContain('"parentUuid": null')
    const summary = events.find((e) => msg(e.body)?.content[0]?.type === 'text' && (msg(e.body)!.content[0] as any).text.startsWith('This session'))
    expect(msg(summary!.body)!.role).toBe('system')
  })

  it('project dir name', () => expect(claudeProjectDirName('/Users/a/my.proj')).toBe('-Users-a-my-proj'))
})

describe('codex parser', () => {
  it('parses a rollout with turns, tools, model changes, usage', () => {
    const { events, meta } = codexTranscriptToEvents(codexText)
    expect(meta).toMatchObject({ id: '019abcde-0000-7000-8000-000000000001', cwd: '/tmp/demo-project', cliVersion: '0.60.0', model: 'gpt-5.1-codex-max' })
    const kinds = events.map((e) => e.body.kind)
    expect(kinds).toEqual(['message', 'turn_start', 'message', 'message', 'message', 'message', 'message', 'message', 'message', 'turn_end', 'model_changed', 'turn_start', 'message', 'turn_end', 'message'])
    expect(msg(events[0]!.body)!.role).toBe('system') // environment_context
    const call = msg(events[4]!.body)!.content[0]
    expect(call).toEqual({ type: 'tool_use', id: 'call_abc', name: 'shell_command', input: { command: 'wc -l README.md', workdir: '/tmp/demo-project' } })
    expect(msg(events[7]!.body)!.content[0]).toMatchObject({ type: 'tool_result', toolUseId: 'call_patch', content: 'patch failed', isError: true })
    expect(msg(events[8]!.body)!.model).toEqual({ providerId: 'openai', model: 'gpt-5.1-codex' })
    expect(events[9]!.body).toMatchObject({ kind: 'turn_end', status: 'completed', usage: { inputTokens: 500, outputTokens: 20, cacheReadTokens: 100 } })
    expect(events[13]!.body).toMatchObject({ kind: 'turn_end', status: 'interrupted', turnId: 'turn-2' })
  })
  it('stateless line parse', () => {
    expect(parseCodexLine('{"type":"event_msg","payload":{"type":"agent_message","message":"x"}}')).toEqual([])
    expect(parseCodexLine('garbage')).toEqual([])
  })
})

describe('toClaudeJsonl', () => {
  const events = codexTranscriptToEvents(codexText).events
  let n = 0
  const out = toClaudeJsonl(events, { sessionId: 'sess-1', cwd: '/tmp/x', title: 'From codex', uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, startTime: '2026-11-21T00:00:00Z' })
  const recs = out.trim().split('\n').map((l) => JSON.parse(l))

  it('produces a valid uuid chain with required fields', () => {
    const chainRecs = recs.filter((r) => r.uuid)
    expect(chainRecs[0].parentUuid).toBeNull()
    for (let i = 1; i < chainRecs.length; i++) expect(chainRecs[i].parentUuid).toBe(chainRecs[i - 1].uuid)
    for (const r of chainRecs) expect(r).toMatchObject({ sessionId: 'sess-1', cwd: '/tmp/x', isSidechain: false, userType: 'external' })
    expect(recs.at(-1)).toEqual({ type: 'custom-title', customTitle: 'From codex', sessionId: 'sess-1' })
    // timestamps monotonic
    const ts = chainRecs.map((r) => r.timestamp)
    expect([...ts].sort()).toEqual(ts)
  })

  it('round-trips through the claude parser and keeps tool calls paired', () => {
    const back = claudeTranscriptToEvents(out).events
    const text = back.flatMap((e) => (msg(e.body)?.content ?? []).map((c) => (c as any).text ?? c.type)).join('|')
    expect(text).toContain('Count lines in README.md')
    expect(text).toContain('README.md has 42 lines.')
    expect(text).toContain('[tool call shell_command]') // foreign tools rendered as text in auto mode
    // structured mode: every tool_use gets a tool_result in the next record
    const s = toClaudeJsonl([
      { kind: 'message', role: 'user', content: [{ type: 'text', text: 'go' }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'a.b', name: 'Bash', input: { command: 'ls' } }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'no result came' }] },
    ], { sessionId: 's', cwd: '/c' }).trim().split('\n').map((l) => JSON.parse(l))
    expect(s.map((r) => r.type)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(s[1].message.content[0].id).toBe('a_b')
    expect(s[2].message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'a_b', is_error: true })
  })

  it('claude -> claude keeps structured tools', () => {
    const ev = claudeTranscriptToEvents(claudeText).events
    const out2 = toClaudeJsonl(ev, { sessionId: 's2', cwd: '/c' })
    const r = out2.trim().split('\n').map((l) => JSON.parse(l))
    const tu = r.find((x) => x.type === 'assistant' && x.message.content[0].type === 'tool_use')
    expect(tu.message.content[0]).toMatchObject({ id: 'toolu_01', name: 'Bash' })
    const next = r[r.indexOf(tu) + 1]
    expect(next.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'greet.ts\nindex.ts' })
    expect(out2).not.toContain('"thinking"')
  })
})

describe('seedPrompt', () => {
  const turns: EventBody[] = []
  for (let i = 0; i < 40; i++) {
    turns.push({ kind: 'message', role: 'user', content: [{ type: 'text', text: `Question ${i}: ` + 'x'.repeat(300) }] })
    turns.push({ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: { path: `/f${i}`, pad: 'y'.repeat(500) } }] })
    turns.push({ kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: `t${i}`, content: 'z'.repeat(2000) }] })
    turns.push({ kind: 'message', role: 'assistant', content: [{ type: 'thinking', text: 'secret thoughts' }, { type: 'text', text: `Answer ${i}` }] })
  }
  it('fits the budget, keeps recent verbatim, condenses older', () => {
    const s = seedPrompt(turns, 8000, { fromHarness: 'codex', title: 'T' })
    expect(s.length).toBeLessThanOrEqual(8000)
    expect(s).toContain('# Handoff: T')
    expect(s).toContain('**User:** Question 39')
    expect(s).toContain('Answer 39')
    expect(s).toContain('## Earlier turns (condensed)')
    expect(s).toMatch(/U: Question \d+.*tools: Read/)
    expect(s).not.toContain('secret thoughts')
    expect(s).not.toContain('z'.repeat(400))
  })
  it('small history all verbatim, includes open decisions', () => {
    const s = seedPrompt([
      ...turns.slice(0, 4),
      { kind: 'decision', decision: { threadId: 't', number: 2, title: 'Pick DB', context: '', options: [{ key: 'A', text: 'sqlite' }, { key: 'B', text: 'pg' }], status: 'open', createdAt: '' } },
    ], 20000)
    expect(s).not.toContain('Earlier turns')
    expect(s).toContain('D2: Pick DB (options A/B)')
  })
  it('tiny budget still bounded', () => expect(seedPrompt(turns, 500).length).toBeLessThanOrEqual(500))
})
