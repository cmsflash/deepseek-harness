// hubctl sign-in commands against a real local HTTP server implementing contract [B].
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../src/hubctl.ts'
import { saveCliConfig } from '../src/config.ts'
import { startFakeHub } from './fake-hub.ts'

let hub: Awaited<ReturnType<typeof startFakeHub>>
let dir: string
let configPath: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'hubctl-auth-')); configPath = join(dir, 'cli.json') })
afterEach(async () => { await hub?.close() })

function io(answers: { secret?: string[]; line?: string[] } = {}) {
  const out: string[] = []; const err: string[] = []; const prompts: string[] = []
  const secrets = [...(answers.secret ?? [])]; const lines = [...(answers.line ?? [])]
  return {
    out, err, prompts,
    io: {
      out: (s: string) => out.push(s), err: (s: string) => err.push(s), configPath, env: {},
      readSecret: async (p: string) => { prompts.push(`secret:${p}`); return secrets.shift() ?? '' },
      readLine: async (p: string) => { prompts.push(`line:${p}`); return lines.shift() ?? '' },
    },
  }
}
const saved = async () => JSON.parse(await readFile(configPath, 'utf8'))

describe('hubctl login', () => {
  it('asks for the password without echo, sends X-Hub-Client: cli, saves the session 0600, then uses it as a bearer', async () => {
    hub = await startFakeHub()
    const t = io({ secret: ['correct horse'] })
    expect(await main(['login', hub.url, '--label', 'test-laptop'], t.io)).toBe(0)
    expect(t.prompts).toEqual([`secret:password for ${hub.url}: `])
    const login = hub.calls.find((c) => c.path === '/api/auth/login')!
    expect(login.headers['x-hub-client']).toBe('cli')
    expect(login.body).toEqual({ password: 'correct horse', deviceLabel: 'test-laptop' })
    const cfg = await saved()
    expect(cfg).toEqual({ hubUrl: hub.url, sessionId: 'sess_1' })
    if (process.platform !== 'win32') expect((await stat(configPath)).mode & 0o777).toBe(0o600)
    expect(t.out.join('\n')).toMatch(/signed in to http:\/\/127\.0\.0\.1:\d+; session saved/)
    expect(t.out.join('\n')).not.toContain('correct horse')
    const m = io()
    expect(await main(['machines'], m.io)).toBe(0)
    expect(hub.calls.at(-1)).toMatchObject({ path: '/api/machines', headers: { authorization: 'Bearer sess_1' } })
  })

  it('asks for a TOTP code when the hub has TOTP on; wrong password saves nothing', async () => {
    hub = await startFakeHub({ totp: '123456' })
    const bad = io({ secret: ['wrong'], line: ['123 456'] })
    expect(await main(['login', hub.url], bad.io)).toBe(1)
    expect(bad.err.at(-1)).toMatch(/sign-in failed: wrong password or TOTP code/)
    await expect(readFile(configPath)).rejects.toThrow()
    const good = io({ secret: ['correct horse'], line: ['123 456'] })
    expect(await main(['login', hub.url], good.io)).toBe(0)
    expect(good.prompts).toEqual([`secret:password for ${hub.url}: `, 'line:TOTP code: '])
    expect(hub.calls.filter((c) => c.path === '/api/auth/login').at(-1)!.body).toMatchObject({ password: 'correct horse', totp: '123456' })
  })

  it('a second login replaces the earlier session (the old one is logged out)', async () => {
    hub = await startFakeHub()
    await main(['login', hub.url], io({ secret: ['correct horse'] }).io)
    await main(['login'], io({ secret: ['correct horse'] }).io) // hub from cli.json
    expect((await saved()).sessionId).toBe('sess_2')
    expect([...hub.state.sessions]).toEqual(['sess_2'])
  })

  it('reports rate limiting with Retry-After and a hub that is not set up', async () => {
    hub = await startFakeHub({ failures: 5 })
    const t = io({ secret: ['correct horse'] })
    expect(await main(['login', hub.url], t.io)).toBe(1)
    expect(t.err.at(-1)).toMatch(/too many failed attempts; try again in 900 s/)
    await hub.close()
    hub = await startFakeHub({ initialized: false })
    const u = io({ secret: ['x'] })
    expect(await main(['login', hub.url], u.io)).toBe(1)
    expect(u.err.at(-1)).toMatch(/not set up yet/)
    expect(u.prompts).toEqual([])
  })
})

