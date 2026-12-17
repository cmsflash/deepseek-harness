import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EventBody } from '@hub/protocol'
import { ClaudeCodeDriver, cliEnv, desktopOpenCommand, encodeCwd, realCwd, savedCostUsd, type QueryFn } from '../src/index.js'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'drv-claude-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const line = (o: unknown) => JSON.stringify(o) + '\n'

describe('encoding', () => {
  it('replaces every non-alphanumeric char with -', () => {
    expect(encodeCwd('/Users/a/drive/.claude/worktrees/x_y')).toBe('-Users-a-drive--claude-worktrees-x-y')
    expect(encodeCwd('/Users/a/2026-07 - Job search/d.dx')).toBe('-Users-a-2026-07---Job-search-d-dx')
  })
  it('desktop command', () => expect(desktopOpenCommand('abc')).toEqual(['claude', '--desktop', '--resume', 'abc']))
  it('caps names at 200 chars plus a base36 hash, like Claude Code 2.1.x', () => {
    // Expected values computed independently (Java-style 32-bit string hash, base36 of its absolute value).
    expect(encodeCwd('/w/' + 'x'.repeat(210))).toBe('-w-' + 'x'.repeat(197) + '-80o69l')
    const cjk = '/Users/zz/项目/' + 'deep-dir_'.repeat(25)
    expect(encodeCwd(cjk)).toBe(cjk.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200) + '-doh172')
    expect(encodeCwd('/w/' + 'x'.repeat(197))).toBe('-w-' + 'x'.repeat(197)) // exactly 200: no suffix
  })
})

