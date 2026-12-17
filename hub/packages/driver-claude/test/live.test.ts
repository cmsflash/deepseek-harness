// Live check against the installed `claude` CLI through the Agent SDK, gated by HUB_LIVE_CLAUDE=1.
// It needs a logged-in CLI, so it uses the real config dir (CLAUDE_CONFIG_DIR or ~/.claude), but every turn runs in a
// fresh temp cwd under HUB_LIVE_TMP (default os.tmpdir()), and afterwards only the transcripts of the sessions this
// file created are deleted. Six small turns in all: new session, resume, permission deny, permission allow,
// interrupt, and one `claude -p --resume` of the materialized copy. Model: HUB_LIVE_CLAUDE_MODEL (default haiku, low effort).
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { EventBody, ModelSelection, NativeRef, TurnSink } from '@hub/protocol'
import { ClaudeCodeDriver, cliEnv, encodeCwd, realCwd, resolveClaudeBinary, type QueryFn } from '../src/index.js'

const LIVE = process.env.HUB_LIVE_CLAUDE === '1'
const MODEL: ModelSelection = { providerId: 'anthropic', model: process.env.HUB_LIVE_CLAUDE_MODEL || 'haiku', effort: 'low' }
const TURN_MS = 180_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Rec = { events: EventBody[]; perms: { id: string; tool: string; input: any }[]; sink: TurnSink }
function recorder(decide: (tool: string, input: any) => { allow: boolean; note?: string }): Rec {
  const events: EventBody[] = []
  const perms: Rec['perms'] = []
  return {
    events, perms,
    sink: {
      emit: (b) => { events.push(b) },
      requestPermission: async (id, tool, input) => { perms.push({ id, tool, input }); return decide(tool, input) },
    },
  }
}
const assistantText = (ev: EventBody[]) => ev.flatMap((e) => (e.kind === 'message' && e.role === 'assistant' ? e.content : []))
  .flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
const toolResults = (ev: EventBody[]) => ev.flatMap((e) => (e.kind === 'message' && e.role === 'user' ? e.content : []))
  .flatMap((b) => (b.type === 'tool_result' ? [b] : []))
const lastEvent = (ev: EventBody[]) => ev[ev.length - 1] as any
const summary = (r: Rec) => JSON.stringify({ kinds: r.events.map((e) => e.kind), perms: r.perms.map((p) => p.tool), text: assistantText(r.events).slice(0, 300), end: lastEvent(r.events) })

/** A fresh dir whose real path is long enough (> 200 encoded chars) to exercise Claude Code's hashed project names. */
function longTempDir(prefix: string): string {
  const base = realCwd(mkdtempSync(join(realCwd(process.env.HUB_LIVE_TMP || tmpdir()), prefix)))
  const dir = join(base, 'long-'.padEnd(Math.max(8, 216 - base.length), 'x'))
  mkdirSync(dir)
  return dir
}