describe('locked hub: unlock, status, errors', () => {
  it('commands on a locked hub point to `hubctl unlock`; unlock signs in and unlocks', async () => {
    hub = await startFakeHub()
    await main(['login', hub.url], io({ secret: ['correct horse'] }).io)
    hub.state.locked = true // the hub restarted
    const m = io()
    expect(await main(['machines'], m.io)).toBe(1)
    expect(m.err.at(-1)).toMatch(/the hub is locked .*`hubctl unlock`/)
    const st = io()
    expect(await main(['status'], st.io)).toBe(0)
    expect(st.out.join('\n')).toMatch(/vault\s+LOCKED \(run: hubctl unlock\)/)
    const u = io({ secret: ['correct horse'] })
    expect(await main(['unlock'], u.io)).toBe(0)
    expect(u.out.at(-1)).toMatch(/hub unlocked/)
    expect(hub.state.locked).toBe(false)
    const again = io()
    expect(await main(['unlock'], again.io)).toBe(0)
    expect(again.out.at(-1)).toMatch(/is not locked$/)
    expect(again.prompts).toEqual([])
  })

  it('unlock --recovery sends the recovery key', async () => {
    hub = await startFakeHub({ locked: true })
    const u = io({ secret: [' RK-1111-2222 '] })
    expect(await main(['unlock', hub.url, '--recovery'], u.io)).toBe(0)
    expect(u.prompts).toEqual([`secret:recovery key for ${hub.url}: `])
    expect(hub.calls.find((c) => c.path === '/api/auth/login')!.body).toMatchObject({ recoveryKey: 'RK-1111-2222' })
    expect(hub.calls.find((c) => c.path === '/api/auth/login')!.body.password).toBeUndefined()
  })

  it('status --json, signed in or not', async () => {
    hub = await startFakeHub({ totp: '1', passkeys: 2 })
    const s = io()
    expect(await main(['status', hub.url, '--json'], s.io)).toBe(0)
    expect(JSON.parse(s.out[0]!)).toEqual({ hubUrl: hub.url, initialized: true, locked: false, signedIn: false, totp: true, passkeys: 2 })
    const none = io()
    expect(await main(['status'], none.io)).toBe(1)
    expect(none.err.at(-1)).toMatch(/no hub configured/)
  })
})

describe('logout, lock, pair-code', () => {
  it('logout ends the session on the hub and forgets it locally, keeping the hub URL', async () => {
    hub = await startFakeHub()
    await main(['login', hub.url], io({ secret: ['correct horse'] }).io)
    const t = io()
    expect(await main(['logout'], t.io)).toBe(0)
    expect(hub.state.sessions.size).toBe(0)
    expect(await saved()).toEqual({ hubUrl: hub.url })
    const t2 = io()
    expect(await main(['logout'], t2.io)).toBe(0)
    expect(t2.out.at(-1)).toMatch(/not signed in/)
  })
  it('logout of an expired session still forgets it', async () => {
    hub = await startFakeHub()
    await saveCliConfig({ hubUrl: hub.url, sessionId: 'expired' }, configPath)
    expect(await main(['logout'], io().io)).toBe(0)
    expect(await saved()).toEqual({ hubUrl: hub.url })
  })
  it('pair-code prints the code with the hubd command; lock locks', async () => {
    hub = await startFakeHub()
    await main(['login', hub.url], io({ secret: ['correct horse'] }).io)
    const p = io()
    expect(await main(['pair-code'], p.io)).toBe(0)
    expect(p.out[0]).toBe(`pairing code: 654321 (one use, expires 2026-11-26T18:05:00.000Z)\non the machine to add, run: hubd pair 654321 --hub ${hub.url}`)
    const j = io()
    await main(['pair-code', '--json'], j.io)
    expect(JSON.parse(j.out[0]!)).toMatchObject({ code: '654321' })
    const l = io()
    expect(await main(['lock'], l.io)).toBe(0)
    expect(hub.state.locked).toBe(true)
  })
})
