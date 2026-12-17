import { describe, expect, it } from 'vitest'
import type { Thread, ThreadEvent } from '@hub/protocol'
import { applyEvents, buildTree, emptyView, flattenTree, hasGap } from '../src/reducer'
import { HubApi, LiveSocket } from '../src/api'

const ev = (seq: number): ThreadEvent => ({ threadId: 't1', seq, at: '', body: { kind: 'message', role: 'assistant', content: [{ type: 'text', text: `m${seq}` }] } })
const texts = (v: ReturnType<typeof emptyView>) => v.items.map((i) => (i.k === 'msg' && i.blocks[0]?.type === 'text' ? i.blocks[0].text : '?'))

describe('seq gap safety', () => {
  it('holds events past a gap and applies them when the late replay arrives (no loss)', () => {
    let v = applyEvents(emptyView(), [ev(1), ev(2)])
    v = applyEvents(v, [ev(5)]) // live fan-out raced ahead of the replay of 3..4
    expect(v.lastSeq).toBe(2)
    expect(hasGap(v)).toBe(true)
    v = applyEvents(v, [ev(3), ev(4)])
    expect(v.lastSeq).toBe(5)
    expect(hasGap(v)).toBe(false)
    expect(texts(v)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    expect(applyEvents(v, [ev(4), ev(5)])).toBe(v)
  })
  it('base mode lets an empty view start from an offline snapshot not beginning at 1', () => {
    expect(applyEvents(emptyView(), [ev(10), ev(11)]).lastSeq).toBe(0)
    const v = applyEvents(emptyView(), [ev(10), ev(11)], { base: true })
    expect(v.lastSeq).toBe(11)
    expect(texts(v)).toEqual(['m10', 'm11'])
  })
})

class FakeWS {
  static all: FakeWS[] = []
  readyState = 0
  sent: unknown[] = []
  onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void; onerror?: () => void
  constructor(public url: string) { FakeWS.all.push(this) }
  send(s: string) { this.sent.push(JSON.parse(s)) }
  close() { this.readyState = 3; this.onclose?.() }
  open() { this.readyState = 1; this.onopen?.() }
}

describe('LiveSocket resume point', () => {
  it('does not resume past a gap; ack moves it forward', () => {
    FakeWS.all = []
    const s = new LiveSocket('ws://x/ws', { onEvents: () => {} }, FakeWS as unknown as new (u: string) => WebSocket)
    s.start(); FakeWS.all[0]!.open()
    s.subscribe('t1', 2)
    s.handle({ t: 'events', threadId: 't1', events: [ev(5)] })
    expect(s.lastSeq('t1')).toBe(2)
    s.handle({ t: 'events', threadId: 't1', events: [ev(3), ev(4)] })
    expect(s.lastSeq('t1')).toBe(4)
    s.ack('t1', 5)
    expect(s.lastSeq('t1')).toBe(5)
    s.ack('t1', 1)
    expect(s.lastSeq('t1')).toBe(5)
    s.stop()
  })
})

describe('HubApi.allEvents', () => {
  it('pages until a short page', async () => {
    const urls: string[] = []
    const api = new HubApi({ base: 'http://h', fetch: async (url: string) => {
      urls.push(url)
      const after = Number(new URL(url).searchParams.get('after'))
      const evs = [1, 2].map((d) => after + d).filter((n) => n <= 5).map(ev)
      return new Response(JSON.stringify(evs))
    } })
    const all = await api.allEvents('t1', 0, 2)
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
    expect(urls.length).toBe(3)
  })
})

describe('buildTree cycles', () => {
  it('keeps threads in a parentId cycle visible', () => {
    const th = (id: string, parentId?: string): Thread => ({ id, title: id, harness: 'server', machineId: 'm_hub', parentId, state: 'idle', origin: 'hub', lastSeq: 0, createdAt: '', updatedAt: '' })
    const rows = flattenTree(buildTree([th('a', 'b'), th('b', 'a'), th('c', 'a')]))
    expect(rows.map((r) => r.thread.id).sort()).toEqual(['a', 'b', 'c'])
  })
})
