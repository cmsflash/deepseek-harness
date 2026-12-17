import { afterEach, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import type { ProviderProfile } from '@hub/protocol'
import { startServer, describeDataDir, type RunningServer } from '../src/index.ts'

const PASSWORD = 'e2e owner password'
const FAST = { kdf: { memory: 1024, passes: 1, parallelism: 1 }, argon2: { memory: 1024, passes: 1, parallelism: 1, tagLength: 32 } }
const profile: ProviderProfile = { id: 'fake', label: 'Fake', api: 'anthropic-messages' as any, baseUrl: 'http://x', usage: 'any', models: ['fake-1'] }
let srv: RunningServer | undefined
const socks: WebSocket[] = []
afterEach(async () => { for (const s of socks) s.terminate(); socks.length = 0; await srv?.close(); srv = undefined })

const until = async (f: () => boolean, ms = 4000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 20)) } }

// Fake model: first call -> use the daemon's echo tool; second call -> final text.
const fakeClient = () => ({
  async *stream(req: any) {
    const last = req.messages.at(-1)
    const hasResult = last?.content?.some((b: any) => b.type === 'tool_result')
    if (!hasResult) {
      const tool = req.tools.find((t: any) => t.name.includes('echo'))
      yield { type: 'tool_use', id: 'tu1', name: tool.name, input: { text: 'ping' } }
      yield { type: 'done', stopReason: 'tool_use' }
    } else {
      yield { type: 'text_delta', text: 'got ' + last.content.find((b: any) => b.type === 'tool_result').content }
      yield { type: 'done', stopReason: 'end_turn' }
    }
  },
})

const start = (dataDir: string) => startServer({ dataDir, port: 0, host: '127.0.0.1', profiles: [profile], clientFor: fakeClient as any, staticDir: dataDir, ...FAST, log: () => {} })

function client(port: number) {
  let cookie = ''
  const call = async (m: string, p: string, b?: unknown, extra: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: m, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra }, ...(b !== undefined ? { body: JSON.stringify(b) } : {}) })
    const sc = r.headers.get('set-cookie')
    if (sc) { const v = /hub_session=([^;]*)/.exec(sc)?.[1] ?? ''; cookie = v ? `hub_session=${v}` : '' }
    const t = await r.text()
    let body: any = t
    try { body = JSON.parse(t) } catch { /* text */ }
    return { status: r.status, body, headers: r.headers }
  }
  return { call, get cookie() { return cookie }, set cookie(v: string) { cookie = v } }
}

