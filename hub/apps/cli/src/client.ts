// Thin REST + WS client for the hub API documented in @hub/protocol and the auth API (round 4, contract [B]).
import type {
  ClientToHub, ContentBlock, Decision, HubToClient, MachineInfo, MigrateRequest, ModelSelection, QAItem, Thread, ThreadEvent, ToolDescriptor,
} from '@hub/protocol'
import type { CliConfig } from './config.ts'

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export class HubError extends Error {
  status: number
  code?: string
  retryAfter?: number // seconds, from Retry-After on 429
  constructor(status: number, message: string, extra: { code?: string; retryAfter?: number } = {}) {
    super(message); this.status = status; this.code = extra.code; this.retryAfter = extra.retryAfter
  }
}

/** GET /api/auth/state */
export interface AuthState { initialized: boolean; locked: boolean; signedIn: boolean; totp: boolean; passkeys: number }
/** POST /api/auth/login body: password or recovery key, optional TOTP, device label. */
export interface LoginBody { password?: string; recoveryKey?: string; totp?: string; deviceLabel?: string }

/** Header that makes the hub return the session id in the login body (CLI clients cannot read httpOnly cookies). */
export const CLI_CLIENT_HEADER = { 'x-hub-client': 'cli' }

export class HubClient {
  private cfg: CliConfig
  private fetchImpl: FetchLike
  constructor(cfg: CliConfig, fetchImpl: FetchLike = fetch) { this.cfg = cfg; this.fetchImpl = fetchImpl }

  get hubUrl() { return this.cfg.hubUrl }

