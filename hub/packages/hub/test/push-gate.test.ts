// Lock notices through the gate (D6 A): devices turn them on through /api/push, a locked start or a manual lock sends
// one encrypted push per device and lock episode, failed deliveries are retried while the hub stays locked, and
// subscriptions end with their sessions. The push service is a fake fetch; payloads are decrypted like a browser would.
import { afterEach, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Harness, PASSWORD, startHarness, until } from './harness.ts'
import { decryptPayload, type PushFetch, type PushOptions } from '../src/index.ts'

let h: Harness | undefined
afterEach(async () => { await h?.close(); h = undefined })

function device(name: string) {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  const auth = crypto.randomBytes(16).toString('base64url')
  return { name, priv: ecdh.getPrivateKey(), auth, sub: { endpoint: `http://127.0.0.1:9/push/${name}`, expirationTime: null, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth } } }
}

interface Call { url: string; headers: Record<string, string>; body: Uint8Array }
function pushService(answer: (c: Call, n: number) => number = () => 201) {
  const calls: Call[] = []
  const fetch: PushFetch = async (url, init) => {
    const c = { url, headers: init.headers, body: init.body }
    calls.push(c)
    return { status: answer(c, calls.length), text: async () => '' }
  }
  return { calls, fetch }
}

const open = (d: ReturnType<typeof device>, c: Call) => JSON.parse(decryptPayload(Buffer.from(c.body), d.priv, d.auth).toString())
const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

async function withPush(extra: Partial<PushOptions> = {}, answer?: (c: Call, n: number) => number) {
  const svc = pushService(answer)
  const harness = new Harness()
  harness.serverOpts = { push: { path: path.join(harness.dir, 'push.json'), hosts: ['127.0.0.1'], allowHttp: true, fetch: svc.fetch, retryMs: [30, 30], ...extra } }
  await harness.start(); await harness.setup()
  h = harness
  return { h: harness, svc }
}

