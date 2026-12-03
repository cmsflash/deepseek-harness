/** Web Push wire protocol: VAPID (RFC 8292), message encryption (RFC 8291), and push service answers (RFC 8030). */
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto'
import type { ECDH } from 'node:crypto'

/** VAPID key pair as the Host stores it, base64url without padding. */
export interface VapidKeys {
  /** Uncompressed P-256 public point (65 bytes): the browser's applicationServerKey. */
  readonly publicKey: string
  /** Private scalar (32 bytes). */
  readonly privateKey: string
}

/** One browser subscription's delivery target; keys are base64url without padding, as `PushSubscription.toJSON()` reports them. */
export interface PushTarget {
  /** The push service URL; only https: endpoints are accepted. */
  readonly endpoint: string
  /** The browser's uncompressed P-256 ECDH public point (65 bytes). */
  readonly p256dh: string
  /** The browser's authentication secret (16 bytes). */
  readonly auth: string
}

/** RFC 8030 delivery options. */
export interface PushOptions {
  /** Seconds the push service keeps an undelivered message; 0 means deliver now or drop. Integer >= 0. */
  readonly ttlSeconds: number
  /** How promptly the push service should wake the device, weighed against its battery. */
  readonly urgency: 'very-low' | 'low' | 'normal' | 'high'
  /** Replaces an undelivered message with the same topic at the push service: at most 32 characters of the base64url alphabet. */
  readonly topic?: string
}

/** Largest plaintext one aes128gcm record of the 4096-byte body push services accept can carry. */
export const MAX_PUSH_PAYLOAD_BYTES = 3993

/** A ready-to-send HTTP request; its URL and `Authorization` header let their holder push to the subscription until the token expires. */
export interface PushRequest {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array<ArrayBuffer>
}

/** Classified push service answer. */
export type PushDelivery =
  | { readonly kind: 'delivered'; readonly status: number }
  /** 404 or 410: the subscription no longer exists; delete it. */
  | { readonly kind: 'gone'; readonly status: number }
  /** 429: retry later; retryAfterSeconds from a numeric Retry-After header when present. */
  | { readonly kind: 'throttled'; readonly status: number; readonly retryAfterSeconds?: number }
  /** Any other 4xx: the request itself is wrong (for example 400, 401, 403 BadJwtToken, 413). */
  | { readonly kind: 'rejected'; readonly status: number; readonly reason: string }
  /** 5xx, a network error, or the deadline. */
  | { readonly kind: 'failed'; readonly status?: number; readonly reason: string }

const CURVE = 'prime256v1'
const POINT_BYTES = 65
const SCALAR_BYTES = 32
const AUTH_SECRET_BYTES = 16
const SALT_BYTES = 16
const RECORD_SIZE = 4096
const REASON_LENGTH = 300
const BASE64URL = /^[A-Za-z0-9_-]+$/u
const TOPIC = /^[A-Za-z0-9_-]{1,32}$/u
const SUBJECT = /^(?:mailto|https):/u
const JWT_HEADER = encodeJson({ typ: 'JWT', alg: 'ES256' })

/**
 * Generate a new VAPID key pair.
 * @returns a P-256 key pair that `assertVapidKeys` accepts.
 */
export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH(CURVE)
  ecdh.generateKeys()
  const scalar = ecdh.getPrivateKey()
  // getPrivateKey() drops leading zero bytes, which about one scalar in 256 has.
  const privateKey = Buffer.concat([Buffer.alloc(SCALAR_BYTES - scalar.length), scalar])
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: privateKey.toString('base64url') }
}

/**
 * Check a VAPID key pair, for example one read from storage.
 * @param keys - the pair to check.
 * @throws TypeError unless `privateKey` is a 32-byte P-256 scalar and `publicKey` is its 65-byte uncompressed point.
 */
export function assertVapidKeys(keys: VapidKeys): void {
  decodeVapidKeys(keys)
}

