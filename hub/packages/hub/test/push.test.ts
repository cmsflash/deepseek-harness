// Web Push building blocks (D6 A): RFC 8291 encryption against the RFC's own test vector, VAPID JWTs (RFC 8292),
// subscription checks, the push.json store and the sender's handling of push-service answers.
import { describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_PUSH_HOSTS, PushSender, PushStore, checkSubscriptionKeys, decryptPayload, encryptPayload, generateVapidKeys,
  parseSubscription, subscriptionId, vapidAuthorization, type PushFetch,
} from '../src/push.ts'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hubpush-'))
const unwrap = (s: string) => s.replace(/\s+/g, '')

/** A browser's side of a subscription: P-256 key pair plus the 16-byte auth secret. */
export function browserKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys()
  return { priv: ecdh.getPrivateKey(), p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}

describe('RFC 8291 message encryption', () => {
  // RFC 8291 section 5 and appendix A (whitespace inside the published base64url values removed)
  const V = {
    plaintext: 'When I grow up, I want to be a watermelon',
    asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    uaPublic: unwrap('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
    uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
    salt: 'DGv6ra1nlYgDCS1FRnbzlw',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    header: unwrap(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z 9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
      mlMoZIIgDll6e3vCYLocInmYWAmS6Tlz AC8wEqKK6PBru3jl7A8`),
    ciphertext: unwrap(`8pfeW0KbunFT06SuDKoJH9Ql87S1QUrd irN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs bI_0LpXMuGvnzQ`),
    body: unwrap(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
      mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
      pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`),
  }

  it('reproduces the published example byte for byte', () => {
    const body = encryptPayload(Buffer.from(V.plaintext), V.uaPublic, V.auth, {
      salt: Buffer.from(V.salt, 'base64url'), senderPrivate: Buffer.from(V.asPrivate, 'base64url'),
    })
    expect(body.subarray(0, 86).toString('base64url')).toBe(V.header) // salt | rs=4096 | idlen=65 | as_public
    expect(body.subarray(86).toString('base64url')).toBe(V.ciphertext)
    expect(body.toString('base64url')).toBe(V.body)
    expect(body.length).toBe(144)
  })

  it('the receiver side decrypts the example and random messages', () => {
    expect(decryptPayload(Buffer.from(V.body, 'base64url'), Buffer.from(V.uaPrivate, 'base64url'), V.auth).toString()).toBe(V.plaintext)
    const b = browserKeys()
    const msg = JSON.stringify({ t: 'locked', reason: 'restart', at: 1 })
    const one = encryptPayload(Buffer.from(msg), b.p256dh, b.auth)
    const two = encryptPayload(Buffer.from(msg), b.p256dh, b.auth)
    expect(one.equals(two)).toBe(false) // fresh salt and sender key every time
    expect(decryptPayload(one, b.priv, b.auth).toString()).toBe(msg)
    expect(() => decryptPayload(one, b.priv, crypto.randomBytes(16).toString('base64url'))).toThrow() // wrong auth secret
  })

  it('rejects keys that are not a P-256 point or a 16-byte secret', () => {
    const b = browserKeys()
    expect(() => checkSubscriptionKeys(b.p256dh, b.auth)).not.toThrow()
    expect(() => checkSubscriptionKeys(b.p256dh.slice(4), b.auth)).toThrow(/p256dh/)
    const offCurve = Buffer.from(b.p256dh, 'base64url'); offCurve[64] = offCurve[64]! ^ 1
    expect(() => checkSubscriptionKeys(offCurve.toString('base64url'), b.auth)).toThrow(/not a point/)
    expect(() => checkSubscriptionKeys(b.p256dh, crypto.randomBytes(8).toString('base64url'))).toThrow(/auth/)
  })
})

describe('VAPID (RFC 8292)', () => {
  it('signs an ES256 JWT for the push service origin that verifies with the public key', () => {
    const k = generateVapidKeys()
    expect(Buffer.from(k.publicKey, 'base64url')).toHaveLength(65)
    expect(Buffer.from(k.privateKey, 'base64url')).toHaveLength(32)
    const now = Date.UTC(2026, 10, 26, 12)
    const h = vapidAuthorization('https://web.push.apple.com/QK2dJ9x?x=1', k, 'https://hub.example.com', now)
    const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(h)
    expect(m).not.toBeNull()
    const [, head, claims, sig, key] = m!
    expect(key).toBe(k.publicKey)
    expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'ES256' })
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({ aud: 'https://web.push.apple.com', exp: now / 1000 + 12 * 3600, sub: 'https://hub.example.com' })
    const pub = Buffer.from(k.publicKey, 'base64url')
    const pubKey = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') } })
    const raw = Buffer.from(sig!, 'base64url')
    expect(raw).toHaveLength(64) // r || s, not DER
    expect(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, raw)).toBe(true)
  })
})

