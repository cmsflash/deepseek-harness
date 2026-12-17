// Compressed transcripts (D8 A: mirror everything): Codex keeps idle rollouts only as `<name>.jsonl.zst` while
// thread/list reports `<name>.jsonl`. The mirror sends the decompressed bytes under the plain name and offsets, keeps
// at most N decompressed copies, remembers finished files across restarts, and follows the file when it turns plain
// again or gets compressed while being mirrored. The fake hub stores with the real @hub/store HubStore.
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import type { DaemonToHub, RawChunk } from '@hub/protocol'
import { Mirror } from '../src/mirror.js'
import { HubStore, StoreError } from '../../store/src/index.ts'

const T = 't_z'
const dir = mkdtempSync(join(tmpdir(), 'dzst-'))
const until = async (f: () => boolean, what = 'condition', ms = 5000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)) }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `{"type":"event_msg","n":${from + i},"pad":"${'x'.repeat(40)}"}\n`).join('')
const zst = (text: string) => zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
let seq = 0
function session(name: string) {
  const d = join(dir, `${name}-${++seq}`)
  mkdirSync(d)
  const plain = join(d, 'rollout.jsonl')
  return { plain, zstPath: `${plain}.zst`, ck: join(d, 'ck.json'), cache: join(d, 'cache'), file: 'rollout.jsonl' }
}

/** Stores raw chunks like the round 4 hub and answers the mirror directly. */
class RawHub {
  store = new HubStore()
  sent: DaemonToHub[] = []
  hold = false
  held: RawChunk[] = []
  m!: Mirror
  constructor() { this.store.createThread({ id: T, harness: 'codex', machineId: 'm_test' }) }
  send = (x: DaemonToHub) => {
    this.sent.push(x)
    if (x.t === 'events') this.store.appendEvents(x.threadId, x.events)
    if (x.t === 'raw') { if (this.hold) this.held.push(x.chunk); else queueMicrotask(() => this.answer(x.chunk)) }
    return true
  }
  answer(c: RawChunk) {
    try {
      this.store.appendRaw(c)
      this.m.onRawAck({ t: 'raw_ack', threadId: c.threadId, file: c.file, endOffset: c.startOffset + Buffer.byteLength(c.data) })
    } catch (e) {
      if (!(e instanceof StoreError)) throw e
      this.m.onRawNack({ t: 'raw_nack', threadId: c.threadId, file: c.file, expected: this.store.rawEnd(c.threadId, c.file), error: e.code })
    }
  }
  release() { for (const c of this.held.splice(0)) this.answer(c) }
  content(file: string) { return this.store.readRaw(T, file).toString('utf8') }
  rawSent(file: string) { return this.sent.flatMap((x) => (x.t === 'raw' && x.chunk.file === file ? [x.chunk] : [])) }
}

const mirrors: Mirror[] = []
afterEach(async () => { for (const m of mirrors.splice(0)) await m.stop() })
function mirror(hub: RawHub, s: ReturnType<typeof session>, extra: Partial<ConstructorParameters<typeof Mirror>[0]> = {}) {
  const logs: string[] = []
  const m = new Mirror({
    drivers: [], send: hub.send, checkpointPath: s.ck, cacheDir: s.cache, discoverEveryMs: 1e12, intervalMs: 10,
    useWatch: false, maxChunkBytes: 256, maxInFlightBytes: 1024, log: (x) => logs.push(x), ...extra,
  })
  hub.m = m
  mirrors.push(m)
  return { m, logs }
}
const ck = (s: ReturnType<typeof session>) => JSON.parse(readFileSync(s.ck, 'utf8'))[s.plain]

