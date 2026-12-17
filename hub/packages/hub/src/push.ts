// Web Push for the lock notice (owner decision D6 A), on node:crypto only:
// - VAPID (RFC 8292): an ES256 JWT per push service origin, `Authorization: vapid t=<jwt>, k=<public key>`.
// - Payload encryption (RFC 8291, content coding aes128gcm from RFC 8188): one record, padding delimiter 0x02.
// The hub's VAPID key pair and the devices' subscriptions live in <dataDir>/push.json (mode 0600). That file is NOT
// encrypted with the vault's data key on purpose: the notice goes out while the hub is locked, when that key is not in
// memory. It holds no thread data: push endpoints, each browser's p256dh/auth keys, the session handle (sha256 of the
// session token) and delivery times. Payloads are {t, reason, at}; the service worker shows fixed text for them.
import crypto from 'node:crypto'
import fs from 'node:fs'

export interface VapidKeys {
  /** uncompressed P-256 point (65 bytes), base64url: what the PWA passes to pushManager.subscribe() */
  publicKey: string
  /** private scalar d (32 bytes), base64url */
  privateKey: string
}

export interface PushMessage { t: 'locked' | 'test'; reason?: 'restart' | 'manual'; at: number }

export interface PushSubscriptionRecord {
  /** first 16 hex chars of sha256(endpoint): safe to show and to use in URLs */
  id: string
  endpoint: string
  p256dh: string
  auth: string
  /** handle (sha256 of the token) of the signed-in session that turned the notice on */
  session: string
  sessionExpiresAt?: number
  createdAt: number
  lastOkAt?: number
  lastError?: string
  lastErrorAt?: number
}

interface PushFile {
  v: 1
  vapid: VapidKeys
  subscriptions: PushSubscriptionRecord[]
  /** the current lock episode was announced (cleared on unlock): restarts while still locked do not repeat it */
  lockNotifiedAt?: number
}

const P256_POINT = 65
const AUTH_SECRET = 16

/** Push services the hub sends to by default (host or parent domain). Covers Chrome/Android (FCM), Safari on
 *  macOS/iOS/iPadOS (Apple), Firefox (Mozilla) and Edge (WNS). HUB_PUSH_HOSTS adds more. */
export const DEFAULT_PUSH_HOSTS = ['fcm.googleapis.com', 'push.apple.com', 'push.services.mozilla.com', 'notify.windows.com']

const leftPad = (b: Buffer, n: number) => (b.length >= n ? b : Buffer.concat([Buffer.alloc(n - b.length), b]))

export function generateVapidKeys(): VapidKeys {
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.generateKeys()
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: leftPad(ecdh.getPrivateKey(), 32).toString('base64url') }
}

function vapidSigningKey(k: VapidKeys): crypto.KeyObject {
  const pub = Buffer.from(k.publicKey, 'base64url')
  return crypto.createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33, 65).toString('base64url'), d: k.privateKey },
  })
}

const b64json = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')

/** `Authorization` header value for one push (RFC 8292): JWT with aud = the endpoint's origin, exp <= 24 h. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, nowMs: number, ttlSec = 12 * 3600): string {
  const input = `${b64json({ typ: 'JWT', alg: 'ES256' })}.${b64json({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + ttlSec, sub: subject })}`
  const sig = crypto.sign('sha256', Buffer.from(input), { key: vapidSigningKey(keys), dsaEncoding: 'ieee-p1363' })
  return `vapid t=${input}.${sig.toString('base64url')}, k=${keys.publicKey}`
}

/** Throws unless `p256dh` is an uncompressed point on P-256 and `auth` is 16 bytes (both base64url). */
export function checkSubscriptionKeys(p256dh: string, auth: string) {
  const pub = Buffer.from(p256dh, 'base64url'), secret = Buffer.from(auth, 'base64url')
  if (pub.length !== P256_POINT || pub[0] !== 4) throw new Error('keys.p256dh must be an uncompressed P-256 public key')
  if (secret.length !== AUTH_SECRET) throw new Error('keys.auth must be 16 bytes')
  const probe = crypto.createECDH('prime256v1'); probe.generateKeys()
  try { probe.computeSecret(pub) } catch { throw new Error('keys.p256dh is not a point on P-256') }
}

