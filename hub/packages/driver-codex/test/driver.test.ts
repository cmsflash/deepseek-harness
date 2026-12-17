import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EventBody, TurnSink } from '@hub/protocol'
import { CodexDriver, AppServerClient, rolloutTargetPath, threadToEvents, toUserInput, turnErrorText } from '../src/index.ts'

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-app-server.mjs')
const drivers: CodexDriver[] = []
function mk(mode = 'normal', extra: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'codexhome-'))
  const d = new CodexDriver({ codexHome: home, pageSize: 2, spawn: { command: process.execPath, args: [FAKE], env: { FAKE_MODE: mode } }, ...extra })
  drivers.push(d)
  return { d, home }
}
afterEach(() => { for (const d of drivers.splice(0)) d.close() })

function sink(allow = true) {
  const events: EventBody[] = []
  const perms: any[] = []
  const s: TurnSink = {
    emit: (b) => { events.push(b) },
    requestPermission: async (id, tool, input) => { perms.push({ id, tool, input }); return { allow } },
  }
  return { s, events, perms }
}

describe('AppServerClient', () => {
  it('rejects before initialize and errors map to AppServerError', async () => {
    const c = AppServerClient.spawn({ command: process.execPath, args: [FAKE] })
    await expect(c.request('thread/list', {})).rejects.toThrow(/Not initialized/)
    await c.initialize({ name: 't', version: '1' })
    await expect(c.request('nope', {})).rejects.toThrow(/unknown nope/)
    c.close()
  })
})

