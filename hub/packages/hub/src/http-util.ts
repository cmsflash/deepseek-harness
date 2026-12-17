// Small node:http helpers shared by the gate (gate.ts) and the hub core (server.ts).
import type http from 'node:http'
import type { Duplex } from 'node:stream'

export class HttpError extends Error {
  constructor(public status: number, msg: string, public extra?: Record<string, unknown>, public headers?: Record<string, string>) { super(msg) }
}

export const SESSION_COOKIE = 'hub_session'

export function readCookie(header: string | undefined, name = SESSION_COOKIE): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim()
      try { return v ? decodeURIComponent(v) : undefined } catch { return undefined }
    }
  }
  return undefined
}

/** `Authorization: Bearer <token>` (scheme case-insensitive). Query-string tokens are not accepted (they end up in logs). */
export function bearerOf(req: http.IncomingMessage): string | undefined {
  const h = req.headers.authorization
  if (!h) return undefined
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h)
  return m ? m[1] : undefined
}

/** Reads a JSON body with a size cap; `{}` for an empty body. */
export async function readJson(req: http.IncomingMessage, limit: number): Promise<any> {
  const chunks: Buffer[] = []
  let n = 0
  for await (const c of req) {
    n += (c as Buffer).length
    if (n > limit) throw new HttpError(413, 'request body too large')
    chunks.push(c as Buffer)
  }
  const s = Buffer.concat(chunks).toString('utf8')
  if (!s) return {}
  let v: unknown
  try { v = JSON.parse(s) } catch { throw new HttpError(400, 'invalid json') }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'json object expected')
  return v
}

export function sendJson(res: http.ServerResponse, status: number, v: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(v))
}

/** Maps any thrown value to a JSON error response. Non-HTTP errors are logged, not echoed in detail. */
export function sendError(res: http.ServerResponse, err: unknown, log: (m: string) => void) {
  if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message, ...err.extra }, err.headers)
  const code = (err as { code?: unknown })?.code
  if (code === 'conflict') return sendJson(res, 409, { error: String((err as Error).message) })
  if (code === 'not_found') return sendJson(res, 404, { error: String((err as Error).message) })
  if (code === 'invalid') return sendJson(res, 400, { error: String((err as Error).message) })
  log(`[hub] request failed: ${(err as Error)?.stack ?? String(err)}`)
  sendJson(res, 500, { error: 'internal error' })
}

/** Answers a WebSocket upgrade with a plain HTTP error and closes the socket. */
export function rejectUpgrade(socket: Duplex, status: number, body: unknown, headers: Record<string, string> = {}) {
  const reason: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 423: 'Locked', 503: 'Service Unavailable' }
  const text = JSON.stringify(body)
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')
  try {
    socket.end(`HTTP/1.1 ${status} ${reason[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n${extra}\r\n${text}`)
  } catch { /* socket already gone */ }
  setTimeout(() => socket.destroy(), 1000).unref()
}

/** Client address; with trustProxy the right-most X-Forwarded-For entry (the one our reverse proxy appended). */
export function clientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  let ip = req.socket.remoteAddress ?? 'unknown'
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for']
    const list = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map(s => s.trim()).filter(Boolean)
    if (list.length) ip = list[list.length - 1]!
  }
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

export function isHttps(req: http.IncomingMessage, trustProxy: boolean): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true
  if (!trustProxy) return false
  const p = req.headers['x-forwarded-proto']
  return (Array.isArray(p) ? p[0] : p)?.split(',')[0]?.trim().toLowerCase() === 'https'
}
