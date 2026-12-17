// Minimal JSON-RPC 2.0 client for `codex app-server` over stdio (newline-delimited JSON, "jsonrpc" header omitted).
import { spawn, type ChildProcess } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

export interface RpcError { code: number; message: string; data?: unknown }
export class AppServerError extends Error {
  constructor(public readonly method: string, public readonly rpc: RpcError) {
    super(`${method}: ${rpc.message} (${rpc.code})`)
  }
}

export type NotificationHandler = (method: string, params: any) => void
// Return the JSON result for the server->client request; throw to send an error response.
export type ServerRequestHandler = (method: string, params: any, id: number | string) => Promise<unknown>

export interface ClientInfo { name: string; title?: string; version: string }

export interface AppServerSpawnOptions {
  command?: string // default "codex"
  args?: string[] // default ["app-server"]
  env?: NodeJS.ProcessEnv
  cwd?: string
}

export class AppServerClient {
  private nextId = 1
  private pending = new Map<number | string, { method: string; resolve: (v: any) => void; reject: (e: Error) => void }>()
  private buf = ''
  private notificationHandlers = new Set<NotificationHandler>()
  private serverRequestHandler: ServerRequestHandler | undefined
  private closed = false
  initializeResult: any

  constructor(private readonly input: Readable, private readonly output: Writable, readonly child?: ChildProcess) {
    input.setEncoding('utf8')
    input.on('data', (chunk: string) => this.onData(chunk))
    input.on('end', () => this.failAll(new Error('app-server closed stdout')))
    child?.on('exit', (code, sig) => this.failAll(new Error(`app-server exited (${code ?? sig})`)))
    child?.on('error', (e) => this.failAll(e))
  }

  static spawn(opts: AppServerSpawnOptions = {}): AppServerClient {
    const child = spawn(opts.command ?? 'codex', opts.args ?? ['app-server'], {
      env: opts.env ?? process.env, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stderr?.resume() // drain logs
    return new AppServerClient(child.stdout!, child.stdin!, child)
  }

  get isClosed() { return this.closed }

  async initialize(clientInfo: ClientInfo, capabilities: Record<string, unknown> = {}): Promise<any> {
    this.initializeResult = await this.request('initialize', { clientInfo, capabilities })
    this.notify('initialized')
    return this.initializeResult
  }

  onNotification(h: NotificationHandler): () => void {
    this.notificationHandlers.add(h)
    return () => this.notificationHandlers.delete(h)
  }
  setServerRequestHandler(h: ServerRequestHandler | undefined) { this.serverRequestHandler = h }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error('app-server client closed'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject })
      this.write({ method, id, params })
    })
  }
  notify(method: string, params?: unknown) { this.write(params === undefined ? { method } : { method, params }) }

  close() {
    if (this.closed) return
    this.failAll(new Error('app-server client closed'))
    try { this.output.end() } catch {}
    this.child?.kill()
  }

  private write(msg: unknown) {
    if (this.closed) return
    this.output.write(JSON.stringify(msg) + '\n')
  }

  private failAll(e: Error) {
    this.closed = true
    for (const p of this.pending.values()) p.reject(e)
    this.pending.clear()
  }

  private onData(chunk: string) {
    this.buf += chunk
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let msg: any
      try { msg = JSON.parse(line) } catch { continue }
      this.dispatch(msg)
    }
  }

  private dispatch(msg: any) {
    const hasId = msg.id !== undefined && msg.id !== null
    if (hasId && typeof msg.method === 'string') { void this.handleServerRequest(msg); return }
    if (hasId) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.reject(new AppServerError(p.method, msg.error))
      else p.resolve(msg.result)
      return
    }
    if (typeof msg.method === 'string') for (const h of this.notificationHandlers) {
      try { h(msg.method, msg.params) } catch {}
    }
  }

  private async handleServerRequest(msg: any) {
    const h = this.serverRequestHandler
    if (!h) { this.write({ id: msg.id, error: { code: -32601, message: `unhandled ${msg.method}` } }); return }
    try { this.write({ id: msg.id, result: await h(msg.method, msg.params, msg.id) }) }
    catch (e) { this.write({ id: msg.id, error: { code: -32000, message: (e as Error).message } }) }
  }
}
