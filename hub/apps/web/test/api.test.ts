import { describe, expect, it } from 'vitest'
import { ApiError, CLOSE_UNLOCKED, HubApi, LiveSocket, wsUrlFor } from '../src/api'
import { FakeWS, WSCtor, tick } from './fake-hub'

type Call = { url: string; init: RequestInit }
function recorder(reply: (url: string, init: RequestInit) => Response = () => new Response(JSON.stringify({ ok: true }))) {
  const calls: Call[] = []
  const fetch = async (url: string, init: RequestInit = {}) => { calls.push({ url, init }); return reply(url, init) }
  return { calls, fetch }
}
const hdrs = (c: Call) => c.init.headers as Record<string, string>

describe('HubApi', () => {
  it('uses same-origin cookies only: no bearer header, no X-Hub-Client, JSON body, encoded URLs', async () => {
    const { calls, fetch } = recorder((url) => url.endsWith('/migrate') ? new Response(JSON.stringify({ error: 'nope' }), { status: 409 }) : new Response(JSON.stringify({ queued: true, reqId: 'r1' })))
    const api = new HubApi({ base: 'https://hub.example/', fetch })
    const r = await api.send('t 1', [{ type: 'text', text: 'hi' }])
    expect(r.queued).toBe(true)
    expect(calls[0]!.url).toBe('https://hub.example/api/threads/t%201/messages')
    expect(calls[0]!.init.credentials).toBe('same-origin')
    expect(hdrs(calls[0]!).authorization).toBeUndefined()
    expect(hdrs(calls[0]!)['x-hub-client']).toBeUndefined()
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ content: [{ type: 'text', text: 'hi' }] })
    await api.threads({ machine: 'm_mac', q: '' })
    expect(calls[1]!.url).toBe('https://hub.example/api/threads?machine=m_mac')
    expect(calls[1]!.init.body).toBeUndefined()
    const e = await api.migrate('t1', { toMachineId: 'm_hub', toHarness: 'server' }).catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect([e.status, e.code]).toEqual([409, 'nope'])
  })

  it('maps the contract [B] endpoints to the right methods, paths and bodies', async () => {
    const { calls, fetch } = recorder()
    const api = new HubApi({ base: '', fetch })
    await api.authState()
    await api.setup('pw-123456789012')
    await api.login({ password: 'pw', totp: '123456', deviceLabel: 'Safari on iPhone' })
    await api.login({ recoveryKey: 'RK' })
    await api.logout()
    await api.sessions()
    await api.revokeSession('s/1')
    await api.changePassword('old', 'new')
    await api.totpSetup()
    await api.totpEnable('111111')
    await api.totpDisable('222222')
    await api.passkeyRegisterOptions()
    await api.passkeyRegisterVerify({ id: 'c' }, 'Phone')
    await api.passkeyLoginOptions()
    await api.passkeyLoginVerify({ id: 'c' })
    await api.passkeys()
    await api.removePasskey('pk 1')
    await api.lock()
    await api.pairingCode()
    await api.revokeMachine('m_mac')
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      'GET /api/auth/state', 'POST /api/auth/setup', 'POST /api/auth/login', 'POST /api/auth/login', 'POST /api/auth/logout',
      'GET /api/auth/sessions', 'DELETE /api/auth/sessions/s%2F1', 'POST /api/auth/password', 'POST /api/auth/totp/setup',
      'POST /api/auth/totp/enable', 'POST /api/auth/totp/disable', 'POST /api/auth/passkey/register/options',
      'POST /api/auth/passkey/register/verify', 'POST /api/auth/passkey/login/options', 'POST /api/auth/passkey/login/verify',
      'GET /api/auth/passkeys', 'DELETE /api/auth/passkeys/pk%201', 'POST /api/auth/lock', 'POST /api/pairing-codes',
      'DELETE /api/machines/m_mac/key',
    ])
    const body = (i: number) => JSON.parse(String(calls[i]!.init.body))
    expect(body(1)).toEqual({ password: 'pw-123456789012' })
    expect(body(2)).toEqual({ password: 'pw', totp: '123456', deviceLabel: 'Safari on iPhone' })
    expect(body(3)).toEqual({ recoveryKey: 'RK' })
    expect(body(7)).toEqual({ current: 'old', next: 'new' })
    expect(body(9)).toEqual({ code: '111111' })
    expect(body(12)).toEqual({ response: { id: 'c' }, label: 'Phone' })
    expect(body(14)).toEqual({ response: { id: 'c' } })
    expect(calls.every((c) => c.init.credentials === 'same-origin')).toBe(true)
  })

  it('reports 401/423 from ordinary calls to onAuthError, but not from sign-in forms; 429 carries Retry-After', async () => {
    const seen: number[] = []
    let status = 401
    const headers: Record<string, string> = {}
    const api = new HubApi({
      fetch: async () => new Response(JSON.stringify({ error: status === 423 ? 'locked' : 'x' }), { status, headers }),
      onAuthError: (s) => seen.push(s),
      now: () => Date.parse('2026-11-26T10:00:00Z'),
    })
    await api.threads().catch(() => {})
    status = 423
    await api.machines().catch(() => {})
    await api.login({ password: 'x' }).catch(() => {})
    await api.passkeyLoginOptions().catch(() => {})
    status = 401
    await api.changePassword('a', 'b').catch(() => {})
    expect(seen).toEqual([401, 423])
    status = 429
    headers['retry-after'] = '120'
    expect((await api.login({ password: 'x' }).catch((e) => e)).retryAfter).toBe(120)
    headers['retry-after'] = 'Thu, 26 Nov 2026 10:05:00 GMT'
    expect((await api.login({ password: 'x' }).catch((e) => e)).retryAfter).toBe(300)
    expect(seen).toEqual([401, 423])
  })

  it('turns network failures into status 0', async () => {
    const api = new HubApi({ fetch: async () => { throw new TypeError('Failed to fetch') } })
    const e = await api.authState().catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(e.status).toBe(0)
  })

  it('builds the /ws URL from the page origin without any token', () => {
    expect(wsUrlFor('https://hub.example')).toBe('wss://hub.example/ws')
    expect(wsUrlFor('http://localhost:5173/')).toBe('ws://localhost:5173/ws')
  })
})

