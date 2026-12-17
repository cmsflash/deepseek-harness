// Typed REST + WebSocket client for the hub (contracts: @hub/protocol and the round-4 auth API).
// Same-origin only: the PWA is served by the hub, every fetch sends `credentials: 'same-origin'` and the
// httpOnly `hub_session` cookie authenticates REST and /ws. No tokens are kept in the browser.
import type {
  ClientToHub, ContentBlock, Decision, EventSeq, HarnessKind, HubToClient, MachineInfo, MigrateRequest,
  ModelSelection, ProviderProfile, QAItem, Thread, ThreadEvent, ThreadId, ToolDescriptor,
} from '@hub/protocol'
import { parseRetryAfter } from './format'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

// ---- auth API shapes (contract [B]) ----
/** GET /api/auth/state */
export interface AuthState { initialized: boolean; locked: boolean; signedIn: boolean; totp: boolean; passkeys: number }
/** GET /api/auth/sessions item. Times may be ISO strings or epoch ms. */
export interface DeviceSession { id: string; label?: string; createdAt?: string | number; lastSeen?: string | number; expiresAt?: string | number; current?: boolean; lockNotices?: boolean }
/** GET /api/push: the hub's VAPID key and the devices that get lock notices (D6 A). */
export interface PushInfo {
  enabled: boolean
  publicKey?: string
  subscriptions?: { id: string; label?: string; service?: string; createdAt?: string; lastOkAt?: string; lastError?: string; lastErrorAt?: string; current?: boolean }[]
}
export interface PushTestResult { ok: boolean; status: number; gone: boolean; error?: string }
/** GET /api/auth/passkeys item (shape not fixed by the contract; read defensively). */
export interface Passkey { id: string; label?: string; name?: string; createdAt?: string | number; lastUsed?: string | number }
export interface PairingCode { code: string; expiresAt: string | number }
export interface LoginBody { password?: string; recoveryKey?: string; totp?: string; deviceLabel?: string }

export class ApiError extends Error {
  constructor(
    /** HTTP status; 0 = the hub could not be reached */
    public status: number,
    message: string,
    /** the JSON body's `error` field, e.g. "locked" */
    public code?: string,
    /** seconds to wait (Retry-After), set on 429 */
    public retryAfter?: number,
  ) { super(message); this.name = 'ApiError' }
}

export interface HubApiOptions {
  /** URL prefix; '' (same origin) in the browser */
  base?: string
  fetch?: FetchLike
  /** 401/423 from requests that are not part of a sign-in or credential form */
  onAuthError?: (status: 401 | 423, e: ApiError) => void
  now?: () => number
}

/** `flow`: the request belongs to a sign-in/credential form, which handles 401/423 itself. */
interface ReqOpts { flow?: boolean }

export class HubApi {
  base: string
  onAuthError?: (status: 401 | 423, e: ApiError) => void
  private fetchImpl: FetchLike
  private now: () => number

  constructor(o: HubApiOptions = {}) {
    this.base = o.base ?? ''
    this.fetchImpl = o.fetch ?? ((i, init) => fetch(i, init))
    this.onAuthError = o.onAuthError
    this.now = o.now ?? (() => Date.now())
  }

  url(path: string): string { return this.base.replace(/\/+$/, '') + path }