describe('real paths and the child env (live findings, round 4)', () => {
  it('realCwd resolves symlinks and keeps unknown paths', async () => {
    const real = await realpath(dir)
    await symlink(real, join(dir, 'link'))
    expect(realCwd(join(dir, 'link'))).toBe(real)
    expect(realCwd('/definitely/not/here')).toBe('/definitely/not/here')
  })

  it('runTurn reports the real cwd and the transcript path the CLI uses', async () => {
    const real = await realpath(dir)
    const work = join(real, 'work')
    await mkdir(work)
    await symlink(work, join(dir, 'via-link'))
    let opts: any
    const fake: QueryFn = async function* ({ options }) { opts = options; yield { type: 'result', subtype: 'success', is_error: false, session_id: options!.sessionId } }
    const out = await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' }).runTurn({
      input: [{ type: 'text', text: 'go' }], cwd: join(dir, 'via-link'), createNative: true, sink: sinkRec().sink, signal: new AbortController().signal,
    })
    expect(opts.cwd).toBe(join(dir, 'via-link'))
    expect(out.native.cwd).toBe(work)
    expect(out.native.path).toBe(join(dir, 'projects', encodeCwd(work), `${opts.sessionId}.jsonl`))
  })

  it('materialize into a symlinked cwd writes under the real path project dir', async () => {
    const real = await realpath(dir)
    await mkdir(join(real, 'dest'))
    await symlink(join(real, 'dest'), join(dir, 'dest-link'))
    const d = new ClaudeCodeDriver({ configDir: dir })
    const ref = await d.materialize({ native: { harness: 'claude-code', nativeId: 'abc', cwd: '/old' }, cwd: join(dir, 'dest-link'),
      files: [{ file: 'abc.jsonl', data: line({ type: 'user', cwd: '/old', message: { role: 'user', content: 'hi' } }) }] })
    expect(ref.cwd).toBe(join(real, 'dest'))
    expect(ref.path).toBe(join(dir, 'projects', encodeCwd(join(real, 'dest')), 'abc.jsonl'))
    expect(JSON.parse(await readFile(ref.path!, 'utf8')).cwd).toBe(join(real, 'dest'))
    expect(d.projectDirFor(join(dir, 'dest-link'))).toBe(join(dir, 'projects', encodeCwd(join(real, 'dest'))))
  })

  it('cliEnv drops the parent Claude Code session markers but keeps the rest; explicit values win', () => {
    const env = cliEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_EFFORT: 'max', CLAUDE_CODE_MESSAGING_TOKEN: 's',
      CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: '1', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'https://x' }, { CLAUDE_CONFIG_DIR: '/cfg', ANTHROPIC_BASE_URL: undefined })
    expect(env).toEqual({ PATH: '/bin', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CONFIG_DIR: '/cfg' })
  })

  it('savedCostUsd reads the last cost-state line, scanning back across chunks', async () => {
    const p = join(dir, 's.jsonl')
    const cost = (v: number) => line({ type: 'cost-state', sessionId: 's', totalCostUSD: v, modelUsage: { m: { costUSD: v } } })
    const filler = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'é'.repeat(3000) }] } }).repeat(150) // ~0.9 MB, multibyte
    await writeFile(p, cost(0.1) + filler + cost(0.25) + filler)
    expect(await savedCostUsd(p)).toBe(0.25)
    await writeFile(p, filler)
    expect(await savedCostUsd(p)).toBeUndefined()
    expect(await savedCostUsd(join(dir, 'missing.jsonl'))).toBeUndefined()
    await writeFile(p, cost(0.5).slice(0, -1)) // no trailing newline
    expect(await savedCostUsd(p)).toBe(0.5)
  })

  it('a resumed turn reports only its own cost (the CLI restores the running total from the transcript)', async () => {
    const id = '11111111-2222-4333-8444-555555555555'
    const pdir = join(dir, 'projects', encodeCwd(realCwd(dir)))
    await mkdir(pdir, { recursive: true })
    await writeFile(join(pdir, `${id}.jsonl`), line({ type: 'cost-state', sessionId: id, totalCostUSD: 0.3 }))
    const fake: QueryFn = async function* () { yield { type: 'result', subtype: 'success', is_error: false, session_id: id, total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 2 } } }
    const d = new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' })
    const r1 = sinkRec()
    await d.runTurn({ native: { harness: 'claude-code', nativeId: id, cwd: dir }, input: [{ type: 'text', text: 'go' }], sink: r1.sink, signal: new AbortController().signal })
    expect((r1.events.at(-1) as any).usage).toEqual({ inputTokens: 1, outputTokens: 2, costUsd: 0.2 })
    const r2 = sinkRec() // a new session has no saved cost: the total is this turn's cost
    await d.runTurn({ input: [{ type: 'text', text: 'go' }], cwd: dir, createNative: true, sink: r2.sink, signal: new AbortController().signal })
    expect((r2.events.at(-1) as any).usage.costUsd).toBe(0.5)
  })

  it('runTurn leaves the permission mode to the machine settings unless configured (D9 A), and scrubs the env', async () => {
    const seen: any[] = []
    const fake: QueryFn = async function* ({ options }) { seen.push(options); yield { type: 'result', subtype: 'success', is_error: false } }
    const prev = process.env.CLAUDECODE
    process.env.CLAUDECODE = '1'
    try {
      await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' }).runTurn({ input: [{ type: 'text', text: 'go' }], cwd: dir, sink: sinkRec().sink, signal: new AbortController().signal })
      await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c', permissionMode: 'bypassPermissions' }).runTurn({ input: [{ type: 'text', text: 'go' }], cwd: dir, sink: sinkRec().sink, signal: new AbortController().signal })
      await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c', permissionMode: 'default' }).runTurn({ input: [{ type: 'text', text: 'go' }], cwd: dir, sink: sinkRec().sink, signal: new AbortController().signal })
    } finally { if (prev === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = prev }
    expect('permissionMode' in seen[0]).toBe(false)
    expect(typeof seen[0].canUseTool).toBe('function') // whatever the chosen mode asks still reaches the hub
    expect(seen[2].permissionMode).toBe('default')
    expect(seen[2].allowDangerouslySkipPermissions).toBeUndefined()
    expect(seen[0].allowDangerouslySkipPermissions).toBeUndefined()
    expect(seen[0].env.CLAUDECODE).toBeUndefined()
    expect(seen[0].env.CLAUDE_CONFIG_DIR).toBe(dir)
    expect(seen[1].permissionMode).toBe('bypassPermissions')
    expect(seen[1].allowDangerouslySkipPermissions).toBe(true)
  })
})