describe('LiveSocket', () => {
  it('resubscribes with the last seen seq after reconnect', async () => {
    FakeWS.reset()
    const got: number[] = []
    const s = new LiveSocket('ws://x/ws', { onEvents: (_t, evs) => got.push(...evs.map((e) => e.seq)) }, WSCtor)
    s.start(); s.subscribeIndex()
    const w1 = FakeWS.all[0]!; w1.open()
    s.subscribe('t1', 3)
    expect(w1.sent).toEqual([{ t: 'subscribe_index' }, { t: 'subscribe', threadId: 't1', afterSeq: 3 }])
    w1.recv({ t: 'events', threadId: 't1', events: [{ threadId: 't1', seq: 4, at: '', body: { kind: 'native_raw', lines: 1 } }, { threadId: 't1', seq: 5, at: '', body: { kind: 'native_raw', lines: 1 } }] })
    expect(got).toEqual([4, 5])
    w1.close()
    await tick(600)
    const w2 = FakeWS.all[1]!; w2.open()
    expect(w2.sent).toEqual([{ t: 'subscribe_index' }, { t: 'subscribe', threadId: 't1', afterSeq: 5 }])
    s.stop()
  })

  it('reconnects at once on close code 4001 (hub unlocked) and resubscribes', () => {
    FakeWS.reset()
    const closes: { code: number; opened: boolean }[] = []
    const s = new LiveSocket('ws://x/ws', { onClose: (i) => closes.push(i) }, WSCtor)
    s.start()
    FakeWS.all[0]!.open()
    s.subscribe('t1', 7)
    FakeWS.all[0]!.close(CLOSE_UNLOCKED)
    expect(FakeWS.all.length).toBe(2) // no backoff timer
    FakeWS.all[1]!.open()
    expect(FakeWS.all[1]!.sent).toEqual([{ t: 'subscribe', threadId: 't1', afterSeq: 7 }])
    expect(closes).toEqual([{ code: 4001, opened: true }])
    s.stop()
  })

  it('reports connections that never opened, emits hub_state, and ignores stale sockets after restart/stop', () => {
    FakeWS.reset()
    const closes: { code: number; opened: boolean }[] = []
    const states: boolean[] = []
    const s = new LiveSocket('ws://x/ws', { onClose: (i) => closes.push(i) }, WSCtor)
    const off = s.listen({ onHubState: (l) => states.push(l) })
    s.start()
    FakeWS.all[0]!.fail()
    expect(closes).toEqual([{ code: 1006, opened: false }])
    s.restart() // drops the pending backoff and connects now
    expect(FakeWS.all.length).toBe(2)
    FakeWS.all[1]!.open()
    FakeWS.all[1]!.recv({ t: 'hub_state', locked: true })
    FakeWS.all[1]!.recv({ t: 'hub_state', locked: false })
    expect(states).toEqual([true, false])
    off()
    FakeWS.all[1]!.recv({ t: 'hub_state', locked: true })
    expect(states).toEqual([true, false])
    s.restart()
    expect(FakeWS.all.length).toBe(3)
    expect(closes.length).toBe(1) // the replaced socket's close is not reported
    s.stop()
    expect(s.isRunning).toBe(false)
    expect(s.status).toBe('closed')
  })
})
