/** Web Push messages as push services and subscribing browsers read them, checked against RFC 8291's example. */
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MAX_PUSH_PAYLOAD_BYTES, assertVapidKeys, buildPushRequest, generateVapidKeys, sendPushRequest } from '../src/protocol.ts'
import type { PushDelivery, PushOptions, PushTarget, VapidKeys } from '../src/protocol.ts'

/** RFC 8291 section 5 and Appendix A, with the presentation line breaks removed. */
const rfc8291 = {
  plaintext: 'When I grow up, I want to be a watermelon',
  endpoint: 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV',
  authSecret: 'BTBZMqHH6r4Tts7J_aSIgg',
  receiverPrivateKey: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  receiverPublicKey: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  senderPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
}

const vapid = { keys: generateVapidKeys(), subject: 'mailto:alerts@example.com', expiresAt: 1_900_000_000 }
const target: PushTarget = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bHPRgkF3JUikC4ENAHEeMrd41Zxv3hVZjC9KtT8OvPVGJ-hQMRKRrZuJAEcl7B338qju59zJMjw2DELjzEvxwYv7hH5Ynpc1ODQ0aT4U4OFEeco8ohsN5PjL1iC2dNtk2BAokeMCg2ZXKqpc8FXKmhX94kIxQ',
  p256dh: rfc8291.receiverPublicKey,
  auth: rfc8291.authSecret,
}
const options: PushOptions = { ttlSeconds: 60, urgency: 'normal' }
const payload = Buffer.from('{"title":"Thread finished"}')

const receiver = createECDH('prime256v1')
receiver.setPrivateKey(decode(rfc8291.receiverPrivateKey))
/** Encodings of the RFC 8291 receiver's point that are not 65-byte uncompressed points, and an uncompressed encoding off the curve. */
const malformedPoints = {
  compressed: encode(receiver.getPublicKey(null, 'compressed')),
  hybrid: encode(receiver.getPublicKey(null, 'hybrid')),
  truncated: encode(receiver.getPublicKey().subarray(1)),
  offCurve: encode(Buffer.concat([Uint8Array.of(0x04), new Uint8Array(64)])),
}

function decode(value: string): Buffer {
  return Buffer.from(value, 'base64url')
}

function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

function decodeJson(part: string): unknown {
  return JSON.parse(decode(part).toString('utf8'))
}

function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array | string, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
}

/** Decrypt a message body as the subscribing browser does (RFC 8291 section 3.4, RFC 8188 section 2). */
function decrypt(body: Uint8Array, receiverPrivateKey: string, authSecret: string): Buffer {
  const message = Buffer.from(body)
  const salt = message.subarray(0, 16)
  expect(message.readUInt32BE(16)).toBe(4096)
  const keyIdLength = message.readUInt8(20)
  const senderPublicKey = message.subarray(21, 21 + keyIdLength)
  const record = message.subarray(21 + keyIdLength)
  const decrypting = createECDH('prime256v1')
  decrypting.setPrivateKey(decode(receiverPrivateKey))
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), decrypting.getPublicKey(), senderPublicKey])
  const ikm = hkdf(decode(authSecret), decrypting.computeSecret(senderPublicKey), keyInfo, 32)
  const cek = hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16)
  const nonce = hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12)
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(record.subarray(-16))
  const plaintext = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()])
  expect(plaintext.at(-1)).toBe(0x02)
  return plaintext.subarray(0, -1)
}

function vapidCredentials(authorization: string | undefined): { header: string; claims: string; signature: string; key: string } {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/u.exec(authorization ?? '')
  expect(match).not.toBeNull()
  const [, header = '', claims = '', signature = '', key = ''] = match ?? []
  return { header, claims, signature, key }
}

