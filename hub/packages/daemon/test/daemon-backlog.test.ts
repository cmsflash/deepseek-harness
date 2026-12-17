// The daemon caps what its hub socket holds unsent (WebSocket bufferedAmount): a hub that stops reading (a slow uplink)
// makes the mirror wait instead of queueing transcripts in memory. Without the cap the same setup queues megabytes.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo, Socket } from 'node:net'
import type { DaemonToHub, DiscoveredSession, HubToDaemon } from '@hub/protocol'
import { Daemon } from '../src/daemon.js'

const root = mkdtempSync(join(tmpdir(), 'dbacklog-'))
const until = async (f: () => boolean, what: string, ms = 20000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)) }
}

/** Binds what is discovered, acks raw frames, counts stored bytes per file; `pause()` stops reading the socket. */
class Hub {
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  ws?: WebSocket
  stored = new Map<string, number>()
  firstRaw?: () => void
  ready = new Promise((r) => this.wss.once('listening', r))
  constructor() {
    this.wss.on('connection', (ws) => {
      this.ws = ws
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as DaemonToHub
        const send = (x: HubToDaemon) => ws.send(JSON.stringify(x))
        if (m.t === 'hello') send({ t: 'welcome', machineId: m.machine.id, hubVersion: 't', rawEnds: {} })
        else if (m.t === 'native_discovered') send({ t: 'thread_bind', threadId: `t_${m.native.nativeId}`, native: m.native })
        else if (m.t === 'raw') {
          const end = m.chunk.startOffset + Buffer.byteLength(m.chunk.data)
          this.stored.set(m.chunk.file, Math.max(this.stored.get(m.chunk.file) ?? 0, end))
          send({ t: 'raw_ack', threadId: m.chunk.threadId, file: m.chunk.file, endOffset: end })
          this.firstRaw?.(); this.firstRaw = undefined
        }
      })
    })
  }
  get port() { return (this.wss.address() as AddressInfo).port }
  socket() { return (this.ws as unknown as { _socket: Socket })._socket }
  close() { for (const c of this.wss.clients) c.terminate(); return new Promise((r) => this.wss.close(() => r(null))) }
}

const daemons: Daemon[] = [], hubs: Hub[] = []
afterEach(async () => { for (const d of daemons.splice(0)) await d.stop(); for (const h of hubs.splice(0)) await h.close() })

/** 24 transcripts of 1 MB each (one per session, so per-file windows do not limit anything). */
function sessions(tag: string): { list: DiscoveredSession[]; sizes: Map<string, number> } {
  const dir = join(root, tag); mkdirSync(dir)
  const line = `{"type":"x","pad":"${'q'.repeat(1000)}"}\n`
  const list: DiscoveredSession[] = [], sizes = new Map<string, number>()
  for (let i = 0; i < 24; i++) {
    const p = join(dir, `s${i}.jsonl`)
    writeFileSync(p, line.repeat(1000))
    sizes.set(`s${i}.jsonl`, line.length * 1000)
    list.push({ native: { harness: 'claude-code', nativeId: `s${i}`, path: p }, title: `s${i}`, updatedAt: 'x' })
  }
  return { list, sizes }
}

async function run(tag: string, maxBacklogBytes: number) {
  const hub = new Hub(); hubs.push(hub)
  await hub.ready
  const { list, sizes } = sessions(tag)
  const driver = { kind: 'claude-code' as const, available: async () => true, discover: async () => list,
    runTurn: async () => { throw new Error('no') }, materialize: async () => { throw new Error('no') } }
  const paused = new Promise<void>((r) => { hub.firstRaw = () => { hub.socket().pause(); r() } }) // stop reading at the first chunk
  const d = new Daemon({ hubUrl: `ws://127.0.0.1:${hub.port}`, token: 'k', machineName: tag, drivers: [driver],
    mirror: { intervalMs: 20, useWatch: false, cacheDir: join(root, `${tag}-cache`), maxBacklogBytes } })
  daemons.push(d)
  await d.start()
  await paused
  let peak = 0
  const t0 = Date.now()
  while (Date.now() - t0 < 1200) { peak = Math.max(peak, (d as unknown as { ws: WebSocket }).ws.bufferedAmount); await new Promise((r) => setTimeout(r, 10)) }
  console.log(`[backlog] ${tag}: peak unsent ${(peak / 1048576).toFixed(2)} MiB while the hub was not reading`)
  hub.socket().resume()
  await until(() => [...sizes].every(([f, n]) => hub.stored.get(f) === n), `${tag}: every transcript stored`)
  return peak
}

describe('daemon send backlog', () => {
  it('a hub that stops reading: the socket holds about the cap, not the transcripts; everything arrives after', async () => {
    const CAP = 1024 * 1024
    const peak = await run('capped', CAP)
    expect(peak).toBeGreaterThan(CAP / 2) // the socket did fill up
    expect(peak).toBeLessThan(CAP + 600 * 1024) // and stopped about one chunk past the cap
  })

  it('with the cap off, the same setup queues many megabytes (what the cap prevents)', async () => {
    const peak = await run('uncapped', Infinity)
    expect(peak).toBeGreaterThan(8 * 1024 * 1024)
  })
})