/** RFC 8291 message encryption. `salt` and `senderPrivate` are for test vectors only; normally both are random. */
export function encryptPayload(plaintext: Buffer, p256dh: string, auth: string, o: { salt?: Buffer; senderPrivate?: Buffer } = {}): Buffer {
  const uaPublic = Buffer.from(p256dh, 'base64url'), authSecret = Buffer.from(auth, 'base64url')
  if (uaPublic.length !== P256_POINT || uaPublic[0] !== 4) throw new Error('p256dh must be an uncompressed P-256 point')
  if (authSecret.length !== AUTH_SECRET) throw new Error('auth must be 16 bytes')
  const ecdh = crypto.createECDH('prime256v1')
  if (o.senderPrivate) ecdh.setPrivateKey(o.senderPrivate); else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(uaPublic)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32))
  const salt = o.salt ?? crypto.randomBytes(16)
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce)
  const ct = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096)
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct])
}

/** The receiving browser's side of RFC 8291 (tests and local checks). */
export function decryptPayload(body: Buffer, receiverPrivate: Buffer, auth: string): Buffer {
  const salt = body.subarray(0, 16)
  const idlen = body[20]!
  const asPublic = body.subarray(21, 21 + idlen)
  const ecdh = crypto.createECDH('prime256v1'); ecdh.setPrivateKey(receiverPrivate)
  const uaPublic = ecdh.getPublicKey()
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdh.computeSecret(asPublic), Buffer.from(auth, 'base64url'), keyInfo, 32))
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const rec = body.subarray(21 + idlen)
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce)
  d.setAuthTag(rec.subarray(rec.length - 16))
  const padded = Buffer.concat([d.update(rec.subarray(0, rec.length - 16)), d.final()])
  let end = padded.length - 1
  while (end >= 0 && padded[end] === 0) end--
  if (padded[end] !== 2) throw new Error('bad padding delimiter')
  return padded.subarray(0, end)
}

export const subscriptionId = (endpoint: string) => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 16)

/** <dataDir>/push.json: VAPID keys, subscriptions, lock-episode flag. Written atomically, mode 0600. */
export class PushStore {
  private data: PushFile
  constructor(readonly file: string, private log: (m: string) => void = () => {}) {
    this.data = this.load()
  }

  private load(): PushFile {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8')) as PushFile
      if (d?.v === 1 && d.vapid?.publicKey && d.vapid?.privateKey && Array.isArray(d.subscriptions)) return d
      throw new Error('unexpected contents')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        const aside = `${this.file}.unreadable-${Date.now()}`
        try { fs.renameSync(this.file, aside) } catch { /* ignore */ }
        this.log(`[hub] ${this.file} could not be read (${(e as Error).message}); moved to ${aside}. Devices must turn lock notices on again.`)
      }
      const fresh: PushFile = { v: 1, vapid: generateVapidKeys(), subscriptions: [] }
      this.write(fresh)
      return fresh
    }
  }
  private write(d: PushFile) {
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(d, null, 1) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, this.file)
    try { fs.chmodSync(this.file, 0o600) } catch { /* best effort */ }
  }
  private save() { try { this.write(this.data) } catch (e) { this.log(`[hub] could not write ${this.file}: ${(e as Error).message}`) } }

  get vapid(): VapidKeys { return this.data.vapid }
  list(): PushSubscriptionRecord[] { return this.data.subscriptions.map(s => ({ ...s })) }
  forSession(handle: string): PushSubscriptionRecord | undefined { const s = this.data.subscriptions.find(x => x.session === handle); return s && { ...s } }

  /** One subscription per session; an endpoint moves to the session that registers it last. */
  upsert(r: Omit<PushSubscriptionRecord, 'id' | 'createdAt'> & { createdAt?: number }, now: number): PushSubscriptionRecord {
    const prev = this.data.subscriptions.find(x => x.session === r.session && x.endpoint === r.endpoint)
    const rec: PushSubscriptionRecord = {
      ...(prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}),
      id: subscriptionId(r.endpoint), endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth, session: r.session,
      ...(r.sessionExpiresAt ? { sessionExpiresAt: r.sessionExpiresAt } : {}),
      createdAt: prev?.createdAt ?? r.createdAt ?? now,
    }
    this.data.subscriptions = [...this.data.subscriptions.filter(x => x.session !== r.session && x.endpoint !== r.endpoint), rec]
    this.save()
    return { ...rec }
  }
  removeWhere(pred: (s: PushSubscriptionRecord) => boolean): number {
    const before = this.data.subscriptions.length
    this.data.subscriptions = this.data.subscriptions.filter(s => !pred(s))
    const n = before - this.data.subscriptions.length
    if (n) this.save()
    return n
  }
  removeSession(handle: string) { return this.removeWhere(s => s.session === handle) }
  noteResult(id: string, ok: boolean, at: number, error?: string) {
    const s = this.data.subscriptions.find(x => x.id === id)
    if (!s) return
    if (ok) { s.lastOkAt = at; delete s.lastError; delete s.lastErrorAt } else { s.lastError = (error ?? 'failed').slice(0, 200); s.lastErrorAt = at }
    this.save()
  }

  get lockNotified(): boolean { return this.data.lockNotifiedAt !== undefined }
  setLockNotified(at: number | undefined) {
    if (at === undefined) { if (this.data.lockNotifiedAt === undefined) return; delete this.data.lockNotifiedAt }
    else this.data.lockNotifiedAt = at
    this.save()
  }
}

