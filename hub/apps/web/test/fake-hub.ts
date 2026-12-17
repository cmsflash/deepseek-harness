// A fake hub implementing the round-4 auth API (contract [B]) plus the few data routes the app calls on start.
// It is how the web tests read the contract: change it only together with the contract.
import type { MachineInfo, Thread, ThreadEvent } from '@hub/protocol'
import type { DeviceSession } from '../src/api'
import type { PushEnv, PushSubJSON } from '../src/deps'

export interface Call { method: string; path: string; body: any; init: RequestInit }

export class FakeHub {
  initialized = true
  locked = false
  signedIn = false
  password = 'correct horse battery staple'
  recoveryKey = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567'
  totp = false
  totpCode = '123456'
  passkeys: { id: string; label?: string; createdAt: string }[] = []
  sessions: DeviceSession[] = [
    { id: 's_here', label: 'Safari on iPhone', createdAt: '2026-11-01T10:00:00Z', lastSeen: '2026-11-26T10:00:00Z', expiresAt: '2026-12-01T10:00:00Z', current: true },
    { id: 's_mac', label: 'Chrome on macOS', createdAt: '2026-11-02T10:00:00Z', lastSeen: '2026-11-20T10:00:00Z', expiresAt: '2026-12-02T10:00:00Z' },
  ]
  machines: MachineInfo[] = [{ id: 'm_mac', name: 'mac', os: 'darwin', online: true, lastSeen: '2026-11-26T10:00:00Z', harnesses: ['claude-code'], tools: [], daemonVersion: '0.1' }]
  threads: Thread[] = []
  events: Record<string, ThreadEvent[]> = {}
  revokedMachines: string[] = []
  failures = 0
  failLimit = 5
  lastLoginLabel?: string
  /** lock notices (Web Push, D6 A) */
  push = { enabled: true, publicKey: 'BPushKeyFromHub', subs: [] as { endpoint: string; current: boolean }[], tests: 0 }
  calls: Call[] = []
  down = false
  constructor(init: Partial<Pick<FakeHub, 'initialized' | 'locked' | 'signedIn' | 'totp'>> = {}) { Object.assign(this, init) }

  paths(): string[] { return this.calls.map((c) => `${c.method} ${c.path}`) }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url, 'http://hub.test')
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    this.calls.push({ method, path: u.pathname + u.search, body, init })
    if (this.down) throw new TypeError('Failed to fetch')
    const p = u.pathname
    const json = (status: number, v?: unknown, headers: Record<string, string> = {}) =>
      new Response(v === undefined ? '' : JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } })
    const route = `${method} ${p}`

    if (route === 'GET /api/auth/state') {
      return json(200, { initialized: this.initialized, locked: this.locked, signedIn: !this.locked && this.signedIn, totp: this.totp, passkeys: this.passkeys.length })
    }
    if (route === 'POST /api/auth/setup') {
      if (this.initialized) return json(409, { error: 'already_initialized' })
      this.initialized = true; this.password = body.password; this.signedIn = true
      return json(200, { recoveryKey: this.recoveryKey })
    }
    if (route === 'POST /api/auth/login') {
      if (this.failures >= this.failLimit) return json(429, { error: 'rate_limited' }, { 'retry-after': '900' })
      const ok = body.password !== undefined ? body.password === this.password : body.recoveryKey === this.recoveryKey
      if (!ok) { this.failures++; return json(401, { error: 'bad_credentials' }) }
      if (this.totp && body.totp !== this.totpCode) { this.failures++; return json(401, { error: body.totp ? 'bad_totp' : 'totp_required' }) }
      this.locked = false; this.signedIn = true; this.lastLoginLabel = body.deviceLabel
      return json(200, { ok: true })
    }
    if (p.startsWith('/api/')) {
      if (this.locked) return json(423, { error: 'locked' })
      if (route === 'POST /api/auth/passkey/login/options') return json(200, { challenge: 'c-login', rpId: 'hub.test', allowCredentials: [] })
      if (route === 'POST /api/auth/passkey/login/verify') {
        if (body?.response?.id !== 'cred-1') return json(401, { error: 'bad_passkey' })
        this.signedIn = true
        return json(200, { ok: true })
      }
      if (!this.signedIn) return json(401, { error: 'unauthorized' })
    }
    if (route === 'POST /api/auth/logout') { this.signedIn = false; return json(200, { ok: true }) }
    if (route === 'GET /api/auth/sessions') return json(200, this.sessions)
    let m = /^\/api\/auth\/sessions\/([^/]+)$/.exec(p)
    if (m && method === 'DELETE') {
      const id = decodeURIComponent(m[1]!)
      const s = this.sessions.find((x) => x.id === id)
      this.sessions = this.sessions.filter((x) => x.id !== id)
      if (s?.current) this.signedIn = false
      return json(200, { ok: !!s })
    }
    if (route === 'POST /api/auth/password') {
      if (body.current !== this.password && body.current !== this.recoveryKey) return json(401, { error: 'bad_password' })
      this.password = body.next
      return json(200, { ok: true })
    }
    if (route === 'POST /api/auth/totp/setup') return json(200, { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/Agent%20Hub:owner?secret=JBSWY3DPEHPK3PXP&issuer=Agent%20Hub' })
    if (route === 'POST /api/auth/totp/enable' || route === 'POST /api/auth/totp/disable') {
      if (body.code !== this.totpCode) return json(401, { error: 'bad_totp' })
      this.totp = route.endsWith('enable')
      return json(200, { ok: true })
    }
    if (route === 'POST /api/auth/passkey/register/options') return json(200, { challenge: 'c-reg', rp: { name: 'Agent Hub', id: 'hub.test' }, user: { id: 'dQ', name: 'owner', displayName: 'owner' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] })
    if (route === 'POST /api/auth/passkey/register/verify') {
      this.passkeys.push({ id: `pk${this.passkeys.length + 1}`, label: body.label, createdAt: '2026-11-26T10:00:00Z' })
      return json(200, { ok: true })
    }
    if (route === 'GET /api/auth/passkeys') return json(200, this.passkeys)
    m = /^\/api\/auth\/passkeys\/([^/]+)$/.exec(p)
    if (m && method === 'DELETE') { this.passkeys = this.passkeys.filter((x) => x.id !== decodeURIComponent(m![1]!)); return json(200, { ok: true }) }
    if (route === 'POST /api/auth/lock') { this.locked = true; return json(200, { ok: true }) }
    if (route === 'GET /api/push') {
      if (!this.push.enabled) return json(200, { enabled: false })
      return json(200, { enabled: true, publicKey: this.push.publicKey, subscriptions: this.push.subs.map((x, i) => ({ id: `p${i}`, label: x.current ? 'Safari on iPhone' : 'Chrome on macOS', current: x.current })) })
    }
    if (route === 'POST /api/push/subscriptions') {
      this.push.subs = [...this.push.subs.filter((x) => !x.current), { endpoint: body.subscription.endpoint, current: true }]
      return json(200, { ok: true, id: 'p1' })
    }
    if (route === 'DELETE /api/push/subscriptions/current') {
      const removed = this.push.subs.filter((x) => x.current).length
      this.push.subs = this.push.subs.filter((x) => !x.current)
      return json(200, { ok: true, removed })
    }
    if (route === 'POST /api/push/test') {
      this.push.tests++
      return this.push.subs.some((x) => x.current) ? json(200, { ok: true, status: 201, gone: false }) : json(404, { error: 'lock notices are off on this device' })
    }
    if (route === 'POST /api/pairing-codes') return json(200, { code: '482913', expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() })
    m = /^\/api\/machines\/([^/]+)\/key$/.exec(p)
    if (m && method === 'DELETE') { this.revokedMachines.push(decodeURIComponent(m[1]!)); return json(200, { ok: true }) }
    if (route === 'GET /api/threads') {
      const a = u.searchParams.get('archived')
      const list = a === null ? this.threads : this.threads.filter((t) => !!t.archived === (a === '1'))
      return json(200, list.slice(0, Number(u.searchParams.get('limit') ?? 1000)))
    }
    m = /^\/api\/threads\/([^/]+)$/.exec(p)
    if (m && method === 'GET') {
      const t = this.threads.find((x) => x.id === decodeURIComponent(m![1]!))
      return t ? json(200, t) : json(404, { error: 'not_found' })
    }
    m = /^\/api\/threads\/([^/]+)\/events$/.exec(p)
    if (m && method === 'GET') {
      const after = Number(u.searchParams.get('after') ?? 0)
      return json(200, (this.events[decodeURIComponent(m[1]!)] ?? []).filter((e) => e.seq > after))
    }
    if (route === 'GET /api/machines') return json(200, this.machines)
    if (route === 'GET /api/providers' || route === 'GET /api/tools') return json(200, [])
    return json(404, { error: 'not_found' })
  }
}

