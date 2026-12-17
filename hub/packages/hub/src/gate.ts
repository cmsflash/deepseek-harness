// HubServer: the hub's HTTP/WebSocket front door (contract [B], owner decisions D4 (C) and D5 (A)).
// - Owns the listener, the vault lifecycle (uninitialized -> locked -> unlocked) and every auth / pairing route.
// - The data key lives in a KeyVault keyfile wrapped by the owner's password (and a one-time recovery key). After every
//   start the hub is LOCKED: only /api/auth/state, /api/auth/login, /api/auth/setup and the static PWA work, client /ws
//   sockets get {t:'hub_state', locked:true} and nothing else, daemons are refused with 503. Signing in with the password
//   (or recovery key) unlocks the vault, `open()` builds the store + Hub core, and locked sockets are closed with 4001.
// - Sessions: 30-day per-device tokens (cookie hub_session, or `Authorization: Bearer` for the CLI); passkeys and TOTP
//   are optional extra sign-in factors; machines pair with 6-digit one-time codes and then use their machine key.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import type { HubToClient } from '@hub/protocol'
import { KeyVault, VaultError, type Cipher, type KdfParams } from '../../crypto/src/index.ts'
import {
  hashPassword, verifyPassword, createSession, validateSession, createPairingCode, redeemPairingCode, verifyMachineKey,
  revokeMachine, generateTotpSecret, totp, totpUri, SESSION_TTL_MS, DEFAULT_ARGON2, startPasskeyRegistration,
  finishPasskeyRegistration, startPasskeyAuthentication, finishPasskeyAuthentication,
  type Argon2Params, type AuthStore, type RpConfig,
} from '../../auth/src/index.ts'
import type { Hub, Principal } from './server.ts'
import { HttpError, SESSION_COOKIE, bearerOf, clientIp, isHttps, readCookie, readJson, rejectUpgrade, sendError, sendJson } from './http-util.ts'
import { FailureLimiter, type RateLimitOptions } from './rate-limit.ts'
import { KvAuthStore, OWNER_ID, sessionHandle, type KvLike, type MachineRecord, type OwnerRecord } from './auth-store.ts'
import { DEFAULT_PUSH_HOSTS, PushSender, PushStore, parseSubscription, type PushFetch, type PushMessage, type PushSubscriptionRecord } from './push.ts'

/** Web Push lock notice (owner decision D6 A). See push.ts for what push.json holds and why it is not encrypted. */
export interface PushOptions {
  path: string // <dataDir>/push.json
  subject?: string // VAPID `sub` (https: or mailto:); default the hub origin when it is https, else mailto:agent-hub@localhost
  hosts?: string[] // push services the hub will send to (host or parent domain); default DEFAULT_PUSH_HOSTS
  allowHttp?: boolean // tests: accept http:// push endpoints
  fetch?: PushFetch
  retryMs?: number[] // waits between delivery rounds while still locked (default 30 s, 2 min, 10 min)
}

/** What `open()` returns once the vault is unlocked: the Hub core, the kv used for auth records, and how to close both. */
export interface OpenedHub {
  hub: Hub
  kv: KvLike
  close(): void | Promise<void>
}

/** WebAuthn operations (packages/auth by default; tests may stub them). */
export interface PasskeyApi {
  startRegistration(store: AuthStore, rp: RpConfig, userId: string, userName: string): Promise<unknown>
  finishRegistration(store: AuthStore, rp: RpConfig, userId: string, response: any): Promise<boolean>
  startAuthentication(store: AuthStore, rp: RpConfig, userId: string): Promise<unknown>
  finishAuthentication(store: AuthStore, rp: RpConfig, userId: string, response: any): Promise<boolean>
}
export const defaultPasskeys: PasskeyApi = {
  startRegistration: (s, rp, u, n) => startPasskeyRegistration(s, rp, u, n),
  finishRegistration: (s, rp, u, r) => finishPasskeyRegistration(s, rp, u, r),
  startAuthentication: (s, rp, u) => startPasskeyAuthentication(s, rp, u),
  finishAuthentication: (s, rp, u, r) => finishPasskeyAuthentication(s, rp, u, r),
}

export interface HubServerOptions {
  vaultPath: string // <dataDir>/vault.json
  open(ctx: { cipher: Cipher }): Promise<OpenedHub>
  kdf?: KdfParams // vault KDF (tests pass small params)
  argon2?: Argon2Params // password hash params (tests pass small params)
  staticDir?: string
  origin?: string // HUB_ORIGIN: passkey RP origin (rpID = its hostname) and allowed browser Origin; default http://localhost:<port>
  allowedOrigins?: string[] // extra browser origins allowed to use cookie sessions
  hintsPath?: string // plaintext {totp, passkeys} so /api/auth/state can answer while locked (both are public there anyway)
  trustProxy?: boolean // client IP / https from X-Forwarded-For / X-Forwarded-Proto (set behind Caddy)
  rateLimit?: RateLimitOptions
  passkeys?: PasskeyApi
  minPasswordLength?: number // default 8
  maxLockedSockets?: number // client sockets parked while locked (default 200)
  push?: PushOptions // lock notices by Web Push; off when unset
  now?: () => number
  log?: (msg: string) => void
}

export type HubPhase = 'uninitialized' | 'locked' | 'unlocked'

const AUTH_BODY = 64 * 1024
const noop = () => {}
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString())
const isCli = (req: http.IncomingMessage) => String(req.headers['x-hub-client'] ?? '').toLowerCase() === 'cli'
const RECOVERY = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{52}$/ // packages/crypto recovery key: 32 bytes, dashed base32
export const looksLikeRecoveryKey = (s: string) => RECOVERY.test(s.toUpperCase().replace(/[\s-]/g, ''))
const seg = (s: string) => { try { return decodeURIComponent(s) } catch { throw new HttpError(400, 'bad path') } }
const isLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost')