describe('CodexDriver', () => {
  it('available + discover paginates with all sourceKinds', async () => {
    const { d } = mk()
    expect(await d.available()).toBe(true)
    const list = await d.discover()
    expect(list).toHaveLength(7)
    expect(list[0]!.title).toBe('Named')
    expect(list[1]!.title).toBe('preview 1')
    expect(list[0]!.native).toMatchObject({ harness: 'codex', nativeId: 'thr_0', cwd: '/w' })
    expect(list[0]!.updatedAt).toBe(new Date(1767225600 * 1000).toISOString())
    // thr_1 is listed twice (another rollout file); thr_2 also under archived_sessions with the same name (a move)
    expect(list.filter((t) => t.native.nativeId === 'thr_1')).toHaveLength(1)
    expect(list[1]!.extraFiles).toEqual([{ path: '/h/sessions/2025/12/31/rollout-2025-12-31T00-00-00-thr_1.jsonl', file: 'rollout-2025-12-31T00-00-00-thr_1.jsonl' }])
    expect(list[2]).toMatchObject({ archived: false, native: { path: '/h/sessions/2026/01/03/rollout-2026-01-03T00-00-00-thr_2.jsonl' } })
    expect(list[2]!.extraFiles).toBeUndefined()
  })

  it('rollout files Codex does not list are found on disk, described by thread/read, and cached', async () => {
    let now = 0
    const { d, home } = mk('normal', { now: () => now })
    const put = (rel: string) => { const p = join(home, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, '{}\n'); return p.replace(/\.zst$/, '') }
    const sub0 = put('sessions/2025/11/30/rollout-2025-11-30T00-00-00-sub_0.jsonl')
    const sub1 = put('archived_sessions/rollout-2025-10-01T00-00-00-sub_1.jsonl.zst')
    const thr3 = put('sessions/2025/12/29/rollout-2025-12-29T00-00-00-thr_3.jsonl') // another file of a listed thread
    put('sessions/2025/12/28/rollout-2025-12-28T00-00-00-ghost.jsonl') // thread/read does not know it
    put('sessions/2025/12/28/notes.txt')
    const list = await d.discover()
    expect(list.find((t) => t.native.nativeId === 'sub_0')).toMatchObject({ archived: false, title: 'subagent work', native: { path: sub0, cwd: '/w' } })
    expect(list.find((t) => t.native.nativeId === 'sub_1')).toMatchObject({ archived: true, native: { path: sub1 } })
    expect(list.find((t) => t.native.nativeId === 'thr_3')!.extraFiles).toEqual([{ path: thr3, file: 'rollout-2025-12-29T00-00-00-thr_3.jsonl' }])
    expect(list.some((t) => t.native.nativeId === 'ghost')).toBe(false)
    expect(list.map((t) => t.native.nativeId).slice(-2)).toEqual(['sub_0', 'sub_1']) // after the listed ones
    const reads = async () => ((await (await d.getClient()).request('debug/log')).log as any[]).filter((m) => m === 'thread/read').length
    expect(await reads()).toBe(4) // sub_0, sub_1, thr_3, ghost
    now += 1000
    await d.discover()
    expect(await reads()).toBe(4) // cached, the unknown one too
    now += 10 * 60_000
    await d.discover()
    expect(await reads()).toBe(8) // refreshed with the full scan's interval
    expect((await mk('normal', { scanFiles: false }).d.discover()).some((t) => t.native.nativeId === 'sub_0')).toBe(false)
  })

  it('discover lists archived threads after the active ones, marked archived (D12 B)', async () => {
    let now = 1_000_000
    const { d } = mk('normal', { now: () => now, archivedScanEveryMs: 60_000 })
    const lists = async () => ((await (await d.getClient()).request('debug/log')).log as any[]).filter((x) => x?.list).map((x) => x.list)
    const first = await d.discover()
    expect(first.map((t) => [t.native.nativeId, t.archived])).toEqual([
      ['thr_0', false], ['thr_1', false], ['thr_2', false], ['thr_3', false], ['thr_4', false], ['arc_0', true], ['arc_1', true]])
    expect(first[5]!.native.path).toBe('/h/archived_sessions/rollout-2025-12-00T00-00-00-arc_0.jsonl')
    expect(first[5]!.title).toBe('old 0')
    // within the interval: Codex's index only, merged with the last full scan (arc_1 is not in the index)
    now += 30_000
    expect((await d.discover()).map((t) => t.native.nativeId)).toEqual(['thr_0', 'thr_1', 'thr_2', 'thr_3', 'thr_4', 'arc_0', 'arc_1'])
    now += 30_000
    await d.discover()
    expect(await lists()).toEqual([
      { archived: false, stateDbOnly: false }, { archived: true, stateDbOnly: false },
      { archived: false, stateDbOnly: false }, { archived: true, stateDbOnly: true },
      { archived: false, stateDbOnly: false }, { archived: true, stateDbOnly: false }])
  })

  it('a thread unarchived since the last full scan is listed once, as active', async () => {
    let now = 0
    const { d } = mk('normal', { now: () => now })
    await d.discover()
    await (await d.getClient()).request('thread/unarchive', { threadId: 'arc_1' }) // arc_1 is not in the index either
    now += 1000
    const list = await d.discover()
    expect(list.filter((t) => t.native.nativeId === 'arc_1')).toEqual([expect.objectContaining({ archived: false })])
    expect(list.find((t) => t.native.nativeId === 'arc_1')!.native.path).toBe('/h/sessions/2025/12/01/rollout-2025-12-01T00-00-00-arc_1.jsonl')
  })

  it('includeArchived: false lists active threads only', async () => {
    const { d } = mk('normal', { includeArchived: false })
    expect((await d.discover()).map((t) => t.archived)).toEqual([false, false, false, false, false])
  })

  it('a turn on a thread archived in Codex unarchives it first, then resumes', async () => {
    const { d } = mk()
    const { s, events } = sink()
    const r = await d.runTurn({ native: { harness: 'codex', nativeId: 'arc_0', path: '/h/archived_sessions/rollout-2025-12-00T00-00-00-arc_0.jsonl' }, input: [{ type: 'text', text: 'x' }], sink: s, signal: new AbortController().signal })
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
    expect(r.native.path).toBe('/h/sessions/2025/12/00/rollout-2025-12-00T00-00-00-arc_0.jsonl')
    const log = ((await (await d.getClient()).request('debug/log')).log as any[]).filter((m) => typeof m === 'string' && m.startsWith('thread/'))
    expect(log).toEqual(['thread/resume', 'thread/unarchive', 'thread/resume'])
    // other resume errors are not retried
    const other = sink()
    await expect(d.runTurn({ native: { harness: 'codex', nativeId: 'nope' }, input: [{ type: 'text', text: 'x' }], sink: other.s, signal: new AbortController().signal })).rejects.toThrow(/no such thread/)
  })

  it('the app-server env drops a parent Claude Code session (codex snapshots its shell env to disk)', async () => {
    const keys = ['CLAUDECODE', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_EFFORT', 'FAKE_MODE', 'CODEX_HOME', 'KEEP_ME']
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    Object.assign(process.env, { CLAUDECODE: '1', CLAUDE_CODE_MESSAGING_TOKEN: 'secret', CLAUDE_EFFORT: 'max', KEEP_ME: 'yes' })
    try {
      const { d, home } = mk()
      const env = await (await d.getClient()).request('debug/env', { keys })
      expect(env).toEqual({ CLAUDECODE: null, CLAUDE_CODE_MESSAGING_TOKEN: null, CLAUDE_EFFORT: null, FAKE_MODE: 'normal', CODEX_HOME: home, KEEP_ME: 'yes' })
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    }
  })

  it('unavailable when binary missing', async () => {
    const d = new CodexDriver({ codexHome: tmpdir(), spawn: { command: '/nonexistent/codex-xyz' } })
    expect(await d.available()).toBe(false)
  })

  it('runTurn on a new thread maps streaming notifications', async () => {
    const { d } = mk()
    const { s, events } = sink()
    const r = await d.runTurn({ input: [{ type: 'text', text: 'hi' }], createNative: true, cwd: '/proj', model: { providerId: 'openai', model: 'gpt-5', effort: 'high' }, sink: s, signal: new AbortController().signal })
    expect(r.native.harness).toBe('codex')
    expect(r.native.nativeId).toMatch(/^thr_new/)
    expect(events.map((e) => e.kind)).toEqual(['turn_start', 'message', 'message', 'turn_end'])
    expect(events[1]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hi' }] })
    expect(events[2]).toEqual({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hello world' }] })
    expect(events[3]).toMatchObject({ kind: 'turn_end', status: 'completed', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } })
    // second turn on the same thread: no resume needed; history visible via readEvents
    const s2 = sink()
    await d.runTurn({ native: r.native, input: [{ type: 'text', text: 'again' }], sink: s2.s, signal: new AbortController().signal })
    const hist = await d.readEvents(r.native.nativeId)
    expect(hist.filter((e) => e.kind === 'turn_start')).toHaveLength(2)
    const log = (await (await d.getClient()).request('debug/log')).log as string[]
    expect(log.filter((m) => m === 'thread/resume')).toHaveLength(0)
  })

  it('turn usage covers every model call of the turn, not just the last one', async () => {
    const { d } = mk('multiusage')
    const { s, events } = sink()
    await d.runTurn({ native: { harness: 'codex', nativeId: 'thr_1' }, input: [{ type: 'text', text: 'x' }], sink: s, signal: new AbortController().signal })
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed', usage: { inputTokens: 30, outputTokens: 5, cacheReadTokens: 12 } })
  })

  it('uses delta text when completed item text is empty', async () => {
    const { d } = mk('nodelta-text')
    const { s, events } = sink()
    await d.runTurn({ native: { harness: 'codex', nativeId: 'thr_1' }, input: [{ type: 'text', text: 'x' }], sink: s, signal: new AbortController().signal })
    expect(events.find((e) => e.kind === 'message' && e.role === 'assistant')).toMatchObject({ content: [{ type: 'text', text: 'Hello world' }] })
    const log = (await (await d.getClient()).request('debug/log')).log as string[]
    expect(log).toContain('thread/resume')
  })

  it('approvals go through sink.requestPermission (allow and deny)', async () => {
    for (const allow of [true, false]) {
      const { d } = mk('approval')
      const { s, events, perms } = sink(allow)
      await d.runTurn({ native: { harness: 'codex', nativeId: 'thr_2' }, input: [{ type: 'text', text: 'ls' }], sink: s, signal: new AbortController().signal })
      expect(perms).toHaveLength(1)
      expect(perms[0]).toMatchObject({ tool: 'shell', input: { command: 'ls', cwd: '/w' } })
      // The sink (daemon + hub) records permission_request/response; the driver must not emit duplicates.
      const kinds = events.map((e) => e.kind)
      expect(kinds).not.toContain('permission_request')
      expect(kinds).not.toContain('permission_response')
      const tr = events.find((e) => e.kind === 'message' && e.content[0]?.type === 'tool_result') as any
      expect(tr.content[0]).toMatchObject({ toolUseId: 'cmd1', content: allow ? 'a\nb\n' : 'declined' })
      expect(!!tr.content[0].isError).toBe(!allow)
      expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
    }
  })

  it('legacy execCommandApproval resolves the turn via conversationId and uses valid ReviewDecision values', async () => {
    for (const allow of [true, false]) {
      const { d } = mk('legacy')
      const { s, perms } = sink(allow)
      await d.runTurn({ native: { harness: 'codex', nativeId: 'thr_1' }, input: [{ type: 'text', text: 'ls' }], sink: s, signal: new AbortController().signal })
      expect(perms).toHaveLength(1)
      expect(perms[0].tool).toBe('shell')
      const log = (await (await d.getClient()).request('debug/log')).log
      const dec = log.find((x: any) => x?.approvalDecision !== undefined).approvalDecision
      if (allow) expect(dec).toBe('approved')
      else expect(dec).toMatchObject({ denied: { rejection: expect.any(String) } })
    }
  })

  it('abort while an approval is pending answers cancel and ends interrupted', async () => {
    const { d } = mk('approval')
    const events: EventBody[] = []
    const s: TurnSink = { emit: (b) => { events.push(b) }, requestPermission: () => new Promise(() => {}) }
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 200)
    await d.runTurn({ native: { harness: 'codex', nativeId: 'thr_4' }, input: [{ type: 'text', text: 'ls' }], sink: s, signal: ac.signal })
    expect(events.find((e) => e.kind === 'permission_response')).toBeUndefined()
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
    const log = (await (await d.getClient()).request('debug/log')).log
    expect(log.find((x: any) => x?.approvalDecision !== undefined).approvalDecision).toBe('cancel')
  })

  it('materialize never truncates a longer local rollout that extends the sent data', async () => {
    const { d, home } = mk()
    const id = '0199aaaa-bbbb-7ccc-8ddd-ffffffffffff'
    const name = `rollout-2026-03-04T05-06-07-${id}.jsonl`
    const native = { harness: 'codex' as const, nativeId: id }
    await d.materialize({ native, files: [{ file: name, data: 'a\nb\nc\n' }], cwd: '/p' })
    const ref = await d.materialize({ native, files: [{ file: name, data: 'a\nb\n' }], cwd: '/p' })
    expect(readFileSync(ref.path!, 'utf8')).toBe('a\nb\nc\n')
    const ref2 = await d.materialize({ native, files: [{ file: name, data: 'a\nb\nc\nd\n' }], cwd: '/p' })
    expect(ref2.path).toBe(join(home, 'sessions', '2026', '03', '04', name))
    expect(readFileSync(ref2.path!, 'utf8')).toBe('a\nb\nc\nd\n')
  })

  it('abort sends turn/interrupt and ends interrupted', async () => {
    const { d } = mk('hang')
    const { s, events } = sink()
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 150)
    await d.runTurn({ native: { harness: 'codex', nativeId: 'thr_3' }, input: [{ type: 'text', text: 'x' }], sink: s, signal: ac.signal })
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
  })

  it('turn/start failure yields turn_start + error turn_end', async () => {
    const { d } = mk('turnfail')
    const { s, events } = sink()
    await d.runTurn({ native: { harness: 'codex', nativeId: 'thr_3' }, input: [{ type: 'text', text: 'x' }], sink: s, signal: new AbortController().signal })
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error', error: expect.stringContaining('boom') })
  })

  it('materialize writes rollout to CODEX_HOME/sessions/YYYY/MM/DD', async () => {
    const { d, home } = mk()
    const name = 'rollout-2026-03-04T05-06-07-0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee.jsonl'
    const ref = await d.materialize({ native: { harness: 'codex', nativeId: '0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee' }, files: [{ file: `2026/03/04/${name}`, data: '{"type":"session_meta"}\n' }], cwd: '/p' })
    expect(ref.path).toBe(join(home, 'sessions', '2026', '03', '04', name))
    expect(readFileSync(ref.path!, 'utf8')).toBe('{"type":"session_meta"}\n')
    expect(ref.cwd).toBe('/p')
  })

  it('materialize derives a rollout name from session_meta when the file name is not canonical', async () => {
    const { d } = mk()
    const ts = '2025-12-31T10:20:30.000Z'
    const ref = await d.materialize({ native: { harness: 'codex', nativeId: 'abc' }, files: [{ file: 'abc.jsonl', data: JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: 'abc', timestamp: ts } }) }], cwd: '/p' })
    const dt = new Date(ts)
    const p2 = (n: number) => String(n).padStart(2, '0')
    expect(ref.path).toContain(join('sessions', String(dt.getFullYear()), p2(dt.getMonth() + 1), p2(dt.getDate())))
    expect(ref.path).toMatch(/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-abc\.jsonl$/)
    expect(existsSync(ref.path!)).toBe(true)
    expect(readFileSync(ref.path!, 'utf8').endsWith('\n')).toBe(true)
  })
})