  async req<T>(method: string, path: string, body?: unknown, o: ReqOpts = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    let r: Response
    try {
      r = await this.fetchImpl(this.url(path), { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) })
    } catch (x) {
      throw new ApiError(0, `${method} ${path}: hub unreachable (${(x as Error)?.message ?? x})`, 'network')
    }
    if (!r.ok) {
      let msg = r.statusText, code: string | undefined, retry: unknown
      try {
        const j = await r.json() as { error?: unknown; message?: unknown; retryAfter?: unknown }
        if (typeof j?.error === 'string') { code = j.error; msg = j.error }
        if (typeof j?.message === 'string') msg = j.message
        retry = j?.retryAfter
      } catch { /* not JSON */ }
      const retryAfter = r.status === 429 ? parseRetryAfter(r.headers.get('retry-after'), this.now()) ?? (typeof retry === 'number' ? retry : undefined) : undefined
      const err = new ApiError(r.status, `${method} ${path}: ${r.status} ${msg}`.trim(), code, retryAfter)
      if (!o.flow && (r.status === 401 || r.status === 423)) this.onAuthError?.(r.status, err)
      throw err
    }
    const text = await r.text()
    if (!text) return undefined as T
    try { return JSON.parse(text) as T } catch { throw new ApiError(r.status, `${method} ${path}: response is not JSON`, 'bad_json') }
  }

  /** Every event after `after`, following the hub's page size (default 1000) until a short page. */
  async allEvents(id: ThreadId, after: EventSeq = 0, page = 1000): Promise<ThreadEvent[]> {
    const out: ThreadEvent[] = []
    for (;;) {
      const evs = await this.events(id, after, page)
      out.push(...evs)
      if (evs.length < page) return out
      const max = evs.reduce((a, e) => Math.max(a, e.seq), after)
      if (max <= after) return out
      after = max
    }
  }
  /** archived: true = only threads archived in their native app (D12 B), false = the others; limit up to 10000. */
  threads(f: { state?: string; machine?: string; q?: string; archived?: boolean; limit?: number } = {}) {
    const p = new URLSearchParams()
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined || v === '') continue
      p.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v))
    }
    const qs = p.toString()
    return this.req<Thread[]>('GET', `/api/threads${qs ? '?' + qs : ''}`)
  }
  createThread(b: { title?: string; harness: HarnessKind; machineId: string; model?: ModelSelection; cwd?: string; parentId?: ThreadId }) { return this.req<Thread>('POST', '/api/threads', b) }
  thread(id: ThreadId) { return this.req<Thread>('GET', `/api/threads/${enc(id)}`) }
  events(id: ThreadId, after: EventSeq = 0, limit?: number) {
    return this.req<ThreadEvent[]>('GET', `/api/threads/${enc(id)}/events?after=${after}${limit ? `&limit=${limit}` : ''}`)
  }
  send(id: ThreadId, content: ContentBlock[], model?: ModelSelection) { return this.req<{ queued: boolean; reqId: string }>('POST', `/api/threads/${enc(id)}/messages`, { content, model }) }
  interrupt(id: ThreadId) { return this.req<unknown>('POST', `/api/threads/${enc(id)}/interrupt`, {}) }
  setModel(id: ThreadId, model: ModelSelection) { return this.req<unknown>('POST', `/api/threads/${enc(id)}/model`, { model }) }
  migrate(id: ThreadId, m: MigrateRequest) { return this.req<{ newThreadId: ThreadId }>('POST', `/api/threads/${enc(id)}/migrate`, m) }
  permission(id: ThreadId, requestId: string, allow: boolean, note?: string) { return this.req<unknown>('POST', `/api/threads/${enc(id)}/permissions/${enc(requestId)}`, { allow, note }) }
  decisions(id: ThreadId) { return this.req<Decision[]>('GET', `/api/threads/${enc(id)}/decisions`) }
  answerDecision(id: ThreadId, n: number, answer: string) { return this.req<unknown>('POST', `/api/threads/${enc(id)}/decisions/${n}/answer`, { answer }) }
  qa(id: ThreadId) { return this.req<QAItem[]>('GET', `/api/threads/${enc(id)}/qa`) }
  ask(id: ThreadId, question: string) { return this.req<QAItem>('POST', `/api/threads/${enc(id)}/qa`, { question }) }
  machines() { return this.req<MachineInfo[]>('GET', '/api/machines') }
  tools() { return this.req<ToolDescriptor[]>('GET', '/api/tools') }
  callTool(tool: string, input: unknown) { return this.req<{ output: unknown }>('POST', '/api/tools/call', { tool, input }) }
  providers() { return this.req<ProviderProfile[]>('GET', '/api/providers') }
  /** The copy of a thread the service worker saved for offline reading (null when none). */
  async offlineCopy(id: ThreadId): Promise<{ events: ThreadEvent[] } | null> {
    try {
      const r = await this.fetchImpl(this.url(`/__offline/thread/${enc(id)}`), { credentials: 'same-origin' })
      return r.ok ? await r.json() as { events: ThreadEvent[] } : null
    } catch { return null }
  }

  // ---- auth (contract [B]) ----
  authState() { return this.req<AuthState>('GET', '/api/auth/state', undefined, { flow: true }) }
  setup(password: string) { return this.req<{ recoveryKey: string }>('POST', '/api/auth/setup', { password }, { flow: true }) }
  /** Signs in; while the hub is locked this also unlocks it. Sets the hub_session cookie. */
  login(b: LoginBody) { return this.req<{ ok: boolean }>('POST', '/api/auth/login', b, { flow: true }) }
  logout() { return this.req<unknown>('POST', '/api/auth/logout', {}, { flow: true }) }
  sessions() { return this.req<DeviceSession[]>('GET', '/api/auth/sessions') }
  revokeSession(id: string) { return this.req<unknown>('DELETE', `/api/auth/sessions/${enc(id)}`) }
  changePassword(current: string, next: string) { return this.req<unknown>('POST', '/api/auth/password', { current, next }, { flow: true }) }
  totpSetup() { return this.req<{ secret: string; uri: string }>('POST', '/api/auth/totp/setup', {}) }
  totpEnable(code: string) { return this.req<unknown>('POST', '/api/auth/totp/enable', { code }, { flow: true }) }
  totpDisable(code: string) { return this.req<unknown>('POST', '/api/auth/totp/disable', { code }, { flow: true }) }
  passkeyRegisterOptions() { return this.req<unknown>('POST', '/api/auth/passkey/register/options', {}) }
  passkeyRegisterVerify(response: unknown, label?: string) { return this.req<unknown>('POST', '/api/auth/passkey/register/verify', { response, label }) }
  passkeyLoginOptions() { return this.req<unknown>('POST', '/api/auth/passkey/login/options', {}, { flow: true }) }
  passkeyLoginVerify(response: unknown) { return this.req<{ ok: boolean }>('POST', '/api/auth/passkey/login/verify', { response }, { flow: true }) }
  passkeys() { return this.req<Passkey[]>('GET', '/api/auth/passkeys') }
  removePasskey(id: string) { return this.req<unknown>('DELETE', `/api/auth/passkeys/${enc(id)}`) }
  lock() { return this.req<unknown>('POST', '/api/auth/lock', {}) }
  pairingCode() { return this.req<PairingCode>('POST', '/api/pairing-codes', {}) }
  // ---- lock notices (Web Push, D6 A) ----
  pushInfo() { return this.req<PushInfo>('GET', '/api/push') }
  pushSubscribe(subscription: unknown) { return this.req<{ ok: boolean; id: string }>('POST', '/api/push/subscriptions', { subscription }) }
  pushUnsubscribe() { return this.req<unknown>('DELETE', '/api/push/subscriptions/current') }
  pushTest() { return this.req<PushTestResult>('POST', '/api/push/test', {}) }
  revokeMachine(id: string) { return this.req<unknown>('DELETE', `/api/machines/${enc(id)}/key`) }
}