/** Fake browser WebSocket driven by the test. */
export class FakeWS {
  static all: FakeWS[] = []
  static reset() { FakeWS.all = [] }
  static last(): FakeWS { return FakeWS.all[FakeWS.all.length - 1]! }
  readyState = 0
  sent: any[] = []
  onopen?: () => void
  onmessage?: (e: { data: string }) => void
  onclose?: (e?: { code: number }) => void
  onerror?: () => void
  constructor(public url: string) { FakeWS.all.push(this) }
  send(s: string) { this.sent.push(JSON.parse(s)) }
  /** client-side close (LiveSocket.stop/restart) or a plain server close */
  close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code }) }
  open() { this.readyState = 1; this.onopen?.() }
  recv(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }) }
  /** the connection failed before opening (refused, rejected upgrade, offline) */
  fail() { this.readyState = 3; this.onclose?.({ code: 1006 }) }
}
export const WSCtor = FakeWS as unknown as new (url: string) => WebSocket

export const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms))
export async function waitFor(cond: () => boolean, what = 'condition', ms = 2000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await tick(5)
  }
}

/** In-memory KV like the browser's localStorage wrapper. */
export function memoryKV(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return { map: m, get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => { m.set(k, v) }, del: (k: string) => { m.delete(k) } }
}

/** Fake Web Push in the browser (D6 A): records subscribe/unsubscribe; `refuse` = the user blocks notifications. */
export function fakePush(o: { support?: ReturnType<PushEnv['support']>; perm?: NotificationPermission; sub?: PushSubJSON | null; serverKey?: string; refuse?: boolean } = {}) {
  const st = { perm: o.perm ?? ('default' as NotificationPermission), sub: o.sub ?? null, serverKey: o.serverKey, keys: [] as string[], unsubscribed: 0 }
  const env: PushEnv = {
    support: () => o.support ?? 'ready',
    permission: () => st.perm,
    current: async () => (st.sub ? { sub: st.sub, ...(st.serverKey ? { serverKey: st.serverKey } : {}) } : null),
    subscribe: async (key) => {
      st.keys.push(key)
      if (o.refuse) { st.perm = 'denied'; throw new DOMException('Permission denied', 'NotAllowedError') }
      st.perm = 'granted'; st.serverKey = key
      st.sub = { endpoint: `https://web.push.apple.com/dev-${st.keys.length}`, expirationTime: null, keys: { p256dh: 'BP', auth: 'AU' } }
      return st.sub
    },
    unsubscribe: async () => { st.sub = null; st.unsubscribed++ },
  }
  return { env, st }
}