/** Accepts a TOTP code for a step after `lastStep` (no replay); returns the matched step. */
export function matchTotp(secret: string, code: string, now: number, lastStep = -1): number | undefined {
  if (!/^\d{6}$/.test(code)) return undefined
  const step = Math.floor(now / 30_000)
  for (const s of [step, step - 1, step + 1]) {
    if (s <= lastStep) continue
    const want = Buffer.from(totp(secret, s * 30_000)), got = Buffer.from(code)
    if (want.length === got.length && timingSafeEqual(want, got)) return s
  }
  return undefined
}
const normalizeCode = (v: unknown): string | undefined =>
  typeof v === 'string' ? v.replace(/\s/g, '') || undefined : typeof v === 'number' && Number.isInteger(v) ? String(v).padStart(6, '0') : undefined

export function deviceLabelFromUa(ua: string | undefined): string {
  if (!ua) return 'device'
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : ''
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ''
  return [br, os].filter(Boolean).join(' on ') || ua.slice(0, 40)
}

/** "m_<slug>" from a machine name. */
export function machineIdFromName(name: string): string {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return `m_${slug || 'machine'}`
}
const MACHINE_ID = /^m_[a-z0-9][a-z0-9_-]{0,47}$/

type LoginResult = { ok: true; token: string } | { ok: false; error: 'invalid_credentials' | 'totp_required' }

