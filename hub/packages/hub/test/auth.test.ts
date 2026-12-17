// Gate (HubServer) tests: contract [B] routes, locked/uninitialized behaviour, sessions, TOTP, passkeys, pairing, limits.
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { totp } from '../../auth/src/index.ts'
import { FakeDaemon, Harness, PASSWORD, clientSocket, startHarness, until, upgradeStatus } from './harness.ts'
import { SoftAuthenticator } from './webauthn-soft.ts'

let h: Harness | undefined
afterEach(async () => { await h?.close(); h = undefined })

const cookieOf = (r: { headers: Headers }) => /hub_session=([^;]*)/.exec(r.headers.get('set-cookie') ?? '')?.[1] ?? ''

describe('uninitialized and setup', () => {
  it('only state, setup and static work before setup; setup returns the recovery key once and signs in', async () => {
    h = await startHarness({}, {}, { setup: false })
    expect((await h.api('GET', '/api/auth/state', undefined, null)).body).toEqual({ initialized: false, locked: true, signedIn: false, totp: false, passkeys: 0 })
    expect(await h.api('GET', '/api/threads', undefined, null)).toMatchObject({ status: 423, body: { error: 'not_initialized' } })
    expect((await h.api('POST', '/api/auth/login', { password: PASSWORD }, null)).status).toBe(423)
    expect((await h.api('POST', '/api/pairing-codes', {}, null)).status).toBe(423)
    expect(await upgradeStatus(`${h.wsBase}/daemon`, { authorization: 'Bearer x.y' })).toBe(503)
    const parked = await clientSocket(`${h.wsBase}/ws`)
    await until(() => parked.frames.length > 0)
    expect(parked.frames).toEqual([{ t: 'hub_state', locked: true }])

    expect((await h.api('POST', '/api/auth/setup', { password: 'short' }, null)).status).toBe(400)
    const r = await h.api('POST', '/api/auth/setup', { password: PASSWORD }, null) // browser: no sessionId in the body
    expect(r.status).toBe(200)
    expect(Object.keys(r.body)).toEqual(['recoveryKey'])
    expect(r.body.recoveryKey).toMatch(/^([A-Z2-9]{4}-){12}[A-Z2-9]{4}$/)
    const setCookie = r.headers.get('set-cookie')!
    expect(setCookie).toMatch(/^hub_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/) // no Secure over plain http
    await until(() => parked.state.code !== undefined)
    expect(parked.state.code).toBe(4001)
    // the keyfile holds neither the password nor the recovery key
    const vault = fs.readFileSync(path.join(h.dir, 'vault.json'), 'utf8')
    expect(vault).not.toContain(PASSWORD); expect(vault).not.toContain(r.body.recoveryKey)
    // shown once: a second setup is refused and nothing returns the key again
    const again = await h.api('POST', '/api/auth/setup', { password: PASSWORD }, null)
    expect(again.status).toBe(409); expect(JSON.stringify(again.body)).not.toContain(r.body.recoveryKey)
    // the cookie is a session
    const cookie = cookieOf(r)
    const s = await h.api('GET', '/api/auth/state', undefined, null, { cookie: `hub_session=${cookie}` })
    expect(s.body).toEqual({ initialized: true, locked: false, signedIn: true, totp: false, passkeys: 0 })
    expect((await h.api('GET', '/api/threads', undefined, null, { cookie: `hub_session=${cookie}` })).status).toBe(200)
    // the password hash in the (encrypted) store is Argon2id, never the password
    const owner = h.kv.kvGet('auth.user', 'owner') as { passwordHash: string }
    expect(owner.passwordHash.startsWith('$argon2id$')).toBe(true)
  })
})

