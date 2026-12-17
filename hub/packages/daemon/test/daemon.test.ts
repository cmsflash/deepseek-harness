import { describe, it, expect, afterEach } from 'vitest'
import { WebSocketServer, WebSocket } from 'ws'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Daemon } from '../src/daemon.js'
import type { DaemonToHub, HubToDaemon, HarnessDriver, NativeRef } from '@hub/protocol'

const dir = mkdtempSync(join(tmpdir(), 'dmn-'))

class FakeHub {
  wss: WebSocketServer
  msgs: DaemonToHub[] = []
  auth: string[] = []
  paths: string[] = []
  sock?: WebSocket
  waiters: { pred: (m: DaemonToHub) => boolean; res: (m: DaemonToHub) => void }[] = []
  constructor(port = 0) {
    this.wss = new WebSocketServer({ port })
    this.wss.on('connection', (ws, req) => {
      this.sock = ws
      this.auth.push(String(req.headers.authorization))
      this.paths.push(String(req.url))
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString()) as DaemonToHub
        this.msgs.push(m)
        if (m.t === 'hello') this.send({ t: 'welcome', machineId: m.machine.id, hubVersion: 'test' })
        this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.res(m), false) : true))
      })
    })
  }
  get port() { return (this.wss.address() as AddressInfo).port }
  send(m: HubToDaemon) { this.sock!.send(JSON.stringify(m)) }
  wait<T extends DaemonToHub>(pred: (m: DaemonToHub) => boolean): Promise<T> {
    const hit = this.msgs.find(pred)
    if (hit) return Promise.resolve(hit as T)
    return new Promise((res) => this.waiters.push({ pred, res: res as any }))
  }
  close() { for (const c of this.wss.clients) c.terminate(); return new Promise((r) => this.wss.close(() => r(null))) }
}

function fakeDriver(): HarnessDriver & { calls: any[] } {
  const calls: any[] = []
  return {
    kind: 'claude-code', calls,
    available: async () => true,
    discover: async () => [],
    async runTurn(a) {
      calls.push(a)
      const native: NativeRef = a.native ?? { harness: 'claude-code', nativeId: 'new-sess', path: join(dir, 'new-sess.jsonl') }
      a.sink.emit({ kind: 'turn_start', turnId: 'u1' })
      const text = (a.input[0] as any).text as string
      if (text === 'perm') {
        const r = await a.sink.requestPermission('p1', 'Bash', { command: 'ls' })
        a.sink.emit({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: `allow=${r.allow}` }] })
      }
      if (text === 'hang') {
        await new Promise((_, rej) => a.signal.addEventListener('abort', () => rej(new Error('aborted'))))
      }
      a.sink.emit({ kind: 'turn_end', turnId: 'u1', status: 'completed' })
      return { native }
    },
    async materialize(a) {
      calls.push({ materialize: a })
      const p = join(dir, a.files[0]!.file)
      await writeFile(p, a.files[0]!.data)
      return { ...a.native, path: p }
    },
  }
}

let hub: FakeHub | undefined, daemon: Daemon | undefined
afterEach(async () => { await daemon?.stop(); await hub?.close(); hub = daemon = undefined })

const mk = (h: FakeHub, drv: HarnessDriver, extra: any = {}) =>
  new Daemon({ hubUrl: `ws://127.0.0.1:${h.port}`, token: 'tok', machineName: 'Test Mac', drivers: [drv], mirror: { disabled: true }, backoff: { initialMs: 20, maxMs: 50 }, ...extra })