const enc = encodeURIComponent

/** ws(s)://<origin>/ws for a page origin such as "https://hub.example.com". */
export function wsUrlFor(origin: string): string {
  return origin.replace(/\/+$/, '').replace(/^http(s?):/, 'ws$1:') + '/ws'
}

// ---- live socket with reconnect + afterSeq resume ----
export type SocketStatus = 'connecting' | 'open' | 'closed'
/** Close code the hub uses when it unlocks: sockets accepted while locked must reconnect and authenticate. */
export const CLOSE_UNLOCKED = 4001

export interface LiveHandlers {
  onEvents?(threadId: ThreadId, events: ThreadEvent[]): void
  onThread?(t: Thread): void
  onMachine?(m: MachineInfo): void
  /** D4: `{ t: 'hub_state', locked }` */
  onHubState?(locked: boolean): void
  onStatus?(s: SocketStatus): void
  /** Every close. `opened` is false when the connection failed before opening (refused, auth rejected, offline). */
  onClose?(info: { code: number; opened: boolean }): void
}
type WSCtor = new (url: string) => WebSocket

export class LiveSocket {
  status: SocketStatus = 'closed'
  private ws?: WebSocket
  private subs = new Map<ThreadId, EventSeq>() // threadId -> last contiguous seq seen
  private index = false
  private retry = 0
  private running = false
  private timer?: ReturnType<typeof setTimeout>
  private listeners = new Set<LiveHandlers>()
  private last4001 = -Infinity

  constructor(private url: string, h: LiveHandlers = {}, private WS: WSCtor = WebSocket, private now: () => number = () => Date.now()) {
    this.listeners.add(h)
  }

  get isRunning() { return this.running }
  /** Adds handlers; returns a function that removes them. */
  listen(h: LiveHandlers): () => void { this.listeners.add(h); return () => { this.listeners.delete(h) } }