/**
 * Encrypt `payload` for `target` and sign the VAPID token that authorizes the push.
 * The body is one aes128gcm record (RFC 8291, RFC 8188) of record size 4096 with no padding beyond the 0x02 delimiter. The token
 * (RFC 8292) carries `aud` the origin of `target.endpoint`, `exp` `vapid.expiresAt`, and `sub` `vapid.subject`.
 * @param target - the subscription to deliver to.
 * @param payload - plaintext of at most `MAX_PUSH_PAYLOAD_BYTES` bytes.
 * @param vapid - the Host's key pair, a `mailto:` or `https:` subject, and the token expiry in epoch seconds.
 * @param options - RFC 8030 delivery options.
 * @param entropy - only to reproduce test vectors: a fixed sender private key (32 bytes) and salt (16 bytes) instead of random ones.
 * @returns a POST with `TTL`, `Urgency`, `Topic` (only when given), `Content-Encoding`, `Content-Type`, and VAPID `Authorization`.
 * @throws RangeError when `payload` exceeds `MAX_PUSH_PAYLOAD_BYTES`.
 * @throws TypeError for a non-https: endpoint, an invalid ttl, topic, or subscription key, or invalid VAPID keys, subject, or expiry.
 */
export function buildPushRequest(
  target: PushTarget,
  payload: Uint8Array,
  vapid: { readonly keys: VapidKeys; readonly subject: string; readonly expiresAt: number },
  options: PushOptions,
  entropy?: { readonly senderPrivateKey: Uint8Array; readonly salt: Uint8Array },
): PushRequest {
  if (payload.byteLength > MAX_PUSH_PAYLOAD_BYTES) {
    throw new RangeError(`Push payload is ${payload.byteLength} bytes; one record carries at most ${MAX_PUSH_PAYLOAD_BYTES}`)
  }
  const endpoint = URL.parse(target.endpoint)
  if (endpoint?.protocol !== 'https:') throw new TypeError('Push endpoint must be an https: URL')
  if (!Number.isSafeInteger(options.ttlSeconds) || options.ttlSeconds < 0) {
    throw new TypeError('Push TTL must be a whole number of seconds >= 0')
  }
  if (options.topic !== undefined && !TOPIC.test(options.topic)) {
    throw new TypeError('Push topic must be 1 to 32 characters of the base64url alphabet')
  }
  const userAgentKey = decodePoint(target.p256dh, 'Subscription p256dh')
  const authSecret = decodeBytes(target.auth, AUTH_SECRET_BYTES, 'Subscription auth')
  const authorization = vapidAuthorization(endpoint.origin, vapid.keys, vapid.subject, vapid.expiresAt)
  const sender = createECDH(CURVE)
  if (entropy === undefined) sender.generateKeys()
  else sender.setPrivateKey(entropy.senderPrivateKey)
  return {
    url: endpoint.href,
    headers: {
      TTL: String(options.ttlSeconds),
      Urgency: options.urgency,
      ...(options.topic === undefined ? {} : { Topic: options.topic }),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      Authorization: authorization,
    },
    body: encryptRecord(payload, userAgentKey, authSecret, sender, entropy?.salt ?? randomBytes(SALT_BYTES)),
  }
}

/**
 * POST `request` with `fetchImpl` and classify the answer; never throws. Redirects are not followed, so a 3xx answer is `failed`.
 * `reason` is the response body, or the error message with its cause's, trimmed and cut to 300 characters; it is never built from
 * the request URL or headers.
 * @param request - a request from `buildPushRequest`.
 * @param fetchImpl - the fetch that sends it.
 * @param signal - aborts the request and the response body read, for example at a deadline.
 * @returns the classified answer; 200, 201, and 202 are `delivered`.
 */
export async function sendPushRequest(request: PushRequest, fetchImpl: typeof fetch, signal: AbortSignal): Promise<PushDelivery> {
  let response: Response
  try {
    response = await fetchImpl(request.url, { method: 'POST', headers: request.headers, body: request.body, redirect: 'manual', signal })
  } catch (error) {
    return { kind: 'failed', reason: reasonOf(errorMessage(error)) }
  }
  const { status } = response
  const reason = await readReason(response)
  if (status === 200 || status === 201 || status === 202) return { kind: 'delivered', status }
  if (status === 404 || status === 410) return { kind: 'gone', status }
  if (status === 429) return { kind: 'throttled', status, ...retryAfter(response.headers.get('Retry-After')) }
  if (status >= 400 && status < 500) return { kind: 'rejected', status, reason }
  return { kind: 'failed', status, reason }
}