describe('buildPushRequest encryption', () => {
  it('reproduces the RFC 8291 example message byte for byte', () => {
    const request = buildPushRequest(
      { endpoint: rfc8291.endpoint, p256dh: rfc8291.receiverPublicKey, auth: rfc8291.authSecret },
      Buffer.from(rfc8291.plaintext),
      vapid,
      { ttlSeconds: 10, urgency: 'normal' },
      { senderPrivateKey: decode(rfc8291.senderPrivateKey), salt: decode(rfc8291.salt) },
    )
    expect(encode(request.body)).toBe(rfc8291.body)
    // Section 5 sends this body with `Content-Length: 145`, but its 86-byte header and 58-byte record make 144 bytes.
    expect(request.body.byteLength).toBe(144)
    expect(request).toMatchObject({ url: rfc8291.endpoint, headers: { TTL: '10', 'Content-Encoding': 'aes128gcm' } })
    expect(decrypt(request.body, rfc8291.receiverPrivateKey, rfc8291.authSecret).toString()).toBe(rfc8291.plaintext)
  })

  it('encrypts each message with a fresh salt and sender key that the subscriber decrypts', () => {
    const subscriber = createECDH('prime256v1')
    subscriber.generateKeys()
    const auth = encode(randomBytes(16))
    const subscription = { endpoint: target.endpoint, p256dh: encode(subscriber.getPublicKey()), auth }
    const text = Buffer.from('{"title":"Thread finished","body":"Résumé ready ✓"}')
    const first = buildPushRequest(subscription, text, vapid, options)
    const second = buildPushRequest(subscription, text, vapid, options)
    expect(decrypt(first.body, encode(subscriber.getPrivateKey()), auth)).toEqual(text)
    expect(decrypt(second.body, encode(subscriber.getPrivateKey()), auth)).toEqual(text)
    expect(first.body.subarray(0, 16)).not.toEqual(second.body.subarray(0, 16))
    expect(first.body.subarray(21, 86)).not.toEqual(second.body.subarray(21, 86))
  })

  it('encrypts an empty payload into a 103-byte body that owns its buffer', () => {
    const request = buildPushRequest(target, new Uint8Array(), vapid, options)
    expect(request.body.byteLength).toBe(86 + 1 + 16)
    expect(request.body.buffer.byteLength).toBe(request.body.byteLength)
    expect(decrypt(request.body, rfc8291.receiverPrivateKey, rfc8291.authSecret)).toHaveLength(0)
  })

  it('fills the 4096-byte body at MAX_PUSH_PAYLOAD_BYTES and rejects one byte more', () => {
    const largest = Buffer.alloc(MAX_PUSH_PAYLOAD_BYTES, 'a')
    const request = buildPushRequest(target, largest, vapid, options)
    expect(request.body.byteLength).toBe(4096)
    expect(decrypt(request.body, rfc8291.receiverPrivateKey, rfc8291.authSecret)).toEqual(largest)
    const oversized = (): unknown => buildPushRequest(target, Buffer.alloc(MAX_PUSH_PAYLOAD_BYTES + 1), vapid, options)
    expect(oversized).toThrow(RangeError)
    expect(oversized).toThrow('Push payload is 3994 bytes; one record carries at most 3993')
  })
})