describe('sessions', () => {
  it('browser cookie, CLI bearer, logout, list and revoke; revoked sockets close', async () => {
    h = await startHarness()
    const browser = await h.api('POST', '/api/auth/login', { password: PASSWORD, deviceLabel: 'phone' }, null)
    expect(browser.status).toBe(200); expect(browser.body).toEqual({ ok: true })
    const cookie = `hub_session=${cookieOf(browser)}`
    const cli = await h.api('POST', '/api/auth/login', { password: PASSWORD }, null, { 'x-hub-client': 'cli' })
    const cliToken = cli.body.sessionId as string
    expect(typeof cliToken).toBe('string')
    const list = (await h.api('GET', '/api/auth/sessions', undefined, cliToken)).body as any[]
    expect(list).toHaveLength(3)
    expect(list.filter(s => s.current)).toHaveLength(1)
    expect(list.map(s => s.label).sort()).toEqual(['cli', 'cli', 'phone'])
    for (const s of list) { expect(s.id).toMatch(/^[0-9a-f]{64}$/); expect(s.id).not.toBe(cliToken); expect(new Date(s.expiresAt).getTime() - new Date(s.createdAt).getTime()).toBe(30 * 86400_000) }
    // a socket on the browser session closes when that session is revoked from the CLI
    const sock = await clientSocket(`${h.wsBase}/ws`, { cookie, origin: h.base })
    await until(() => sock.frames.length > 0)
    expect(sock.frames[0]).toEqual({ t: 'hub_state', locked: false })
    const phone = list.find(s => s.label === 'phone')
    expect((await h.api('DELETE', `/api/auth/sessions/${phone.id}`, undefined, cliToken)).body).toEqual({ ok: true })
    await until(() => sock.state.code !== undefined)
    expect(sock.state.code).toBe(4003)
    expect((await h.api('GET', '/api/threads', undefined, null, { cookie })).status).toBe(401)
    expect((await h.api('DELETE', `/api/auth/sessions/${phone.id}`, undefined, cliToken)).status).toBe(404)
    // logout ends the current session and clears the cookie
    const out = await h.api('POST', '/api/auth/logout', {}, cliToken)
    expect(out.status).toBe(200); expect(out.headers.get('set-cookie')).toContain('Max-Age=0')
    expect((await h.api('GET', '/api/threads', undefined, cliToken)).status).toBe(401)
    expect((await h.api('GET', '/api/threads')).status).toBe(200) // the setup session is untouched
  })

  it('cookie sessions refuse foreign browser origins; Secure cookies when HUB_ORIGIN is https', async () => {
    h = await startHarness({}, { origin: 'https://hub.example.com' })
    const r = await h.api('POST', '/api/auth/login', { password: PASSWORD }, null)
    expect(r.headers.get('set-cookie')).toMatch(/; Secure$/)
    const cookie = `hub_session=${cookieOf(r)}`
    expect((await h.api('POST', '/api/threads', { title: 'x' }, null, { cookie, origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await h.api('POST', '/api/threads', { title: 'x' }, null, { cookie, origin: 'https://hub.example.com' })).status).toBe(200)
    expect(await upgradeStatus(`${h.wsBase}/ws`, { cookie, origin: 'https://evil.example.com' })).toBe(403)
    expect(await upgradeStatus(`${h.wsBase}/ws`, { cookie, origin: 'https://hub.example.com' })).toBe(101)
    // bearer (CLI) requests are not browser requests: no origin check
    expect((await h.api('POST', '/api/threads', { title: 'y' }, h.token, { origin: 'https://evil.example.com' })).status).toBe(200)
  })
})

describe('locked hub', () => {
  it('restart -> locked: 423, parked /ws, daemon 503; wrong password 401; login unlocks and closes parked sockets with 4001', async () => {
    h = await startHarness()
    const { key } = await h.pair('mac')
    const oldToken = h.token
    await h.restart()
    expect((await h.api('GET', '/api/auth/state', undefined, null)).body).toEqual({ initialized: true, locked: true, signedIn: false, totp: false, passkeys: 0 })
    expect(await h.api('GET', '/api/threads', undefined, oldToken)).toMatchObject({ status: 423, body: { error: 'locked' } })
    expect((await h.api('POST', '/api/auth/passkey/login/options', {}, null)).status).toBe(423)
    expect((await h.api('POST', '/api/pair', { code: '123456', machineName: 'x' }, null)).status).toBe(423)
    expect(await upgradeStatus(`${h.wsBase}/daemon`, { authorization: `Bearer ${key}` })).toBe(503)
    const parked = await clientSocket(`${h.wsBase}/ws`, { authorization: `Bearer ${oldToken}` })
    await until(() => parked.frames.length > 0)
    parked.ws.send(JSON.stringify({ t: 'subscribe_index' })) // ignored while locked
    await new Promise(r => setTimeout(r, 50))
    expect(parked.frames).toEqual([{ t: 'hub_state', locked: true }])
    expect((await h.login({ password: 'wrong password' })).status).toBe(401)
    expect(h.server.phase).toBe('locked')
    const ok = await h.login()
    expect(ok.status).toBe(200)
    await until(() => parked.state.code !== undefined)
    expect(parked.state.code).toBe(4001)
    // the old 30-day session works again after the unlock; the paired machine connects
    expect((await h.api('GET', '/api/threads', undefined, oldToken)).status).toBe(200)
    const d = new FakeDaemon(h.wsBase, key, 'm_mac')
    expect((await d.connect()).machineId).toBe('m_mac')
    await d.close()
  })

  it('POST /api/auth/lock notifies sockets, drops daemons; the recovery key unlocks too', async () => {
    h = await startHarness()
    const { key } = await h.pair('mac')
    const d = new FakeDaemon(h.wsBase, key, 'm_mac'); await d.connect()
    const sock = await clientSocket(`${h.wsBase}/ws`, { authorization: `Bearer ${h.token}` })
    await until(() => sock.frames.length > 0)
    expect((await h.api('POST', '/api/auth/lock', {})).body).toEqual({ ok: true, locked: true })
    await until(() => sock.frames.length === 2 && d.closeCode !== undefined)
    expect(sock.frames[1]).toEqual({ t: 'hub_state', locked: true })
    expect(d.closeCode).toBe(4002)
    expect((await h.api('GET', '/api/threads')).status).toBe(423)
    expect((await h.login({ recoveryKey: 'AAAA-BBBB' })).status).toBe(401)
    const r = await h.login({ recoveryKey: h.recoveryKey.toLowerCase() })
    expect(r.status).toBe(200)
    await until(() => sock.state.code === 4001)
    // a password-field recovery key also works and does not overwrite the stored password hash
    await h.server.lock()
    expect((await h.login({ password: h.recoveryKey })).status).toBe(200)
    expect((await h.login({ password: PASSWORD })).status).toBe(200)
  })
})

describe('TOTP', () => {
  it('setup/enable/login with replay protection; wrong code while locked re-locks; disable', async () => {
    let now = 1_800_000_000_000
    h = await startHarness({}, { now: () => now })
    const s = (await h.api('POST', '/api/auth/totp/setup', {})).body
    expect(s.uri).toContain('otpauth://totp/')
    expect((await h.api('POST', '/api/auth/totp/setup', {})).status).toBe(200) // re-setup before enabling is fine
    const secret = (h.kv.kvGet('auth.user', 'owner') as any).totpPending.secret as string
    expect((await h.api('POST', '/api/auth/totp/enable', { code: '000000' === totp(secret, now) ? '111111' : '000000' })).status).toBe(401)
    expect((await h.api('POST', '/api/auth/totp/enable', { code: totp(secret, now) })).status).toBe(200)
    expect((await h.api('POST', '/api/auth/totp/setup', {})).status).toBe(409)
    expect((await h.api('GET', '/api/auth/state', undefined, null)).body.totp).toBe(true)
    // the code used to enable cannot be replayed
    expect((await h.login({ password: PASSWORD, totp: totp(secret, now) })).status).toBe(401)
    expect(await h.login({ password: PASSWORD })).toMatchObject({ status: 401, body: { error: 'totp_required', totp: true } })
    now += 30_000
    expect((await h.login({ password: PASSWORD, totp: totp(secret, now) })).status).toBe(200)
    // locked: the hint file says TOTP is on; a wrong code re-locks the vault
    await h.restart()
    expect((await h.api('GET', '/api/auth/state', undefined, null)).body).toMatchObject({ locked: true, totp: true })
    now += 30_000
    expect((await h.login({ password: PASSWORD, totp: '000000' === totp(secret, now) ? '111111' : '000000' })).status).toBe(401)
    expect(h.server.phase).toBe('locked')
    expect((await h.api('GET', '/api/threads')).status).toBe(423)
    expect((await h.login({ password: PASSWORD, totp: totp(secret, now) })).status).toBe(200)
    // the recovery key skips TOTP (lost authenticator) and can disable it
    await h.server.lock()
    expect((await h.login({ recoveryKey: h.recoveryKey })).status).toBe(200)
    expect((await h.api('POST', '/api/auth/totp/disable', { recoveryKey: h.recoveryKey })).status).toBe(200)
    expect((await h.api('GET', '/api/auth/state', undefined, null)).body.totp).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(h.dir, 'auth-state.json'), 'utf8'))).toEqual({ totp: false, passkeys: 0 })
  })
})