export class HubServer {
  readonly server: http.Server
  phase: HubPhase
  port = 0
  private o: HubServerOptions
  private vault: KeyVault
  private opened?: OpenedHub
  private auth?: KvAuthStore
  private limiter: FailureLimiter
  private passkeys: PasskeyApi
  private daemonWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 })
  private clientWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  private lockedClients = new Set<WebSocket>()
  private mutex: Promise<unknown> = Promise.resolve()
  private hints: { totp: boolean; passkeys: number } = { totp: false, passkeys: 0 }
  private lastTouch = new Map<string, number>()
  private log: (msg: string) => void
  private now: () => number
  private push?: { store: PushStore; sender: PushSender; o: PushOptions }
  private pushTimers = new Set<ReturnType<typeof setTimeout>>()
  private noticeRound = 0 // bumped by every lock notice and unlock: stale delivery rounds stop
  private closing = false

  constructor(o: HubServerOptions) {
    this.o = o
    this.vault = new KeyVault(o.vaultPath, o.kdf ? { kdf: o.kdf } : {})
    this.phase = fs.existsSync(o.vaultPath) ? 'locked' : 'uninitialized'
    this.limiter = new FailureLimiter({ ...(o.now ? { now: o.now } : {}), ...o.rateLimit })
    this.passkeys = o.passkeys ?? defaultPasskeys
    this.log = o.log ?? (m => console.error(m))
    this.now = o.now ?? Date.now
    if (o.push) {
      const store = new PushStore(o.push.path, this.log)
      const sender = new PushSender({ store, subject: () => this.pushSubject(), now: this.now, log: this.log, ...(o.push.fetch ? { fetch: o.push.fetch } : {}) })
      this.push = { store, sender, o: o.push }
    }
    this.readHints()
    this.server = http.createServer((req, res) => {
      this.onRequest(req, res).catch(err => sendError(res, err, this.log))
    })
    this.server.on('upgrade', (req, socket, head) => {
      socket.on('error', noop)
      this.onUpgrade(req, socket, head).catch(err => { this.log(`[hub] upgrade failed: ${(err as Error)?.message ?? err}`); socket.destroy() })
    })
  }

  /** The Hub core while unlocked. */
  get core(): Hub | undefined { return this.opened?.hub }

  async listen(port = 0, host = '127.0.0.1'): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, host, () => { this.server.off('error', reject); resolve() })
    })
    this.port = (this.server.address() as AddressInfo).port
    if (this.phase === 'locked') this.lockNotice('restart')
    return this.port
  }

  async close() {
    this.closing = true
    for (const t of this.pushTimers) clearTimeout(t)
    this.pushTimers.clear()
    for (const ws of this.lockedClients) ws.terminate()
    this.lockedClients.clear()
    await this.exclusive(async () => {
      const opened = this.opened
      this.opened = undefined; this.auth = undefined
      if (opened) {
        opened.hub.beginShutdown()
        for (const ws of opened.hub.clientSockets()) ws.terminate()
        await opened.hub.shutdown({ code: 1001, reason: 'hub stopping', settleMs: 1000 })
        await opened.close()
      }
      this.vault.lock()
      if (this.phase === 'unlocked') this.phase = 'locked'
    })
    this.daemonWss.close(); this.clientWss.close()
    await new Promise<void>(r => {
      this.server.close(() => r())
      this.server.closeIdleConnections()
      setTimeout(() => this.server.closeAllConnections(), 1000).unref()
    })
  }

  /** Locks the hub now: the core shuts down, the store closes, the data key is wiped from memory. `bySession`: the
   *  device that asked (it gets no lock notice). */
  async lock(bySession?: string): Promise<void> {
    await this.exclusive(async () => {
      const opened = this.opened
      if (this.phase !== 'unlocked' || !opened) return
      this.phase = 'locked'; this.opened = undefined; this.auth = undefined; this.lastTouch.clear()
      const hub = opened.hub
      hub.beginShutdown()
      for (const ws of hub.clientSockets()) { hub.detachClient(ws); this.parkLocked(ws) }
      await hub.shutdown()
      await opened.close() // close the store BEFORE wiping the key: nothing may encrypt with a destroyed cipher
      this.vault.lock()
      this.log('[hub] locked')
      this.lockNotice('manual', bySession)
    })
  }

  // ---------- lock notice (Web Push, D6 A) ----------
  private pushSubject(): string {
    if (this.o.push?.subject) return this.o.push.subject
    const origin = this.origin()
    return origin.startsWith('https:') ? origin : 'mailto:agent-hub@localhost'
  }
  /** One notice per lock episode: a restart while still locked does not repeat it; unlocking starts a new episode. */
  private lockNotice(reason: 'restart' | 'manual', exceptSession?: string) {
    const p = this.push
    if (!p || p.store.lockNotified || this.closing) return
    const now = this.now()
    const targets = p.store.list().filter(s => s.session !== exceptSession && !(s.sessionExpiresAt !== undefined && s.sessionExpiresAt <= now))
    if (!targets.length) { p.store.setLockNotified(now); return }
    this.log(`[hub] lock notice (${reason}) to ${targets.length} device(s)`)
    void this.deliverLockNotice(targets, { t: 'locked', reason, at: now }, ++this.noticeRound, 0).catch(e => this.log(`[hub] lock notice failed: ${(e as Error).message}`))
  }
  private async deliverLockNotice(targets: PushSubscriptionRecord[], msg: PushMessage, round: number, attempt: number) {
    const p = this.push!
    const live = () => round === this.noticeRound && this.phase === 'locked' && !this.closing
    const again: PushSubscriptionRecord[] = []
    let delivered = false
    for (const s of targets) {
      if (!live()) return
      const r = await p.sender.send(s, msg, { ttl: 12 * 3600, urgency: 'high', topic: 'hub-lock' })
      if (r.ok) delivered = true
      else if (r.retry) again.push(s)
    }
    if (!live()) return
    if (delivered || !again.length) p.store.setLockNotified(this.now())
    const waits = p.o.retryMs ?? [30_000, 120_000, 600_000]
    if (!again.length) return
    if (attempt >= waits.length) { this.log(`[hub] lock notice: gave up on ${again.length} device(s)`); return }
    const t = setTimeout(() => {
      this.pushTimers.delete(t)
      void this.deliverLockNotice(again, msg, round, attempt + 1).catch(e => this.log(`[hub] lock notice failed: ${(e as Error).message}`))
    }, waits[attempt])
    t.unref?.()
    this.pushTimers.add(t)
  }
  /** On unlock: pending deliveries stop, the next lock is a new episode, subscriptions of ended sessions go. */
  private endLockEpisode(auth: KvAuthStore) {
    const p = this.push
    if (!p) return
    this.noticeRound++
    for (const t of this.pushTimers) clearTimeout(t)
    this.pushTimers.clear()
    p.store.setLockNotified(undefined)
    const n = p.store.removeWhere(s => !auth.getSessionByHandle(s.session))
    if (n) this.log(`[hub] dropped ${n} lock-notice subscription(s) of signed-out devices`)
  }

  private async pushRoute(req: http.IncomingMessage, res: http.ServerResponse, p: string, method: string, session: string, auth: KvAuthStore) {
    const push = this.push
    if (p === '/api/push' && method === 'GET') {
      if (!push) return sendJson(res, 200, { enabled: false })
      const hostOf = (e: string) => { try { return new URL(e).hostname } catch { return '' } }
      return sendJson(res, 200, {
        enabled: true, publicKey: push.store.vapid.publicKey,
        subscriptions: push.store.list().map(s => ({
          id: s.id, label: auth.getSessionByHandle(s.session)?.deviceLabel ?? 'signed-out device', service: hostOf(s.endpoint),
          createdAt: iso(s.createdAt), lastOkAt: iso(s.lastOkAt), lastError: s.lastError, lastErrorAt: iso(s.lastErrorAt), current: s.session === session,
        })),
      })
    }
    if (!push) throw new HttpError(404, 'lock notices are not set up on this hub')
    if (p === '/api/push/subscriptions' && method === 'POST') {
      const b = await readJson(req, AUTH_BODY)
      let sub: ReturnType<typeof parseSubscription>
      try { sub = parseSubscription(b.subscription ?? b, { hosts: push.o.hosts ?? DEFAULT_PUSH_HOSTS, allowHttp: !!push.o.allowHttp }) } catch (e) { throw new HttpError(400, (e as Error).message) }
      const expiresAt = auth.getSessionByHandle(session)?.expiresAt
      const rec = push.store.upsert({ ...sub, session, ...(expiresAt ? { sessionExpiresAt: expiresAt } : {}) }, this.now())
      return sendJson(res, 200, { ok: true, id: rec.id })
    }
    if (p === '/api/push/subscriptions/current' && method === 'DELETE') return sendJson(res, 200, { ok: true, removed: push.store.removeSession(session) })
    const one = /^\/api\/push\/subscriptions\/([0-9a-f]{16})$/.exec(p)
    if (one && method === 'DELETE') {
      if (!push.store.removeWhere(s => s.id === one[1])) throw new HttpError(404, 'no such subscription')
      return sendJson(res, 200, { ok: true })
    }
    if (p === '/api/push/test' && method === 'POST') {
      const s = push.store.forSession(session)
      if (!s) throw new HttpError(404, 'lock notices are off on this device')
      const r = await push.sender.send(s, { t: 'test', at: this.now() }, { ttl: 300, urgency: 'high' })
      return sendJson(res, 200, { ok: r.ok, status: r.status, gone: r.gone, ...(r.error ? { error: r.error } : {}) })
    }
    throw new HttpError(404, `no route ${method} ${p}`)
  }

  // ---------- plumbing ----------
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn)
    this.mutex = run.catch(() => undefined)
    return run
  }
  private origin(): string { return (this.o.origin ?? `http://localhost:${this.port}`).replace(/\/+$/, '') }
  private rp(): RpConfig { const origin = this.origin(); return { rpName: 'Agent Hub', rpID: new URL(origin).hostname, origin } }
  private get argon2(): Argon2Params { return this.o.argon2 ?? DEFAULT_ARGON2 }
  private lockedError() { return new HttpError(423, this.phase === 'uninitialized' ? 'not_initialized' : 'locked') }

  private readHints() {
    if (!this.o.hintsPath) return
    try {
      const h = JSON.parse(fs.readFileSync(this.o.hintsPath, 'utf8'))
      this.hints = { totp: h.totp === true, passkeys: Number.isInteger(h.passkeys) ? h.passkeys : 0 }
    } catch { /* missing: defaults */ }
  }
  private syncHints() {
    if (!this.auth) return
    const h = { totp: !!this.auth.owner()?.totp, passkeys: this.auth.listCredentials(OWNER_ID).length }
    const changed = h.totp !== this.hints.totp || h.passkeys !== this.hints.passkeys
    this.hints = h
    if (!this.o.hintsPath || (!changed && fs.existsSync(this.o.hintsPath))) return
    try {
      const tmp = `${this.o.hintsPath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(h) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, this.o.hintsPath)
    } catch (e) { this.log(`[hub] could not write ${this.o.hintsPath}: ${(e as Error).message}`) }
  }

  private sendState(ws: WebSocket, locked: boolean) {
    const m: HubToClient = { t: 'hub_state', locked }
    try { ws.send(JSON.stringify(m)) } catch { /* gone */ }
  }
  /** A client socket while the hub is locked: told so once, ignored otherwise, closed with 4001 on unlock. */
  private parkLocked(ws: WebSocket) {
    this.lockedClients.add(ws)
    ws.on('close', () => this.lockedClients.delete(ws))
    this.sendState(ws, true)
  }

  private secureCookie(req: http.IncomingMessage) { return isHttps(req, !!this.o.trustProxy) || this.origin().startsWith('https:') }
  private setSessionCookie(req: http.IncomingMessage, res: http.ServerResponse, token: string) {
    res.setHeader('set-cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${this.secureCookie(req) ? '; Secure' : ''}`)
  }
  private clearSessionCookie(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${this.secureCookie(req) ? '; Secure' : ''}`)
  }
  private deviceLabel(req: http.IncomingMessage, given: unknown) {
    return typeof given === 'string' && given.trim() ? given.trim().slice(0, 100) : isCli(req) ? 'cli' : deviceLabelFromUa(req.headers['user-agent'])
  }
  /** Browser Origin allowed to use the cookie session (blocks cross-origin pages on the same site, e.g. other subdomains). */
  private originAllowed(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin
    if (!origin) return true
    try {
      const o = new URL(origin)
      const mine = new URL(this.origin())
      if (o.origin === mine.origin || (this.o.allowedOrigins ?? []).some(a => { try { return new URL(a).origin === o.origin } catch { return false } })) return true
      if (req.headers.host && o.host === req.headers.host) return true
      return isLoopback(mine.hostname) && isLoopback(o.hostname) // dev servers on localhost (vite proxy)
    } catch { return false }
  }

  // ---------- who is asking ----------
  private resolve(req: http.IncomingMessage): { who: Principal; via: 'cookie' | 'bearer' } | undefined {
    const auth = this.auth
    if (!auth || this.phase !== 'unlocked') return undefined
    const now = this.now()
    const c = readCookie(req.headers.cookie)
    if (c && validateSession(auth, c, now)) return { who: this.touch(c, now), via: 'cookie' }
    const b = bearerOf(req)
    if (!b) return undefined
    if (validateSession(auth, b, now)) return { who: this.touch(b, now), via: 'bearer' }
    const mid = this.machineFor(b)
    return mid ? { who: { kind: 'machine', machineId: mid }, via: 'bearer' } : undefined
  }
  private touch(token: string, now: number): Principal {
    const h = sessionHandle(token)
    if (now - (this.lastTouch.get(h) ?? 0) > 60_000) { this.lastTouch.set(h, now); this.auth?.touchSession(h, now) }
    return { kind: 'user', session: h }
  }
  private machineFor(key: string): string | undefined {
    if (!this.auth || !key.includes('.')) return undefined
    let m: MachineRecord | undefined
    try { m = verifyMachineKey(this.auth, key) as MachineRecord | undefined } catch { return undefined }
    return m && !m.revoked && m.hubMachineId ? m.hubMachineId : undefined
  }
  private owner(req: http.IncomingMessage): { session: string; via: 'cookie' | 'bearer' } {
    const r = this.resolve(req)
    if (!r || r.who.kind !== 'user') throw new HttpError(401, 'sign in required')
    return { session: r.who.session, via: r.via }
  }

  // ---------- HTTP ----------
  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    let url: URL
    try { url = new URL(req.url ?? '/', 'http://x') } catch { throw new HttpError(400, 'bad url') }
    const p = url.pathname
    if (p === '/healthz') return sendJson(res, 200, { ok: true })
    if (p === '/api' || p.startsWith('/api/') || p === '/mcp') {
      res.setHeader('cache-control', 'no-store')
      if (await this.gateRoute(req, res, url)) return
      const opened = this.opened
      if (this.phase !== 'unlocked' || !opened) throw this.lockedError()
      const r = this.resolve(req)
      if (!r) throw new HttpError(401, 'sign in required')
      const method = req.method ?? 'GET'
      if (r.via === 'cookie' && method !== 'GET' && method !== 'HEAD' && !this.originAllowed(req)) throw new HttpError(403, 'origin not allowed')
      return opened.hub.handleApi(req, res, url, r.who)
    }
    return this.serveStatic(p, res)
  }

  /** Auth, pairing and machine-key routes; true when handled. */
  private async gateRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname
    const method = req.method ?? 'GET'
    const machineKey = /^\/api\/machines\/([^/]+)\/key$/.exec(p)
    const pushPath = p === '/api/push' || p.startsWith('/api/push/')
    if (!p.startsWith('/api/auth/') && p !== '/api/pair' && p !== '/api/pairing-codes' && !machineKey && !pushPath) return false
    if (p === '/api/auth/state') { if (method !== 'GET') throw new HttpError(405, 'GET only'); sendJson(res, 200, this.stateFor(req)); return true }
    if (p === '/api/auth/setup') { if (method !== 'POST') throw new HttpError(405, 'POST only'); await this.setup(req, res); return true }
    if (p === '/api/auth/login') { if (method !== 'POST') throw new HttpError(405, 'POST only'); await this.login(req, res); return true }
    const auth = this.auth, opened = this.opened
    if (this.phase !== 'unlocked' || !auth || !opened) throw this.lockedError()

    // ---- no session needed ----
    if (p === '/api/pair' && method === 'POST') { await this.pair(req, res, auth); return true }
    if (p === '/api/auth/passkey/login/options' && method === 'POST') {
      if (!auth.listCredentials(OWNER_ID).length) throw new HttpError(404, 'no passkeys registered')
      sendJson(res, 200, await this.passkeys.startAuthentication(auth, this.rp(), OWNER_ID)); return true
    }
    if (p === '/api/auth/passkey/login/verify' && method === 'POST') { await this.passkeyLogin(req, res, auth); return true }

    // ---- signed-in owner ----
    const me = this.owner(req)
    if (me.via === 'cookie' && !this.originAllowed(req)) throw new HttpError(403, 'origin not allowed')
    const hub = opened.hub
    if (pushPath) { await this.pushRoute(req, res, p, method, me.session, auth); return true }
    if (p === '/api/auth/logout' && method === 'POST') {
      auth.deleteSession(me.session); hub.closeSessionSockets(me.session, 4003, 'signed out')
      this.push?.store.removeSession(me.session)
      this.clearSessionCookie(req, res); sendJson(res, 200, { ok: true }); return true
    }
    if (p === '/api/auth/sessions' && method === 'GET') {
      const now = this.now(); auth.pruneSessions(now)
      sendJson(res, 200, auth.listSessions(OWNER_ID).filter(s => !s.revoked && s.expiresAt > now).sort((a, b) => b.createdAt - a.createdAt)
        .map(s => ({ id: s.id, label: s.deviceLabel, createdAt: iso(s.createdAt), lastSeen: iso(s.lastSeen ?? s.createdAt), expiresAt: iso(s.expiresAt), current: s.id === me.session, lockNotices: !!this.push?.store.forSession(s.id) })))
      return true
    }
    const sess = /^\/api\/auth\/sessions\/([^/]+)$/.exec(p)
    if (sess && method === 'DELETE') {
      const id = seg(sess[1]!)
      if (!auth.getSessionByHandle(id)) throw new HttpError(404, 'no such session')
      auth.deleteSession(id); hub.closeSessionSockets(id, 4003, 'session revoked')
      this.push?.store.removeSession(id)
      if (id === me.session) this.clearSessionCookie(req, res)
      sendJson(res, 200, { ok: true }); return true
    }
    if (p === '/api/auth/password' && method === 'POST') { await this.changePassword(req, res, me.session); return true }
    if (p === '/api/auth/lock' && method === 'POST') { await this.lock(me.session); sendJson(res, 200, { ok: true, locked: true }); return true }
    if (p === '/api/auth/totp/setup' && method === 'POST') {
      const o = auth.owner() ?? { createdAt: this.now() }
      if (o.totp) throw new HttpError(409, 'TOTP is already enabled; disable it first')
      const secret = generateTotpSecret()
      auth.saveOwner({ ...o, totpPending: { secret, createdAt: this.now() } })
      sendJson(res, 200, { secret, uri: totpUri(secret, OWNER_ID) }); return true
    }
    if (p === '/api/auth/totp/enable' && method === 'POST') { await this.totpEnable(req, res, auth); return true }
    if (p === '/api/auth/totp/disable' && method === 'POST') { await this.totpDisable(req, res, auth); return true }
    if (p === '/api/auth/passkey/register/options' && method === 'POST') {
      sendJson(res, 200, await this.passkeys.startRegistration(auth, this.rp(), OWNER_ID, OWNER_ID)); return true
    }
    if (p === '/api/auth/passkey/register/verify' && method === 'POST') {
      const b = await readJson(req, AUTH_BODY)
      const response = b.response as { id?: unknown } | undefined
      if (!response || typeof response !== 'object' || typeof response.id !== 'string') throw new HttpError(400, 'response required')
      let ok = false
      try { ok = await this.passkeys.finishRegistration(auth, this.rp(), OWNER_ID, response) } catch (e) { this.log(`[hub] passkey registration rejected: ${(e as Error).message}`) }
      if (!ok) throw new HttpError(400, 'passkey registration failed')
      auth.updateCredential(response.id, { label: typeof b.label === 'string' && b.label.trim() ? b.label.trim().slice(0, 100) : this.deviceLabel(req, undefined), createdAt: this.now() })
      this.syncHints()
      sendJson(res, 200, { ok: true, id: response.id }); return true
    }
    if (p === '/api/auth/passkeys' && method === 'GET') {
      sendJson(res, 200, auth.listCredentials(OWNER_ID).map(c => ({ id: c.id, label: c.label ?? 'passkey', createdAt: iso(c.createdAt), lastUsedAt: iso(c.lastUsedAt), transports: c.transports ?? [] })))
      return true
    }
    const pk = /^\/api\/auth\/passkeys\/([^/]+)$/.exec(p)
    if (pk && method === 'DELETE') {
      if (!auth.deleteCredential(seg(pk[1]!))) throw new HttpError(404, 'no such passkey')
      this.syncHints(); sendJson(res, 200, { ok: true }); return true
    }
    if (p === '/api/pairing-codes' && method === 'POST') {
      const now = this.now(); auth.prunePairings(now)
      const c = createPairingCode(auth, OWNER_ID, now)
      sendJson(res, 200, { code: c.code, expiresAt: iso(c.expiresAt) }); return true
    }
    if (machineKey && method === 'DELETE') {
      const mid = seg(machineKey[1]!)
      const active = auth.activeMachinesFor(mid)
      if (!active.length) throw new HttpError(404, `no active key for ${mid}`)
      for (const m of active) { revokeMachine(auth, m.id); auth.putMachine({ ...m, revoked: true, revokedAt: this.now() } as MachineRecord) }
      hub.disconnectMachine(mid, 4003, 'machine key revoked')
      sendJson(res, 200, { ok: true, revoked: active.length }); return true
    }
    throw new HttpError(404, `no route ${method} ${p}`)
  }

  private stateFor(req: http.IncomingMessage) {
    const auth = this.phase === 'unlocked' ? this.auth : undefined
    return {
      initialized: this.phase !== 'uninitialized',
      locked: !auth,
      signedIn: auth ? this.resolve(req)?.who.kind === 'user' : false,
      totp: auth ? !!auth.owner()?.totp : this.hints.totp,
      passkeys: auth ? auth.listCredentials(OWNER_ID).length : this.hints.passkeys,
    }
  }

  private checkNewPassword(pw: unknown): asserts pw is string {
    const min = this.o.minPasswordLength ?? 8
    if (typeof pw !== 'string' || pw.length < min) throw new HttpError(400, `password must be at least ${min} characters`)
    if (pw.length > 1024) throw new HttpError(400, 'password too long')
  }

  /** Opens the store + core with the unlocked vault's cipher; locks the vault again if that fails. */
  private async openUnlocked(): Promise<OpenedHub> {
    try { return await this.o.open({ cipher: this.vault.cipher() }) } catch (e) { this.vault.lock(); throw e }
  }
  private async abortOpen(opened: OpenedHub) {
    try { opened.hub.beginShutdown(); await opened.hub.shutdown({ settleMs: 200 }) } catch { /* best effort */ }
    try { await opened.close() } catch { /* best effort */ }
    this.vault.lock()
  }
  private finishUnlock(opened: OpenedHub, auth: KvAuthStore) {
    this.opened = opened; this.auth = auth; this.phase = 'unlocked'
    auth.pruneSessions(this.now())
    this.syncHints()
    this.endLockEpisode(auth)
    for (const ws of [...this.lockedClients]) { try { ws.close(4001, 'hub unlocked: reconnect and sign in') } catch { /* gone */ } }
    this.lockedClients.clear()
    this.log('[hub] unlocked')
  }
  /** True when the keyfile accepts `secret` (password or recovery key), checked on a separate vault instance. */
  private async vaultAccepts(secret: string): Promise<boolean> {
    const probe = new KeyVault(this.o.vaultPath, this.o.kdf ? { kdf: this.o.kdf } : {})
    try { await probe.unlock(secret); return true } catch (e) { if (e instanceof VaultError) return false; throw e } finally { probe.lock() }
  }
  /** TOTP gate for password sign-ins; saves the used step (replay protection). */
  private totpOk(auth: KvAuthStore, owner: OwnerRecord, code: string | undefined): boolean {
    if (!owner.totp) return true
    const step = code ? matchTotp(owner.totp.secret, code, this.now(), owner.totp.lastStep) : undefined
    if (step === undefined) return false
    auth.saveOwner({ ...owner, totp: { ...owner.totp, lastStep: step } })
    return true
  }

  // ---------- setup / login ----------
  private async setup(req: http.IncomingMessage, res: http.ServerResponse) {
    const b = await readJson(req, AUTH_BODY)
    if (this.phase !== 'uninitialized') throw new HttpError(409, 'already initialized')
    this.checkNewPassword(b.password)
    const password = b.password
    const label = this.deviceLabel(req, b.deviceLabel)
    const out = await this.exclusive(async () => {
      if (this.phase !== 'uninitialized' || fs.existsSync(this.o.vaultPath)) throw new HttpError(409, 'already initialized')
      const { recoveryKey } = await this.vault.init(password) // leaves the vault unlocked
      this.phase = 'locked' // the keyfile exists from here on
      const opened = await this.openUnlocked()
      try {
        const auth = new KvAuthStore(opened.kv)
        auth.saveOwner({ passwordHash: await hashPassword(password, this.argon2), createdAt: this.now() })
        const token = createSession(auth, OWNER_ID, label, this.now()).id
        this.finishUnlock(opened, auth)
        return { recoveryKey, token }
      } catch (e) { await this.abortOpen(opened); throw e }
    })
    this.setSessionCookie(req, res, out.token)
    sendJson(res, 200, { recoveryKey: out.recoveryKey, ...(isCli(req) ? { sessionId: out.token } : {}) })
  }

  private async login(req: http.IncomingMessage, res: http.ServerResponse) {
    const attempt = this.limiter.begin(clientIp(req, !!this.o.trustProxy))
    const b = await readJson(req, AUTH_BODY).catch(e => { attempt.cancel(); throw e })
    const password = typeof b.password === 'string' && b.password ? b.password : undefined
    const recoveryKey = typeof b.recoveryKey === 'string' && b.recoveryKey ? b.recoveryKey : undefined
    const code = normalizeCode(b.totp)
    if (!password && !recoveryKey) { attempt.cancel(); throw new HttpError(400, 'password or recoveryKey required') }
    if (this.phase === 'uninitialized') { attempt.cancel(); throw this.lockedError() }
    // Ask for the TOTP code before checking anything when it is known to be on (no password oracle).
    const totpOn = this.phase === 'unlocked' ? !!this.auth?.owner()?.totp : this.hints.totp
    if (totpOn && password && !recoveryKey && !code && !looksLikeRecoveryKey(password)) { attempt.cancel(); throw new HttpError(401, 'totp_required', { totp: true }) }
    const label = this.deviceLabel(req, b.deviceLabel)
    const r = await this.exclusive(() => (this.phase === 'unlocked' ? this.loginUnlocked(password, recoveryKey, code, label) : this.loginLocked(password, recoveryKey, code, label)))
    if (!r.ok) { attempt.fail(); throw new HttpError(401, r.error, r.error === 'totp_required' ? { totp: true } : undefined) }
    attempt.succeed()
    this.setSessionCookie(req, res, r.token)
    sendJson(res, 200, { ok: true, ...(isCli(req) ? { sessionId: r.token } : {}) })
  }

  /** Password or recovery key unlocks the vault; then the owner record decides TOTP. Wrong TOTP re-locks. */
  private async loginLocked(password: string | undefined, recoveryKey: string | undefined, code: string | undefined, label: string): Promise<LoginResult> {
    if (this.phase === 'unlocked') return this.loginUnlocked(password, recoveryKey, code, label)
    if (recoveryKey && !looksLikeRecoveryKey(recoveryKey)) return { ok: false, error: 'invalid_credentials' }
    const secret = recoveryKey ?? password!
    try { await this.vault.unlock(secret) } catch (e) { if (e instanceof VaultError) return { ok: false, error: 'invalid_credentials' }; throw e }
    const opened = await this.openUnlocked()
    try {
      const auth = new KvAuthStore(opened.kv)
      let owner: OwnerRecord = auth.owner() ?? { createdAt: this.now() }
      let viaRecovery = !!recoveryKey
      if (!viaRecovery) {
        const hashOk = !!owner.passwordHash && (await verifyPassword(password!, owner.passwordHash))
        if (!hashOk && looksLikeRecoveryKey(password!)) viaRecovery = true // the recovery key typed into the password field
        else if (!hashOk) { owner = { ...owner, passwordHash: await hashPassword(password!, this.argon2) }; auth.saveOwner(owner) } // vault is the truth: resync a stale hash
      }
      if (!viaRecovery && !this.totpOk(auth, owner, code)) { await this.abortOpen(opened); return { ok: false, error: code ? 'invalid_credentials' : 'totp_required' } }
      const token = createSession(auth, OWNER_ID, label, this.now()).id
      this.finishUnlock(opened, auth)
      return { ok: true, token }
    } catch (e) { await this.abortOpen(opened); throw e }
  }

  private async loginUnlocked(password: string | undefined, recoveryKey: string | undefined, code: string | undefined, label: string): Promise<LoginResult> {
    const auth = this.auth
    if (!auth) return { ok: false, error: 'invalid_credentials' }
    let owner: OwnerRecord = auth.owner() ?? { createdAt: this.now() }
    let via: 'password' | 'recovery' | undefined
    if (recoveryKey) { if (looksLikeRecoveryKey(recoveryKey) && (await this.vaultAccepts(recoveryKey))) via = 'recovery' }
    else if (owner.passwordHash && (await verifyPassword(password!, owner.passwordHash))) via = 'password'
    else if (looksLikeRecoveryKey(password!) && (await this.vaultAccepts(password!))) via = 'recovery'
    else if (!owner.passwordHash && (await this.vaultAccepts(password!))) { // no hash stored yet (setup interrupted): the vault decides
      owner = { ...owner, passwordHash: await hashPassword(password!, this.argon2) }; auth.saveOwner(owner); via = 'password'
    }
    if (!via) return { ok: false, error: 'invalid_credentials' }
    if (via === 'password' && !this.totpOk(auth, owner, code)) return { ok: false, error: code ? 'invalid_credentials' : 'totp_required' }
    return { ok: true, token: createSession(auth, OWNER_ID, label, this.now()).id }
  }

  private async passkeyLogin(req: http.IncomingMessage, res: http.ServerResponse, auth: KvAuthStore) {
    const b = await readJson(req, AUTH_BODY)
    const response = b.response as { id?: unknown } | undefined
    if (!response || typeof response !== 'object' || typeof response.id !== 'string') throw new HttpError(400, 'response required')
    let ok = false
    try { ok = await this.passkeys.finishAuthentication(auth, this.rp(), OWNER_ID, response) } catch (e) { this.log(`[hub] passkey sign-in rejected: ${(e as Error).message}`) }
    if (!ok || this.auth !== auth) throw new HttpError(401, 'passkey sign-in failed')
    auth.updateCredential(response.id, { lastUsedAt: this.now() })
    const token = createSession(auth, OWNER_ID, this.deviceLabel(req, b.deviceLabel), this.now()).id
    this.setSessionCookie(req, res, token)
    sendJson(res, 200, { ok: true, ...(isCli(req) ? { sessionId: token } : {}) })
  }

  private async changePassword(req: http.IncomingMessage, res: http.ServerResponse, session: string) {
    const b = await readJson(req, AUTH_BODY)
    if (typeof b.current !== 'string' || !b.current) throw new HttpError(400, 'current required')
    this.checkNewPassword(b.next)
    const next = b.next
    const attempt = this.limiter.begin(clientIp(req, !!this.o.trustProxy))
    const ok = await this.exclusive(async () => {
      const auth = this.auth, hub = this.opened?.hub
      if (!auth || !hub) throw this.lockedError()
      try { await this.vault.changePassword(b.current, next) } catch (e) { if (e instanceof VaultError) return false; throw e }
      const owner = auth.owner() ?? { createdAt: this.now() }
      auth.saveOwner({ ...owner, passwordHash: await hashPassword(next, this.argon2), passwordChangedAt: this.now() })
      for (const s of auth.listSessions(OWNER_ID)) if (s.id !== session) { auth.deleteSession(s.id); hub.closeSessionSockets(s.id, 4003, 'password changed'); this.push?.store.removeSession(s.id) }
      return true
    })
    if (!ok) { attempt.fail(); throw new HttpError(401, 'current password or recovery key is wrong') }
    attempt.succeed()
    sendJson(res, 200, { ok: true })
  }

  private async totpEnable(req: http.IncomingMessage, res: http.ServerResponse, auth: KvAuthStore) {
    const b = await readJson(req, AUTH_BODY)
    const code = normalizeCode(b.code)
    const owner = auth.owner()
    if (!owner?.totpPending) throw new HttpError(400, 'call /api/auth/totp/setup first')
    if (!code) throw new HttpError(400, 'code required')
    const attempt = this.limiter.begin(clientIp(req, !!this.o.trustProxy))
    const step = matchTotp(owner.totpPending.secret, code, this.now())
    if (step === undefined) { attempt.fail(); throw new HttpError(401, 'wrong code') }
    attempt.succeed()
    const { totpPending, ...rest } = owner
    auth.saveOwner({ ...rest, totp: { secret: totpPending.secret, enabledAt: this.now(), lastStep: step } })
    this.syncHints()
    sendJson(res, 200, { ok: true })
  }

  /** Needs a current code, or the recovery key when the authenticator is lost. */
  private async totpDisable(req: http.IncomingMessage, res: http.ServerResponse, auth: KvAuthStore) {
    const b = await readJson(req, AUTH_BODY)
    const code = normalizeCode(b.code)
    const recoveryKey = typeof b.recoveryKey === 'string' && b.recoveryKey ? b.recoveryKey : undefined
    const owner = auth.owner()
    if (!owner?.totp) throw new HttpError(400, 'TOTP is not enabled')
    if (!code && !recoveryKey) throw new HttpError(400, 'code required')
    const attempt = this.limiter.begin(clientIp(req, !!this.o.trustProxy))
    const ok = code ? matchTotp(owner.totp.secret, code, this.now(), owner.totp.lastStep) !== undefined
      : looksLikeRecoveryKey(recoveryKey!) && (await this.vaultAccepts(recoveryKey!))
    if (!ok) { attempt.fail(); throw new HttpError(401, code ? 'wrong code' : 'wrong recovery key') }
    attempt.succeed()
    const { totp: _t, totpPending: _p, ...rest } = owner
    auth.saveOwner(rest)
    this.syncHints()
    sendJson(res, 200, { ok: true })
  }

  // ---------- pairing ----------
  private async pair(req: http.IncomingMessage, res: http.ServerResponse, auth: KvAuthStore) {
    const b = await readJson(req, AUTH_BODY)
    const code = typeof b.code === 'string' ? b.code.replace(/\s/g, '') : typeof b.code === 'number' ? String(b.code).padStart(6, '0') : ''
    const name = typeof b.machineName === 'string' ? b.machineName.trim() : typeof b.name === 'string' ? b.name.trim() : ''
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'code must be 6 digits')
    if (!name || name.length > 64) throw new HttpError(400, 'machineName required (1-64 characters)')
    const inUse = (id: string) => auth.activeMachinesFor(id).length > 0
    let machineId: string
    if (b.machineId !== undefined) {
      if (typeof b.machineId !== 'string' || !MACHINE_ID.test(b.machineId)) throw new HttpError(400, 'machineId must look like m_<name>')
      if (inUse(b.machineId)) throw new HttpError(409, `${b.machineId} already has an active key; revoke it first (DELETE /api/machines/${b.machineId}/key)`)
      machineId = b.machineId
    } else {
      const base = machineIdFromName(name)
      machineId = base
      for (let n = 2; inUse(machineId); n++) machineId = `${base}-${n}`
    }
    const attempt = this.limiter.begin(clientIp(req, !!this.o.trustProxy))
    const now = this.now()
    const r = redeemPairingCode(auth, code, name, now)
    if (!r) { attempt.fail(); throw new HttpError(401, 'invalid or expired pairing code') }
    attempt.succeed()
    auth.putMachine({ ...r.machine, hubMachineId: machineId } as MachineRecord)
    auth.prunePairings(now)
    this.log(`[hub] paired machine ${machineId} (${name})`)
    sendJson(res, 200, { machineId, key: r.key })
  }

  // ---------- WebSockets ----------
  private async onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    let url: URL
    try { url = new URL(req.url ?? '/', 'http://x') } catch { return rejectUpgrade(socket, 400, { error: 'bad url' }) }
    if (url.pathname === '/daemon') {
      const opened = this.opened
      if (this.phase !== 'unlocked' || !opened) return rejectUpgrade(socket, 503, { error: this.phase === 'uninitialized' ? 'not_initialized' : 'locked' }, { 'retry-after': '15' })
      const key = bearerOf(req)
      const mid = key ? this.machineFor(key) : undefined
      if (!mid) return rejectUpgrade(socket, 401, { error: 'invalid machine key' })
      this.daemonWss.handleUpgrade(req, socket, head, ws => {
        if (this.opened !== opened) { ws.on('error', noop); ws.close(4002, 'hub locked'); return }
        opened.hub.attachDaemon(ws, mid)
      })
      return
    }
    if (url.pathname === '/ws') {
      const opened = this.opened
      if (this.phase !== 'unlocked' || !opened) {
        if (this.lockedClients.size >= (this.o.maxLockedSockets ?? 200)) return rejectUpgrade(socket, 503, { error: 'too many connections' })
        this.clientWss.handleUpgrade(req, socket, head, ws => { ws.on('error', noop); this.parkLocked(ws) })
        return
      }
      const r = this.resolve(req)
      if (!r || r.who.kind !== 'user') return rejectUpgrade(socket, 401, { error: 'sign in required' })
      if (r.via === 'cookie' && !this.originAllowed(req)) return rejectUpgrade(socket, 403, { error: 'origin not allowed' })
      const session = r.who.session
      this.clientWss.handleUpgrade(req, socket, head, ws => {
        ws.on('error', noop)
        if (this.opened !== opened) { this.parkLocked(ws); return }
        this.sendState(ws, false)
        opened.hub.attachClient(ws, session)
      })
      return
    }
    rejectUpgrade(socket, 404, { error: 'not found' })
  }

  // ---------- static PWA (always served) ----------
  private serveStatic(p: string, res: http.ServerResponse) {
    const dir = this.o.staticDir
    if (!dir) throw new HttpError(404, 'not found')
    const root = path.resolve(dir)
    let rel: string
    try { rel = decodeURIComponent(p) } catch { throw new HttpError(400, 'bad path') }
    if (rel.includes('\0')) throw new HttpError(400, 'bad path')
    let file = path.resolve(root, '.' + rel)
    if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(403, 'forbidden')
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      const idx = path.join(file, 'index.html')
      file = fs.existsSync(idx) ? idx : path.join(root, 'index.html') // SPA fallback
      if (!fs.existsSync(file)) throw new HttpError(404, 'not found')
    }
    const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' }
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' })
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res)
  }
}

export function createHubServer(o: HubServerOptions) { return new HubServer(o) }