describe('discover + materialize', () => {
  it('finds sessions with titles from custom-title or first user line', async () => {
    const p = join(dir, 'projects', encodeCwd('/w/p'))
    await mkdir(p, { recursive: true })
    await writeFile(join(p, 's1.jsonl'),
      line({ type: 'user', cwd: '/w/p', message: { role: 'user', content: '<command-name>/x</command-name>' } }) +
      line({ type: 'user', cwd: '/w/p', message: { role: 'user', content: 'Fix the   login bug' } }) +
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }))
    // big file: custom title only in the tail
    const filler = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } }).repeat(200)
    await writeFile(join(p, 's2.jsonl'),
      line({ type: 'user', cwd: '/w/p', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } }) + filler +
      line({ type: 'custom-title', customTitle: 'Renamed', sessionId: 's2' }))
    await writeFile(join(p, 'empty.jsonl'), '')
    const d = new ClaudeCodeDriver({ configDir: dir })
    const found = await d.discover()
    const byId = Object.fromEntries(found.map((f) => [f.native.nativeId, f]))
    expect(Object.keys(byId).sort()).toEqual(['s1', 's2'])
    expect(byId.s1!.title).toBe('Fix the login bug')
    expect(byId.s1!.native.cwd).toBe('/w/p')
    expect(byId.s2!.title).toBe('Renamed')
    expect(byId.s2!.updatedAt).toMatch(/^\d{4}-/)
  })

  it('missing projects dir -> empty', async () => {
    expect(await new ClaudeCodeDriver({ configDir: join(dir, 'nope') }).discover()).toEqual([])
  })

  it('writes main + subagent files and rewrites cwd', async () => {
    const d = new ClaudeCodeDriver({ configDir: dir })
    const data = line({ type: 'user', cwd: '/old', sessionId: 'abc', message: { role: 'user', content: 'hi' } })
    const ref = await d.materialize({
      native: { harness: 'claude-code', nativeId: 'abc', cwd: '/old' },
      cwd: '/new/place',
      files: [{ file: 'abc.jsonl', data }, { file: 'subagents/agent-1.jsonl', data: '{"a":1}\n' }],
    })
    const pdir = join(dir, 'projects', '-new-place')
    expect(ref.path).toBe(join(pdir, 'abc.jsonl'))
    expect(JSON.parse(await readFile(join(pdir, 'abc.jsonl'), 'utf8')).cwd).toBe('/new/place')
    expect(await readFile(join(pdir, 'abc', 'subagents', 'agent-1.jsonl'), 'utf8')).toBe('{"a":1}\n')
    const again = await d.discover()
    expect(again[0]!.native.nativeId).toBe('abc')
    // subagent transcripts come back as extra files under the name materialize() takes (round trip)
    await mkdir(join(pdir, 'abc', 'subagents', 'workflows', 'wf_1'), { recursive: true })
    await writeFile(join(pdir, 'abc', 'subagents', 'workflows', 'wf_1', 'journal.jsonl'), '{"j":1}\n')
    await writeFile(join(pdir, 'abc', 'subagents', 'agent-1.meta.json'), '{}')
    await writeFile(join(pdir, 'abc', 'subagents', 'agent-empty.jsonl'), '')
    expect((await d.discover())[0]!.extraFiles).toEqual([
      { path: join(pdir, 'abc', 'subagents', 'agent-1.jsonl'), file: 'subagents/agent-1.jsonl' },
      { path: join(pdir, 'abc', 'subagents', 'workflows', 'wf_1', 'journal.jsonl'), file: 'subagents/workflows/wf_1/journal.jsonl' },
    ])
    await expect(d.materialize({ native: { harness: 'claude-code', nativeId: 'abc' }, cwd: '/x', files: [{ file: '../../evil', data: '' }] })).rejects.toThrow()
  })
})