describe('rate limiting', () => {
  it('5 failures per IP and 20 globally per 15 minutes -> 429 with Retry-After', async () => {
    let now = 1_800_000_000_000
    h = await startHarness({}, { now: () => now, trustProxy: true })
    const from = (ip: string, body: Record<string, unknown> = { password: 'nope nope' }) => h!.api('POST', '/api/auth/login', body, null, { 'x-forwarded-for': `203.0.113.9, ${ip}` })
    for (let i = 0; i < 5; i++) expect((await from('198.51.100.1')).status).toBe(401)
    const limited = await from('198.51.100.1', { password: PASSWORD })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(800)
    expect((await from('198.51.100.2', { password: PASSWORD })).status).toBe(200) // another IP; success clears its count
    expect((await from('198.51.100.3', {})).status).toBe(400) // malformed: not counted
    for (let ip = 10; ip < 25; ip++) await from(`198.51.100.${ip}`) // 15 more failures: 20 in the window
    expect((await from('198.51.100.99', { password: PASSWORD })).status).toBe(429)
    // pairing guesses count too
    expect((await h.api('POST', '/api/pair', { code: '000000', machineName: 'x' }, null, { 'x-forwarded-for': '198.51.100.50' })).status).toBe(429)
    now += 15 * 60_000 + 1000
    expect((await from('198.51.100.1', { password: PASSWORD })).status).toBe(200)
  })
})

