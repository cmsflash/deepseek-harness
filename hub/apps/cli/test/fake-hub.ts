// A local HTTP server that implements the round-4 auth contract [B] closely enough to test hubctl/hubd against
// real fetch: password / recovery-key / TOTP sign-in, X-Hub-Client: cli session ids, the locked state (423),
// rate limiting (429 + Retry-After), pairing codes and machine pairing.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

export interface FakeHubState {
  initialized: boolean
  locked: boolean
  totp: string | undefined // the valid code when TOTP is on
  passkeys: number
  password: string
  recoveryKey: string
  sessions: Set<string>
  failures: number
  pairing: { code: string; used: boolean } | undefined
  machines: { machineId: string; machineName: string }[]
}
export interface Recorded { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: any }

export async function startFakeHub(init: Partial<FakeHubState> = {}) {
  const state: FakeHubState = {
    initialized: true, locked: false, totp: undefined, passkeys: 0, password: 'correct horse', recoveryKey: 'RK-1111-2222',
    sessions: new Set(), failures: 0, pairing: undefined, machines: [], ...init,
  }
  const calls: Recorded[] = []
  let n = 0
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x')
      let body: any
      try { body = raw ? JSON.parse(raw) : undefined } catch { body = raw }
      calls.push({ method: req.method ?? 'GET', path: url.pathname, headers: req.headers, body })
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
      const signedIn = !!bearer && state.sessions.has(bearer)
      const route = `${req.method} ${url.pathname}`
      if (route === 'GET /api/auth/state') return send(res, 200, { initialized: state.initialized, locked: state.locked, signedIn: signedIn && !state.locked, totp: !!state.totp, passkeys: state.passkeys })
      if (route === 'POST /api/auth/login') {
        if (state.failures >= 5) return send(res, 429, { error: 'rate_limited' }, { 'retry-after': '900' })
        const ok = body?.password !== undefined ? body.password === state.password : body?.recoveryKey === state.recoveryKey
        if (!ok) { state.failures++; return send(res, 401, { error: 'invalid_credentials' }) }
        if (state.totp && body.totp !== state.totp) { state.failures++; return send(res, 401, { error: body.totp ? 'invalid_totp' : 'totp_required' }) }
        state.locked = false
        const id = `sess_${++n}`
        state.sessions.add(id)
        const cli = req.headers['x-hub-client'] === 'cli'
        return send(res, 200, { ok: true, ...(cli ? { sessionId: id } : {}) }, { 'set-cookie': `hub_session=${id}; HttpOnly; SameSite=Strict; Path=/` })
      }
      if (route === 'POST /api/pair') {
        if (state.locked) return send(res, 423, { error: 'locked' })
        if (!state.pairing || state.pairing.used || body?.code !== state.pairing.code) return send(res, 404, { error: 'invalid or expired code' })
        state.pairing.used = true
        const machineId = `m_${String(body.machineName).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
        state.machines.push({ machineId, machineName: body.machineName })
        return send(res, 200, { machineId, key: `mk_secret_${machineId}` })
      }
      if (url.pathname.startsWith('/api/') && state.locked) return send(res, 423, { error: 'locked' })
      if (!signedIn) return send(res, 401, { error: 'unauthorized' })
      if (route === 'POST /api/auth/logout') { state.sessions.delete(bearer!); return send(res, 200, { ok: true }) }
      if (route === 'POST /api/auth/lock') { state.locked = true; return send(res, 200, { ok: true }) }
      if (route === 'POST /api/pairing-codes') {
        state.pairing = { code: '654321', used: false }
        return send(res, 200, { code: '654321', expiresAt: Date.parse('2026-11-26T18:05:00.000Z') })
      }
      if (route === 'GET /api/machines') return send(res, 200, [])
      return send(res, 404, { error: 'not found' })
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no port')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    state, calls,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()) }),
  }
}
