// A scripted stand-in for the SDK's HarnessClient (structural DshClientLike), speaking the bridge protocol.
import type { DshClientLike, DshLaunch, DshNotification, DshSubscription } from '../src/index.ts'

class Sub implements DshSubscription {
  queue: DshNotification[] = []
  waiters: { res: (n: DshNotification) => void; rej: (e: Error) => void }[] = []
  failure?: Error
  constructor(private filter: ((n: DshNotification) => boolean) | undefined, private detach: () => void) {}
  push(n: DshNotification) {
    if (this.failure || (this.filter && !this.filter(n))) return
    const w = this.waiters.shift()
    if (w) w.res(n); else this.queue.push(n)
  }
  fail(e: Error) { this.failure ??= e; for (const w of this.waiters.splice(0)) w.rej(this.failure) }
  next() {
    const q = this.queue.shift()
    if (q) return Promise.resolve(q)
    if (this.failure) return Promise.reject(this.failure)
    return new Promise<DshNotification>((res, rej) => this.waiters.push({ res, rej }))
  }
  close() { this.detach(); this.queue.length = 0; this.fail(new Error('subscription closed')) }
}

export type Handler = (params: any, c: FakeClient) => unknown | Promise<unknown>

export class FakeClient implements DshClientLike {
  subs = new Set<Sub>()
  requests: { method: string; params: any }[] = []
  started = false
  closed = false
  handlers: Record<string, Handler>
  constructor(readonly launch: DshLaunch, handlers: Record<string, Handler> = {}) {
    this.handlers = {
      initialize: () => ({ serverInfo: { name: 'agent-hub-dsh-bridge', version: '1' }, capabilities: ['resume'] }),
      'session/cancel': () => ({ cancelled: true }),
      'approval/respond': () => ({ ok: true }),
      shutdown: () => ({}),
      ...handlers,
    }
  }
  start() { this.started = true }
  async request(method: string, params: any = {}) {
    if (this.closed) throw new Error('DeepSeek Harness runtime closed')
    this.requests.push({ method, params })
    const h = this.handlers[method]
    if (!h) throw new Error(`unknown method ${method}`)
    return h(params, this)
  }
  subscribe(filter?: (n: DshNotification) => boolean) {
    const s = new Sub(filter, () => this.subs.delete(s))
    if (this.closed) s.fail(new Error('closed')); else this.subs.add(s)
    return s
  }
  notify(method: string, params: Record<string, any>) { for (const s of [...this.subs]) s.push({ method, params }) }
  event(sessionId: string, type: string, data: unknown = {}) { this.notify('session.event', { sessionId, event: { type, seq: 0, time: 0, data } }) }
  status(sessionId: string, status: 'idle' | 'running') { this.notify('session.status', { sessionId, status }) }
  /** The runtime died (or close()): every subscription fails. */
  die() { this.closed = true; for (const s of [...this.subs]) s.fail(new Error('DeepSeek Harness runtime exited')) }
  async close() { this.die() }
}

let n = 0
/** session/prompt handler: receipt synchronously (as the real server), then `script` on the next tick. */
export function promptScript(script: (c: FakeClient, sessionId: string, messageId: string, params: any) => void | Promise<void>): Handler {
  return (params, c) => {
    const messageId = `msg-${++n}`
    c.event(params.sessionId, 'agent/inbox/spliced', { target: 'next-turn', inserted: [{ id: messageId, role: 'user' }] })
    setTimeout(() => { void script(c, params.sessionId, messageId, params) }, 0)
    return { messageId, mode: 'created', path: `/sessions/${params.sessionId}/session.jsonl` }
  }
}

/** A complete simple turn: running, one assistant text, turn/end completed, idle. */
export const simpleTurn = (text: string, reason: unknown = { kind: 'completed' }) => promptScript((c, sid) => {
  c.status(sid, 'running')
  c.event(sid, 'turn/start', { turn: 1 })
  c.event(sid, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] }, usage: { inputTokens: 5, outputTokens: 1 } })
  c.event(sid, 'turn/end', { turn: 1, reason })
  c.status(sid, 'idle')
})