export interface PushResult {
  id: string
  /** HTTP status from the push service; 0 = no answer (network error or timeout) */
  status: number
  ok: boolean
  /** the subscription no longer exists (404/410): it was removed */
  gone: boolean
  /** worth trying again later (no answer, 429, 5xx) */
  retry: boolean
  error?: string
}

export type PushFetch = (url: string, init: { method: string; headers: Record<string, string>; body: Uint8Array; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>

export interface PushSenderOptions {
  store: PushStore
  /** VAPID `sub`: an https: or mailto: contact for the push services (a function: read at send time) */
  subject: string | (() => string)
  fetch?: PushFetch
  now?: () => number
  timeoutMs?: number
  log?: (m: string) => void
}

/** Sends one encrypted push and records the outcome on the subscription. */
export class PushSender {
  private fetch: PushFetch
  private now: () => number
  private log: (m: string) => void
  constructor(private o: PushSenderOptions) {
    this.fetch = o.fetch ?? ((url, init) => fetch(url, init as RequestInit))
    this.now = o.now ?? Date.now
    this.log = o.log ?? (() => {})
  }

  async send(s: PushSubscriptionRecord, msg: PushMessage, h: { ttl: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string }): Promise<PushResult> {
    const at = this.now()
    let status = 0, error: string | undefined
    try {
      const body = encryptPayload(Buffer.from(JSON.stringify(msg)), s.p256dh, s.auth)
      const headers: Record<string, string> = {
        authorization: vapidAuthorization(s.endpoint, this.o.store.vapid, typeof this.o.subject === 'function' ? this.o.subject() : this.o.subject, at),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(h.ttl),
        ...(h.urgency ? { urgency: h.urgency } : {}),
        ...(h.topic ? { topic: h.topic } : {}),
      }
      const r = await this.fetch(s.endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000) })
      status = r.status
      if (status < 200 || status >= 300) error = `${status} ${(await r.text().catch(() => '')).slice(0, 160)}`.trim()
    } catch (e) { error = (e as Error).message || String(e) }
    const ok = status >= 200 && status < 300
    const gone = status === 404 || status === 410
    const retry = !ok && !gone && (status === 0 || status === 429 || status >= 500)
    const host = (() => { try { return new URL(s.endpoint).host } catch { return '?' } })()
    if (gone) { this.o.store.removeWhere(x => x.id === s.id); this.log(`[hub] push subscription ${s.id} (${host}) is gone (${status}); removed`) }
    else { this.o.store.noteResult(s.id, ok, at, error); if (!ok) this.log(`[hub] push to ${s.id} (${host}) failed: ${error}`) }
    return { id: s.id, status, ok, gone, retry, ...(error ? { error } : {}) }
  }
}

/** Validates a browser PushSubscription JSON for this hub: https, an allowed push service, sane keys. */
export function parseSubscription(b: any, o: { hosts: string[]; allowHttp?: boolean }): { endpoint: string; p256dh: string; auth: string } {
  const endpoint = typeof b?.endpoint === 'string' ? b.endpoint.trim() : ''
  const p256dh = typeof b?.keys?.p256dh === 'string' ? b.keys.p256dh.trim() : ''
  const auth = typeof b?.keys?.auth === 'string' ? b.keys.auth.trim() : ''
  if (!endpoint || endpoint.length > 2048) throw new Error('endpoint required (at most 2048 characters)')
  let u: URL
  try { u = new URL(endpoint) } catch { throw new Error('endpoint must be a URL') }
  if (u.protocol !== 'https:' && !(o.allowHttp && u.protocol === 'http:')) throw new Error('the push endpoint must use https')
  if (u.username || u.password) throw new Error('the push endpoint must not carry credentials')
  const host = u.hostname.toLowerCase()
  if (!o.hosts.some(h => host === h || host.endsWith(`.${h}`))) throw new Error(`push service ${host} is not on this hub's list (HUB_PUSH_HOSTS)`)
  checkSubscriptionKeys(p256dh, auth)
  return { endpoint, p256dh, auth }
}
