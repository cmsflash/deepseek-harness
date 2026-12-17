// A hub-started turn without a session creates one. If discovery announced that new session while the turn was still
// running, the hub opened a second thread for it; the unique (harness, session, machine) rule then kept the first
// thread from ever learning its session, so its next message started yet another session (found live, Nov 27).
// The daemon now holds such announcements back until the turn's `:done` ack is on the wire.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { DaemonToHub, DiscoveredSession, HubToDaemon, NativeRef } from '@hub/protocol'
import { Daemon } from '../src/daemon.js'

const root = mkdtempSync(join(tmpdir(), 'ddefer-'))
const until = async (f: () => boolean, what: string, ms = 8000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)) }
}

/** Welcomes, binds what is discovered (to the thread the daemon names, else a new one), acks raw; records every frame. */
class Hub {
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  ws?: WebSocket
  got: DaemonToHub[] = []
  ready = new Promise((r) => this.wss.once('listening', r))
  constructor() {
    this.wss.on('connection', (ws) => {
      this.ws = ws
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as DaemonToHub
        this.got.push(m)
        if (m.t === 'hello') this.send({ t: 'welcome', machineId: m.machine.id, hubVersion: 't', rawEnds: {} })
        else if (m.t === 'native_discovered') this.send({ t: 'thread_bind', threadId: m.threadId ?? `t_${m.native.nativeId}`, native: m.native })
        else if (m.t === 'raw') this.send({ t: 'raw_ack', threadId: m.chunk.threadId, file: m.chunk.file, endOffset: m.chunk.startOffset + Buffer.byteLength(m.chunk.data) })
      })
    })
  }
  send(x: HubToDaemon) { this.ws!.send(JSON.stringify(x)) }
  get port() { return (this.wss.address() as AddressInfo).port }
  discovered(id: string) { return this.got.filter((m) => m.t === 'native_discovered' && m.native.nativeId === id) as Extract<DaemonToHub, { t: 'native_discovered' }>[] }
  index(pred: (m: DaemonToHub) => boolean) { return this.got.findIndex(pred) }
  close() { for (const c of this.wss.clients) c.terminate(); return new Promise((r) => this.wss.close(() => r(null))) }
}

const daemons: Daemon[] = [], hubs: Hub[] = []
afterEach(async () => { for (const d of daemons.splice(0)) await d.stop(); for (const h of hubs.splice(0)) await h.close() })

async function setup(tag: string) {
  const hub = new Hub(); hubs.push(hub)
  await hub.ready
  const dir = join(root, tag); mkdirSync(dir)
  const file = (id: string) => { const p = join(dir, `${id}.jsonl`); writeFileSync(p, '{"type":"x"}\n'); return p }
  const ref = (id: string): NativeRef => ({ harness: 'claude-code', nativeId: id, path: file(id) })
  const list: DiscoveredSession[] = [{ native: ref('old'), title: 'old', updatedAt: '1' }]
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  let turns = 0
  const driver = {
    kind: 'claude-code' as const, available: async () => true, discover: async () => list,
    // the session file appears as soon as the turn starts, as with the real CLIs; the turn then keeps running
    runTurn: async (a: { native?: NativeRef }) => {
      const made = ref(`made${++turns}`)
      list.push({ native: made, title: 'made', updatedAt: '2' })
      await gate
      return { native: a.native ?? made }
    },
    materialize: async () => { throw new Error('not used') },
  }
  const d = new Daemon({ hubUrl: `ws://127.0.0.1:${hub.port}`, token: 'k', machineName: tag, drivers: [driver as never],
    mirror: { intervalMs: 10, discoverEveryMs: 20, useWatch: false, cacheDir: join(root, `${tag}-cache`), checkpointPath: join(root, `${tag}-ck.json`) } })
  daemons.push(d)
  await d.start()
  await until(() => hub.discovered('old').length > 0, 'the existing session to be announced')
  return { hub, release: () => release(), list }
}

describe('sessions created by a hub-started turn', () => {
  it('are announced only after the turn, and then under the hub thread that started them', async () => {
    const { hub, release } = await setup('create')
    hub.send({ t: 'run_turn', reqId: 'r1', threadId: 't_hub', harness: 'claude-code', input: [{ type: 'text', text: 'hi' }], createNative: true })
    await until(() => hub.index((m) => m.t === 'ack' && m.reqId === 'r1') >= 0, 'the turn to be accepted')
    await new Promise((r) => setTimeout(r, 200)) // about ten discovery passes while the turn runs
    expect(hub.discovered('made1')).toEqual([])
    release()
    await until(() => hub.discovered('made1').length > 0, 'the new session to be announced')
    const done = hub.index((m) => m.t === 'ack' && m.reqId === 'r1:done')
    const announced = hub.index((m) => m.t === 'native_discovered' && m.native.nativeId === 'made1')
    expect(done).toBeGreaterThanOrEqual(0)
    expect(announced).toBeGreaterThan(done) // the hub learns the session from the turn first
    expect(hub.discovered('made1')[0]).toMatchObject({ threadId: 't_hub' })
  })

  it('a turn that resumes a session holds nothing back', async () => {
    const { hub, release, list } = await setup('resume')
    hub.send({ t: 'run_turn', reqId: 'r2', threadId: 't_old', harness: 'claude-code', native: list[0]!.native, input: [{ type: 'text', text: 'hi' }] })
    await until(() => hub.discovered('made1').length > 0, 'an unrelated new session to be announced during the turn')
    expect(hub.index((m) => m.t === 'ack' && m.reqId === 'r2:done')).toBe(-1) // the turn is still running
    release()
    await until(() => hub.index((m) => m.t === 'ack' && m.reqId === 'r2:done') >= 0, 'the turn to end')
  })
})