describe('compressed transcripts (.jsonl.zst)', () => {
  it('mirrors a compressed-only session from its decompressed bytes under the plain name, then deletes the copy', async () => {
    const s = session('only')
    const text = lines(0, 60) // ~3.6 KB: several in-flight windows
    writeFileSync(s.zstPath, zst(text))
    const hub = new RawHub()
    const { m } = mirror(hub, s)
    m.bind(T, { harness: 'codex', nativeId: 'r1', path: s.plain }) // what thread/list reports
    m.start()
    await until(() => hub.content(s.file) === text, 'hub copy')
    expect(hub.rawSent(s.file)[0]!.startOffset).toBe(0)
    expect(hub.store.rawFiles(T)).toEqual([{ file: 'rollout.jsonl', size: Buffer.byteLength(text) }])
    await until(() => !m.compressedOpen(s.plain), 'copy closed')
    await m.flush()
    expect(ck(s)).toMatchObject({ offset: Buffer.byteLength(text), zst: { plain: Buffer.byteLength(text) } })
    expect(readdirSync(s.cache)).toEqual([]) // the decompressed copy is gone
    expect(existsSync(s.plain)).toBe(false) // nothing written next to the session
  })

  it('after a restart a finished file is not decompressed again; a recompressed one continues after a probe line', async () => {
    const s = session('restart')
    const first = lines(0, 20)
    writeFileSync(s.zstPath, zst(first))
    const hub = new RawHub()
    const a = mirror(hub, s)
    a.m.bind(T, { harness: 'codex', nativeId: 'r2', path: s.plain })
    a.m.start()
    await until(() => hub.content(s.file) === first && !a.m.compressedOpen(s.plain), 'first pass')
    await a.m.stop()

    chmodSync(s.zstPath, 0o000) // any attempt to decompress it would fail and be logged
    hub.sent.length = 0
    const b = mirror(hub, s)
    b.m.bind(T, { harness: 'codex', nativeId: 'r2', path: s.plain })
    b.m.onWelcome({ [T]: { [s.file]: Buffer.byteLength(first) } })
    b.m.start()
    await sleep(120)
    expect(b.logs.join('\n')).not.toMatch(/cannot read/)
    expect(hub.rawSent(s.file)).toEqual([])
    chmodSync(s.zstPath, 0o600)

    const both = first + lines(20, 30) // codex appended and compressed again
    writeFileSync(s.zstPath, zst(both))
    await until(() => hub.content(s.file) === both, 'continued')
    const sent = hub.rawSent(s.file)
    expect(sent[0]!.startOffset).toBe(Buffer.byteLength(lines(0, 19))) // the last confirmed line first (the hub compares it)
    expect(sent.reduce((n, c) => n + Buffer.byteLength(c.data), 0)).toBe(Buffer.byteLength(lines(19, 30)))
  })

  it('codex turns the session plain again: mirroring continues at the same offset', async () => {
    const s = session('replain')
    const text = lines(0, 15)
    writeFileSync(s.zstPath, zst(text))
    const hub = new RawHub()
    const { m } = mirror(hub, s)
    m.bind(T, { harness: 'codex', nativeId: 'r3', path: s.plain })
    m.start()
    await until(() => hub.content(s.file) === text && !m.compressedOpen(s.plain), 'compressed pass')
    hub.sent.length = 0
    const more = text + lines(15, 18)
    writeFileSync(s.plain, more) // resumed: plain file with the old bytes plus new lines
    rmSync(s.zstPath)
    await until(() => hub.content(s.file) === more, 'plain pass')
    expect(hub.rawSent(s.file)[0]!.startOffset).toBe(Buffer.byteLength(lines(0, 14)))
    await m.flush()
    expect(ck(s).zst).toBeUndefined()
  })

  it('a plain session compressed while being mirrored: continues from the copy without resending everything', async () => {
    const s = session('compress')
    const text = lines(0, 25)
    writeFileSync(s.plain, text)
    const hub = new RawHub()
    const { m } = mirror(hub, s)
    m.bind(T, { harness: 'codex', nativeId: 'r4', path: s.plain })
    m.start()
    await until(() => hub.content(s.file) === text, 'plain pass')
    hub.sent.length = 0
    const more = text + lines(25, 27)
    writeFileSync(s.zstPath, zst(more)) // codex went idle: compressed, plain file removed
    rmSync(s.plain)
    await until(() => hub.content(s.file) === more, 'continued from the copy')
    const bytes = hub.rawSent(s.file).reduce((n, c) => n + Buffer.byteLength(c.data), 0)
    expect(bytes).toBe(Buffer.byteLength(lines(24, 27))) // probe line + the two new ones, not the whole file
  })

  it('a welcome reporting less than the checkpoint waits for the copy, then resends from the hub end', async () => {
    const s = session('welcome')
    const text = lines(0, 12)
    writeFileSync(s.zstPath, zst(text))
    const hub = new RawHub()
    const a = mirror(hub, s)
    a.m.bind(T, { harness: 'codex', nativeId: 'r5', path: s.plain })
    a.m.start()
    await until(() => hub.content(s.file) === text && !a.m.compressedOpen(s.plain), 'first pass')
    await a.m.stop()
    // the hub was restored from an older backup: it holds only the first 5 lines
    const restored = new RawHub()
    restored.store.appendRaw({ threadId: T, file: s.file, startOffset: 0, data: lines(0, 5) })
    const b = mirror(restored, s)
    b.m.bind(T, { harness: 'codex', nativeId: 'r5', path: s.plain })
    b.m.onWelcome({ [T]: { [s.file]: Buffer.byteLength(lines(0, 5)) } })
    b.m.start()
    await until(() => restored.content(s.file) === text, 'refilled')
    expect(restored.rawSent(s.file)[0]!.startOffset).toBe(Buffer.byteLength(lines(0, 4)))
  })

  it('keeps at most maxOpenCompressed copies at a time', async () => {
    const hub = new RawHub()
    hub.hold = true
    const s = session('slots')
    const names = ['a', 'b', 'c'].map((n) => { const p = join(s.plain, '..', `${n}.jsonl`); writeFileSync(`${p}.zst`, zst(lines(0, 30))); return p })
    const { m } = mirror(hub, s, { maxOpenCompressed: 1 })
    names.forEach((p, i) => m.bind(T, { harness: 'codex', nativeId: `n${i}`, path: p }))
    m.start()
    await until(() => hub.held.length > 0, 'first chunks')
    await sleep(60)
    expect(names.filter((p) => m.compressedOpen(p))).toHaveLength(1)
    expect(new Set(hub.held.map((c) => c.file)).size).toBe(1)
    const deadline = Date.now() + 8000
    while (names.some((p) => hub.content(p.split('/').pop()!) !== lines(0, 30))) {
      if (Date.now() > deadline) throw new Error('not all mirrored')
      expect(names.filter((p) => m.compressedOpen(p)).length).toBeLessThanOrEqual(1)
      hub.release()
      await sleep(5)
    }
    await until(() => names.every((p) => !m.compressedOpen(p)), 'all closed')
    expect(readdirSync(s.cache)).toEqual([])
  })

  it('start removes copies left by a crash, and nothing else in the cache dir', async () => {
    const s = session('crash')
    mkdirSync(s.cache)
    const stale = join(s.cache, `${'ab'.repeat(20)}.jsonl`)
    const staleTmp = join(s.cache, `${'cd'.repeat(20)}.jsonl.123.456.tmp`)
    const other = join(s.cache, 'keep-me.txt')
    for (const f of [stale, staleTmp, other]) writeFileSync(f, 'x')
    const { m } = mirror(new RawHub(), s)
    m.start()
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(staleTmp)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })

  it('a damaged .zst is logged once and skipped; the session is mirrored when it becomes readable', async () => {
    const s = session('bad')
    writeFileSync(s.zstPath, Buffer.from('definitely not zstd'))
    const hub = new RawHub()
    const { m, logs } = mirror(hub, s)
    m.bind(T, { harness: 'codex', nativeId: 'r6', path: s.plain })
    m.start()
    await until(() => logs.some((l) => /cannot read .*rollout\.jsonl\.zst/.test(l)), 'log line')
    await sleep(50)
    expect(logs.filter((l) => /cannot read/.test(l))).toHaveLength(1)
    expect(m.compressedOpen(s.plain)).toBe(false)
    const text = lines(0, 3)
    writeFileSync(s.zstPath, zst(text))
    await until(() => hub.content(s.file) === text, 'mirrored once readable')
  })
})

describe('compressed transcripts: shutdown', () => {
  it('a pass still running at stop() decompresses nothing new and leaves no copy behind', async () => {
    const s = session('stop')
    const big = lines(0, 4000) // ~0.25 MB: the decompression takes a moment
    writeFileSync(s.zstPath, zst(big))
    const hub = new RawHub()
    hub.hold = true
    const { m, logs } = mirror(hub, s)
    m.bind(T, { harness: 'codex', nativeId: 'r7', path: s.plain })
    const pass = m.tick() // not started: a manual pass, as a shutdown race would leave one
    await m.stop()
    await pass
    await sleep(50)
    expect(existsSync(s.cache) ? readdirSync(s.cache) : []).toEqual([])
    expect(logs.filter((l) => /cannot read/.test(l))).toEqual([])
  })
})