function sinkRec(allow = true) {
  const events: EventBody[] = []
  const perms: string[] = []
  return {
    events, perms,
    sink: {
      emit: (b: EventBody) => { events.push(b) },
      requestPermission: async (id: string, tool: string) => { perms.push(`${id}:${tool}`); return { allow, note: allow ? undefined : 'no' } },
    },
  }
}

describe('runTurn mapping', () => {
  it('maps SDK messages, resumes, and routes permissions', async () => {
    let seen: any
    const fake: QueryFn = async function* ({ prompt, options }) {
      seen = { prompt, options }
      yield { type: 'system', subtype: 'init', session_id: 'sess-1', cwd: '/w' }
      const perm = await options!.canUseTool!('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'tu1' })
      yield { type: 'assistant', parent_tool_use_id: null, session_id: 'sess-1', message: { content: [
        { type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Running' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } }
      yield { type: 'assistant', parent_tool_use_id: 'tuX', session_id: 'sess-1', message: { content: [{ type: 'text', text: 'sub' }] } }
      yield { type: 'user', parent_tool_use_id: null, session_id: 'sess-1', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: perm.behavior }], is_error: false }] } }
      yield { type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', total_cost_usd: 0.01,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 } }
    }
    const d = new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/bin/claude' })
    const r = sinkRec()
    const out = await d.runTurn({
      native: { harness: 'claude-code', nativeId: 'sess-1', cwd: '/w' },
      input: [{ type: 'text', text: 'hello' }], model: { providerId: 'anthropic', model: 'claude-opus-5-5' },
      sink: r.sink, signal: new AbortController().signal,
    })
    expect(seen.prompt).toBe('hello')
    expect(seen.options.resume).toBe('sess-1')
    expect(seen.options.sessionId).toBeUndefined()
    expect(seen.options.model).toBe('claude-opus-5-5')
    expect(seen.options.pathToClaudeCodeExecutable).toBe('/bin/claude')
    expect(seen.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(seen.options.env.CLAUDE_CONFIG_DIR).toBe(dir)
    expect(r.perms).toEqual(['tu1:Bash'])
    expect(r.events.map((e) => e.kind)).toEqual(['turn_start', 'message', 'message', 'message', 'turn_end'])
    const a = r.events[2] as any
    expect(a.role).toBe('assistant')
    expect(a.content.map((b: any) => b.type)).toEqual(['thinking', 'text', 'tool_use'])
    const tr = (r.events[3] as any).content[0]
    expect(tr).toEqual({ type: 'tool_result', toolUseId: 'tu1', content: 'allow' })
    const end = r.events[4] as any
    expect(end.status).toBe('completed')
    expect(end.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, costUsd: 0.01 })
    expect(out.native.nativeId).toBe('sess-1')
    expect(out.native.path).toBe(join(dir, 'projects', '-w', 'sess-1.jsonl'))
  })

  it('new session uses sessionId; deny maps to deny; error result', async () => {
    let opts: any
    let permRes: any
    const fake: QueryFn = async function* ({ options }) {
      opts = options
      permRes = await options!.canUseTool!('Write', {}, { signal: new AbortController().signal })
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], session_id: options!.sessionId }
    }
    const r = sinkRec(false)
    const out = await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' }).runTurn({
      input: [{ type: 'text', text: 'go' }], cwd: '/w', createNative: true, sink: r.sink, signal: new AbortController().signal,
    })
    expect(opts.resume).toBeUndefined()
    expect(opts.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(out.native.nativeId).toBe(opts.sessionId)
    expect(permRes).toEqual({ behavior: 'deny', message: 'no' })
    const end = r.events.at(-1) as any
    expect(end).toMatchObject({ kind: 'turn_end', status: 'error', error: 'boom' })
  })

  it('abort -> interrupted', async () => {
    const ac = new AbortController()
    const fake: QueryFn = async function* ({ options }) {
      yield { type: 'system', subtype: 'init', session_id: 's' }
      ac.abort()
      if (options!.abortController!.signal.aborted) throw new Error('aborted')
    }
    const r = sinkRec()
    await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' }).runTurn({
      input: [{ type: 'text', text: 'go' }], cwd: '/w', sink: r.sink, signal: ac.signal,
    })
    expect(r.events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
  })
})