describe('buildPushRequest headers and validation', () => {
  it('sets the RFC 8030 headers, with Topic only when given', () => {
    const plain = buildPushRequest(target, payload, vapid, { ttlSeconds: 0, urgency: 'very-low' })
    const { Authorization, ...headers } = plain.headers
    expect(plain.url).toBe(target.endpoint)
    expect(headers).toStrictEqual({
      TTL: '0',
      Urgency: 'very-low',
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
    })
    expect(Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/u)
    const topic = 'thread_01JDX9Q2-'.repeat(2)
    const replacing = buildPushRequest(target, payload, vapid, { ttlSeconds: 2_419_200, urgency: 'high', topic })
    expect(replacing.headers).toMatchObject({ TTL: '2419200', Urgency: 'high', Topic: topic })
  })

  interface Overrides {
    readonly target?: Partial<PushTarget>
    readonly vapid?: Partial<typeof vapid>
    readonly options?: Partial<PushOptions>
  }

  it.each<[string, Overrides, RegExp]>([
    ['an http: endpoint', { target: { endpoint: 'http://push.example.net/push/abc' } }, /^Push endpoint must be an https: URL$/u],
    ['an endpoint that is not a URL', { target: { endpoint: 'push.example.net/push/abc' } }, /^Push endpoint must be an https: URL$/u],
    ['a negative TTL', { options: { ttlSeconds: -1 } }, /^Push TTL must be/u],
    ['a fractional TTL', { options: { ttlSeconds: 1.5 } }, /^Push TTL must be/u],
    ['a NaN TTL', { options: { ttlSeconds: Number.NaN } }, /^Push TTL must be/u],
    ['an empty topic', { options: { topic: '' } }, /^Push topic must be/u],
    ['a 33-character topic', { options: { topic: 'a'.repeat(33) } }, /^Push topic must be/u],
    ['a topic outside the base64url alphabet', { options: { topic: 'thread/1' } }, /^Push topic must be/u],
    ['a 64-byte p256dh', { target: { p256dh: malformedPoints.truncated } }, /^Subscription p256dh must be 65 bytes/u],
    ['a compressed p256dh', { target: { p256dh: malformedPoints.compressed } }, /^Subscription p256dh must be 65 bytes/u],
    ['a hybrid-form p256dh', { target: { p256dh: malformedPoints.hybrid } }, /^Subscription p256dh must be an uncompressed P-256 point$/u],
    ['a p256dh off the curve', { target: { p256dh: malformedPoints.offCurve } }, /^Subscription p256dh is not a point on P-256$/u],
    ['a 15-byte auth secret', { target: { auth: encode(new Uint8Array(15)) } }, /^Subscription auth must be 16 bytes/u],
    ['a 17-byte auth secret', { target: { auth: encode(new Uint8Array(17)) } }, /^Subscription auth must be 16 bytes/u],
    ['a padded auth secret', { target: { auth: `${rfc8291.authSecret}==` } },
      /^Subscription auth must be 16 bytes of base64url without padding$/u],
    ['a subject that is not a URL', { vapid: { subject: 'alerts@example.com' } }, /^VAPID subject must be/u],
    ['an http: subject', { vapid: { subject: 'http://example.com/contact' } }, /^VAPID subject must be/u],
    ['a zero expiry', { vapid: { expiresAt: 0 } }, /^VAPID expiry must be/u],
    ['a fractional expiry', { vapid: { expiresAt: 1_900_000_000.5 } }, /^VAPID expiry must be/u],
    ['a mismatched VAPID key pair', { vapid: { keys: { ...vapid.keys, privateKey: generateVapidKeys().privateKey } } },
      /^VAPID public key does not belong to the VAPID private key$/u],
  ])('rejects %s with a TypeError', (_case, overrides, message) => {
    const build = (): unknown => buildPushRequest(
      { ...target, ...overrides.target },
      payload,
      { ...vapid, ...overrides.vapid },
      { ...options, ...overrides.options },
    )
    expect(build).toThrow(TypeError)
    expect(build).toThrow(message)
  })
})

