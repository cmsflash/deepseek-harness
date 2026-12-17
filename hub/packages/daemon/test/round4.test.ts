import { describe, it, expect } from 'vitest'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Daemon } from '../src/daemon.js'
import { Mirror, type Converter } from '../src/mirror.js'
import type { DaemonToHub, HarnessDriver, HarnessKind, NativeRef } from '@hub/protocol'
import { ackAll } from './helpers.js'

const dir = mkdtempSync(join(tmpdir(), 'dr4-'))
const until = async (f: () => boolean, what = 'condition', ms = 4000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)) }
}

function driver(kind: HarnessKind, calls: string[], opts: { fail?: boolean } = {}): HarnessDriver {
  return {
    kind, available: async () => true, discover: async () => [],
    async runTurn(a) {
      calls.push(`${kind}:${a.native?.agent ?? '-'}`)
      a.sink.emit({ kind: 'turn_start', turnId: 'x' })
      a.sink.emit({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] })
      if (opts.fail) throw new Error('boom')
      a.sink.emit({ kind: 'turn_end', turnId: 'x', status: 'completed' })
      return { native: a.native ?? { harness: kind === 'server' ? 'acp' : kind, nativeId: 'n' } }
    },
    materialize: async (a) => a.native,
  }
}
const offline = (drivers: HarnessDriver[]) => {
  const d = new Daemon({ hubUrl: 'ws://127.0.0.1:9', token: 't', machineName: 'x', drivers, mirror: { disabled: true } })
  const sent: DaemonToHub[] = []
  ;(d as unknown as { send: (m: DaemonToHub) => void }).send = (m) => sent.push(m)
  return { d, sent }
}
const turn = (reqId: string, harness: HarnessKind, native?: NativeRef) =>
  ({ t: 'run_turn' as const, reqId, threadId: `t_${reqId}`, harness, native, input: [{ type: 'text' as const, text: 'go' }] })

describe('harness routing', () => {
  it("routes 'dsh' to the driver whose kind is 'dsh'; legacy acp+agent 'dsh' sessions too; others by kind", async () => {
    const calls: string[] = []
    const { d } = offline([driver('claude-code', calls), driver('acp', calls), driver('dsh', calls)])
    await d.handle(turn('r1', 'dsh', { harness: 'dsh', nativeId: 's1' }))
    await d.handle(turn('r2', 'acp', { harness: 'acp', nativeId: 's2', agent: 'dsh' })) // round-3 driver-dsh session
    await d.handle(turn('r3', 'acp', { harness: 'acp', nativeId: 's3', agent: 'kimi' }))
    await d.handle(turn('r4', 'dsh')) // new DSH session
    expect(calls).toEqual(['dsh:-', 'dsh:dsh', 'acp:kimi', 'dsh:-'])
    expect(d.driverFor('dsh')?.kind).toBe('dsh')
    expect(d.driverFor('claude-code')?.kind).toBe('claude-code')
  })
  it("without a 'dsh' driver: dsh turns are refused, legacy acp+dsh sessions fall back to the acp driver", async () => {
    const calls: string[] = []
    const { d, sent } = offline([driver('acp', calls)])
    await d.handle(turn('r1', 'dsh'))
    expect(sent.find((m) => m.t === 'ack' && m.reqId === 'r1')).toMatchObject({ ok: false, error: 'no driver for dsh' })
    await d.handle(turn('r2', 'acp', { harness: 'acp', nativeId: 's', agent: 'dsh' }))
    expect(calls).toEqual(['acp:dsh'])
  })
  it('hello lists each harness once', () => {
    const d = new Daemon({ hubUrl: 'ws://127.0.0.1:9', token: 't', machineName: 'x', mirror: { disabled: true },
      drivers: [driver('acp', []), driver('acp', []), driver('dsh', []), driver('server', [])] })
    const hello = (d as unknown as { hello(): Extract<DaemonToHub, { t: 'hello' }> }).hello()
    expect(hello.machine.harnesses).toEqual(['acp', 'dsh'])
  })
})

describe('turn event keys', () => {
  it('every turn event carries "<reqId>#<n>", n counting from 0, including the daemon-made turn_end on error', async () => {
    const { d, sent } = offline([driver('claude-code', []), driver('codex', [], { fail: true })])
    await d.handle(turn('rq', 'claude-code'))
    await d.handle(turn('rf', 'codex'))
    const keys = sent.filter((m) => m.t === 'events').flatMap((m) => (m as Extract<DaemonToHub, { t: 'events' }>).events.map((e) => [e.key, e.body.kind]))
    expect(keys).toEqual([
      ['rq#0', 'turn_start'], ['rq#1', 'message'], ['rq#2', 'turn_end'],
      ['rf#0', 'turn_start'], ['rf#1', 'message'], ['rf#2', 'turn_end'],
    ])
  })
})