function connectDaemon(port: number, key: string, id: string, onMsg: (ws: WebSocket, m: any) => void = () => {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon`, { headers: { authorization: `Bearer ${key}` } }); socks.push(ws)
  const got: any[] = []
  ws.on('message', d => { const m = JSON.parse(String(d)); got.push(m); onMsg(ws, m) })
  ws.on('error', () => {})
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', machine: { id, name: id, os: 'darwin', harnesses: ['codex', 'dsh'], tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' }, source: 'builtin' }], daemonVersion: '0' } })))
  return { ws, got }
}
function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers })
    ws.on('unexpected-response', (_q, res) => { resolve(res.statusCode ?? 0); res.resume(); ws.terminate() })
    ws.on('open', () => { resolve(101); ws.close() })
    ws.on('error', () => resolve(-1))
  })
}

it('secure lifecycle: setup -> recovery key once -> pair -> work -> logout -> restart locked -> login -> data intact and encrypted at rest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsrv-'))
  srv = await start(dir)
  let c = client(srv.port)
  expect((await c.call('GET', '/api/auth/state')).body).toEqual({ initialized: false, locked: true, signedIn: false, totp: false, passkeys: 0 })
  expect(describeDataDir({ dataDir: dir }).initialized).toBe(false)

  // setup: the recovery key is returned exactly once
  const setup = await c.call('POST', '/api/auth/setup', { password: PASSWORD })
  expect(setup.status).toBe(200)
  const recoveryKey = setup.body.recoveryKey as string
  expect(recoveryKey).toMatch(/^[A-Z2-9-]{64}$/)
  expect(c.cookie).toMatch(/^hub_session=/)
  const again = await c.call('POST', '/api/auth/setup', { password: 'another password' })
  expect(again.status).toBe(409); expect(JSON.stringify(again.body)).not.toContain(recoveryKey)
  expect(fs.statSync(path.join(dir, 'vault.json')).mode & 0o777).toBe(0o600)

  // pair a machine with a one-time code; it offers an echo tool
  const code = (await c.call('POST', '/api/pairing-codes', {})).body.code
  const paired = (await c.call('POST', '/api/pair', { code, machineName: 'mac' })).body
  expect(paired.machineId).toBe('m_mac')
  const calls: any[] = []
  let d = connectDaemon(srv.port, paired.key, 'm_mac', (ws, m) => { if (m.t === 'tool_call') { calls.push(m); ws.send(JSON.stringify({ t: 'tool_result', callId: m.callId, ok: true, output: 'pong:' + m.input.text })) } })
  await until(() => d.got.some(m => m.t === 'welcome'))
  expect(JSON.stringify((await c.call('GET', '/api/tools')).body)).toContain('m_mac/echo')

  // a server thread whose model calls the daemon's tool; events stream to a cookie-authenticated /ws
  const TITLE = 'Quarterly secret plan e2e'
  const t = (await c.call('POST', '/api/threads', { harness: 'server', machineId: 'm_hub', title: TITLE, model: { providerId: 'fake', model: 'fake-1' } })).body
  const cws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { cookie: c.cookie } }); socks.push(cws)
  const frames: any[] = []
  cws.on('message', x => frames.push(JSON.parse(String(x))))
  await new Promise(r => cws.on('open', r))
  await until(() => frames.length > 0)
  expect(frames[0]).toEqual({ t: 'hub_state', locked: false })
  cws.send(JSON.stringify({ t: 'subscribe', threadId: t.id, afterSeq: 0 }))
  await new Promise(r => setTimeout(r, 100))
  await c.call('POST', `/api/threads/${t.id}/messages`, { content: 'use the tool please' })
  const streamed = () => frames.filter(f => f.t === 'events').flatMap(f => f.events)
  await until(() => streamed().some(e => e.body.kind === 'turn_end'))
  expect(calls[0].tool).toBe('echo')
  expect(JSON.stringify(streamed())).toContain('pong:ping')
  // the user's text is recorded once (the runtime emits it; the hub must not append it again)
  expect(streamed().filter(e => e.body.kind === 'message' && e.body.role === 'user' && JSON.stringify(e.body.content).includes('use the tool please'))).toHaveLength(1)

  // a mirrored native thread: raw ack / duplicate / gap, keyed events deduped
  d.ws.send(JSON.stringify({ t: 'native_discovered', native: { harness: 'codex', nativeId: 'rollout-1', cwd: '/w' }, title: 'native one', updatedAt: '' }))
  await until(() => d.got.some(m => m.t === 'thread_bind'))
  const nid = d.got.find(m => m.t === 'thread_bind').threadId
  const raw = (startOffset: number, data: string) => d.ws.send(JSON.stringify({ t: 'raw', chunk: { threadId: nid, file: 'rollout-1.jsonl', startOffset, data } }))
  raw(0, '{"n":1}\n'); raw(8, '{"n":2}\n'); raw(0, '{"n":1}\n'); raw(100, '{"n":9}\n')
  await until(() => d.got.filter(m => m.t === 'raw_ack').length === 3 && d.got.some(m => m.t === 'raw_nack'))
  expect(d.got.filter(m => m.t === 'raw_ack').map(m => m.endOffset)).toEqual([8, 16, 8])
  expect(d.got.find(m => m.t === 'raw_nack')).toEqual({ t: 'raw_nack', threadId: nid, file: 'rollout-1.jsonl', expected: 16, error: 'raw_gap' })
  const ev = { at: new Date().toISOString(), body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'mirrored hello' }] }, nativeOffset: 0, key: 'rollout-1.jsonl@0#0' }
  d.ws.send(JSON.stringify({ t: 'events', threadId: nid, events: [ev] }))
  d.ws.send(JSON.stringify({ t: 'events', threadId: nid, events: [ev] }))
  await new Promise(r => setTimeout(r, 100))
  expect((await c.call('GET', `/api/threads/${nid}/events`)).body.filter((e: any) => e.body.kind === 'message')).toHaveLength(1)
  const n = (await c.call('GET', `/api/threads/${t.id}/events`)).body.length

  // logout: the cookie stops working
  const oldCookie = c.cookie
  expect((await c.call('POST', '/api/auth/logout', {})).status).toBe(200)
  expect(c.cookie).toBe('')
  expect((await c.call('GET', '/api/threads', undefined, { cookie: oldCookie })).status).toBe(401)

  // restart: a new server object on the same data dir is LOCKED
  await srv.close(); socks.forEach(s => s.terminate()); socks.length = 0
  srv = await start(dir)
  c = client(srv.port)
  expect((await c.call('GET', '/api/auth/state')).body).toEqual({ initialized: true, locked: true, signedIn: false, totp: false, passkeys: 0 })
  expect(await c.call('GET', '/api/threads')).toMatchObject({ status: 423, body: { error: 'locked' } })
  expect(await upgradeStatus(`ws://127.0.0.1:${srv.port}/daemon`, { authorization: `Bearer ${paired.key}` })).toBe(503)
  const parked = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`); socks.push(parked)
  const parkedFrames: any[] = []; let parkedCode = 0
  parked.on('message', x => parkedFrames.push(JSON.parse(String(x)))); parked.on('close', code => { parkedCode = code })
  await until(() => parkedFrames.length > 0)
  expect(parkedFrames).toEqual([{ t: 'hub_state', locked: true }])
  expect(srv.hub).toBeUndefined(); expect(srv.store).toBeUndefined()

  // login unlocks; parked sockets are told to reconnect (4001)
  expect((await c.call('POST', '/api/auth/login', { password: 'not the password' })).status).toBe(401)
  expect((await c.call('POST', '/api/auth/login', { password: PASSWORD })).status).toBe(200)
  await until(() => parkedCode === 4001)
  expect((await c.call('GET', '/api/auth/state')).body).toMatchObject({ locked: false, signedIn: true })

  // the paired machine reconnects and learns where to resume its raw mirror
  d = connectDaemon(srv.port, paired.key, 'm_mac')
  await until(() => d.got.some(m => m.t === 'welcome'))
  expect(d.got.find(m => m.t === 'welcome').rawEnds).toEqual({ [nid]: { 'rollout-1.jsonl': 16 } })
  const evs = (await c.call('GET', `/api/threads/${t.id}/events`)).body
  expect(evs.length).toBe(n)
  expect((await c.call('GET', `/api/threads/${t.id}`)).body.title).toBe(TITLE)
  const rawText = await fetch(`http://127.0.0.1:${srv.port}/api/threads/${nid}/raw?file=rollout-1.jsonl`, { headers: { cookie: c.cookie } })
  expect(await rawText.text()).toBe('{"n":1}\n{"n":2}\n')

  // encrypted at rest: close (checkpoints the WAL) and scan the database bytes
  await srv.close(); srv = undefined; socks.forEach(s => s.terminate()); socks.length = 0
  const files = fs.readdirSync(dir).filter(f => f.startsWith('hub.db'))
  const bytes = Buffer.concat(files.map(f => fs.readFileSync(path.join(dir, f))))
  expect(bytes.includes(Buffer.from('rollout-1.jsonl'))).toBe(true) // control: ids and file names are plaintext by design, so the scan sees real data
  for (const secret of [TITLE, 'use the tool please', 'pong:ping', 'mirrored hello', '{"n":1}', PASSWORD, recoveryKey, '$argon2id$', paired.key.split('.')[1]!]) {
    expect(bytes.includes(Buffer.from(secret)), `plaintext "${secret.slice(0, 12)}..." found in ${files.join(',')}`).toBe(false)
  }
  const db = new DatabaseSync(path.join(dir, 'hub.db'), { readOnly: true })
  const rows = db.prepare('SELECT title FROM threads').all() as { title: string }[]
  expect(rows.length).toBe(2)
  for (const r of rows) expect(r.title.startsWith('enc:')).toBe(true)
  db.close()
  expect(describeDataDir({ dataDir: dir })).toMatchObject({ initialized: true, dbExists: true, auth: { totp: false, passkeys: 0 } })
})