  private headers(body: boolean): Record<string, string> {
    return {
      ...CLI_CLIENT_HEADER,
      ...(this.cfg.sessionId ? { authorization: `Bearer ${this.cfg.sessionId}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    }
  }

  async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await this.fetchImpl(this.cfg.hubUrl + path, { method, headers: this.headers(body !== undefined), body: body !== undefined ? JSON.stringify(body) : undefined })
    } catch (e) {
      throw new HubError(0, `cannot reach ${this.cfg.hubUrl}: ${(e as Error)?.message ?? e}`)
    }
    const text = await res.text()
    if (!res.ok) {
      let msg = text
      let code: string | undefined
      try { const j = JSON.parse(text); code = typeof j.error === 'string' ? j.error : undefined; msg = j.message ?? j.error ?? text } catch {}
      const ra = Number(res.headers.get('retry-after'))
      const retryAfter = Number.isFinite(ra) && ra > 0 ? ra : undefined
      throw new HubError(res.status, explain(res.status, `${method} ${path}`, msg, retryAfter), { code, retryAfter })
    }
    if (!text) return undefined as T
    try { return JSON.parse(text) as T } catch { return text as T }
  }

  // ---- auth (contract [B]) ----
  authState() { return this.req<AuthState>('GET', '/api/auth/state') }
  login(body: LoginBody) { return this.req<{ ok: boolean; sessionId?: string }>('POST', '/api/auth/login', body) }
  logout() { return this.req<unknown>('POST', '/api/auth/logout', {}) }
  lock() { return this.req<unknown>('POST', '/api/auth/lock', {}) }
  pairingCode() { return this.req<{ code: string; expiresAt: string | number }>('POST', '/api/pairing-codes', {}) }

  // ---- threads, machines, tools ----
  machines() { return this.req<MachineInfo[]>('GET', '/api/machines') }
  threads(f: { state?: string; machine?: string; q?: string } = {}) {
    const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]).toString()
    return this.req<Thread[]>('GET', '/api/threads' + (qs ? `?${qs}` : ''))
  }
  thread(id: string) { return this.req<Thread>('GET', `/api/threads/${enc(id)}`) }
  events(id: string, after = 0, limit?: number) {
    return this.req<ThreadEvent[]>('GET', `/api/threads/${enc(id)}/events?after=${after}${limit ? `&limit=${limit}` : ''}`)
  }
  createThread(b: { title?: string; harness: string; machineId: string; model?: ModelSelection; cwd?: string; parentId?: string }) {
    return this.req<Thread>('POST', '/api/threads', b)
  }
  send(id: string, content: ContentBlock[], model?: ModelSelection) {
    return this.req<{ queued: boolean; reqId: string }>('POST', `/api/threads/${enc(id)}/messages`, { content, model })
  }
  interrupt(id: string) { return this.req<unknown>('POST', `/api/threads/${enc(id)}/interrupt`, {}) }
  setModel(id: string, model: ModelSelection) { return this.req<unknown>('POST', `/api/threads/${enc(id)}/model`, { model }) }
  migrate(id: string, m: MigrateRequest) { return this.req<{ newThreadId: string }>('POST', `/api/threads/${enc(id)}/migrate`, m) }
  tools() { return this.req<ToolDescriptor[]>('GET', '/api/tools') }
  call(tool: string, input: unknown) { return this.req<{ output: unknown }>('POST', '/api/tools/call', { tool, input }) }
  decisions(id: string) { return this.req<Decision[]>('GET', `/api/threads/${enc(id)}/decisions`) }
  answer(id: string, n: number, answer: string) { return this.req<unknown>('POST', `/api/threads/${enc(id)}/decisions/${n}/answer`, { answer }) }
  qa(id: string) { return this.req<QAItem[]>('GET', `/api/threads/${enc(id)}/qa`) }
  ask(id: string, question: string) { return this.req<QAItem>('POST', `/api/threads/${enc(id)}/qa`, { question }) }

  wsUrl(): string { return this.cfg.hubUrl.replace(/^http/i, 'ws') + '/ws' }

  // Live-follow a thread. Events are delivered gapless and in seq order: duplicates from the subscribe
  // replay are dropped, and a gap (live fanout racing the replay, or a dropped frame) is backfilled over REST.
  // A locked hub sends {t:'hub_state', locked:true} and later closes the socket (4001): onHubState reports it.
  async follow(id: string, afterSeq: number, onEvents: (ev: ThreadEvent[]) => void, onThread?: (t: Thread) => void, wsFactory?: WsFactory, onHubState?: (locked: boolean) => void): Promise<{ done: Promise<void>; stop: () => void }> {
    const make: WsFactory = wsFactory ?? (async (url, headers) => { const { default: WebSocket } = await import('ws'); return new WebSocket(url, { headers }) as unknown as WsLike })
    const ws = await make(this.wsUrl(), { ...CLI_CLIENT_HEADER, ...(this.cfg.sessionId ? { authorization: `Bearer ${this.cfg.sessionId}` } : {}) })
    const seq = new EventSequencer(afterSeq, onEvents, (after, limit) => this.events(id, after, limit))
    const done = new Promise<void>((resolve, reject) => {
      ws.on('open', () => ws.send(JSON.stringify({ t: 'subscribe', threadId: id, afterSeq } satisfies ClientToHub)))
      ws.on('message', (data: unknown) => {
        let msg: HubToClient
        try { msg = JSON.parse(String(data)) } catch { return }
        if (msg.t === 'events' && msg.threadId === id) seq.push(msg.events)
        else if (msg.t === 'thread' && msg.thread.id === id) onThread?.(msg.thread)
        else if (msg.t === 'hub_state') onHubState?.(msg.locked)
      })
      ws.on('close', () => { seq.idle().then(() => resolve(), reject) })
      ws.on('error', (e: unknown) => reject(e))
    })
    return { done, stop: () => ws.close() }
  }
}

/** One readable sentence per auth-relevant status; the hub's own message is kept for the rest. */
function explain(status: number, what: string, msg: string, retryAfter?: number): string {
  if (status === 423) return 'the hub is locked (it restarted): run `hubctl unlock` and sign in with the password'
  if (status === 401) return `not signed in or session expired (${what}): run \`hubctl login\``
  if (status === 429) return `too many failed attempts; try again${retryAfter ? ` in ${retryAfter} s` : ' later'}`
  return `${what} -> ${status}: ${msg}`
}

export interface WsLike { on(ev: string, fn: (...a: any[]) => void): unknown; send(s: string): void; close(): void }
export type WsFactory = (url: string, headers: Record<string, string>) => Promise<WsLike>

// Emits each seq exactly once, in order. Out-of-order or gapped batches trigger a REST backfill from `last`.
// No TS parameter properties anywhere in this package: the bins run under Node's strip-only type mode.
export class EventSequencer {
  last: number
  private chain: Promise<void> = Promise.resolve()
  private emit: (ev: ThreadEvent[]) => void
  private fetchAfter: (after: number, limit: number) => Promise<ThreadEvent[]>
  constructor(after: number, emit: (ev: ThreadEvent[]) => void, fetchAfter: (after: number, limit: number) => Promise<ThreadEvent[]>) {
    this.last = after; this.emit = emit; this.fetchAfter = fetchAfter
  }
  push(events: ThreadEvent[]): void {
    const batch = [...events].sort((a, b) => a.seq - b.seq)
    this.chain = this.chain.then(() => this.apply(batch)).catch(() => {})
  }
  idle(): Promise<void> { return this.chain }
  private async apply(batch: ThreadEvent[]): Promise<void> {
    for (const e of batch) {
      if (e.seq <= this.last) continue
      if (e.seq !== this.last + 1) await this.backfill(e.seq - 1)
      if (e.seq <= this.last) continue
      if (e.seq !== this.last + 1) continue // backfill failed to close the gap; a later batch or backfill retries
      this.last = e.seq
      this.emit([e])
    }
  }
  private async backfill(upTo: number): Promise<void> {
    while (this.last < upTo) {
      const page = (await this.fetchAfter(this.last, 500)).filter((e) => e.seq > this.last).sort((a, b) => a.seq - b.seq)
      const run: ThreadEvent[] = []
      for (const e of page) { if (e.seq !== this.last + 1) break; this.last = e.seq; run.push(e) }
      if (run.length) this.emit(run)
      if (!run.length) return
    }
  }
}

const enc = encodeURIComponent