describe('VAPID', () => {
  it.each([
    ['https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bHPRgkF', 'https://fcm.googleapis.com'],
    ['https://web.push.apple.com/QGuQyavXutnMHG3v7l4mhU-2_GcaG', 'https://web.push.apple.com'],
    ['https://push.example.net:8443/wpush/v2/gAAAAABkZ', 'https://push.example.net:8443'],
  ])('signs an ES256 token for the origin of %s', (endpoint, audience) => {
    const request = buildPushRequest({ ...target, endpoint }, payload, vapid, options)
    const { header, claims, signature, key } = vapidCredentials(request.headers.Authorization)
    expect(decodeJson(header)).toStrictEqual({ typ: 'JWT', alg: 'ES256' })
    expect(decodeJson(claims)).toStrictEqual({ aud: audience, exp: vapid.expiresAt, sub: vapid.subject })
    expect(key).toBe(vapid.keys.publicKey)
    const point = decode(key)
    const publicKey = createPublicKey({
      format: 'jwk',
      key: { kty: 'EC', crv: 'P-256', x: encode(point.subarray(1, 33)), y: encode(point.subarray(33)) },
    })
    const signed = Buffer.from(`${header}.${claims}`)
    expect(decode(signature)).toHaveLength(64)
    expect(verify('sha256', signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, decode(signature))).toBe(true)
  })

  it('generates distinct key pairs that assertVapidKeys accepts', () => {
    // About one scalar in 256 starts with a zero byte, which the 32-byte encoding keeps; 1024 pairs meet one with probability above 98%.
    const pairs = Array.from({ length: 1024 }, () => generateVapidKeys())
    const lengths = new Set(pairs.map(keys => `${decode(keys.privateKey).length}+${decode(keys.publicKey).length}`))
    expect(lengths).toEqual(new Set(['32+65']))
    for (const keys of pairs) assertVapidKeys(keys)
    expect(new Set(pairs.map(keys => keys.privateKey)).size).toBe(pairs.length)
  })

  const receiverPair: VapidKeys = { publicKey: rfc8291.receiverPublicKey, privateKey: rfc8291.receiverPrivateKey }

  it.each<[string, VapidKeys, RegExp]>([
    ['the public key of another private key', { ...receiverPair, privateKey: rfc8291.senderPrivateKey },
      /^VAPID public key does not belong to the VAPID private key$/u],
    ['a 31-byte private key', { ...receiverPair, privateKey: encode(decode(rfc8291.receiverPrivateKey).subarray(1)) },
      /^VAPID private key must be 32 bytes of base64url without padding$/u],
    ['a padded private key', { ...receiverPair, privateKey: `${rfc8291.receiverPrivateKey}=` }, /^VAPID private key must be 32 bytes/u],
    ['a private key in the standard base64 alphabet',
      { ...receiverPair, privateKey: rfc8291.receiverPrivateKey.replaceAll('-', '+').replaceAll('_', '/') },
      /^VAPID private key must be 32 bytes/u],
    ['a zero private key', { ...receiverPair, privateKey: encode(new Uint8Array(32)) }, /^VAPID private key is not a valid P-256 scalar$/u],
    ['a private key beyond the curve order', { ...receiverPair, privateKey: encode(new Uint8Array(32).fill(0xff)) },
      /^VAPID private key is not a valid P-256 scalar$/u],
    ['a 64-byte public key', { ...receiverPair, publicKey: malformedPoints.truncated }, /^VAPID public key must be 65 bytes/u],
    ['a compressed public key', { ...receiverPair, publicKey: malformedPoints.compressed }, /^VAPID public key must be 65 bytes/u],
    ['a hybrid-form public key', { ...receiverPair, publicKey: malformedPoints.hybrid }, /^VAPID public key must be an uncompressed P-256 point$/u],
  ])('assertVapidKeys rejects %s with a TypeError', (_case, keys, message) => {
    const check = (): void => { assertVapidKeys(keys) }
    expect(check).toThrow(TypeError)
    expect(check).toThrow(message)
  })
})