describe('locked hub (round 4: 503)', () => {
  it('treats a 503 on /daemon as locked: lockedMs backoff, mirror offline, connects after unlock', async () => {
    let lockedLeft = 2
    const upgrades: number[] = []
    const wss = new WebSocketServer({ noServer: true })
    wss.on('connection', (ws) => ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      if (m.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', machineId: m.machine.id, hubVersion: 'test' }))
    }))
    const srv = createServer()
    srv.on('upgrade', (req, sock, head) => {
      upgrades.push(Date.now())
      if (lockedLeft > 0) { lockedLeft--; sock.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); return }
      wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req))
    })
    await new Promise<void>((r) => srv.listen(0, r))
    const port = (srv.address() as AddressInfo).port
    const logs: string[] = []
    const d = new Daemon({ hubUrl: `ws://127.0.0.1:${port}`, token: 'k', machineName: 't', drivers: [], mirror: { disabled: true }, backoff: { initialMs: 1, lockedMs: 200 }, log: (s) => logs.push(s) })
    await d.start()
    await until(() => d.locked, 'locked')
    await until(() => d.connected, 'connected')
    expect(d.locked).toBe(false)
    expect(upgrades.length).toBe(3)
    expect(upgrades[1]! - upgrades[0]!).toBeGreaterThanOrEqual(140)
    expect(logs.filter((l) => l.includes('locked (503)')).length).toBe(1)
    await d.stop(); wss.close(); srv.close()
  })
})

describe('mirror extras', () => {
  const L = (n: number) => `{"n":${n}}\n`
  const conv: Converter = { convert: (_h, lines) => lines.map((l) => ({ body: { kind: 'message', role: 'user', content: [{ type: 'text', text: l.line }] }, nativeOffset: l.offset })) }

  it('fs.watch on a recently active transcript ships a new line long before the next poll', async () => {
    const p = join(dir, 'watch.jsonl')
    writeFileSync(p, L(1))
    const sent: DaemonToHub[] = []
    const m = new Mirror({ drivers: [], send: (x) => sent.push(x), intervalMs: 60_000, discoverEveryMs: 1e9, useWatch: true })
    m.bind('t_w', { harness: 'claude-code', nativeId: 'w', path: p })
    m.start()
    await until(() => sent.filter((x) => x.t === 'raw').length === 1, 'first line')
    ackAll(m, sent)
    await new Promise((r) => setTimeout(r, 50)) // the watcher is attached at the end of that pass
    const t0 = Date.now()
    appendFileSync(p, L(2))
    await until(() => sent.filter((x) => x.t === 'raw').length === 2, 'watched line', 3000)
    expect(Date.now() - t0).toBeLessThan(3000) // the poll interval is 60 s
    expect((sent.filter((x) => x.t === 'raw').at(-1) as Extract<DaemonToHub, { t: 'raw' }>).chunk).toMatchObject({ startOffset: 8, data: L(2) })
    await m.stop()
  })

  it("a turn's event floor is checkpointed: a restarted mirror ships those lines raw-only", async () => {
    const p = join(dir, 'floor.jsonl'), ck = join(dir, 'floor-ck.json')
    writeFileSync(p, L(1) + L(2))
    const m1 = new Mirror({ drivers: [], send: () => {}, converter: conv, checkpointPath: ck, discoverEveryMs: 1e9 })
    m1.turnEnded('t_f', { harness: 'claude-code', nativeId: 'f', path: p }) // a hub-driven turn wrote both lines
    await m1.stop()
    expect(JSON.parse(readFileSync(ck, 'utf8'))[p]).toMatchObject({ offset: 0, floor: 16, threadId: 't_f' })
    appendFileSync(p, L(3))
    const sent: DaemonToHub[] = []
    const m2 = new Mirror({ drivers: [], send: (x) => sent.push(x), converter: conv, checkpointPath: ck, discoverEveryMs: 1e9 })
    m2.bind('t_f', { harness: 'claude-code', nativeId: 'f', path: p })
    await m2.tick()
    expect((sent.find((x) => x.t === 'raw') as Extract<DaemonToHub, { t: 'raw' }>).chunk.data).toBe(L(1) + L(2) + L(3))
    const ev = sent.filter((x) => x.t === 'events') as Extract<DaemonToHub, { t: 'events' }>[]
    expect(ev.flatMap((e) => e.events.map((x) => x.key))).toEqual(['floor.jsonl@16#0'])
  })

  it('binding a path to another thread starts that thread from 0', async () => {
    const p = join(dir, 'rebind.jsonl'), ck = join(dir, 'rebind-ck.json')
    writeFileSync(p, L(1) + L(2))
    const sent: DaemonToHub[] = []
    const m = new Mirror({ drivers: [], send: (x) => sent.push(x), checkpointPath: ck, discoverEveryMs: 1e9 })
    m.bind('t_a', { harness: 'claude-code', nativeId: 'rb', path: p })
    await m.tick(); ackAll(m, sent)
    expect(m.getOffset(p)).toBe(16)
    sent.length = 0
    m.bind('t_b', { harness: 'claude-code', nativeId: 'rb', path: p }) // the hub re-created the thread
    await m.tick()
    expect((sent.find((x) => x.t === 'raw') as Extract<DaemonToHub, { t: 'raw' }>).chunk).toMatchObject({ threadId: 't_b', startOffset: 0 })
    await m.stop()
    expect(JSON.parse(readFileSync(ck, 'utf8'))[p]).toMatchObject({ offset: 0, threadId: 't_b' })
  })
})
