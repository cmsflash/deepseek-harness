// HubStoreAdapter over the real @hub/store (SQLite) opened with the vault's cipher, behind the real gate.
import { afterEach, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { HubToDaemon } from '@hub/protocol'
import { HubStore } from '../../store/src/index.ts'
import { Hub, HubServer, HubStoreAdapter } from '../src/index.ts'
import { FAST_ARGON2, FAST_KDF, FakeDaemon, PASSWORD, until } from './harness.ts'

let server: HubServer | undefined
afterEach(async () => { await server?.close(); server = undefined })

async function boot(dir: string) {
  server = new HubServer({
    vaultPath: path.join(dir, 'vault.json'), kdf: FAST_KDF, argon2: FAST_ARGON2, log: () => {},
    open: async ({ cipher }) => {
      const raw = new HubStore({ dbPath: path.join(dir, 'hub.db'), blobDir: path.join(dir, 'blobs'), cipher })
      const store = new HubStoreAdapter(raw)
      return { hub: new Hub({ store, kv: store, ackTimeoutMs: 1000 }), kv: store, close: () => raw.close() }
    },
  })
  const port = await server.listen(0)
  const base = `http://127.0.0.1:${port}`
  const call = async (m: string, p: string, b?: unknown, token?: string, headers: Record<string, string> = {}) => {
    const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(b !== undefined ? { body: JSON.stringify(b) } : {}) })
    const t = await r.text()
    try { return { status: r.status, body: JSON.parse(t), headers: r.headers } } catch { return { status: r.status, body: t as any, headers: r.headers } }
  }
  return { base, ws: base.replace('http', 'ws'), call }
}

it('real store: kv-backed auth survives restart, queued run_turn and materialize persist, raw streams in chunks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubdb-'))
  let b = await boot(dir)
  const token = (await b.call('POST', '/api/auth/setup', { password: PASSWORD }, undefined, { 'x-hub-client': 'cli' })).body.sessionId as string
  const code = (await b.call('POST', '/api/pairing-codes', {}, token)).body.code
  const { key } = (await b.call('POST', '/api/pair', { code, machineName: 'mac' })).body
  const t = (await b.call('POST', '/api/threads', { harness: 'codex', machineId: 'm_mac', title: 'q' }, token)).body
  expect((await b.call('POST', `/api/threads/${t.id}/messages`, { content: 'hello' }, token)).body.queued).toBe(true)

  // restart: auth state (sessions, machine keys) lives in the encrypted kv
  await server!.close()
  b = await boot(dir)
  expect((await b.call('GET', '/api/threads', undefined, token)).status).toBe(423)
  expect((await b.call('POST', '/api/auth/login', { password: PASSWORD })).status).toBe(200)
  expect((await b.call('GET', '/api/threads', undefined, token)).status).toBe(200)

  const d = new FakeDaemon(b.ws, key, 'm_mac')
  await d.connect()
  const rt = await d.next(m => m.t === 'run_turn') as Extract<HubToDaemon, { t: 'run_turn' }>
  expect(rt.input[0]).toEqual({ type: 'text', text: 'hello' })
  const ev = { at: new Date().toISOString(), body: { kind: 'turn_end' as const, turnId: 'x', status: 'completed' as const }, key: `${rt.reqId}#0` }
  d.send({ t: 'events', threadId: t.id, events: [ev, ev] })
  d.send({ t: 'events', threadId: t.id, events: [ev] })
  await until(async () => (await b.call('GET', `/api/threads/${t.id}`, undefined, token)).body.state === 'idle')
  await new Promise(r => setTimeout(r, 50))
  const evs = (await b.call('GET', `/api/threads/${t.id}/events`, undefined, token)).body as any[]
  expect(evs.filter(e => e.body.kind === 'turn_end')).toHaveLength(1)

  // a 2.5 MiB raw file in several chunks streams back byte-exact (store yields 1 MiB pieces)
  d.send({ t: 'native_discovered', native: { harness: 'codex', nativeId: 'n1' }, title: 'big', updatedAt: '' })
  const tid = ((await d.next(m => m.t === 'thread_bind')) as any).threadId
  const line = 'x'.repeat(1023) + '\n'
  const chunk = line.repeat(640) // 640 KiB
  for (let i = 0; i < 4; i++) d.send({ t: 'raw', chunk: { threadId: tid, file: 'n1.jsonl', startOffset: i * chunk.length, data: chunk } })
  await until(() => d.inbox.filter(m => m.t === 'raw_ack').length === 4)
  const res = await fetch(`${b.base}/api/threads/${tid}/raw?file=n1.jsonl&from=1024`, { headers: { authorization: `Bearer ${key}` } })
  expect(res.headers.get('content-length')).toBe(String(4 * chunk.length - 1024))
  const body = await res.text()
  expect(body.length).toBe(4 * chunk.length - 1024)
  expect(body).toBe(chunk.repeat(4).slice(1024))

  // a materialize for an offline machine is persisted (kv 'hub.queue') and replayed after restart
  const code2 = (await b.call('POST', '/api/pairing-codes', {}, token)).body.code
  const win = (await b.call('POST', '/api/pair', { code: code2, machineName: 'win' })).body
  await b.call('POST', `/api/threads/${tid}/migrate`, { toMachineId: 'm_win', toHarness: 'codex', cwd: 'C:/w' }, token)
  await d.close()
  await server!.close()
  b = await boot(dir)
  expect((await b.call('POST', '/api/auth/login', { password: PASSWORD })).status).toBe(200)
  const w = new FakeDaemon(b.ws, win.key, 'm_win')
  await w.connect()
  const mat = await w.next(m => m.t === 'materialize') as Extract<HubToDaemon, { t: 'materialize' }>
  expect(mat.threadId).toBe(tid)
  expect(mat.files).toEqual([{ file: 'n1.jsonl', fromSeqRawUrl: `/api/threads/${tid}/raw?file=n1.jsonl&from=0` }])
  await w.close()

  // nothing secret in the database file: titles, auth records and keys are ciphertext
  await server!.close(); server = undefined
  const db = new DatabaseSync(path.join(dir, 'hub.db'), { readOnly: true })
  const titles = (db.prepare('SELECT title FROM threads').all() as { title: string }[]).map(r => r.title)
  expect(titles.length).toBeGreaterThan(0)
  for (const ti of titles) expect(ti.startsWith('enc:')).toBe(true)
  const kv = db.prepare("SELECT ns, key, value FROM kv WHERE ns LIKE 'auth.%'").all() as { ns: string; key: string; value: string }[]
  expect(kv.map(r => r.ns)).toEqual(expect.arrayContaining(['auth.user', 'auth.sessions', 'auth.machines']))
  for (const r of kv) { expect(r.value.startsWith('enc:')).toBe(true); expect(r.key).not.toBe(token) }
  db.close()
})
