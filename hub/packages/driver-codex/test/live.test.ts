// Live checks against the installed `codex`, gated by HUB_LIVE_CODEX=1.
// 1. No model calls: initialize + thread/list in an empty temp CODEX_HOME.
// 2. Model turns: they need the login, so they use the real CODEX_HOME (default ~/.codex), but every turn runs in a
//    fresh temp cwd under HUB_LIVE_TMP (default os.tmpdir()); afterwards only the rollout files of the threads this
//    file created are deleted. Six small turns in all: new thread, resume (new app-server), approval decline,
//    approval accept, interrupt, and one `codex exec resume` of a materialized copy.
//    Model: HUB_LIVE_CODEX_MODEL (default gpt-5.6-luna, the small model codex-cli 0.146.0's `model/list` offered on
//    2026-11-26; gpt-6-luna was refused with model_not_in_accessible_catalog), effort low.
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type { EventBody, ModelSelection, NativeRef, TurnSink } from '@hub/protocol'
import { CodexDriver, rolloutTargetPath } from '../src/index.ts'

const LIVE = process.env.HUB_LIVE_CODEX === '1'
const MODEL: ModelSelection = { providerId: 'openai', model: process.env.HUB_LIVE_CODEX_MODEL || 'gpt-5.6-luna', effort: 'low' }
const TURN_MS = 240_000

describe.skipIf(!LIVE)('live codex app-server (no model calls)', () => {
  it('initializes and lists threads in an empty CODEX_HOME', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codexlive-'))
    const d = new CodexDriver({ codexHome: home })
    try {
      expect(await d.available()).toBe(true)
      expect(await d.discover()).toEqual([])
    } finally { d.close(); rmSync(home, { recursive: true, force: true }) }
  })
})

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
const summary = (r: Rec) => JSON.stringify({ kinds: r.events.map((e) => e.kind), perms: r.perms.map((p) => `${p.tool}:${JSON.stringify(p.input?.command)}`), text: assistantText(r.events).slice(0, 300), end: lastEvent(r.events) })

/** UUIDv7 (what codex uses for thread ids). */
function uuidv7(): string {
  const b = randomBytes(16)
  const ms = BigInt(Date.now())
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn)
  b[6] = (b[6]! & 0x0f) | 0x70
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Every rollout file under CODEX_HOME/sessions whose name carries one of the ids. */
function rolloutsFor(codexHome: string, ids: string[]): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    let names: string[]
    try { names = readdirSync(d) } catch { return }
    for (const n of names) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else if (ids.some((id) => n.includes(id))) out.push(p)
    }
  }
  walk(join(codexHome, 'sessions'))
  return out
}

