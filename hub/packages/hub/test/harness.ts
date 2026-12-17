// Test harness: a real HubServer (vault in a temp dir, small KDF params) whose open() builds a Hub over in-memory
// store + kv. The same store/kv survive restart() so "process restarts" can be simulated without SQLite.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import type { DaemonToHub, HubToDaemon, ToolDescriptor } from '@hub/protocol'
import { Hub, HubServer, MemoryKv, MemoryStore, type HubOptions, type HubServerOptions } from '../src/index.ts'

export const FAST_KDF = { memory: 1024, passes: 1, parallelism: 1 }
export const FAST_ARGON2 = { memory: 1024, passes: 1, parallelism: 1, tagLength: 32 }
export const PASSWORD = 'correct horse battery'

export const until = async (f: () => unknown, ms = 3000) => {
  const t0 = Date.now()
  while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('until timeout'); await new Promise(r => setTimeout(r, 10)) }
}

export interface ApiResult { status: number; body: any; headers: Headers }

export class Harness {
  server!: HubServer
  base = ''
  wsBase = ''
  token = '' // CLI session (Bearer) of the owner after setup()
  recoveryKey = ''
  store = new MemoryStore()
  kv = new MemoryKv()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubgate-'))
  logs: string[] = []
  constructor(public hubOpts: Partial<HubOptions> = {}, public serverOpts: Partial<HubServerOptions> = {}) {}

  get hub(): Hub { const h = this.server.core; if (!h) throw new Error('hub is locked'); return h }

  async start() {
    this.server = new HubServer({
      vaultPath: path.join(this.dir, 'vault.json'), hintsPath: path.join(this.dir, 'auth-state.json'),
      kdf: FAST_KDF, argon2: FAST_ARGON2, log: m => this.logs.push(m),
      open: async () => ({ hub: new Hub({ store: this.store, kv: this.kv, toolTimeoutMs: 500, ackTimeoutMs: 1000, log: m => this.logs.push(m), ...this.hubOpts }), kv: this.kv, close() {} }),
      ...this.serverOpts,
    })
    const port = await this.server.listen(0)
    this.base = `http://127.0.0.1:${port}`
    this.wsBase = `ws://127.0.0.1:${port}`
    return this
  }
  async restart() { await this.server.close(); await this.start() }
  async close() { await this.server?.close() }

  async api(method: string, p: string, body?: unknown, token: string | null = this.token, headers: Record<string, string> = {}): Promise<ApiResult> {
    const h: Record<string, string> = { 'content-type': 'application/json', ...headers }
    if (token) h.authorization = `Bearer ${token}`
    const r = await fetch(this.base + p, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const text = await r.text()
    let parsed: any = text
    try { parsed = JSON.parse(text) } catch { /* text */ }
    return { status: r.status, body: parsed, headers: r.headers }
  }

  /** POST /api/auth/setup as the CLI: returns the recovery key; keeps the session token. */
  async setup(password = PASSWORD) {
    const r = await this.api('POST', '/api/auth/setup', { password }, null, { 'x-hub-client': 'cli' })
    if (r.status !== 200) throw new Error(`setup failed ${r.status} ${JSON.stringify(r.body)}`)
    this.token = r.body.sessionId
    this.recoveryKey = r.body.recoveryKey
    return r
  }
  async login(body: Record<string, unknown> = { password: PASSWORD }) {
    const r = await this.api('POST', '/api/auth/login', body, null, { 'x-hub-client': 'cli' })
    if (r.status === 200) this.token = r.body.sessionId
    return r
  }
  /** Owner creates a pairing code; the "machine" redeems it. */
  async pair(machineName: string, extra: Record<string, unknown> = {}): Promise<{ machineId: string; key: string }> {
    const c = await this.api('POST', '/api/pairing-codes', {})
    if (c.status !== 200) throw new Error(`pairing code failed ${c.status} ${JSON.stringify(c.body)}`)
    const r = await this.api('POST', '/api/pair', { code: c.body.code, machineName, ...extra }, null)
    if (r.status !== 200) throw new Error(`pair failed ${r.status} ${JSON.stringify(r.body)}`)
    return r.body
  }
}

export async function startHarness(hubOpts: Partial<HubOptions> = {}, serverOpts: Partial<HubServerOptions> = {}, opts: { setup?: boolean } = {}) {
  const h = await new Harness(hubOpts, serverOpts).start()
  if (opts.setup !== false) await h.setup()
  return h
}

export class FakeDaemon {
  ws!: WebSocket
  inbox: HubToDaemon[] = []
  waiters: { pred: (m: HubToDaemon) => boolean; res: (m: HubToDaemon) => void }[] = []
  closeCode?: number
  constructor(public url: string, public key: string, public id: string, public onMsg?: (d: FakeDaemon, m: HubToDaemon) => void) {}
  async connect(tools: ToolDescriptor[] = [{ name: 'shell.exec', description: 'run', inputSchema: { type: 'object' }, source: 'builtin' }]) {
    this.ws = new WebSocket(`${this.url}/daemon`, { headers: { authorization: `Bearer ${this.key}` } })
    this.ws.on('message', d => {
      const m = JSON.parse(String(d)) as HubToDaemon
      this.inbox.push(m)
      this.onMsg?.(this, m)
      for (const w of [...this.waiters]) if (w.pred(m)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.res(m) }
    })
    this.ws.on('close', code => { this.closeCode = code })
    await new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej) })
    const welcome = this.next(m => m.t === 'welcome')
    this.send({ t: 'hello', machine: { id: this.id, name: this.id, os: 'darwin', harnesses: ['claude-code', 'codex', 'dsh'], tools, daemonVersion: '0' } })
    return welcome as Promise<Extract<HubToDaemon, { t: 'welcome' }>>
  }
  send(m: DaemonToHub) { this.ws.send(JSON.stringify(m)) }
  next(pred: (m: HubToDaemon) => boolean): Promise<HubToDaemon> {
    const found = this.inbox.find(pred)
    if (found) return Promise.resolve(found)
    return new Promise(res => this.waiters.push({ pred, res }))
  }
  close() { return new Promise(r => { if (this.ws.readyState === WebSocket.CLOSED) return r(undefined); this.ws.once('close', r); this.ws.close() }) }
}

/** Upgrade attempt that resolves with the HTTP status when refused (or 101 when it opens). */
export function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers })
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); ws.terminate() })
    ws.on('open', () => { resolve(101); ws.close() })
    ws.on('error', () => resolve(-1))
  })
}

/** Client socket that records frames and its close code. */
export async function clientSocket(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers })
  const frames: any[] = []
  const state = { code: undefined as number | undefined }
  ws.on('message', d => frames.push(JSON.parse(String(d))))
  ws.on('close', code => { state.code = code })
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej) })
  return { ws, frames, state }
}