describe('lock notices (Web Push)', () => {
  it('a locked start notifies each device once per lock episode; unlocking starts a new one', async () => {
    const { h, svc } = await withPush()
    const laptop = device('laptop'), phone = device('phone')
    const laptopToken = h.token
    expect((await h.api('POST', '/api/push/subscriptions', laptop.sub)).body).toMatchObject({ ok: true, id: expect.stringMatching(/^[0-9a-f]{16}$/) })
    const phoneToken = (await h.api('POST', '/api/auth/login', { password: PASSWORD, deviceLabel: 'phone' }, null, { 'x-hub-client': 'cli' })).body.sessionId as string
    expect((await h.api('POST', '/api/push/subscriptions', { subscription: phone.sub }, phoneToken)).status).toBe(200)
    const info = (await h.api('GET', '/api/push')).body
    expect(info.enabled).toBe(true)
    expect(Buffer.from(info.publicKey, 'base64url')).toHaveLength(65)
    expect(info.subscriptions.map((s: any) => [s.label, s.current, s.service])).toEqual([['cli', true, '127.0.0.1'], ['phone', false, '127.0.0.1']])
    const sessions = (await h.api('GET', '/api/auth/sessions')).body as any[]
    expect(sessions.every(s => s.lockNotices === true)).toBe(true)
    expect(fs.statSync(path.join(h.dir, 'push.json')).mode & 0o777).toBe(0o600)
    expect(svc.calls).toHaveLength(0) // nothing while unlocked

    await h.restart() // the process restarts: locked
    await until(() => svc.calls.length === 2)
    const byName = new Map(svc.calls.map(c => [c.url.split('/').pop(), c]))
    for (const d of [laptop, phone]) {
      const c = byName.get(d.name)!
      expect(open(d, c)).toMatchObject({ t: 'locked', reason: 'restart' })
      expect(c.headers).toMatchObject({ 'content-encoding': 'aes128gcm', urgency: 'high', topic: 'hub-lock', ttl: '43200' })
      const jwt = /^vapid t=([^,]+), k=(.+)$/.exec(c.headers.authorization!)!
      expect(jwt[2]).toBe(info.publicKey)
      const claims = JSON.parse(Buffer.from(jwt[1]!.split('.')[1]!, 'base64url').toString())
      expect(claims).toMatchObject({ aud: 'http://127.0.0.1:9', sub: 'mailto:agent-hub@localhost' })
    }
    // while locked: nothing in push.json is thread data, and the API stays closed
    expect((await h.api('GET', '/api/push', undefined, laptopToken)).status).toBe(423)

    await h.restart() // crash loop / second restart while still locked: no second notice
    await pause(120)
    expect(svc.calls).toHaveLength(2)

    expect((await h.login()).status).toBe(200) // unlock ends the episode
    await h.restart()
    await until(() => svc.calls.length === 4)
    expect(svc.calls.slice(2).map(c => open(c.url.endsWith('laptop') ? laptop : phone, c).reason)).toEqual(['restart', 'restart'])
  })

  it('a manual lock notifies the other devices, not the one that locked', async () => {
    const { h, svc } = await withPush()
    const laptop = device('laptop'), phone = device('phone')
    await h.api('POST', '/api/push/subscriptions', laptop.sub)
    const phoneToken = (await h.api('POST', '/api/auth/login', { password: PASSWORD }, null, { 'x-hub-client': 'cli' })).body.sessionId as string
    await h.api('POST', '/api/push/subscriptions', phone.sub, phoneToken)
    expect((await h.api('POST', '/api/auth/lock', {})).status).toBe(200) // from the laptop session
    await until(() => svc.calls.length === 1)
    expect(svc.calls[0]!.url).toMatch(/phone$/)
    expect(open(phone, svc.calls[0]!)).toMatchObject({ t: 'locked', reason: 'manual' })
    await h.restart() // same episode
    await pause(120)
    expect(svc.calls).toHaveLength(1)
  })

  it('retries while locked when the push service fails, and drops a subscription it says is gone', async () => {
    const { h, svc } = await withPush({}, (c, n) => (c.url.endsWith('flaky') ? (n <= 2 ? 503 : 201) : 410))
    const flaky = device('flaky'), gone = device('gone')
    await h.api('POST', '/api/push/subscriptions', flaky.sub)
    const other = (await h.api('POST', '/api/auth/login', { password: PASSWORD }, null, { 'x-hub-client': 'cli' })).body.sessionId as string
    await h.api('POST', '/api/push/subscriptions', gone.sub, other)
    await h.restart()
    await until(() => svc.calls.filter(c => c.url.endsWith('flaky')).length === 2) // 503, then 201 after a retry
    const pushFile = () => JSON.parse(fs.readFileSync(path.join(h.dir, 'push.json'), 'utf8'))
    await until(() => pushFile().lockNotifiedAt !== undefined)
    expect(pushFile().subscriptions.map((s: any) => s.endpoint)).toEqual([flaky.sub.endpoint]) // 410 removed the other
    expect(pushFile().subscriptions[0].lastOkAt).toBeGreaterThan(0)
    expect(h.logs.join('\n')).toMatch(/is gone \(410\); removed/)
  })

  it('stops retrying when the hub is unlocked meanwhile, and gives up after the last wait', async () => {
    const { h, svc } = await withPush({ retryMs: [60, 60] }, () => 500)
    await h.api('POST', '/api/push/subscriptions', device('a').sub)
    await h.restart()
    await until(() => svc.calls.length === 3) // first try + 2 retries
    await pause(150)
    expect(svc.calls).toHaveLength(3)
    expect(h.logs.join('\n')).toMatch(/gave up on 1 device/)
    expect((await h.login()).status).toBe(200)
    await h.restart()
    await until(() => svc.calls.length === 4)
    expect((await h.login()).status).toBe(200) // unlocked before the retry fires
    await pause(150)
    expect(svc.calls).toHaveLength(4)
  })

  it('subscriptions end with their session: sign-out, revoke, password change', async () => {
    const { h } = await withPush()
    const mk = async (label: string) => (await h.api('POST', '/api/auth/login', { password: PASSWORD, deviceLabel: label }, null, { 'x-hub-client': 'cli' })).body.sessionId as string
    const a = await mk('a'), b = await mk('b'), c = await mk('c')
    for (const [t, n] of [[a, 'a'], [b, 'b'], [c, 'c']] as const) expect((await h.api('POST', '/api/push/subscriptions', device(n).sub, t)).status).toBe(200)
    const labels = async () => ((await h.api('GET', '/api/push')).body.subscriptions as any[]).map(s => s.label).sort()
    expect(await labels()).toEqual(['a', 'b', 'c'])
    await h.api('POST', '/api/auth/logout', {}, a)
    expect(await labels()).toEqual(['b', 'c'])
    const sid = ((await h.api('GET', '/api/auth/sessions')).body as any[]).find(s => s.label === 'b').id
    await h.api('DELETE', `/api/auth/sessions/${sid}`)
    expect(await labels()).toEqual(['c'])
    expect((await h.api('POST', '/api/auth/password', { current: PASSWORD, next: 'another long passphrase' })).status).toBe(200)
    expect(await labels()).toEqual([])
    // a device removes its own notice, or another device's by id
    await h.api('POST', '/api/push/subscriptions', device('me').sub)
    expect((await h.api('DELETE', '/api/push/subscriptions/current')).body).toEqual({ ok: true, removed: 1 })
    expect((await h.api('DELETE', '/api/push/subscriptions/0123456789abcdef')).status).toBe(404)
  })

  it('test notice, validation and access', async () => {
    const { h, svc } = await withPush({ hosts: ['127.0.0.1'] })
    expect((await h.api('POST', '/api/push/test', {})).status).toBe(404) // not on for this device yet
    const me = device('me')
    expect((await h.api('POST', '/api/push/subscriptions', { ...me.sub, endpoint: 'https://push.example.org/x' })).body.error).toMatch(/not on this hub's list/)
    expect((await h.api('POST', '/api/push/subscriptions', { ...me.sub, keys: { p256dh: 'AAAA', auth: me.auth } })).status).toBe(400)
    expect((await h.api('POST', '/api/push/subscriptions', me.sub, null)).status).toBe(401)
    const machine = await h.pair('box')
    expect((await h.api('POST', '/api/push/subscriptions', me.sub, machine.key)).status).toBe(401) // machine keys cannot
    expect((await h.api('POST', '/api/push/subscriptions', me.sub)).status).toBe(200)
    const t = await h.api('POST', '/api/push/test', {})
    expect(t.body).toEqual({ ok: true, status: 201, gone: false })
    expect(open(me, svc.calls[0]!)).toMatchObject({ t: 'test' })
    expect(svc.calls[0]!.headers.ttl).toBe('300')
  })

  it('without push options the hub says so', async () => {
    h = await startHarness()
    expect((await h.api('GET', '/api/push')).body).toEqual({ enabled: false })
    expect((await h.api('POST', '/api/push/subscriptions', device('x').sub)).status).toBe(404)
    expect(((await h.api('GET', '/api/auth/sessions')).body as any[])[0].lockNotices).toBe(false)
  })

  it('a deployed hub (https origin) signs as itself, and HTTPS endpoints are required by default', async () => {
    const first = await withPush({ allowHttp: false })
    expect((await first.h.api('POST', '/api/push/subscriptions', device('x').sub)).body.error).toMatch(/https/)
    await first.h.close()
    const svc = pushService()
    const harness = new Harness()
    harness.serverOpts = { origin: 'https://hub.example.com', push: { path: path.join(harness.dir, 'push.json'), fetch: svc.fetch } }
    await harness.start(); await harness.setup()
    h = harness // afterEach closes it
    const d = device('fcm')
    const sub = { ...d.sub, endpoint: 'https://fcm.googleapis.com/fcm/send/abc' }
    expect((await harness.api('POST', '/api/push/subscriptions', sub)).status).toBe(200)
    await harness.api('POST', '/api/push/test', {})
    const claims = JSON.parse(Buffer.from(/t=([^,]+)/.exec(svc.calls[0]!.headers.authorization!)![1]!.split('.')[1]!, 'base64url').toString())
    expect(claims).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'https://hub.example.com' })
    expect(claims.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(12 * 3600)
  })
})
