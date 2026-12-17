// Sessions archived in Codex (D12 B): discovery reports them with `archived: true`, and Codex moves a rollout between
// sessions/YYYY/MM/DD/ and archived_sessions/ when it is archived or unarchived (same name, same bytes). The mirror
// follows the file to its new folder from where it was: nothing is sent again, a finished compressed file is not decoded
// again, and the first read after a move resends one line so the hub compares it. The fake hub stores with HubStore.
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import type { DaemonToHub, HarnessDriver, NativeRef, RawChunk } from '@hub/protocol'
import { Mirror } from '../src/mirror.js'
import { HubStore, StoreError } from '../../store/src/index.ts'

const T = 't_a'
const root = mkdtempSync(join(tmpdir(), 'darch-'))
const until = async (f: () => boolean, what = 'condition', ms = 5000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)) }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `{"type":"event_msg","n":${from + i},"pad":"${'y'.repeat(40)}"}\n`).join('')
const zst = (text: string) => zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const bytes = (s: string) => Buffer.byteLength(s)
let seq = 0
/** A Codex home with both folders and one rollout name. */
function home() {
  const d = join(root, `h${++seq}`)
  const name = `rollout-2026-07-09T19-33-09-thr${seq}.jsonl`
  const active = join(d, 'sessions', '2026', '07', '09', name)
  const archived = join(d, 'archived_sessions', name)
  mkdirSync(join(d, 'sessions', '2026', '07', '09'), { recursive: true })
  mkdirSync(join(d, 'archived_sessions'))
  return { name, active, archived, ck: join(d, 'ck.json'), cache: join(d, 'cache'), id: `thr${seq}` }
}

class RawHub {
  store = new HubStore()
  sent: DaemonToHub[] = []
  m!: Mirror
  constructor() { this.store.createThread({ id: T, harness: 'codex', machineId: 'm_test' }) }
  send = (x: DaemonToHub) => {
    this.sent.push(x)
    if (x.t === 'events') this.store.appendEvents(x.threadId, x.events)
    if (x.t === 'raw') queueMicrotask(() => this.answer(x.chunk))
    return true
  }
  answer(c: RawChunk) {
    try {
      this.store.appendRaw(c)
      this.m.onRawAck({ t: 'raw_ack', threadId: c.threadId, file: c.file, endOffset: c.startOffset + bytes(c.data) })
    } catch (e) {
      if (!(e instanceof StoreError)) throw e
      this.m.onRawNack({ t: 'raw_nack', threadId: c.threadId, file: c.file, expected: this.store.rawEnd(c.threadId, c.file), error: e.code })
    }
  }
  content(file: string) { return this.store.readRaw(T, file).toString('utf8') }
  rawSent(file: string) { return this.sent.flatMap((x) => (x.t === 'raw' && x.chunk.file === file ? [x.chunk] : [])) }
  discovered() { return this.sent.flatMap((x) => (x.t === 'native_discovered' ? [x] : [])) }
}

/** A driver whose discover() returns whatever the test sets. */
function driver() {
  const d = {
    list: [] as { native: NativeRef; title: string; updatedAt: string; archived?: boolean }[],
    kind: 'codex' as const,
    available: async () => true,
    discover: async () => d.list,
    runTurn: async () => { throw new Error('not used') },
    materialize: async () => { throw new Error('not used') },
  }
  return d
}

const mirrors: Mirror[] = []
afterEach(async () => { for (const m of mirrors.splice(0)) await m.stop() })
function mirror(hub: RawHub, h: ReturnType<typeof home>, drivers: HarnessDriver[] = []) {
  const logs: string[] = []
  const m = new Mirror({
    drivers, send: hub.send, checkpointPath: h.ck, cacheDir: h.cache, discoverEveryMs: 1e15, intervalMs: 10,
    useWatch: false, maxChunkBytes: 256, maxInFlightBytes: 1024, log: (x) => logs.push(x),
  })
  hub.m = m
  mirrors.push(m)
  return { m, logs }
}
const checkpoints = (h: ReturnType<typeof home>) => JSON.parse(readFileSync(h.ck, 'utf8'))