describe('sendPushRequest', () => {
  const request = buildPushRequest(target, payload, vapid, options)
  type Call = [input: string | URL | Request, init: RequestInit | undefined]

  function answering(answer: () => Response, calls: Call[] = []): typeof fetch {
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push([input, init])
      return answer()
    }
  }

  /** Never answers; rejects with the abort reason once `init.signal` aborts, as fetch does. */
  async function untilAborted(_input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const signal = init?.signal
    if (!signal) throw new Error('the request carries no signal')
    if (!signal.aborted) await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    throw signal.reason
  }

  it('POSTs the built request without following redirects', async () => {
    const calls: Call[] = []
    const signal = new AbortController().signal
    await sendPushRequest(request, answering(() => new Response(null, { status: 201 }), calls), signal)
    expect(calls).toHaveLength(1)
    const [input, init] = calls[0]!
    expect(input).toBe(request.url)
    expect(init?.method).toBe('POST')
    expect(init?.headers).toBe(request.headers)
    expect(init?.body).toBe(request.body)
    expect(init?.redirect).toBe('manual')
    expect(init?.signal).toBe(signal)
  })

  it.each<[number, string | null, PushDelivery]>([
    [201, null, { kind: 'delivered', status: 201 }],
    [202, null, { kind: 'delivered', status: 202 }],
    [200, '', { kind: 'delivered', status: 200 }],
    [404, 'Not Found', { kind: 'gone', status: 404 }],
    [410, 'push subscription has unsubscribed or expired.\n', { kind: 'gone', status: 410 }],
    [400, 'invalid JWT provided', { kind: 'rejected', status: 400, reason: 'invalid JWT provided' }],
    [403, '{"reason":"BadJwtToken"}', { kind: 'rejected', status: 403, reason: '{"reason":"BadJwtToken"}' }],
    [413, '  Payload Too Large\n', { kind: 'rejected', status: 413, reason: 'Payload Too Large' }],
    [500, 'Internal Server Error', { kind: 'failed', status: 500, reason: 'Internal Server Error' }],
    [503, '', { kind: 'failed', status: 503, reason: '' }],
    [302, 'Moved Temporarily', { kind: 'failed', status: 302, reason: 'Moved Temporarily' }],
    [204, null, { kind: 'failed', status: 204, reason: '' }],
  ])('classifies HTTP %i', async (status, body, expected) => {
    const fetchImpl = answering(() => new Response(body, { status }))
    await expect(sendPushRequest(request, fetchImpl, new AbortController().signal)).resolves.toStrictEqual(expected)
  })

  it.each<[string, Record<string, string>, PushDelivery]>([
    ['a numeric Retry-After', { 'Retry-After': '120' }, { kind: 'throttled', status: 429, retryAfterSeconds: 120 }],
    ['no Retry-After', {}, { kind: 'throttled', status: 429 }],
    ['an HTTP-date Retry-After', { 'Retry-After': 'Wed, 02 Dec 2026 05:00:00 GMT' }, { kind: 'throttled', status: 429 }],
  ])('reports throttling with %s', async (_case, headers, expected) => {
    const fetchImpl = answering(() => new Response('Too Many Requests', { status: 429, headers }))
    await expect(sendPushRequest(request, fetchImpl, new AbortController().signal)).resolves.toStrictEqual(expected)
  })

  it('fails with the error and its cause when fetch rejects', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND fcm.googleapis.com') })
    }
    await expect(sendPushRequest(request, fetchImpl, new AbortController().signal)).resolves
      .toStrictEqual({ kind: 'failed', reason: 'fetch failed: getaddrinfo ENOTFOUND fcm.googleapis.com' })
  })

  it('fails with the abort reason when the signal aborts the pending request', async () => {
    const deadline = new AbortController()
    const delivery = sendPushRequest(request, untilAborted, deadline.signal)
    deadline.abort(new DOMException('Push deadline passed', 'TimeoutError'))
    await expect(delivery).resolves.toStrictEqual({ kind: 'failed', reason: 'Push deadline passed' })
  })

  it('fails with a non-Error abort reason as text when the signal is already aborted', async () => {
    await expect(sendPushRequest(request, untilAborted, AbortSignal.abort('deadline passed'))).resolves
      .toStrictEqual({ kind: 'failed', reason: 'deadline passed' })
  })

  it('keeps the status and reports the read error when the response body fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('other side closed'))
      },
    })
    const fetchImpl = answering(() => new Response(body, { status: 502 }))
    await expect(sendPushRequest(request, fetchImpl, new AbortController().signal)).resolves
      .toStrictEqual({ kind: 'failed', status: 502, reason: 'other side closed' })
  })

  it('trims reasons and cuts them to 300 characters', async () => {
    const long = 'x'.repeat(1000)
    const answered = answering(() => new Response(`\n  ${long}`, { status: 400 }))
    await expect(sendPushRequest(request, answered, new AbortController().signal)).resolves
      .toStrictEqual({ kind: 'rejected', status: 400, reason: 'x'.repeat(300) })
    const thrown: typeof fetch = async () => {
      throw new Error(` ${long} `)
    }
    await expect(sendPushRequest(request, thrown, new AbortController().signal)).resolves
      .toStrictEqual({ kind: 'failed', reason: 'x'.repeat(300) })
  })
})