describe('pairing', () => {
  it('one-use 6-digit codes, machine ids from names, revoke disconnects, explicit ids must be free', async () => {
    let now = 1_800_000_000_000
    h = await startHarness({}, { now: () => now })
    const code = (await h.api('POST', '/api/pairing-codes', {})).body
    expect(code.code).toMatch(/^\d{6}$/)
    expect(new Date(code.expiresAt).getTime()).toBe(now + 5 * 60_000)
    expect((await h.api('POST', '/api/pairing-codes', {}, null)).status).toBe(401) // needs a session
    const r = await h.api('POST', '/api/pair', { code: code.code, machineName: 'Work MacBook' }, null)
    expect(r.status).toBe(200)
    expect(r.body.machineId).toBe('m_work-macbook')
    expect(r.body.key).toMatch(/^[\w-]+\.[\w-]{40,}$/)
    expect((await h.api('POST', '/api/pair', { code: code.code, machineName: 'again' }, null)).status).toBe(401) // one use
    const late = (await h.api('POST', '/api/pairing-codes', {})).body
    now += 5 * 60_000
    expect((await h.api('POST', '/api/pair', { code: late.code, machineName: 'late' }, null)).status).toBe(401) // expired
    // same name again -> a new id, never a silent takeover
    expect((await h.pair('Work MacBook')).machineId).toBe('m_work-macbook-2')
    const taken = (await h.api('POST', '/api/pairing-codes', {})).body
    expect((await h.api('POST', '/api/pair', { code: taken.code, machineName: 'x', machineId: 'm_work-macbook' }, null)).status).toBe(409)
    // the key is only stored hashed
    expect(JSON.stringify([...h.kv.data.get('auth.machines')!.values()])).not.toContain(r.body.key.split('.')[1])
    // revoke: connected daemon dropped with 4003, reconnect refused, id free again
    const d = new FakeDaemon(h.wsBase, r.body.key, 'm_work-macbook'); await d.connect()
    expect((await h.api('DELETE', '/api/machines/m_work-macbook/key')).body).toEqual({ ok: true, revoked: 1 })
    await until(() => d.closeCode !== undefined)
    expect(d.closeCode).toBe(4003)
    expect(await upgradeStatus(`${h.wsBase}/daemon`, { authorization: `Bearer ${r.body.key}` })).toBe(401)
    expect((await h.api('DELETE', '/api/machines/m_work-macbook/key')).status).toBe(404)
    expect((await h.pair('other', { machineId: 'm_work-macbook' })).machineId).toBe('m_work-macbook')
  })
})