describe('sessions archived in Codex', () => {
  it('discovery sends the archived mark, and again when only the mark or the folder changes', async () => {
    const h = home()
    const hub = new RawHub()
    const d = driver()
    const { m } = mirror(hub, h, [d])
    const at = '2026-07-09T19:40:00.000Z'
    d.list = [{ native: { harness: 'codex', nativeId: h.id, path: h.archived }, title: 'old', updatedAt: at, archived: true }]
    await m.discover()
    await m.discover() // unchanged: not sent again
    expect(hub.discovered()).toEqual([{ t: 'native_discovered', native: d.list[0]!.native, title: 'old', updatedAt: at, archived: true, threadId: undefined }])
    d.list = [{ ...d.list[0]!, archived: false }]
    await m.discover()
    d.list = [{ ...d.list[0]!, native: { ...d.list[0]!.native, path: h.active } }]
    await m.discover()
    expect(hub.discovered().map((x) => [x.archived, x.native.path])).toEqual([[true, h.archived], [false, h.archived], [false, h.active]])
  })

  it('archived (moved and compressed): mirroring follows the file without sending or decoding it again', async () => {
    const h = home()
    const text = lines(0, 40)
    writeFileSync(`${h.active}.zst`, zst(text))
    const hub = new RawHub()
    const d = driver()
    const { m, logs } = mirror(hub, h, [d])
    m.bind(T, { harness: 'codex', nativeId: h.id, path: h.active })
    m.start()
    await until(() => hub.content(h.name) === text && !m.compressedOpen(h.active), 'first pass')
    await m.flush()
    const before = checkpoints(h)[h.active]
    expect(before).toMatchObject({ offset: bytes(text), zst: { plain: bytes(text) } })

    renameSync(`${h.active}.zst`, `${h.archived}.zst`) // codex archive: same file, other folder
    chmodSync(`${h.archived}.zst`, 0o000) // decoding it again would fail and be logged
    hub.sent.length = 0
    d.list = [{ native: { harness: 'codex', nativeId: h.id, path: h.archived }, title: 't', updatedAt: '2026-07-09T19:40:00.000Z', archived: true }]
    await m.discover()
    await sleep(100)
    await m.flush()
    expect(hub.rawSent(h.name)).toEqual([])
    expect(logs.join('\n')).not.toMatch(/cannot read|again from 0/)
    expect(logs.join('\n')).toMatch(/moved to .*archived_sessions/)
    const after = checkpoints(h)
    expect(after[h.active]).toBeUndefined()
    expect(after[h.archived]).toMatchObject({ offset: before.offset, zst: before.zst, threadId: T })
    expect(hub.discovered()).toEqual([expect.objectContaining({ archived: true, threadId: T })])
    chmodSync(`${h.archived}.zst`, 0o600)

    // unarchived and resumed: back in sessions/, plain, with new lines; the hub compares the last line first
    renameSync(`${h.archived}.zst`, `${h.active}.zst`)
    d.list = [{ ...d.list[0]!, native: { harness: 'codex', nativeId: h.id, path: h.active }, archived: false }]
    await m.discover()
    const more = text + lines(40, 45)
    writeFileSync(h.active, more)
    rmSync(`${h.active}.zst`)
    await until(() => hub.content(h.name) === more, 'continued after unarchive')
    const sent = hub.rawSent(h.name)
    expect(sent[0]!.startOffset).toBe(bytes(lines(0, 39)))
    expect(sent.reduce((n, c) => n + bytes(c.data), 0)).toBe(bytes(lines(39, 45)))
    expect(m.divergedReason(h.active)).toBeUndefined()
  })

  it('a plain session moved to another folder continues at its offset after one probe line', async () => {
    const h = home()
    const text = lines(0, 12)
    writeFileSync(h.active, text)
    const hub = new RawHub()
    const d = driver()
    const { m } = mirror(hub, h, [d])
    m.bind(T, { harness: 'codex', nativeId: h.id, path: h.active })
    m.start()
    await until(() => hub.content(h.name) === text, 'first pass')
    hub.sent.length = 0
    renameSync(h.active, h.archived)
    d.list = [{ native: { harness: 'codex', nativeId: h.id, path: h.archived }, title: 't', updatedAt: 'x', archived: true }]
    await m.discover()
    await until(() => hub.rawSent(h.name).length > 0, 'probe line')
    await sleep(50)
    expect(hub.rawSent(h.name).map((c) => [c.startOffset, c.data])).toEqual([[bytes(lines(0, 11)), lines(11, 12)]])
    appendFileSync(h.archived, lines(12, 14))
    await until(() => hub.content(h.name) === lines(0, 14), 'appended at the new folder')
    expect(m.getOffset(h.archived)).toBe(bytes(lines(0, 14)))
  })

  it('moved while the daemon was stopped: the checkpoint under the old folder is taken over', async () => {
    const h = home()
    const text = lines(0, 25)
    writeFileSync(`${h.active}.zst`, zst(text))
    const hub = new RawHub()
    const a = mirror(hub, h)
    a.m.bind(T, { harness: 'codex', nativeId: h.id, path: h.active })
    a.m.start()
    await until(() => hub.content(h.name) === text && !a.m.compressedOpen(h.active), 'first pass')
    await a.m.stop()

    renameSync(`${h.active}.zst`, `${h.archived}.zst`)
    chmodSync(`${h.archived}.zst`, 0o000)
    hub.sent.length = 0
    const b = mirror(hub, h)
    b.m.bind(T, { harness: 'codex', nativeId: h.id, path: h.archived }) // what the hub binds after discovery
    b.m.onWelcome({ [T]: { [h.name]: bytes(text) } })
    b.m.start()
    await sleep(120)
    await b.m.flush()
    expect(b.logs.join('\n')).not.toMatch(/cannot read/)
    expect(hub.rawSent(h.name)).toEqual([])
    const cps = checkpoints(h)
    expect(cps[h.active]).toBeUndefined()
    expect(cps[h.archived]).toMatchObject({ offset: bytes(text), zst: { plain: bytes(text) } })
    chmodSync(`${h.archived}.zst`, 0o600)
  })

  it('a file that is gone (moved, not rediscovered yet) keeps its position instead of starting over', async () => {
    const h = home()
    const text = lines(0, 8)
    writeFileSync(h.active, text)
    const hub = new RawHub()
    const { m, logs } = mirror(hub, h)
    m.bind(T, { harness: 'codex', nativeId: h.id, path: h.active })
    m.start()
    await until(() => hub.content(h.name) === text, 'first pass')
    renameSync(h.active, h.archived)
    await sleep(100)
    expect(m.getOffset(h.active)).toBe(bytes(text))
    expect(logs.join('\n')).not.toMatch(/again from 0/)
    renameSync(h.archived, h.active) // back where it was (same inode): carries on
    appendFileSync(h.active, lines(8, 9))
    await until(() => hub.content(h.name) === lines(0, 9), 'continued')
  })

  it('a moved file that does not end a line where the hub copy ends stops mirroring with a reason', async () => {
    const h = home()
    const text = lines(0, 6)
    writeFileSync(h.active, text)
    const hub = new RawHub()
    const d = driver()
    const { m } = mirror(hub, h, [d])
    m.bind(T, { harness: 'codex', nativeId: h.id, path: h.active })
    m.start()
    await until(() => hub.content(h.name) === text, 'first pass')
    writeFileSync(h.archived, 'z'.repeat(bytes(text) + 10) + '\n') // not the same session
    rmSync(h.active)
    d.list = [{ native: { harness: 'codex', nativeId: h.id, path: h.archived }, title: 't', updatedAt: 'x', archived: true }]
    await m.discover()
    await until(() => !!m.divergedReason(h.archived), 'stopped')
    expect(m.divergedReason(h.archived)).toMatch(/no line end/)
    expect(hub.content(h.name)).toBe(text) // the hub keeps its copy
  })
})