describe('QA regressions', () => {
  it('non-UUID createNative id falls back to a UUID sessionId', async () => {
    let opts: any
    const fake: QueryFn = async function* ({ options }) { opts = options; yield { type: 'result', subtype: 'success', is_error: false } }
    const r = sinkRec()
    const out = await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' }).runTurn({
      native: { harness: 'claude-code', nativeId: 'not-a-uuid' }, createNative: true,
      input: [{ type: 'text', text: 'go' }], cwd: '/w', sink: r.sink, signal: new AbortController().signal,
    })
    expect(opts.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/)
    expect(out.native.nativeId).toBe(opts.sessionId)
    const u = '11111111-2222-4333-8444-555555555555'
    await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' }).runTurn({
      native: { harness: 'claude-code', nativeId: u }, createNative: true,
      input: [{ type: 'text', text: 'go' }], cwd: '/w', sink: r.sink, signal: new AbortController().signal,
    })
    expect(opts.sessionId).toBe(u)
    expect(opts.resume).toBeUndefined()
  })

  it('interrupt while a permission is pending resolves to deny and ends the turn', async () => {
    const ac = new AbortController()
    let permRes: any
    const fake: QueryFn = async function* ({ options }) {
      const p = options!.canUseTool!('Bash', {}, { signal: new AbortController().signal, toolUseID: 't' })
      setTimeout(() => ac.abort(), 5)
      permRes = await p
      if (options!.abortController!.signal.aborted) throw new Error('aborted')
      yield { type: 'result', subtype: 'success' }
    }
    const events: EventBody[] = []
    await new ClaudeCodeDriver({ configDir: dir, queryFn: fake, claudePath: '/c' }).runTurn({
      input: [{ type: 'text', text: 'go' }], cwd: '/w', signal: ac.signal,
      sink: { emit: (b) => { events.push(b) }, requestPermission: () => new Promise(() => {}) },
    })
    expect(permRes).toEqual({ behavior: 'deny', message: 'Interrupted' })
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
  })

  it('materialize keeps a diverged local transcript as .bak, but not on a pure append', async () => {
    const d = new ClaudeCodeDriver({ configDir: dir })
    const pdir = join(dir, 'projects', '-w')
    await mkdir(pdir, { recursive: true })
    const main = join(pdir, 'abc.jsonl')
    await writeFile(main, '{"a":1}\n')
    await d.materialize({ native: { harness: 'claude-code', nativeId: 'abc' }, cwd: '/w', files: [{ file: 'abc.jsonl', data: '{"a":1}\n{"b":2}\n' }] })
    const { readdir } = await import('node:fs/promises')
    expect((await readdir(pdir)).filter((f) => f.includes('.bak-'))).toEqual([])
    await d.materialize({ native: { harness: 'claude-code', nativeId: 'abc' }, cwd: '/w', files: [{ file: 'abc.jsonl', data: '{"z":9}\n' }] })
    const baks = (await readdir(pdir)).filter((f) => f.includes('.bak-'))
    expect(baks.length).toBe(1)
    expect(await readFile(join(pdir, baks[0]!), 'utf8')).toBe('{"a":1}\n{"b":2}\n')
    expect(await readFile(main, 'utf8')).toBe('{"z":9}\n')
    // backups and legacy agent-* sidechains are not discovered as sessions
    await writeFile(join(pdir, 'agent-x.jsonl'), line({ type: 'user', message: { content: 'side' } }))
    expect((await d.discover()).map((f) => f.native.nativeId)).toEqual(['abc'])
  })
})