describe.skipIf(!LIVE)('live claude-code driver (real CLI)', () => {
  const raw: any[] = []
  const recordingQuery: QueryFn = (p) => {
    const run = async function* () {
      const sdk: any = await import('@anthropic-ai/claude-agent-sdk')
      for await (const m of sdk.query(p)) { raw.push(m); yield m }
    }
    return run()
  }
  // 'default' explicitly: the approval tests need prompts whatever this machine's settings choose (D9 A leaves it unset).
  const driver = new ClaudeCodeDriver({ queryFn: recordingQuery, permissionMode: 'default' })
  let cwdA = ''
  let cwdB = ''
  let cwdAGiven = ''
  let native: NativeRef | undefined

  beforeAll(() => { // not at collection time: a skipped suite must not create dirs
    cwdA = longTempDir('live-claude-a-')
    cwdB = longTempDir('live-claude-b-')
    // macOS: hand the CLI the /tmp form of /private/tmp paths, as a user would; the driver must report the real path.
    cwdAGiven = process.platform === 'darwin' && cwdA.startsWith('/private/tmp/') ? cwdA.slice('/private'.length) : cwdA
  })

  afterAll(() => {
    // Delete only what this file created: the project dirs of the two fresh temp cwds (nothing else can have written
    // there) and the temp cwds. Other per-session files the CLI keeps elsewhere are listed, not deleted.
    for (const cwd of [cwdA, cwdB].filter(Boolean)) {
      // The first 200 chars of the name hold the random mkdtemp suffix, so this also finds the dir if the hash differed.
      const prefix = encodeCwd(cwd).slice(0, 200)
      const names = existsSync(driver.projectsDir) ? readdirSync(driver.projectsDir) : []
      const dirs = names.filter((n) => n.startsWith(prefix)).map((n) => join(driver.projectsDir, n))
      for (const pdir of dirs) {
        console.log('[live claude] cleanup', pdir === driver.projectDirFor(cwd) ? 'expected dir' : 'UNEXPECTED dir', pdir, readdirSync(pdir))
        rmSync(pdir, { recursive: true, force: true })
      }
      rmSync(join(cwd, '..'), { recursive: true, force: true })
    }
    if (native) {
      const leftovers = ['session-env', 'file-history', 'todos', 'tasks', 'debug'].flatMap((d) => {
        const p = join(driver.configDir, d)
        try { return readdirSync(p).filter((f) => f.includes(native!.nativeId)).map((f) => join(p, f)) } catch { return [] }
      })
      console.log('[live claude] other files naming the session (left in place):', JSON.stringify(leftovers))
    }
  })

  it('creates a native session, streams events and ends with turn_end', async () => {
    expect(await driver.available()).toBe(true)
    const r = recorder(() => ({ allow: false, note: 'no tools in this turn' }))
    const out = await driver.runTurn({
      createNative: true, cwd: cwdAGiven, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'Remember the code word PELICAN for later. For now reply with exactly the word pong and nothing else.' }],
    })
    native = out.native
    const init = raw.find((m) => m.type === 'system' && m.subtype === 'init')
    console.log('[live claude] init', JSON.stringify({ model: init?.model, permissionMode: init?.permissionMode, cwd: init?.cwd, apiKeySource: init?.apiKeySource, version: init?.claude_code_version }))
    console.log('[live claude] turn1', summary(r))
    expect(r.events[0]).toMatchObject({ kind: 'turn_start', model: MODEL })
    expect(r.events[1]).toMatchObject({ kind: 'message', role: 'user' })
    expect(assistantText(r.events)).toMatch(/pong/i)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
    expect(lastEvent(r.events).usage.outputTokens).toBeGreaterThan(0)
    expect(out.native.nativeId).toMatch(UUID_RE)
    expect(init?.permissionMode).toBe('default')
    expect(init?.cwd).toBe(cwdA)
    // The reported cwd/path are the ones the CLI used (real path, hashed long project-dir name).
    expect(out.native.cwd).toBe(cwdA)
    expect(encodeCwd(cwdA).length).toBeGreaterThan(200)
    expect(out.native.path).toBe(join(driver.projectsDir, encodeCwd(cwdA), `${out.native.nativeId}.jsonl`))
    expect(existsSync(out.native.path!)).toBe(true)
  }, TURN_MS)

  it('resume continues the same native session (remembers turn 1)', async () => {
    expect(native).toBeDefined()
    const r = recorder(() => ({ allow: false, note: 'no tools in this turn' }))
    const out = await driver.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'What is the code word I asked you to remember? Reply with just that word.' }],
    })
    console.log('[live claude] turn2', summary(r))
    expect(out.native.nativeId).toBe(native!.nativeId)
    expect(out.native.path).toBe(native!.path)
    expect(assistantText(r.events)).toMatch(/pelican/i)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  }, TURN_MS)

  it('a denied tool call reaches sink.requestPermission and is not run', async () => {
    const r = recorder(() => ({ allow: false, note: 'denied by the live test' }))
    await driver.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'Use the Bash tool to run exactly this command: echo hi > hub-live.txt\nIf it is denied, do not retry and do not use any other tool; reply with the word denied.' }],
    })
    console.log('[live claude] turn3', summary(r))
    expect(r.perms.length).toBeGreaterThanOrEqual(1)
    expect(r.perms[0]!.tool).toBe('Bash')
    expect(String(r.perms[0]!.input?.command)).toContain('echo hi')
    const tr = toolResults(r.events)
    expect(tr.some((b) => b.isError && b.toolUseId === r.perms[0]!.id)).toBe(true)
    expect(existsSync(join(cwdA, 'hub-live.txt'))).toBe(false)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  }, TURN_MS)

  it('an allowed tool call runs (echo hi in the temp cwd)', async () => {
    const r = recorder(() => ({ allow: true }))
    await driver.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'Now use the Bash tool to run exactly this command: echo hi > hub-live.txt\nThen reply with the word done.' }],
    })
    console.log('[live claude] turn4', summary(r))
    expect(r.perms.map((p) => p.tool)).toContain('Bash')
    expect(readFileSync(join(cwdA, 'hub-live.txt'), 'utf8')).toBe('hi\n')
    const tu = r.events.flatMap((e) => (e.kind === 'message' && e.role === 'assistant' ? e.content : [])).find((b) => b.type === 'tool_use')
    expect(tu).toMatchObject({ type: 'tool_use', name: 'Bash' })
    expect(toolResults(r.events).some((b) => !b.isError && b.toolUseId === (tu as any).id)).toBe(true)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  }, TURN_MS)

  it('interrupt stops a running tool and ends the turn as interrupted', async () => {
    const ac = new AbortController()
    let toolSeenAt = 0
    const r = recorder(() => ({ allow: true }))
    const emit = r.sink.emit
    r.sink.emit = (b) => {
      emit(b)
      // Abort 3 s after the model asked for the tool (it is running by then, or waiting for approval).
      if (!toolSeenAt && b.kind === 'message' && b.content.some((c) => c.type === 'tool_use')) { toolSeenAt = Date.now(); setTimeout(() => ac.abort(), 3000) }
    }
    await driver.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: ac.signal,
      input: [{ type: 'text', text: "Use the Bash tool to run exactly this command: python3 -c 'import time; time.sleep(45)'\nThen reply with the word slept." }],
    })
    console.log('[live claude] turn5', summary(r), 'ms after tool_use', toolSeenAt ? Date.now() - toolSeenAt : -1)
    expect(toolSeenAt).toBeGreaterThan(0)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
    expect(Date.now() - toolSeenAt).toBeLessThan(25_000) // did not wait for the 45 s command
  }, TURN_MS)

  it('discover() finds the session with its title, cwd and path', async () => {
    const found = await new ClaudeCodeDriver().discover()
    const hit = found.find((f) => f.native.nativeId === native!.nativeId)
    const types = [...new Set(readFileSync(native!.path!, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).type } catch { return '?' } }))]
    console.log('[live claude] discover', JSON.stringify(hit), 'line types', JSON.stringify(types))
    expect(hit).toBeDefined()
    expect(hit!.title.length).toBeGreaterThan(0)
    expect(hit!.native.cwd).toBe(cwdA)
    expect(hit!.native.path).toBe(native!.path)
  })

  it('materialize writes a transcript that `claude -p --resume` continues', async () => {
    // The interrupted CLI gets SIGTERM 2 s after the abort (SIGKILL 5 s later): let it finish writing first.
    await new Promise((r) => setTimeout(r, 8000))
    const data = readFileSync(native!.path!, 'utf8')
    const ref = await driver.materialize({ native: { ...native! }, files: [{ file: `${native!.nativeId}.jsonl`, data }], cwd: cwdB })
    expect(ref.cwd).toBe(cwdB)
    expect(ref.path).toBe(join(driver.projectsDir, encodeCwd(cwdB), `${native!.nativeId}.jsonl`))
    const written = readFileSync(ref.path!, 'utf8')
    expect(written.includes(`"cwd":"${cwdA}"`)).toBe(false) // cwd fields rewritten to the new place
    const bin = resolveClaudeBinary()!
    const res = spawnSync(bin, ['-p', '--resume', native!.nativeId, '--model', MODEL.model, '--effort', 'low',
      'Reply with the word ok followed by the code word I asked you to remember earlier.'], {
      cwd: cwdB, env: cliEnv(process.env) as NodeJS.ProcessEnv, encoding: 'utf8', timeout: TURN_MS - 10_000,
    })
    console.log('[live claude] cli resume', JSON.stringify({ status: res.status, stdout: res.stdout?.slice(0, 300), stderr: res.stderr?.slice(0, 300) }))
    expect(res.status).toBe(0)
    expect(res.stdout).toMatch(/\bok\b/i)
    expect(res.stdout).toMatch(/pelican/i)
    const after = readFileSync(ref.path!, 'utf8')
    expect(after.length).toBeGreaterThan(written.length) // the CLI appended to the materialized file
    expect(after.startsWith(written)).toBe(true)
  }, TURN_MS)
})