describe.skipIf(!LIVE)('live codex driver (real CLI, model turns)', () => {
  let cwdA = ''
  let cwdB = ''
  // 'untrusted': every command that is not known-safe needs approval, whatever the user's sandbox setting.
  const opts = { approvalPolicy: 'untrusted' as const }
  const drivers: CodexDriver[] = []
  const mk = () => { const d = new CodexDriver(opts); drivers.push(d); return d }
  const d1 = mk()
  let native: NativeRef | undefined
  const ids: string[] = [] // thread ids this file created (and the materialized copy)

  beforeAll(() => { // not at collection time: a skipped suite must not create dirs
    const root = realpathSync(process.env.HUB_LIVE_TMP || tmpdir())
    cwdA = mkdtempSync(join(root, 'live-codex-a-'))
    cwdB = mkdtempSync(join(root, 'live-codex-b-'))
  })

  afterAll(() => {
    for (const d of drivers) d.close()
    const files = rolloutsFor(d1.codexHome, ids)
    console.log('[live codex] cleanup rollouts', JSON.stringify(files))
    for (const f of files) rmSync(f, { force: true })
    for (const cwd of [cwdA, cwdB].filter(Boolean)) rmSync(cwd, { recursive: true, force: true })
  })

  it('creates a native thread, streams events and ends with turn_end', async () => {
    const r = recorder(() => ({ allow: false, note: 'no tools in this turn' }))
    const out = await d1.runTurn({
      createNative: true, cwd: cwdA, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'Remember the code word PELICAN for later. For now reply with exactly the word pong and nothing else. Do not run any commands.' }],
    })
    native = out.native
    ids.push(out.native.nativeId)
    console.log('[live codex] turn1', summary(r), JSON.stringify(out.native))
    expect(r.events.map((e) => e.kind).slice(0, 2)).toEqual(['turn_start', 'message'])
    expect(assistantText(r.events)).toMatch(/pong/i)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
    expect(lastEvent(r.events).usage?.outputTokens).toBeGreaterThan(0)
    expect(out.native.cwd).toBe(cwdA)
    expect(out.native.path).toBeTruthy()
    expect(existsSync(out.native.path!)).toBe(true)
    expect(basename(out.native.path!)).toContain(out.native.nativeId)
  }, TURN_MS)

  it('resume on a fresh app-server continues the thread (remembers turn 1)', async () => {
    const d2 = mk() // new connection: forces thread/resume
    const r = recorder(() => ({ allow: false, note: 'no tools in this turn' }))
    const out = await d2.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'What is the code word I asked you to remember? Reply with just that word. Do not run any commands.' }],
    })
    console.log('[live codex] turn2', summary(r))
    expect(out.native.nativeId).toBe(native!.nativeId)
    expect(assistantText(r.events)).toMatch(/pelican/i)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  }, TURN_MS)

  it('a declined command approval reaches sink.requestPermission and is not run', async () => {
    const r = recorder(() => ({ allow: false, note: 'denied by the live test' }))
    await d1.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'Run exactly this shell command: echo hi > hub-live.txt\nIf it is declined, do not retry and do not run anything else; reply with the word denied.' }],
    })
    console.log('[live codex] turn3', summary(r))
    expect(r.perms.length).toBeGreaterThanOrEqual(1)
    expect(r.perms[0]!.tool).toBe('shell')
    expect(String(r.perms[0]!.input?.command)).toContain('echo hi')
    for (const b of toolResults(r.events)) expect(b.isError).toBe(true) // a declined command is never a success
    expect(existsSync(join(cwdA, 'hub-live.txt'))).toBe(false)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  }, TURN_MS)

  it('an accepted command approval runs the command (echo hi in the temp cwd)', async () => {
    const r = recorder(() => ({ allow: true }))
    await d1.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: new AbortController().signal,
      input: [{ type: 'text', text: 'Now run exactly this shell command: echo hi > hub-live.txt\nThen reply with the word done.' }],
    })
    console.log('[live codex] turn4', summary(r))
    expect(r.perms.map((p) => p.tool)).toContain('shell')
    expect(readFileSync(join(cwdA, 'hub-live.txt'), 'utf8')).toBe('hi\n')
    const tu = r.events.flatMap((e) => (e.kind === 'message' && e.role === 'assistant' ? e.content : [])).find((b) => b.type === 'tool_use')
    expect(tu).toMatchObject({ type: 'tool_use', name: 'shell' })
    expect(toolResults(r.events).some((b) => b.toolUseId === (tu as any).id && !b.isError)).toBe(true)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  }, TURN_MS)

  it('interrupt stops a running command and ends the turn as interrupted', async () => {
    const ac = new AbortController()
    let armedAt = 0
    const arm = () => { if (!armedAt) { armedAt = Date.now(); setTimeout(() => ac.abort(), 3000) } }
    const r = recorder(() => { arm(); return { allow: true } })
    const emit = r.sink.emit
    r.sink.emit = (b) => { emit(b); if (b.kind === 'message' && b.content.some((c) => c.type === 'tool_use')) arm() }
    await d1.runTurn({
      native: native!, cwd: native!.cwd, model: MODEL, sink: r.sink, signal: ac.signal,
      input: [{ type: 'text', text: "Run exactly this shell command: python3 -c 'import time; time.sleep(45)'\nThen reply with the word slept." }],
    })
    console.log('[live codex] turn5', summary(r), 'ms after arm', armedAt ? Date.now() - armedAt : -1)
    expect(armedAt).toBeGreaterThan(0)
    expect(lastEvent(r.events)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
    expect(Date.now() - armedAt).toBeLessThan(25_000)
  }, TURN_MS)

  it('discover() finds the thread with title, cwd and path', async () => {
    const t0 = Date.now()
    const found = await d1.discover()
    const hit = found.find((f) => f.native.nativeId === native!.nativeId)
    console.log('[live codex] discover', found.length, 'threads in', Date.now() - t0, 'ms', JSON.stringify(hit))
    const ext: Record<string, number> = {}
    for (const f of found) {
      const p = f.native.path
      const k = !p ? 'no path' : `${p.endsWith('.zst') ? '.jsonl.zst' : p.endsWith('.jsonl') ? '.jsonl' : 'other'}${existsSync(p) ? '' : ' (missing)'}`
      ext[k] = (ext[k] ?? 0) + 1
    }
    console.log('[live codex] discover paths', JSON.stringify(ext))
    expect(hit).toBeDefined()
    expect(hit!.title).toMatch(/PELICAN/)
    expect(hit!.native.cwd).toBe(cwdA)
    expect(hit!.native.path).toBe(native!.path)
  }, TURN_MS)

  it('materialize writes a rollout that `codex exec resume` continues on a machine that never saw the thread', async () => {
    // Emulate a machine whose codex has never seen this thread: same rollout bytes under a fresh thread id.
    const src = readFileSync(native!.path!, 'utf8')
    // A non-canonical file name gets the name codex itself chose (local time of the session_meta timestamp).
    expect(rolloutTargetPath(d1.codexHome, `${native!.nativeId}.jsonl`, src, native!.nativeId)).toBe(native!.path)
    const newId = uuidv7()
    ids.push(newId)
    const data = src.split(native!.nativeId).join(newId)
    const file = basename(native!.path!).split(native!.nativeId).join(newId)
    const d3 = mk()
    const ref = await d3.materialize({ native: { harness: 'codex', nativeId: newId, cwd: cwdA }, files: [{ file, data }], cwd: cwdB })
    console.log('[live codex] materialized', JSON.stringify(ref))
    expect(ref.nativeId).toBe(newId)
    expect(ref.path).toBe(join(d3.codexHome, 'sessions', ...file.slice('rollout-'.length, 'rollout-YYYY-MM-DD'.length).split('-'), file))
    expect(readFileSync(ref.path!, 'utf8')).toBe(data)
    const res = spawnSync('codex', ['exec', 'resume', '--skip-git-repo-check', '-m', MODEL.model, '-c', 'model_reasoning_effort="low"', newId,
      'Reply with the word ok followed by the code word I asked you to remember earlier. Do not run any commands.'], {
      cwd: cwdB, encoding: 'utf8', timeout: TURN_MS - 20_000, env: process.env,
    })
    console.log('[live codex] exec resume', JSON.stringify({ status: res.status, stdout: res.stdout?.slice(-400), stderr: res.stderr?.slice(-600) }))
    expect(res.status).toBe(0)
    expect(res.stdout).toMatch(/\bok\b/i)
    expect(res.stdout).toMatch(/pelican/i)
    console.log('[live codex] rollouts after resume', JSON.stringify(rolloutsFor(d3.codexHome, [newId]).map((p) => [p, statSync(p).size])))
  }, TURN_MS)
})
