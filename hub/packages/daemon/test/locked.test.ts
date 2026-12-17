import { describe, it, expect } from 'vitest'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import type { AddressInfo } from 'node:net'
import { Daemon } from '../src/daemon.js'

const until = async (f: () => boolean, ms = 4000) => {
  const t0 = Date.now()
  while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)) }
}

describe('hub locked (423)', () => {
  it('backs off with lockedMs, keeps mirror offline, then connects after unlock', async () => {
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
      if (lockedLeft > 0) { lockedLeft--; sock.end('HTTP/1.1 423 Locked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); return }
      wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req))
    })
    await new Promise<void>((r) => srv.listen(0, r))
    const port = (srv.address() as AddressInfo).port
    const logs: string[] = []
    const d = new Daemon({ hubUrl: `ws://127.0.0.1:${port}`, token: 'k', machineName: 't', drivers: [], mirror: { disabled: true }, backoff: { initialMs: 1, lockedMs: 200 }, log: (s) => logs.push(s) })
    await d.start()
    await until(() => d.locked)
    expect((d.mirror as any).o.online()).toBe(false)
    await until(() => d.connected)
    expect(d.locked).toBe(false)
    expect(upgrades.length).toBe(3)
    // locked retries wait ~lockedMs (>=150ms with jitter), not the 1ms initial backoff
    expect(upgrades[1]! - upgrades[0]!).toBeGreaterThanOrEqual(140)
    expect(logs.filter((l) => l.includes('locked (423)')).length).toBe(1)
    await d.stop(); wss.close(); srv.close()
  })
})
