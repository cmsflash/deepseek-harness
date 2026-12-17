import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLines, Mirror, harnessConverter, type Converter } from '../src/mirror.js'
import type { DaemonToHub, HarnessDriver } from '@hub/protocol'
import { ackAll } from './helpers.js'

const dir = mkdtempSync(join(tmpdir(), 'mir-'))

describe('readLines', () => {
  it('returns only complete lines and handles truncation', async () => {
    const p = join(dir, 'a.jsonl')
    writeFileSync(p, '{"a":1}\n{"b":2}\n{"partial"')
    const r = await readLines(p, 0)
    expect(r.lines.map((l) => l.line)).toEqual(['{"a":1}', '{"b":2}'])
    expect(r.lines[1]!.offset).toBe(8)
    expect(r.nextOffset).toBe(16)
    const r2 = await readLines(p, r.nextOffset)
    expect(r2.data).toBe('')
    appendFileSync(p, ':3}\n')
    const r3 = await readLines(p, r.nextOffset)
    expect(r3.lines.map((l) => l.line)).toEqual(['{"partial":3}'])
    writeFileSync(p, 'x\n')
    const r4 = await readLines(p, 100)
    expect(r4.reset).toBe(true)
    expect(r4.data).toBe('x\n')
  })
  it('caps chunk size but always returns a whole long line', async () => {
    const p = join(dir, 'big.jsonl')
    writeFileSync(p, 'a'.repeat(50) + '\n' + 'b\n')
    const r = await readLines(p, 0, 10)
    expect(r.lines.map((l) => l.line)).toEqual(['a'.repeat(50)])
    const r2 = await readLines(p, r.nextOffset, 10)
    expect(r2.data).toBe('b\n')
  })
})

describe('Mirror', () => {
  it('discovers, then tails bound transcripts into raw + events, with checkpoint and event floor', async () => {
    const p = join(dir, 's1.jsonl')
    writeFileSync(p, '{"n":1}\n')
    const native = { harness: 'claude-code' as const, nativeId: 's1', path: p }
    const driver: HarnessDriver = {
      kind: 'claude-code', available: async () => true,
      discover: async () => [{ native, title: 'S1', updatedAt: '2026-11-25T00:00:00Z' }],
      runTurn: async () => ({ native }), materialize: async () => native,
    }
    const sent: DaemonToHub[] = []
    const conv: Converter = { convert: (_h, lines) => lines.map((l) => ({ body: { kind: 'message', role: 'user', content: [{ type: 'text', text: l.line }] }, nativeOffset: l.offset })) }
    const ck = join(dir, 'ck.json')
    const m = new Mirror({ drivers: [driver], send: (x) => sent.push(x), converter: conv, checkpointPath: ck, discoverEveryMs: 0 })
    await m.tick()
    expect(sent).toEqual([{ t: 'native_discovered', native, title: 'S1', updatedAt: '2026-11-25T00:00:00Z', archived: false, threadId: undefined }])
    m.bind('t_1', { harness: 'claude-code', nativeId: 's1' }) // path filled from discovery
    await m.tick()
    const raw = sent.find((x) => x.t === 'raw') as any
    expect(raw.chunk).toEqual({ threadId: 't_1', file: 's1.jsonl', startOffset: 0, data: '{"n":1}\n' })
    const ev = sent.find((x) => x.t === 'events') as any
    expect(ev.events[0].body.content[0].text).toBe('{"n":1}')
    // round 4: the checkpoint moves only when the hub confirms the chunk
    expect(JSON.parse(readFileSync(ck, 'utf8'))[p].offset).toBe(0)
    ackAll(m, sent); await m.flush()
    expect(JSON.parse(readFileSync(ck, 'utf8'))[p].offset).toBe(8)
    // event floor: raw shipped, events suppressed for lines below floor
    appendFileSync(p, '{"n":2}\n{"n":3}\n')
    m.setEventFloor(p, 16)
    sent.length = 0
    await m.tick()
    expect((sent.find((x) => x.t === 'raw') as any).chunk.startOffset).toBe(8)
    const ev2 = sent.filter((x) => x.t === 'events') as any[]
    expect(ev2.flatMap((e) => e.events.map((x: any) => x.body.content[0].text))).toEqual(['{"n":3}'])
    ackAll(m, sent); await m.flush()
    // a fresh mirror resumes from checkpoint
    const m2 = new Mirror({ drivers: [], send: () => {}, checkpointPath: ck })
    expect(m2.getOffset(p)).toBe(24)
  })
})

describe('Mirror restart', () => {
  it('persists offsets across a daemon restart mid-file and resumes without resending; raw chunks capped', async () => {
    const p = join(dir, 'restart.jsonl')
    const ck = join(dir, 'restart-ck.json')
    const line = (n: number) => JSON.stringify({ type: 'user', uuid: `u${n}`, message: { role: 'user', content: `hello ${n}` } }) + '\n'
    writeFileSync(p, line(1) + line(2) + line(3) + '{"type":"user","partial')
    const native = { harness: 'claude-code' as const, nativeId: 'r', path: p }
    const sent1: DaemonToHub[] = []
    const m1 = new Mirror({ drivers: [], send: (x) => sent1.push(x), converter: harnessConverter, checkpointPath: ck, discoverEveryMs: 1e12, maxChunkBytes: 10 })
    m1.bind('t_r', native)
    await m1.tick()
    ackAll(m1, sent1)
    await m1.stop()
    const raw1 = sent1.filter((x) => x.t === 'raw') as any[]
    expect(raw1.length).toBe(3) // cap forces one line per chunk
    const first = raw1.map((r) => r.chunk.data).join('')
    expect(first).toBe(line(1) + line(2) + line(3))
    // "restart": a brand-new Mirror on the same checkpoint, after the file grew
    appendFileSync(p, '"}\n' + line(4))
    const sent2: DaemonToHub[] = []
    const m2 = new Mirror({ drivers: [], send: (x) => sent2.push(x), converter: harnessConverter, checkpointPath: ck, discoverEveryMs: 1e12 })
    expect(m2.getOffset(p)).toBe(Buffer.byteLength(first))
    m2.bind('t_r', native)
    await m2.tick()
    const raw2 = sent2.filter((x) => x.t === 'raw') as any[]
    expect(raw2[0].chunk.startOffset).toBe(Buffer.byteLength(first))
    expect(first + raw2.map((r) => r.chunk.data).join('')).toBe(readFileSync(p, 'utf8'))
    const texts = (sent2.filter((x) => x.t === 'events') as any[]).flatMap((e) => e.events.map((x: any) => JSON.stringify(x.body)))
    expect(texts.some((t) => t.includes('hello 4'))).toBe(true)
    expect(texts.some((t) => t.includes('hello 1'))).toBe(false)
    ackAll(m2, sent2); await m2.stop()
    // a third run with nothing new sends nothing
    const sent3: DaemonToHub[] = []
    const m3 = new Mirror({ drivers: [], send: (x) => sent3.push(x), checkpointPath: ck, discoverEveryMs: 1e12 })
    m3.bind('t_r', native)
    await m3.tick()
    expect(sent3).toEqual([])
  })
})