it('queues a message to an offline machine thread and delivers it when the paired daemon says hello (CLI bearer session)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsrv-'))
  srv = await start(dir)
  const c = client(srv.port)
  const s = await c.call('POST', '/api/auth/setup', { password: PASSWORD }, { 'x-hub-client': 'cli' })
  const bearer = { authorization: `Bearer ${s.body.sessionId}` }
  c.cookie = '' // the CLI uses the bearer session only
  const code = (await c.call('POST', '/api/pairing-codes', {}, bearer)).body.code
  const { key, machineId } = (await c.call('POST', '/api/pair', { code, machineName: 'win' })).body
  const t = (await c.call('POST', '/api/threads', { harness: 'codex', machineId, title: 'q' }, bearer)).body
  const r = (await c.call('POST', `/api/threads/${t.id}/messages`, { content: 'later' }, bearer)).body
  expect(r.queued).toBe(true)
  const { got } = connectDaemon(srv.port, key, machineId)
  await until(() => got.some(m => m.t === 'run_turn'))
  expect(got.find(m => m.t === 'run_turn').input[0].text).toBe('later')
  expect(await upgradeStatus(`ws://127.0.0.1:${srv.port}/ws`, bearer)).toBe(101)
})

it('queued messages and migration seeds are encrypted at rest and survive a restart (same reqId on replay)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsrv-'))
  srv = await start(dir)
  let c = client(srv.port)
  await c.call('POST', '/api/auth/setup', { password: PASSWORD })
  const code = (await c.call('POST', '/api/pairing-codes', {})).body.code
  const { key } = (await c.call('POST', '/api/pair', { code, machineName: 'win' })).body
  // a mirrored claude-code thread migrated to codex: the new thread carries a seed for its first turn
  let d = connectDaemon(srv.port, key, 'm_win')
  await until(() => d.got.some(m => m.t === 'welcome'))
  d.ws.send(JSON.stringify({ t: 'native_discovered', native: { harness: 'claude-code', nativeId: 's1', cwd: '/w' }, title: 'n', updatedAt: '' }))
  await until(() => d.got.some(m => m.t === 'thread_bind'))
  const src = d.got.find(m => m.t === 'thread_bind').threadId
  d.ws.send(JSON.stringify({ t: 'events', threadId: src, events: [{ at: new Date().toISOString(), body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'build the SEEDED-FEATURE' }] } }] }))
  await new Promise(r => setTimeout(r, 100))
  const nid = (await c.call('POST', `/api/threads/${src}/migrate`, { toMachineId: 'm_win', toHarness: 'codex', cwd: '/w2' })).body.newThreadId
  d.ws.terminate()
  await until(() => !srv!.hub!.isOnline('m_win'))
  const t = (await c.call('POST', '/api/threads', { harness: 'codex', machineId: 'm_win', title: 'q' })).body
  const r = (await c.call('POST', `/api/threads/${t.id}/messages`, { content: 'QUEUED-PRIVATE-TEXT' })).body
  expect(r.queued).toBe(true)
  await srv.close(); srv = undefined
  const bytes = Buffer.concat(fs.readdirSync(dir).filter(f => f.startsWith('hub.db')).map(f => fs.readFileSync(path.join(dir, f))))
  expect(bytes.includes(Buffer.from('QUEUED-PRIVATE-TEXT'))).toBe(false)
  expect(bytes.includes(Buffer.from('SEEDED-FEATURE'))).toBe(false)

  srv = await start(dir)
  c = client(srv.port)
  expect((await c.call('POST', '/api/auth/login', { password: PASSWORD })).status).toBe(200)
  d = connectDaemon(srv.port, key, 'm_win')
  await until(() => d.got.some(m => m.t === 'run_turn'))
  const rt = d.got.find(m => m.t === 'run_turn')
  expect(rt.reqId).toBe(r.reqId)
  expect(rt.input[0].text).toBe('QUEUED-PRIVATE-TEXT')
  await c.call('POST', `/api/threads/${nid}/messages`, { content: 'continue' })
  await until(() => d.got.some(m => m.t === 'run_turn' && m.threadId === nid))
  const seeded = d.got.find(m => m.t === 'run_turn' && m.threadId === nid)
  expect(seeded.input[0].text).toContain('SEEDED-FEATURE')
  expect(seeded.cwd).toBe('/w2')
})

it('POST /api/auth/lock closes the store and wipes the key; the recovery key unlocks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubsrv-'))
  srv = await start(dir)
  const c = client(srv.port)
  const { recoveryKey } = (await c.call('POST', '/api/auth/setup', { password: PASSWORD })).body
  await c.call('POST', '/api/threads', { harness: 'server', title: 'before lock' })
  expect(srv.store).toBeDefined()
  expect((await c.call('POST', '/api/auth/lock', {})).body).toEqual({ ok: true, locked: true })
  expect(srv.store).toBeUndefined()
  expect((await c.call('GET', '/api/threads')).status).toBe(423)
  expect((await c.call('POST', '/api/auth/login', { recoveryKey })).status).toBe(200)
  expect((await c.call('GET', '/api/threads')).body.map((x: any) => x.title)).toEqual(['before lock'])
})
