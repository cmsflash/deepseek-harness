// The real @hub/daemon (mirror loop, raw_ack-gated checkpoints, locked backoff) against the real hub.
import { afterEach, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HarnessDriver } from '@hub/protocol'
import { Daemon } from '../../../packages/daemon/src/index.ts'
import { startServer, type RunningServer } from '../src/index.ts'

const FAST = { kdf: { memory: 1024, passes: 1, parallelism: 1 }, argon2: { memory: 1024, passes: 1, parallelism: 1, tagLength: 32 } }
const PASSWORD = 'integration password'
let srv: RunningServer | undefined
let daemon: Daemon | undefined
afterEach(async () => { await daemon?.stop(); daemon = undefined; await srv?.close(); srv = undefined })

const until = async (f: () => boolean | Promise<boolean>, what: string, ms = 8000) => {
  const t0 = Date.now()
  while (!(await f())) { if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`); await new Promise(r => setTimeout(r, 25)) }
}

it('a paired daemon mirrors a transcript, rides out a lock (503 backoff) and resumes from welcome.rawEnds without gaps or duplicates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubint-'))
  srv = await startServer({ dataDir: path.join(dir, 'hub'), port: 0, host: '127.0.0.1', staticDir: dir, ...FAST, log: () => {} })
  const base = `http://127.0.0.1:${srv.port}`
  const call = async (m: string, p: string, b?: unknown, h: Record<string, string> = {}) => {
    const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...h }, ...(b !== undefined ? { body: JSON.stringify(b) } : {}) })
    const t = await r.text()
    try { return { status: r.status, body: JSON.parse(t) } } catch { return { status: r.status, body: t as any } }
  }
  const token = (await call('POST', '/api/auth/setup', { password: PASSWORD }, { 'x-hub-client': 'cli' })).body.sessionId as string
  const auth = { authorization: `Bearer ${token}` }
  const code = (await call('POST', '/api/pairing-codes', {}, auth)).body.code
  const { key, machineId } = (await call('POST', '/api/pair', { code, machineName: 'laptop' })).body

  const transcript = path.join(dir, 'sess-1.jsonl')
  const line = (n: number) => JSON.stringify({ type: 'note', n, text: `line ${n}` }) + '\n'
  fs.writeFileSync(transcript, line(1) + line(2))
  const driver: HarnessDriver = {
    kind: 'claude-code', available: async () => true,
    discover: async () => [{ native: { harness: 'claude-code', nativeId: 'sess-1', path: transcript, cwd: dir }, title: 'mirrored session', updatedAt: new Date().toISOString() }],
    runTurn: async () => { throw new Error('not used') },
    materialize: async a => a.native,
  }
  const logs: string[] = []
  daemon = new Daemon({
    hubUrl: `ws://127.0.0.1:${srv.port}`, token: key, machineName: 'laptop', drivers: [driver],
    mirror: { intervalMs: 50, discoverEveryMs: 100, checkpointPath: path.join(dir, 'offsets.json'), useWatch: false },
    backoff: { initialMs: 50, maxMs: 200, lockedMs: 100 }, log: m => logs.push(m),
  })
  await daemon.start()

  const raw = async () => {
    const threads = (await call('GET', '/api/threads', undefined, auth)).body
    const t = Array.isArray(threads) ? threads.find((x: any) => x.native?.nativeId === 'sess-1') : undefined
    if (!t) return undefined
    const r = await fetch(`${base}/api/threads/${t.id}/raw?file=sess-1.jsonl`, { headers: auth })
    return r.status === 200 ? { tid: t.id as string, text: await r.text(), machineId: t.machineId as string } : undefined
  }
  await until(async () => (await raw())?.text === line(1) + line(2), 'first mirror')
  expect((await raw())!.machineId).toBe(machineId)

  // lock: the daemon is dropped and refused (503) while the transcript keeps growing
  await srv.lock()
  fs.appendFileSync(transcript, line(3) + line(4))
  await new Promise(r => setTimeout(r, 400))
  expect((await call('GET', '/api/threads', undefined, auth)).status).toBe(423)
  expect(daemon.locked).toBe(true)

  // unlock: the daemon reconnects, learns the stored end from welcome.rawEnds and sends only the new bytes
  expect((await call('POST', '/api/auth/login', { password: PASSWORD })).status).toBe(200)
  fs.appendFileSync(transcript, line(5))
  const all = line(1) + line(2) + line(3) + line(4) + line(5)
  await until(async () => (await raw())?.text === all, 'mirror after unlock')
  await new Promise(r => setTimeout(r, 300)) // nothing extra arrives afterwards
  expect((await raw())!.text).toBe(all)
  expect(logs.some(l => /diverge/i.test(l))).toBe(false)
  // mirrored events: each native offset is converted once (resent frames carry the same key and are dropped)
  const evs = (await call('GET', `/api/threads/${(await raw())!.tid}/events`, undefined, auth)).body as any[]
  const mirrored = evs.filter(e => e.nativeOffset !== undefined).map(e => `${e.nativeOffset}:${e.body.kind}`)
  expect(mirrored.length).toBeGreaterThan(0)
  expect(new Set(mirrored).size).toBe(mirrored.length)
})