describe('mapping helpers', () => {
  it('threadToEvents replays tool calls with tool_use + tool_result', () => {
    const ev = threadToEvents({ turns: [{ id: 't1', status: 'completed', items: [
      { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'q' }] },
      { type: 'reasoning', id: 'r', summary: ['think'], content: [] },
      { type: 'mcpToolCall', id: 'm', server: 'chrome', tool: 'navigate', arguments: { url: 'x' }, status: 'completed', result: { ok: 1 } },
      { type: 'agentMessage', id: 'a', text: 'done' },
    ] }] })
    expect(ev.map((e) => e.kind)).toEqual(['turn_start', 'message', 'message', 'message', 'message', 'message', 'turn_end'])
    expect((ev[3] as any).content[0]).toMatchObject({ type: 'tool_use', name: 'mcp.chrome.navigate' })
    expect((ev[4] as any).content[0]).toMatchObject({ type: 'tool_result', toolUseId: 'm', content: '{"ok":1}' })
  })
  it('turnErrorText unwraps the raw API error body codex puts in TurnError.message', () => {
    // Body observed live (codex-cli 0.146.0, ChatGPT login, unsupported model).
    const raw = '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6-luna\' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found","subreason":"model_not_in_accessible_catalog"}}'
    expect(turnErrorText({ message: raw })).toBe("The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account. (model_not_found)")
    expect(turnErrorText({ message: 'stream disconnected' })).toBe('stream disconnected')
    expect(turnErrorText({ message: '{not json' })).toBe('{not json')
    expect(turnErrorText(null)).toBeUndefined()
  })
  it('toUserInput and rolloutTargetPath', () => {
    expect(toUserInput([{ type: 'text', text: 'a' }, { type: 'image', mediaType: 'image/png', dataRef: '/tmp/x.png' }])).toEqual([{ type: 'text', text: 'a', text_elements: [] }, { type: 'localImage', path: '/tmp/x.png' }])
    expect(rolloutTargetPath('/H', 'rollout-2024-01-02T03-04-05-id.jsonl', '', 'id')).toBe('/H/sessions/2024/01/02/rollout-2024-01-02T03-04-05-id.jsonl')
  })
})