function decodeBytes(value: string, bytes: number, name: string): Buffer {
  const decoded = Buffer.from(value, 'base64url')
  if (!BASE64URL.test(value) || decoded.length !== bytes) throw new TypeError(`${name} must be ${bytes} bytes of base64url without padding`)
  return decoded
}

function decodePoint(value: string, name: string): Buffer {
  const point = decodeBytes(value, POINT_BYTES, name)
  if (point[0] !== 0x04) throw new TypeError(`${name} must be an uncompressed P-256 point`)
  return point
}

function decodeVapidKeys(keys: VapidKeys): { readonly publicKey: Buffer; readonly privateKey: Buffer } {
  const privateKey = decodeBytes(keys.privateKey, SCALAR_BYTES, 'VAPID private key')
  const publicKey = decodePoint(keys.publicKey, 'VAPID public key')
  const ecdh = createECDH(CURVE)
  try {
    ecdh.setPrivateKey(privateKey)
  } catch (cause) {
    throw new TypeError('VAPID private key is not a valid P-256 scalar', { cause })
  }
  if (!ecdh.getPublicKey().equals(publicKey)) throw new TypeError('VAPID public key does not belong to the VAPID private key')
  return { publicKey, privateKey }
}

function vapidAuthorization(audience: string, keys: VapidKeys, subject: string, expiresAt: number): string {
  if (!SUBJECT.test(subject)) throw new TypeError('VAPID subject must be a mailto: or https: URL')
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new TypeError('VAPID expiry must be a positive whole number of epoch seconds')
  }
  const { publicKey, privateKey } = decodeVapidKeys(keys)
  const signed = `${JWT_HEADER}.${encodeJson({ aud: audience, exp: expiresAt, sub: subject })}`
  const key = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: publicKey.subarray(1, 33).toString('base64url'),
      y: publicKey.subarray(33).toString('base64url'),
      d: privateKey.toString('base64url'),
    },
  })
  const signature = sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${signed}.${signature.toString('base64url')}, k=${publicKey.toString('base64url')}`
}

function encryptRecord(
  payload: Uint8Array,
  userAgentKey: Buffer,
  authSecret: Buffer,
  sender: ECDH,
  salt: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const senderKey = sender.getPublicKey()
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), userAgentKey, senderKey])
  const ikm = hkdf(authSecret, sharedSecret(sender, userAgentKey), keyInfo, 32)
  const cek = hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16)
  const nonce = hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12)
  const recordHeader = Buffer.alloc(5)
  recordHeader.writeUInt32BE(RECORD_SIZE)
  recordHeader.writeUInt8(senderKey.length, 4)
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  return new Uint8Array(Buffer.concat([
    salt,
    recordHeader,
    senderKey,
    cipher.update(payload),
    // The 0x02 delimiter marks the final record; nothing pads it.
    cipher.update(Uint8Array.of(0x02)),
    cipher.final(),
    cipher.getAuthTag(),
  ]))
}

function sharedSecret(sender: ECDH, userAgentKey: Buffer): Buffer {
  try {
    return sender.computeSecret(userAgentKey)
  } catch (cause) {
    throw new TypeError('Subscription p256dh is not a point on P-256', { cause })
  }
}

function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array | string, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
}

function encodeJson(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

async function readReason(response: Response): Promise<string> {
  try {
    return reasonOf(await response.text())
  } catch (error) {
    return reasonOf(errorMessage(error))
  }
}

function retryAfter(header: string | null): { readonly retryAfterSeconds?: number } {
  return header !== null && /^\d+$/u.test(header) ? { retryAfterSeconds: Number(header) } : {}
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause instanceof Error ? error.cause.message : ''
  return cause === '' ? error.message : `${error.message}: ${cause}`
}

function reasonOf(text: string): string {
  return text.trim().slice(0, REASON_LENGTH)
}
