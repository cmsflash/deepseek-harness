// (1) A session's other transcript files (a driver's `extraFiles`: Claude subagents, older Codex rollouts) are mirrored
// raw under their own names, without events, and new ones are picked up. (2) The send backlog cap: while the socket
// holds `maxBacklogBytes` not yet sent, no file sends more, even when a welcome starts every file at once.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DaemonToHub, DiscoveredSession, RawChunk } from '@hub/protocol'
import { Mirror } from '../src/mirror.js'
import { HubStore, StoreError } from '../../store/src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'dextra-'))
const until = async (f: () => boolean, what = 'condition', ms = 8000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)) }
}
const lines = (tag: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `{"type":"x","f":"${tag}","n":${from + i},"pad":"${'z'.repeat(30)}"}\n`).join('')
const mirrors: Mirror[] = []
afterEach(async () => { for (const m of mirrors.splice(0)) await m.stop() })

/** Stores raw chunks, binds every discovered session to `t_<nativeId>`, answers raw frames (now, or when the test lets it). */
class Hub {
  store = new HubStore()
  sent: DaemonToHub[] = []
  m!: Mirror
  queue: DaemonToHub[] = [] // written to the "socket", not yet delivered
  hold = false
  send = (x: DaemonToHub) => {
    this.sent.push(x)
    if (this.hold) { this.queue.push(x); return true }
    this.deliver(x)
    return true
  }
  deliver(x: DaemonToHub) {
    if (x.t === 'native_discovered') {
      const id = `t_${x.native.nativeId}`
      if (!this.store.getThread(id)) this.store.createThread({ id, harness: x.native.harness, machineId: 'm' })
      queueMicrotask(() => this.m.bind(id, x.native))
    } else if (x.t === 'events') this.store.appendEvents(x.threadId, x.events)
    else if (x.t === 'raw') queueMicrotask(() => this.answer(x.chunk))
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
  content(threadId: string, file: string) { try { return this.store.readRaw(threadId, file).toString('utf8') } catch { return '' } }
  eventFiles() { return new Set(this.sent.flatMap((x) => (x.t === 'events' ? x.events.map((e) => e.key!.slice(0, e.key!.lastIndexOf('@'))) : []))) }
}
function driver(list: DiscoveredSession[]) {
  const d = { list, kind: 'claude-code' as const, available: async () => true, discover: async () => d.list,
    runTurn: async () => { throw new Error('not used') }, materialize: async () => { throw new Error('not used') } }
  return d
}

describe('extra files of a session', () => {
  it('mirrors them raw under their own names, without events; a new one is picked up; unbinding drops them', async () => {
    const dir = join(root, 'p1'); mkdirSync(join(dir, 's1', 'subagents', 'workflows', 'wf'), { recursive: true })
    const main = join(dir, 's1.jsonl'), sub = join(dir, 's1', 'subagents', 'agent-a.jsonl'), journal = join(dir, 's1', 'subagents', 'workflows', 'wf', 'journal.jsonl')
    writeFileSync(main, lines('main', 0, 30)); writeFileSync(sub, lines('sub', 0, 40)); writeFileSync(journal, lines('j', 0, 3))
    const hub = new Hub()
    const d = driver([{ native: { harness: 'claude-code', nativeId: 's1', path: main }, title: 'S1', updatedAt: '2026-11-26T00:00:00Z',
      extraFiles: [{ path: sub, file: 'subagents/agent-a.jsonl' }, { path: journal, file: 'subagents/workflows/wf/journal.jsonl' }] }])
    const m = new Mirror({ drivers: [d], send: hub.send, intervalMs: 10, discoverEveryMs: 1e15, useWatch: false, maxChunkBytes: 512, cacheDir: join(root, 'c1') })
    hub.m = m; mirrors.push(m)
    await m.discover()
    m.start()
    await until(() => hub.content('t_s1', 's1.jsonl') === lines('main', 0, 30) && hub.content('t_s1', 'subagents/agent-a.jsonl') === lines('sub', 0, 40)
      && hub.content('t_s1', 'subagents/workflows/wf/journal.jsonl') === lines('j', 0, 3), 'all three files')
    expect([...hub.eventFiles()]).toEqual(['s1.jsonl']) // events come from the session's own transcript only
    expect(hub.sent.filter((x) => x.t === 'native_discovered')).toHaveLength(1)

    // a new subagent file: discovery attaches it; the hub is not told again (nothing it shows changed)
    const sub2 = join(dir, 's1', 'subagents', 'agent-b.jsonl')
    writeFileSync(sub2, lines('sub2', 0, 5))
    d.list = [{ ...d.list[0]!, extraFiles: [...d.list[0]!.extraFiles!, { path: sub2, file: 'subagents/agent-b.jsonl' }] }]
    await m.discover()
    await until(() => hub.content('t_s1', 'subagents/agent-b.jsonl') === lines('sub2', 0, 5), 'new extra file')
    expect(hub.sent.filter((x) => x.t === 'native_discovered')).toHaveLength(1)
    // appended lines in an extra file follow, raw only
    writeFileSync(sub, lines('sub', 0, 42))
    await until(() => hub.content('t_s1', 'subagents/agent-a.jsonl') === lines('sub', 0, 42), 'appended extra lines')
    expect([...hub.eventFiles()]).toEqual(['s1.jsonl'])

    m.unbind('t_s1')
    expect(m.getOffset(sub)).toBe(Buffer.byteLength(lines('sub', 0, 42))) // the checkpoint stays
    const before = hub.sent.length
    writeFileSync(sub, lines('sub', 0, 50))
    await new Promise((r) => setTimeout(r, 80))
    expect(hub.sent.slice(before).filter((x) => x.t === 'raw')).toEqual([]) // no longer mirrored
  })
})

describe('send backlog cap', () => {
  it('no file sends while the socket holds the cap; all files finish once it drains', async () => {
    const dir = join(root, 'p2'); mkdirSync(dir)
    const N = 24
    const texts = Array.from({ length: N }, (_, i) => lines(`f${i}`, 0, 120)) // ~9 KB each, ~220 KB in all
    const list: DiscoveredSession[] = texts.map((t, i) => { const p = join(dir, `f${i}.jsonl`); writeFileSync(p, t); return { native: { harness: 'claude-code', nativeId: `f${i}`, path: p }, title: `f${i}`, updatedAt: 'x' } })
    const hub = new Hub()
    let queued = 0, peak = 0, frameMax = 0
    const size = (x: DaemonToHub) => Buffer.byteLength(JSON.stringify(x))
    const send = (x: DaemonToHub) => {
      const r = hub.send(x)
      if (hub.hold) { queued += size(x); frameMax = Math.max(frameMax, size(x)); peak = Math.max(peak, queued) }
      return r
    }
    const CAP = 16 * 1024
    const m = new Mirror({ drivers: [driver(list)], send, intervalMs: 10, discoverEveryMs: 1e15, useWatch: false, maxChunkBytes: 1024, cacheDir: join(root, 'c2'),
      backlog: () => queued, maxBacklogBytes: CAP })
    hub.m = m; mirrors.push(m)
    await m.discover()
    await until(() => list.every((s) => m.threadFor(s.native) !== undefined), 'bound')
    hub.hold = true // the "socket" stops sending
    m.onWelcome({}) // starts every file at once
    m.start()
    await until(() => m.waitingForRoom >= N - 4, 'files waiting for room')
    await new Promise((r) => setTimeout(r, 60))
    expect(peak).toBeGreaterThanOrEqual(CAP)
    expect(peak).toBeLessThan(CAP + 2 * frameMax) // one chunk (events + raw) over the cap at most
    // the network drains 4 KB every 5 ms
    const drain = setInterval(() => {
      let budget = 4096
      while (hub.queue.length && budget > 0) { const x = hub.queue.shift()!; const n = size(x); queued -= n; budget -= n; hub.deliver(x) }
    }, 5)
    try {
      await until(() => texts.every((t, i) => hub.content(`t_f${i}`, `f${i}.jsonl`) === t), 'every file mirrored', 15000)
    } finally { clearInterval(drain) }
    expect(peak).toBeLessThan(CAP + 2 * frameMax)
    await until(() => m.waitingForRoom === 0, 'waiting list emptied')
  })

  it('without a backlog source (or with an infinite cap) nothing waits', async () => {
    const dir = join(root, 'p3'); mkdirSync(dir)
    const p = join(dir, 'a.jsonl'); writeFileSync(p, lines('a', 0, 50))
    const hub = new Hub()
    const m = new Mirror({ drivers: [driver([{ native: { harness: 'claude-code', nativeId: 'a', path: p }, title: 'a', updatedAt: 'x' }])], send: hub.send, intervalMs: 10,
      discoverEveryMs: 1e15, useWatch: false, maxChunkBytes: 512, cacheDir: join(root, 'c3'), backlog: () => 10 ** 12, maxBacklogBytes: Infinity })
    hub.m = m; mirrors.push(m)
    await m.discover()
    m.start()
    await until(() => hub.content('t_a', 'a.jsonl') === lines('a', 0, 50), 'mirrored')
    expect(m.waitingForRoom).toBe(0)
  })
})
