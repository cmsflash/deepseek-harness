// Round 4 mirror delivery: raw_ack-gated checkpoints, resend after drops, raw_nack rewind, welcome rawEnds resume,
// stable event keys. The fake hub stores with the real @hub/store HubStore and answers like the round 4 hub.
import { describe, it, expect, afterEach } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Daemon } from '../src/daemon.js'
import { Mirror, type Converter } from '../src/mirror.js'
import { HubStore, StoreError } from '../../store/src/index.ts'
import type { DaemonToHub, HubToDaemon, HarnessDriver, NativeRef, RawChunk } from '@hub/protocol'

const dir = mkdtempSync(join(tmpdir(), 'dacks-'))
const T = 't_m'
const L = (n: number) => `{"n":${n}}\n` // 8 bytes for n < 10
const until = async (f: () => boolean, what = 'condition', ms = 5000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)) }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ckOffset = (ck: string, p: string): number => { try { return JSON.parse(readFileSync(ck, 'utf8'))[p]?.offset ?? 0 } catch { return 0 } }
let seq = 0
const fresh = (name: string) => { const p = join(dir, `${name}-${++seq}.jsonl`); return { p, ck: join(dir, `${name}-${seq}-ck.json`), file: `${name}-${seq}.jsonl` } }

/** One event per line; a line containing "two" yields two events (checks the #n part of keys). */
const conv: Converter = {
  convert: (_h, lines) => lines.flatMap((l) => {
    const ev = { body: { kind: 'message' as const, role: 'user' as const, content: [{ type: 'text' as const, text: l.line }] }, nativeOffset: l.offset }
    return l.line.includes('two') ? [ev, { body: { kind: 'state' as const, state: 'idle' as const }, nativeOffset: l.offset }] : [ev]
  }),
}

type Decision = 'answer' | 'hold' | 'drop-close' | 'store-close'

class AckHub {
  wss: WebSocketServer
  conns: DaemonToHub[][] = []
  sock?: WebSocket
  rawEnds = true
  refuse = false
  decide: (c: RawChunk, n: number) => Decision = () => 'answer'
  held: RawChunk[] = []
  answers: HubToDaemon[] = []
  rawCount = 0
  constructor(public store = new HubStore(), port = 0) {
    if (!store.getThread(T)) store.createThread({ id: T, harness: 'claude-code', machineId: 'm_test' })
    this.wss = new WebSocketServer({ port })
    this.wss.on('connection', (ws) => {
      if (this.refuse) { ws.terminate(); return }
      this.sock = ws
      const log: DaemonToHub[] = []
      this.conns.push(log)
      ws.on('message', (d) => {
        if (ws.readyState !== ws.OPEN) return // terminated: frames still buffered in this read are lost too
        const m = JSON.parse(String(d)) as DaemonToHub
        log.push(m)
        this.onMsg(ws, m)
      })
    })
  }
  get port() { return (this.wss.address() as AddressInfo).port }
  raws(conn?: number): RawChunk[] {
    const frames = conn === undefined ? this.conns.flat() : this.conns[conn] ?? []
    return frames.filter((m): m is Extract<DaemonToHub, { t: 'raw' }> => m.t === 'raw').map((m) => m.chunk)
  }
  keys(conn?: number): string[] {
    const frames = conn === undefined ? this.conns.flat() : this.conns[conn] ?? []
    return frames.filter((m): m is Extract<DaemonToHub, { t: 'events' }> => m.t === 'events').flatMap((m) => m.events.map((e) => String(e.key)))
  }
  send(m: HubToDaemon, ws = this.sock) { ws?.send(JSON.stringify(m)) }
  /** Store like the round 4 hub would, and return its answer. */
  answer(c: RawChunk): HubToDaemon {
    try {
      this.store.appendRaw(c)
      return { t: 'raw_ack', threadId: c.threadId, file: c.file, endOffset: c.startOffset + Buffer.byteLength(c.data) }
    } catch (e) {
      if (e instanceof StoreError) return { t: 'raw_nack', threadId: c.threadId, file: c.file, expected: this.store.rawEnd(c.threadId, c.file), error: e.code }
      throw e
    }
  }
  release() { const h = this.held; this.held = []; for (const c of h) { const a = this.answer(c); this.answers.push(a); this.send(a) } }
  private onMsg(ws: WebSocket, m: DaemonToHub) {
    switch (m.t) {
      case 'hello': {
        const ends = { [T]: Object.fromEntries(this.store.rawFiles(T).map((f) => [f.file, f.size])) }
        this.send({ t: 'welcome', machineId: m.machine.id, hubVersion: 'test', ...(this.rawEnds ? { rawEnds: ends } : {}) }, ws)
        return
      }
      case 'native_discovered': this.send({ t: 'thread_bind', threadId: T, native: m.native }, ws); return
      case 'events': this.store.appendEvents(m.threadId, m.events); return
      case 'raw': {
        const d = this.decide(m.chunk, this.rawCount++)
        if (d === 'hold') { this.held.push(m.chunk); return }
        if (d === 'drop-close') { ws.terminate(); return } // lost on the way: never stored, never answered
        const a = this.answer(m.chunk)
        if (d === 'store-close') { ws.terminate(); return } // stored, but the raw_ack is lost
        this.answers.push(a)
        this.send(a, ws)
      }
    }
  }
  texts() { return this.store.listEvents(T, 0, 1000).map((e) => (e.body.kind === 'message' ? (e.body.content[0] as { text: string }).text : e.body.kind)) }
  close() { for (const c of this.wss.clients) c.terminate(); return new Promise((r) => this.wss.close(() => r(null))) }
}