describe('Daemon', () => {
  it('hello with tools, harnesses, resume; bearer auth; /daemon path', async () => {
    hub = new FakeHub()
    daemon = mk(hub, fakeDriver())
    daemon.setResume('t_a', 7)
    await daemon.start()
    const hello = await hub.wait<Extract<DaemonToHub, { t: 'hello' }>>((m) => m.t === 'hello')
    expect(hello.machine.id).toBe('m_test-mac')
    expect(hello.machine.harnesses).toEqual(['claude-code'])
    expect(hello.machine.tools.map((t) => t.name)).toContain('shell.exec')
    expect(hello.resume).toEqual({ t_a: 7 })
    expect(hub.auth[0]).toBe('Bearer tok')
    expect(hub.paths[0]).toBe('/daemon')
  })

  it('run_turn streams events and acks with native', async () => {
    hub = new FakeHub()
    const drv = fakeDriver()
    daemon = mk(hub, drv)
    await daemon.start()
    await hub.wait((m) => m.t === 'hello')
    hub.send({ t: 'run_turn', reqId: 'r1', threadId: 't_1', harness: 'claude-code', input: [{ type: 'text', text: 'hi' }], createNative: true, cwd: dir })
    const done: any = await hub.wait((m) => m.t === 'ack' && m.reqId === 'r1:done')
    expect(done.data.native.nativeId).toBe('new-sess')
    const kinds = hub.msgs.filter((m) => m.t === 'events').map((m: any) => m.events[0].body.kind)
    expect(kinds).toEqual(['turn_start', 'turn_end'])
    expect(drv.calls[0].createNative).toBe(true)
    expect(daemon.mirror.threadFor({ harness: 'claude-code', nativeId: 'new-sess' })).toBe('t_1')
  })

  it('permission round trip', async () => {
    hub = new FakeHub()
    daemon = mk(hub, fakeDriver())
    await daemon.start()
    await hub.wait((m) => m.t === 'hello')
    hub.send({ t: 'run_turn', reqId: 'r2', threadId: 't_2', harness: 'claude-code', input: [{ type: 'text', text: 'perm' }] })
    const pr: any = await hub.wait((m) => m.t === 'events' && m.events[0]!.body.kind === 'permission_request')
    expect(pr.events[0].body).toEqual({ kind: 'permission_request', requestId: 'p1', tool: 'Bash', input: { command: 'ls' } })
    hub.send({ t: 'permission_response', threadId: 't_2', requestId: 'p1', allow: true })
    const msg: any = await hub.wait((m) => m.t === 'events' && m.events[0]!.body.kind === 'message')
    expect(msg.events[0].body.content[0].text).toBe('allow=true')
  })

  it('interrupt aborts the running turn', async () => {
    hub = new FakeHub()
    daemon = mk(hub, fakeDriver())
    await daemon.start()
    await hub.wait((m) => m.t === 'hello')
    hub.send({ t: 'run_turn', reqId: 'r3', threadId: 't_3', harness: 'claude-code', input: [{ type: 'text', text: 'hang' }] })
    await hub.wait((m) => m.t === 'ack' && m.reqId === 'r3')
    hub.send({ t: 'interrupt', reqId: 'i1', threadId: 't_3' })
    const done: any = await hub.wait((m) => m.t === 'ack' && m.reqId === 'r3:done')
    expect(done.ok).toBe(false)
    const end: any = hub.msgs.find((m: any) => m.t === 'events' && m.events[0].body.kind === 'turn_end')
    expect(end.events[0].body.status).toBe('interrupted')
    const ack: any = await hub.wait((m) => m.t === 'ack' && m.reqId === 'i1')
    expect(ack.ok).toBe(true)
  })

  it('tool_call runs local tools; unknown tool errors', async () => {
    hub = new FakeHub()
    daemon = mk(hub, fakeDriver())
    await daemon.start()
    await hub.wait((m) => m.t === 'hello')
    hub.send({ t: 'tool_call', callId: 'c1', tool: 'shell.exec', input: { command: 'echo hi' } })
    const r: any = await hub.wait((m) => m.t === 'tool_result' && m.callId === 'c1')
    expect(r.ok).toBe(true)
    expect(r.output.stdout).toBe('hi\n')
    hub.send({ t: 'tool_call', callId: 'c2', tool: 'nope', input: {} })
    const r2: any = await hub.wait((m) => m.t === 'tool_result' && m.callId === 'c2')
    expect(r2.ok).toBe(false)
  })

  it('materialize fetches raw with bearer and calls driver', async () => {
    hub = new FakeHub()
    const seen: { url: string; auth: string }[] = []
    const fakeFetch = (async (url: any, init: any) => {
      seen.push({ url: String(url), auth: init.headers.Authorization })
      return new Response('{"x":1}\n', { status: 200 })
    }) as typeof fetch
    const drv = fakeDriver()
    daemon = mk(hub, drv, { fetch: fakeFetch })
    await daemon.start()
    await hub.wait((m) => m.t === 'hello')
    hub.send({ t: 'materialize', reqId: 'm1', threadId: 't_m', harness: 'claude-code', native: { harness: 'claude-code', nativeId: 'mm' }, files: [{ file: 'mm.jsonl', fromSeqRawUrl: '/api/threads/t_m/raw?file=mm.jsonl&from=0' }], cwd: dir })
    const mat: any = await hub.wait((m) => m.t === 'materialized')
    expect(mat.native.path).toBe(join(dir, 'mm.jsonl'))
    expect(readFileSync(join(dir, 'mm.jsonl'), 'utf8')).toBe('{"x":1}\n')
    expect(seen[0]!.url).toBe(`http://127.0.0.1:${hub.port}/api/threads/t_m/raw?file=mm.jsonl&from=0`)
    expect(seen[0]!.auth).toBe('Bearer tok')
    expect(daemon.mirror.getOffset(join(dir, 'mm.jsonl'))).toBe(8)
    hub.send({ t: 'release', reqId: 'rl', threadId: 't_m' })
    await hub.wait((m) => m.t === 'ack' && m.reqId === 'rl')
    expect(daemon.mirror.threadFor({ harness: 'claude-code', nativeId: 'mm' })).toBeUndefined()
  })

  it('reconnects after hub restart and flushes queued frames after welcome', async () => {
    hub = new FakeHub()
    const port = hub.port
    daemon = mk(hub, fakeDriver())
    await daemon.start()
    await hub.wait((m) => m.t === 'hello')
    await hub.close()
    await new Promise((r) => setTimeout(r, 30))
    daemon.send({ t: 'pong' }) // queued while offline
    hub = new FakeHub(port)
    await hub.wait((m) => m.t === 'hello')
    await hub.wait((m) => m.t === 'pong')
    expect(hub.msgs[0]!.t).toBe('hello')
  })

  it('mirror loop sends native_discovered over the socket', async () => {
    hub = new FakeHub()
    const p = join(dir, 'disc.jsonl')
    await writeFile(p, '{"a":1}\n')
    const drv = fakeDriver()
    drv.discover = async () => [{ native: { harness: 'claude-code', nativeId: 'disc', path: p }, title: 'Disc', updatedAt: 'now' }]
    daemon = new Daemon({ hubUrl: `ws://127.0.0.1:${hub.port}`, token: 't', machineName: 'x', drivers: [drv], mirror: { intervalMs: 20, discoverEveryMs: 0 } })
    await daemon.start()
    const d: any = await hub.wait((m) => m.t === 'native_discovered')
    expect(d.title).toBe('Disc')
    hub.send({ t: 'thread_bind', threadId: 't_d', native: { harness: 'claude-code', nativeId: 'disc' } })
    const raw: any = await hub.wait((m) => m.t === 'raw')
    expect(raw.chunk).toMatchObject({ threadId: 't_d', file: 'disc.jsonl', data: '{"a":1}\n' })
    const ev: any = await hub.wait((m) => m.t === 'events')
    expect(ev.events[0].body).toEqual({ kind: 'native_raw', lines: 1 })
    expect(existsSync(p)).toBe(true)
  })
})