  start() { if (this.running) return; this.running = true; this.retry = 0; this.connect() }
  stop() {
    this.running = false
    clearTimeout(this.timer)
    const ws = this.ws
    this.ws = undefined
    try { ws?.close() } catch { /* ignore */ }
    this.setStatus('closed')
  }
  /** Drop the current connection and connect again now (e.g. after sign-in, so the socket carries the new cookie). */
  restart() {
    if (!this.running) return this.start()
    clearTimeout(this.timer)
    const ws = this.ws
    this.ws = undefined
    try { ws?.close() } catch { /* ignore */ }
    this.retry = 0
    this.connect()
  }

  subscribe(threadId: ThreadId, afterSeq: EventSeq) {
    this.subs.set(threadId, afterSeq)
    this.send({ t: 'subscribe', threadId, afterSeq })
  }
  unsubscribe(threadId: ThreadId) { this.subs.delete(threadId); this.send({ t: 'unsubscribe', threadId }) }
  subscribeIndex() { this.index = true; this.send({ t: 'subscribe_index' }) }
  lastSeq(threadId: ThreadId) { return this.subs.get(threadId) }
  /** The app applied events through `seq` (e.g. after a REST gap fill); move the resume point up to it. */
  ack(threadId: ThreadId, seq: EventSeq) { const cur = this.subs.get(threadId); if (cur !== undefined && seq > cur) this.subs.set(threadId, seq) }

  private send(m: ClientToHub) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m)) }

  private emit<K extends keyof LiveHandlers>(k: K, ...args: Parameters<NonNullable<LiveHandlers[K]>>) {
    for (const l of [...this.listeners]) {
      const f = l[k] as ((...a: unknown[]) => void) | undefined
      if (!f) continue
      try { f.apply(l, args) } catch (e) { console.error(e) }
    }
  }
  private setStatus(s: SocketStatus) { if (this.status !== s) { this.status = s; this.emit('onStatus', s) } }

  private connect() {
    this.setStatus('connecting')
    let ws: WebSocket
    try { ws = new this.WS(this.url) } catch {
      this.setStatus('closed')
      this.emit('onClose', { code: 1006, opened: false })
      if (this.running) this.schedule(1006)
      return
    }
    this.ws = ws
    let opened = false
    ws.onopen = () => {
      if (ws !== this.ws) return
      opened = true
      this.retry = 0
      this.setStatus('open')
      if (this.index) this.send({ t: 'subscribe_index' })
      for (const [threadId, afterSeq] of this.subs) this.send({ t: 'subscribe', threadId, afterSeq })
    }
    ws.onmessage = (e: MessageEvent) => {
      if (ws !== this.ws) return
      let m: HubToClient
      try { m = JSON.parse(String(e.data)) as HubToClient } catch { return }
      this.handle(m)
    }
    ws.onclose = (e?: CloseEvent) => {
      if (ws !== this.ws) return // replaced by restart()/stop()
      this.ws = undefined
      this.setStatus('closed')
      const code = typeof e?.code === 'number' ? e.code : 1006
      this.emit('onClose', { code, opened })
      if (this.running) this.schedule(code)
    }
    ws.onerror = () => { try { ws.close() } catch { /* ignore */ } }
  }

  private schedule(code: number) {
    clearTimeout(this.timer)
    const now = this.now()
    // 4001 = the hub just unlocked: reconnect at once (guarded against a server that keeps sending it)
    if (code === CLOSE_UNLOCKED && now - this.last4001 > 2000) {
      this.last4001 = now
      this.retry = 0
      this.connect()
      return
    }
    const delay = Math.min(30000, 500 * 2 ** this.retry++)
    this.timer = setTimeout(() => { if (this.running && !this.ws) this.connect() }, delay)
  }

  handle(m: HubToClient) {
    if (m.t === 'events') {
      // advance the resume point only through contiguous seqs: if a frame skips ahead (live fan-out racing
      // the subscribe replay), resuming from the max would lose the skipped events after a reconnect
      let cur = this.subs.get(m.threadId)
      if (cur !== undefined) {
        const seqs = new Set(m.events.map((ev) => ev.seq))
        while (seqs.has(cur + 1)) cur++
        this.subs.set(m.threadId, cur)
      }
      this.emit('onEvents', m.threadId, m.events)
    } else if (m.t === 'thread') this.emit('onThread', m.thread)
    else if (m.t === 'machine') this.emit('onMachine', m.machine)
    else if (m.t === 'hub_state') this.emit('onHubState', !!m.locked)
  }
}
