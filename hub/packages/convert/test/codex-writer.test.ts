import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claudeTranscriptToEvents, codexTranscriptToEvents, toCodexRolloutJsonl, codexRolloutPath } from '../src/index.ts'

const claudeText = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-session.jsonl'), 'utf8')

describe('toCodexRolloutJsonl', () => {
  it('round-trips claude history through the codex parser', () => {
    const ev = claudeTranscriptToEvents(claudeText).events
    const out = toCodexRolloutJsonl(ev, { threadId: 'th-1', cwd: '/c', startTime: '2026-11-21T00:00:00Z' })
    const back = codexTranscriptToEvents(out)
    expect(back.meta).toMatchObject({ id: 'th-1', cwd: '/c' })
    const flat = back.events.flatMap((e) => (e.body.kind === 'message' ? e.body.content.map((c) => c.type) : [e.body.kind]))
    expect(flat).toContain('tool_use')
    expect(flat).toContain('tool_result')
    expect(flat.filter((k) => k === 'turn_start').length).toBe(flat.filter((k) => k === 'turn_end').length)
  })
  it('path', () => expect(codexRolloutPath('abc', new Date('2026-11-21T09:08:07Z'))).toBe('2026/11/21/rollout-2026-11-21T09-08-07-abc.jsonl'))
})