describe('password change', () => {
  it('needs the current password (or recovery key), signs out other sessions, re-wraps the vault', async () => {
    h = await startHarness()
    const other = (await h.api('POST', '/api/auth/login', { password: PASSWORD }, null, { 'x-hub-client': 'cli' })).body.sessionId
    expect((await h.api('POST', '/api/auth/password', { current: 'wrong one', next: 'new password 1' })).status).toBe(401)
    expect((await h.api('POST', '/api/auth/password', { current: PASSWORD, next: 'short' })).status).toBe(400)
    expect((await h.api('POST', '/api/auth/password', { current: PASSWORD, next: 'new password 1' })).status).toBe(200)
    expect((await h.api('GET', '/api/threads', undefined, other)).status).toBe(401)
    expect((await h.api('GET', '/api/threads')).status).toBe(200)
    expect((await h.login({ password: PASSWORD })).status).toBe(401)
    expect((await h.login({ password: 'new password 1' })).status).toBe(200)
    await h.restart()
    expect((await h.login({ password: PASSWORD })).status).toBe(401)
    expect((await h.login({ password: 'new password 1' })).status).toBe(200)
    expect((await h.api('POST', '/api/auth/password', { current: h.recoveryKey, next: 'newer password 2' })).status).toBe(200)
    await h.restart()
    expect((await h.login({ password: 'newer password 2' })).status).toBe(200)
  })
})

describe('passkeys (real WebAuthn verification, software authenticator)', () => {
  it('register while signed in, sign in with it, locked -> 423, list and delete', async () => {
    h = await startHarness()
    const origin = `http://localhost:${h.server.port}` // default HUB_ORIGIN
    const authr = new SoftAuthenticator(origin, 'localhost')
    expect((await h.api('POST', '/api/auth/passkey/register/options', {}, null)).status).toBe(401)
    expect((await h.api('POST', '/api/auth/passkey/login/options', {}, null)).status).toBe(404) // none registered
    const opts = (await h.api('POST', '/api/auth/passkey/register/options', {})).body
    expect(opts.rp).toEqual({ name: 'Agent Hub', id: 'localhost' })
    expect((await h.api('POST', '/api/auth/passkey/register/verify', { response: new SoftAuthenticator('http://evil.test', 'localhost').register(opts) })).status).toBe(400)
    const opts2 = (await h.api('POST', '/api/auth/passkey/register/options', {})).body
    const reg = await h.api('POST', '/api/auth/passkey/register/verify', { response: authr.register(opts2), label: 'laptop' })
    expect(reg.body).toEqual({ ok: true, id: authr.id })
    const list = (await h.api('GET', '/api/auth/passkeys')).body
    expect(list).toEqual([{ id: authr.id, label: 'laptop', createdAt: expect.any(String), transports: ['internal'] }])
    expect((await h.api('GET', '/api/auth/state', undefined, null)).body.passkeys).toBe(1)
    // sign in with the passkey (no session)
    const lo = (await h.api('POST', '/api/auth/passkey/login/options', {}, null)).body
    expect(lo.allowCredentials.map((c: any) => c.id)).toEqual([authr.id])
    const bad = authr.authenticate({ challenge: 'not-the-challenge' })
    expect((await h.api('POST', '/api/auth/passkey/login/verify', { response: bad }, null)).status).toBe(401)
    const lo2 = (await h.api('POST', '/api/auth/passkey/login/options', {}, null)).body
    const ok = await h.api('POST', '/api/auth/passkey/login/verify', { response: authr.authenticate(lo2) }, null)
    expect(ok.status).toBe(200)
    const cookie = `hub_session=${cookieOf(ok)}`
    expect((await h.api('GET', '/api/threads', undefined, null, { cookie })).status).toBe(200)
    expect((await h.api('GET', '/api/auth/passkeys')).body[0].lastUsedAt).toEqual(expect.any(String))
    // locked: passkeys cannot unlock the vault
    await h.restart()
    expect((await h.api('GET', '/api/auth/state', undefined, null)).body).toMatchObject({ locked: true, passkeys: 1 })
    expect(await h.api('POST', '/api/auth/passkey/login/verify', { response: authr.authenticate(lo2) }, null)).toMatchObject({ status: 423, body: { error: 'locked' } })
    await h.login()
    expect((await h.api('DELETE', `/api/auth/passkeys/${authr.id}`)).body).toEqual({ ok: true })
    expect((await h.api('GET', '/api/auth/passkeys')).body).toEqual([])
  })
})

describe('limits', () => {
  it('oversized bodies are rejected; unknown auth routes 404', async () => {
    h = await startHarness()
    expect((await h.api('POST', '/api/auth/login', { password: 'x'.repeat(70 * 1024) }, null)).status).toBe(413)
    expect((await h.api('POST', '/api/auth/nope', {})).status).toBe(404)
    expect((await h.api('GET', '/api/auth/login', undefined, null)).status).toBe(405)
  })
})