describe('subscription checks', () => {
  const b = browserKeys()
  const sub = (endpoint: string, keys: Record<string, string> = { p256dh: b.p256dh, auth: b.auth }) => ({ endpoint, keys })
  it('accepts the big browsers\' push services and refuses others', () => {
    for (const e of ['https://fcm.googleapis.com/fcm/send/abc:def', 'https://web.push.apple.com/QK2dJ9x', 'https://updates.push.services.mozilla.com/wpush/v2/gAAA', 'https://wns2-by3p.notify.windows.com/w/?token=x']) {
      expect(parseSubscription(sub(e), { hosts: DEFAULT_PUSH_HOSTS }).endpoint).toBe(e)
    }
    expect(() => parseSubscription(sub('http://fcm.googleapis.com/x'), { hosts: DEFAULT_PUSH_HOSTS })).toThrow(/https/)
    expect(() => parseSubscription(sub('https://169.254.169.254/latest'), { hosts: DEFAULT_PUSH_HOSTS })).toThrow(/not on this hub's list/)
    expect(() => parseSubscription(sub('https://evilpush.apple.com.example/x'), { hosts: DEFAULT_PUSH_HOSTS })).toThrow(/not on this hub's list/)
    expect(() => parseSubscription(sub('https://u:p@fcm.googleapis.com/x'), { hosts: DEFAULT_PUSH_HOSTS })).toThrow(/credentials/)
    expect(() => parseSubscription(sub('https://fcm.googleapis.com/x', { p256dh: 'AAAA', auth: b.auth }), { hosts: DEFAULT_PUSH_HOSTS })).toThrow(/p256dh/)
    expect(() => parseSubscription({}, { hosts: DEFAULT_PUSH_HOSTS })).toThrow(/endpoint required/)
    expect(parseSubscription(sub('http://127.0.0.1:9/p'), { hosts: ['127.0.0.1'], allowHttp: true }).endpoint).toBe('http://127.0.0.1:9/p')
  })
})

describe('PushStore', () => {
  it('keeps one VAPID key pair and one subscription per session in a 0600 file', () => {
    const dir = tmp(), file = path.join(dir, 'push.json')
    const s = new PushStore(file)
    const key = s.vapid.publicKey
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    const a = browserKeys(), c = browserKeys()
    s.upsert({ endpoint: 'https://fcm.googleapis.com/a', p256dh: a.p256dh, auth: a.auth, session: 'S1', sessionExpiresAt: 99 }, 10)
    s.upsert({ endpoint: 'https://fcm.googleapis.com/b', p256dh: c.p256dh, auth: c.auth, session: 'S2' }, 11)
    // the same session re-subscribes (browser rotated the endpoint): the old one goes
    s.upsert({ endpoint: 'https://fcm.googleapis.com/a2', p256dh: a.p256dh, auth: a.auth, session: 'S1' }, 12)
    expect(s.list().map(x => [x.session, x.endpoint])).toEqual([['S2', 'https://fcm.googleapis.com/b'], ['S1', 'https://fcm.googleapis.com/a2']])
    // signing in again on the same browser: the endpoint moves to the new session
    s.upsert({ endpoint: 'https://fcm.googleapis.com/b', p256dh: c.p256dh, auth: c.auth, session: 'S3' }, 13)
    expect(s.list().map(x => x.session).sort()).toEqual(['S1', 'S3'])
    expect(s.forSession('S3')?.id).toBe(subscriptionId('https://fcm.googleapis.com/b'))
    s.setLockNotified(5)
    const again = new PushStore(file) // survives a restart
    expect(again.vapid.publicKey).toBe(key)
    expect(again.list()).toHaveLength(2)
    expect(again.lockNotified).toBe(true)
    again.setLockNotified(undefined)
    expect(new PushStore(file).lockNotified).toBe(false)
    expect(again.removeSession('S1')).toBe(1)
    expect(new PushStore(file).list().map(x => x.session)).toEqual(['S3'])
  })

  it('a damaged file is set aside and replaced (devices must turn notices on again)', () => {
    const dir = tmp(), file = path.join(dir, 'push.json')
    fs.writeFileSync(file, '{broken')
    const logs: string[] = []
    const s = new PushStore(file, m => logs.push(m))
    expect(s.list()).toEqual([])
    expect(logs.join('\n')).toMatch(/could not be read/)
    expect(fs.readdirSync(dir).some(f => f.startsWith('push.json.unreadable-'))).toBe(true)
  })
})

describe('PushSender', () => {
  function setup(answer: (n: number) => number | Error) {
    const store = new PushStore(path.join(tmp(), 'push.json'))
    const b = browserKeys()
    const rec = store.upsert({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', p256dh: b.p256dh, auth: b.auth, session: 'S1' }, 1)
    const calls: { url: string; headers: Record<string, string>; body: Uint8Array }[] = []
    const fetch: PushFetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body })
      const a = answer(calls.length)
      if (a instanceof Error) throw a
      return { status: a, text: async () => (a >= 400 ? 'nope' : '') }
    }
    const logs: string[] = []
    const sender = new PushSender({ store, subject: 'https://hub.example.com', fetch, now: () => 1_000_000, log: m => logs.push(m) })
    return { store, b, rec, calls, sender, logs }
  }

  it('posts an encrypted aes128gcm body with VAPID, TTL, urgency and topic', async () => {
    const t = setup(() => 201)
    const r = await t.sender.send(t.rec, { t: 'locked', reason: 'restart', at: 7 }, { ttl: 43200, urgency: 'high', topic: 'hublock' })
    expect(r).toEqual({ id: t.rec.id, status: 201, ok: true, gone: false, retry: false })
    const c = t.calls[0]!
    expect(c.url).toBe(t.rec.endpoint)
    expect(c.headers).toMatchObject({ 'content-encoding': 'aes128gcm', ttl: '43200', urgency: 'high', topic: 'hublock' })
    expect(c.headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/)
    expect(JSON.parse(decryptPayload(Buffer.from(c.body), t.b.priv, t.b.auth).toString())).toEqual({ t: 'locked', reason: 'restart', at: 7 })
    expect(t.store.forSession('S1')?.lastOkAt).toBe(1_000_000)
  })

  it('404/410 removes the subscription; 429, 5xx and no answer are retryable; other errors are recorded', async () => {
    let t = setup(() => 410)
    expect(await t.sender.send(t.rec, { t: 'test', at: 1 }, { ttl: 60 })).toMatchObject({ gone: true, retry: false, ok: false })
    expect(t.store.list()).toEqual([])
    for (const status of [429, 500, 503]) {
      t = setup(() => status)
      expect(await t.sender.send(t.rec, { t: 'test', at: 1 }, { ttl: 60 })).toMatchObject({ status, retry: true, gone: false })
      expect(t.store.forSession('S1')?.lastError).toBe(`${status} nope`)
    }
    t = setup(() => new Error('getaddrinfo ENOTFOUND'))
    expect(await t.sender.send(t.rec, { t: 'test', at: 1 }, { ttl: 60 })).toMatchObject({ status: 0, retry: true, error: 'getaddrinfo ENOTFOUND' })
    t = setup(() => 403)
    expect(await t.sender.send(t.rec, { t: 'test', at: 1 }, { ttl: 60 })).toMatchObject({ status: 403, retry: false, gone: false })
    expect(t.store.list()).toHaveLength(1)
    expect(t.logs.join('\n')).toMatch(/push to [0-9a-f]{16} \(fcm\.googleapis\.com\) failed: 403/)
  })
})