function discoverDriver(native: NativeRef): HarnessDriver {
  return {
    kind: 'claude-code', available: async () => true,
    discover: async () => [{ native, title: 'Mirrored', updatedAt: 'u1' }],
    runTurn: async () => ({ native }), materialize: async () => native,
  }
}
const mk = (hub: AckHub, native: NativeRef, ck: string, mirror: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  new Daemon({
    hubUrl: `ws://127.0.0.1:${hub.port}`, token: 'k', machineName: 'test', drivers: [discoverDriver(native)], converter: conv,
    mirror: { intervalMs: 15, discoverEveryMs: 0, checkpointPath: ck, useWatch: false, ...mirror },
    backoff: { initialMs: 10, maxMs: 30 }, ...extra,
  })

let hub: AckHub | undefined
const daemons: Daemon[] = []
afterEach(async () => { for (const d of daemons.splice(0)) await d.stop(); await hub?.close(); hub = undefined })
const start = async (d: Daemon) => { daemons.push(d); await d.start(); return d }

describe('raw_ack-gated checkpoints', () => {
  it('socket dropped after a raw frame, before its ack: checkpoint never passes it; after a daemon restart it is resent; event keys are stable', async () => {
    const { p, ck, file } = fresh('drop')
    writeFileSync(p, L(1) + L(2) + L(3))
    const native: NativeRef = { harness: 'claude-code', nativeId: 'drop', path: p }
    hub = new AckHub()
    const ckAtRaw: number[] = []
    hub.decide = (_c, n) => { ckAtRaw.push(ckOffset(ck, p)); if (n === 0) { hub!.refuse = true; return 'drop-close' } return 'answer' }
    const d1 = await start(mk(hub, native, ck, { maxChunkBytes: 16 })) // L1+L2 in chunk 1, L3 in chunk 2
    await until(() => hub!.rawCount >= 1, 'first raw')
    await until(() => !d1.connected, 'daemon sees the drop')
    await d1.stop()
    expect(hub.raws(0).map((c) => c.startOffset)).toEqual([0]) // chunk 2 never left: the socket was gone
    expect(ckOffset(ck, p)).toBe(0) // never passed the unacked chunk
    expect(hub.store.rawEnd(T, file)).toBe(0)
    const keys1 = hub.keys(0)
    expect(keys1).toEqual([`${file}@0#0`, `${file}@8#0`]) // events precede their raw frame
    expect(hub.texts()).toEqual(['{"n":1}', '{"n":2}'])

    // restart: a new daemon process on the same checkpoint file
    hub.refuse = false
    const d2 = await start(mk(hub, native, ck, { maxChunkBytes: 16 }))
    await until(() => hub!.store.rawEnd(T, file) === 24, 'all bytes stored')
    await until(() => ckOffset(ck, p) === 24, 'checkpoint after acks')
    const resent = hub.raws().slice(1)
    expect(resent[0]).toEqual(hub.raws(0)[0]) // the lost chunk, byte for byte
    expect(hub.store.readRaw(T, file).toString()).toBe(readFileSync(p, 'utf8'))
    expect(ckAtRaw.every((o) => o === 0 || o === 16)).toBe(true) // only ever an acked chunk end
    // same lines, same keys: the store dropped the repeats
    expect(hub.keys().filter((k) => keys1.includes(k)).length).toBe(4)
    expect(hub.texts()).toEqual(['{"n":1}', '{"n":2}', '{"n":3}'])
    expect(d2.mirror.inFlight(p)).toBe(0)
  })

  it('same daemon reconnecting after the drop resends from the checkpoint once (nothing replayed from the outbox)', async () => {
    const { p, ck, file } = fresh('recon')
    writeFileSync(p, L(1) + L(2))
    const native: NativeRef = { harness: 'claude-code', nativeId: 'recon', path: p }
    hub = new AckHub()
    hub.decide = (_c, n) => (n === 0 ? 'drop-close' : 'answer')
    const d = await start(mk(hub, native, ck))
    await until(() => hub!.store.rawEnd(T, file) === 16 && d.mirror.getOffset(p) === 16, 'resent and acked')
    expect(hub.conns.length).toBe(2)
    expect(hub.raws(1).map((c) => [c.startOffset, c.data])).toEqual([[0, L(1) + L(2)]])
    expect(hub.texts()).toEqual(['{"n":1}', '{"n":2}'])
  })

  it('stored but its ack lost: welcome rawEnds resumes at the hub end (one probe line resent, deduped)', async () => {
    const { p, ck, file } = fresh('lost')
    writeFileSync(p, L(1) + L(2))
    const native: NativeRef = { harness: 'claude-code', nativeId: 'lost', path: p }
    hub = new AckHub()
    hub.decide = (_c, n) => (n === 0 ? 'store-close' : 'answer')
    const d = await start(mk(hub, native, ck))
    await until(() => hub!.conns.length >= 2 && d.mirror.getOffset(p) === 16, 'resumed from rawEnds')
    expect(hub.store.rawEnd(T, file)).toBe(16)
    // the hub reported 16: the daemon resends only the line ending there (L2) as a probe, not the whole chunk
    expect(hub.raws(1).map((c) => c.startOffset)).toEqual([8])
    expect(hub.answers.at(-1)).toEqual({ t: 'raw_ack', threadId: T, file, endOffset: 16 })
    appendFileSync(p, L(3))
    await until(() => hub!.store.rawEnd(T, file) === 24 && d.mirror.getOffset(p) === 24, 'appended line')
    expect(hub.raws().at(-1)).toMatchObject({ startOffset: 16, data: L(3) })
    expect(hub.texts()).toEqual(['{"n":1}', '{"n":2}', '{"n":3}'])
  })

  it('without rawEnds the unconfirmed chunk is resent whole and the hub dedupes it', async () => {
    const { p, ck, file } = fresh('noends')
    writeFileSync(p, L(1) + L(2))
    const native: NativeRef = { harness: 'claude-code', nativeId: 'noends', path: p }
    hub = new AckHub()
    hub.rawEnds = false
    hub.decide = (_c, n) => (n === 0 ? 'store-close' : 'answer')
    const d = await start(mk(hub, native, ck))
    await until(() => d.mirror.getOffset(p) === 16, 'acked')
    expect(hub.raws().map((c) => c.startOffset)).toEqual([0, 0])
    expect(hub.store.readRaw(T, file).toString()).toBe(L(1) + L(2))
    expect(hub.texts()).toEqual(['{"n":1}', '{"n":2}'])
  })
})

describe('raw_nack and rawEnds rewinds', () => {
  it('nack: daemon checkpoint ahead of the hub (no rawEnds) -> rewinds to `expected`, resends, converges', async () => {
    const { p, ck, file } = fresh('nack')
    writeFileSync(p, L(1) + L(2) + L(3))
    const ino = statSync(p).ino
    writeFileSync(ck, JSON.stringify({ [p]: { offset: 16, inode: ino, threadId: T } })) // daemon believes L1+L2 shipped
    const store = new HubStore()
    store.createThread({ id: T, harness: 'claude-code', machineId: 'm_test' })
    store.appendRaw({ threadId: T, file, startOffset: 0, data: L(1) }) // hub has only L1
    hub = new AckHub(store)
    hub.rawEnds = false
    const logs: string[] = []
    const d = await start(mk(hub, { harness: 'claude-code', nativeId: 'nack', path: p }, ck, {}, { log: (s: string) => logs.push(s) }))
    await until(() => ckOffset(ck, p) === 24, 'converged')
    expect(hub.answers[0]).toEqual({ t: 'raw_nack', threadId: T, file, expected: 8, error: 'raw_gap' })
    // [16,24) rejected; rewind to 8, probe line L1 [0,8) resent first, deduped, then L2, L3 appended
    expect(hub.raws().map((c) => c.startOffset)).toEqual([16, 0])
    expect(hub.store.readRaw(T, file).toString()).toBe(L(1) + L(2) + L(3))
    expect(ckOffset(ck, p)).toBe(24)
    expect(logs.some((l) => l.includes('rejected: raw_gap; resending from 8'))).toBe(true)
    // L3's event went out twice (before and after the rewind) under one key and was stored once
    expect(hub.keys().filter((k) => k === `${file}@16#0`)).toHaveLength(2)
    expect([...hub.texts()].sort()).toEqual(['{"n":1}', '{"n":2}', '{"n":3}'])
  })

  it('nacks answering chunks sent before the rewind are ignored (one rewind, not one per chunk)', async () => {
    const { p, ck, file } = fresh('stale')
    writeFileSync(p, L(1) + L(2) + L(3) + L(4))
    writeFileSync(ck, JSON.stringify({ [p]: { offset: 16, inode: statSync(p).ino, threadId: T } }))
    const store = new HubStore()
    store.createThread({ id: T, harness: 'claude-code', machineId: 'm_test' })
    store.appendRaw({ threadId: T, file, startOffset: 0, data: L(1) })
    hub = new AckHub(store)
    hub.rawEnds = false
    const d = await start(mk(hub, { harness: 'claude-code', nativeId: 'stale', path: p }, ck, { maxChunkBytes: 8 }))
    await until(() => d.mirror.getOffset(p) === 32, 'converged')
    // [16,24) and [24,32) both nacked with expected 8; the daemon rewound once: probe L1, then L2..L4
    expect(hub.raws().map((c) => c.startOffset)).toEqual([16, 24, 0, 8, 16, 24])
    expect(hub.answers.filter((a) => a.t === 'raw_nack')).toHaveLength(2)
    expect(hub.store.readRaw(T, file).toString()).toBe(readFileSync(p, 'utf8'))
  })

  it('welcome rawEnds below the checkpoint (restored hub): resumes from the hub end before sending anything', async () => {
    const { p, ck, file } = fresh('restored')
    writeFileSync(p, L(1) + L(2) + L(3))
    writeFileSync(ck, JSON.stringify({ [p]: { offset: 24, inode: statSync(p).ino, threadId: T } }))
    const store = new HubStore()
    store.createThread({ id: T, harness: 'claude-code', machineId: 'm_test' })
    store.appendRaw({ threadId: T, file, startOffset: 0, data: L(1) + L(2) })
    hub = new AckHub(store)
    const d = await start(mk(hub, { harness: 'claude-code', nativeId: 'restored', path: p }, ck))
    await until(() => hub!.store.rawEnd(T, file) === 24 && d.mirror.getOffset(p) === 24, 'converged')
    expect(hub.answers.some((a) => a.t === 'raw_nack')).toBe(false) // in order: no gap ever reached the hub
    expect(hub.raws().map((c) => c.startOffset)).toEqual([8]) // probe L2, then L3
    expect(hub.texts()).toEqual(['{"n":2}', '{"n":3}']) // events of L1 were never sent; L2 (probe) and L3 now
  })

  it('a hub copy that differs (raw_overlap) stops that file instead of looping, and says why', async () => {
    const { p, ck, file } = fresh('diff')
    writeFileSync(p, L(1) + L(2))
    const store = new HubStore()
    store.createThread({ id: T, harness: 'claude-code', machineId: 'm_test' })
    store.appendRaw({ threadId: T, file, startOffset: 0, data: L(7) + L(8) + L(9) })
    hub = new AckHub(store)
    hub.rawEnds = false
    const logs: string[] = []
    const d = await start(mk(hub, { harness: 'claude-code', nativeId: 'diff', path: p }, ck, {}, { log: (s: string) => logs.push(s) }))
    await until(() => !!d.mirror.divergedReason(p), 'diverged')
    await sleep(100)
    expect(hub.raws()).toHaveLength(1)
    expect(d.mirror.divergedReason(p)).toMatch(/raw_overlap/)
    expect(logs.filter((l) => l.includes('stopped'))).toHaveLength(1)
    expect(ckOffset(ck, p)).toBe(0)
  })
})

describe('flow control and rewrites', () => {
  it('stops at maxInFlightBytes of unconfirmed raw and continues when acks arrive', async () => {
    const { p, ck, file } = fresh('window')
    writeFileSync(p, [1, 2, 3, 4, 5, 6].map(L).join(''))
    hub = new AckHub()
    let holding = true
    hub.decide = () => (holding ? 'hold' : 'answer')
    const d = await start(mk(hub, { harness: 'claude-code', nativeId: 'window', path: p }, ck, { maxChunkBytes: 8, maxInFlightBytes: 20 }))
    await until(() => hub!.rawCount === 3, 'three chunks')
    await sleep(100)
    expect(hub.rawCount).toBe(3) // 24 bytes unconfirmed >= 20
    expect(d.mirror.inFlight(p)).toBe(24)
    expect(ckOffset(ck, p)).toBe(0)
    holding = false
    hub.release()
    await until(() => d.mirror.getOffset(p) === 48, 'all acked')
    expect(hub.store.readRaw(T, file).toString()).toBe(readFileSync(p, 'utf8'))
    expect(hub.raws().map((c) => c.startOffset)).toEqual([0, 8, 16, 24, 32, 40])
  })

  it('a file rewritten while chunks are unconfirmed: late answers about the old bytes are ignored, then it is re-verified from 0', async () => {
    const { p, ck, file } = fresh('rewrite')
    writeFileSync(p, L(1) + L(2))
    hub = new AckHub()
    hub.decide = (_c, n) => (n === 0 ? 'hold' : 'answer')
    const d = await start(mk(hub, { harness: 'claude-code', nativeId: 'rewrite', path: p }, ck, { resetQuietMs: 300 }))
    await until(() => hub!.rawCount === 1, 'first chunk')
    writeFileSync(p, '{"x":"two"}\n') // truncated and rewritten, same inode
    await sleep(80)
    // the hub now answers the old chunk: inside the quiet period this must not confirm anything about the new file
    hub.send({ t: 'raw_ack', threadId: T, file, endOffset: 16 })
    await sleep(60)
    expect(d.mirror.getOffset(p)).toBe(0)
    expect(hub.rawCount).toBe(1)
    await until(() => d.mirror.getOffset(p) === 12, 'new content acked')
    expect(hub.raws().at(-1)).toEqual({ threadId: T, file, startOffset: 0, data: '{"x":"two"}\n' })
    // caught up: re-verification done, and the checkpoint says so
    await until(() => { const e = JSON.parse(readFileSync(ck, 'utf8'))[p]; return e.offset === 12 && e.verify === undefined }, 'verify cleared')
    expect(hub.keys().slice(-2)).toEqual([`${file}@0#0`, `${file}@0#1`]) // two events from one line
  })
})

describe('materialize offset mapping', () => {
  it('a driver that changes the file length: appended lines continue the hub copy at hub offsets', async () => {
    const id = `mat${++seq}`
    const file = `${id}.jsonl`
    const local = join(dir, `${id}-local`, file)
    const ck = join(dir, `${id}-ck.json`)
    const store = new HubStore()
    store.createThread({ id: T, harness: 'claude-code', machineId: 'm_other' })
    const orig = '{"cwd":"/a"}\n{"cwd":"/a"}\n' // 26 bytes on the hub
    store.appendRaw({ threadId: T, file, startOffset: 0, data: orig })
    hub = new AckHub(store)
    const native: NativeRef = { harness: 'claude-code', nativeId: id, cwd: '/a' }
    const drv: HarnessDriver = {
      kind: 'claude-code', available: async () => true, discover: async () => [], runTurn: async () => ({ native }),
      async materialize(a) {
        const { mkdirSync } = await import('node:fs')
        mkdirSync(join(dir, `${id}-local`), { recursive: true })
        writeFileSync(local, a.files[0]!.data.replaceAll('"/a"', '"/longer/path"')) // 46 bytes locally
        return { ...a.native, cwd: a.cwd, path: local }
      },
    }
    const fetchRaw = (async (url: string | URL) => {
      const u = new URL(String(url))
      return new Response(new Uint8Array(store.readRaw(T, u.searchParams.get('file')!, Number(u.searchParams.get('from')))))
    }) as typeof fetch
    const d = await start(new Daemon({ hubUrl: `ws://127.0.0.1:${hub.port}`, token: 'k', machineName: 'test', drivers: [drv], converter: conv,
      fetch: fetchRaw, mirror: { intervalMs: 15, discoverEveryMs: 1e9, checkpointPath: ck, useWatch: false }, backoff: { initialMs: 10, maxMs: 30 } }))
    await until(() => d.connected, 'connected')
    hub.send({ t: 'materialize', reqId: 'mz', threadId: T, harness: 'claude-code', native, files: [{ file, fromSeqRawUrl: `/api/threads/${T}/raw?file=${file}&from=0` }], cwd: '/longer/path' })
    await until(() => hub!.conns[0]!.some((m) => m.t === 'materialized'), 'materialized')
    expect(statSync(local).size).toBe(46)
    await until(() => ckOffset(ck, local) === 46, 'checkpoint after materialize')
    expect(JSON.parse(readFileSync(ck, 'utf8'))[local]).toMatchObject({ offset: 46, base: { local: 46, hub: 26 }, threadId: T, floor: 46 })
    await sleep(60)
    expect(hub.raws()).toEqual([]) // nothing re-shipped: the hub has it
    appendFileSync(local, L(4))
    await until(() => hub!.store.rawEnd(T, file) === 34, 'appended at the hub end')
    expect(hub.raws()).toEqual([{ threadId: T, file, startOffset: 26, data: L(4) }])
    expect(hub.keys()).toEqual([`${file}@26#0`])
    expect(hub.store.listEvents(T)[0]!.nativeOffset).toBe(26)
    await until(() => d.mirror.getOffset(local) === 54, 'acked, mapped back to local')
    // restart: the hub reports 34 (hub offsets), which maps to local 54: nothing resent
    await d.stop()
    const before = hub.raws().length
    const d2 = await start(new Daemon({ hubUrl: `ws://127.0.0.1:${hub.port}`, token: 'k', machineName: 'test', drivers: [drv], converter: conv,
      mirror: { intervalMs: 15, discoverEveryMs: 1e9, checkpointPath: ck, useWatch: false }, backoff: { initialMs: 10, maxMs: 30 } }))
    await until(() => d2.connected, 'reconnected')
    d2.mirror.bind(T, { ...native, path: local })
    appendFileSync(local, L(5))
    await until(() => hub!.store.rawEnd(T, file) === 42, 'second append')
    expect(hub.raws().slice(before)).toEqual([{ threadId: T, file, startOffset: 34, data: L(5) }])
  })
})

describe('Mirror unit: keys and acks', () => {
  it('event keys are "<file>@<line offset>#<n>" and identical when the same lines are resent', async () => {
    const { p, file } = fresh('keys')
    writeFileSync(p, L(1) + '{"t":"two"}\n')
    const sent: DaemonToHub[] = []
    const m = new Mirror({ drivers: [], send: (x) => sent.push(x), converter: conv, discoverEveryMs: 1e9 })
    m.bind(T, { harness: 'claude-code', nativeId: 'keys', path: p })
    await m.tick()
    const first = sent.flatMap((x) => (x.t === 'events' ? x.events.map((e) => e.key) : []))
    expect(first).toEqual([`${file}@0#0`, `${file}@8#0`, `${file}@8#1`])
    expect(sent.map((x) => x.t)).toEqual(['events', 'raw'])
    sent.length = 0
    m.onRawNack({ t: 'raw_nack', threadId: T, file, expected: 0, error: 'raw_gap' }) // the hub lost it all
    await m.tick()
    expect(sent.flatMap((x) => (x.t === 'events' ? x.events.map((e) => e.key) : []))).toEqual(first)
  })
  it('acks for offsets that are neither sent chunk ends nor line boundaries do not move the checkpoint', async () => {
    const { p, file } = fresh('bogus')
    writeFileSync(p, L(1) + L(2))
    const sent: DaemonToHub[] = []
    const m = new Mirror({ drivers: [], send: (x) => sent.push(x), discoverEveryMs: 1e9, maxChunkBytes: 8 })
    m.bind(T, { harness: 'claude-code', nativeId: 'bogus', path: p })
    await m.tick()
    m.onRawAck({ t: 'raw_ack', threadId: T, file, endOffset: 5 })
    expect(m.getOffset(p)).toBe(0)
    m.onRawAck({ t: 'raw_ack', threadId: 't_other', file, endOffset: 8 })
    expect(m.getOffset(p)).toBe(0)
    m.onRawAck({ t: 'raw_ack', threadId: T, file, endOffset: 8 })
    expect(m.getOffset(p)).toBe(8)
    m.onRawAck({ t: 'raw_ack', threadId: T, file, endOffset: 16 })
    expect(m.getOffset(p)).toBe(16)
    expect(existsSync(p)).toBe(true)
  })
})
