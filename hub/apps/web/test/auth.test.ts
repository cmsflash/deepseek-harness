import { describe, expect, it } from 'vitest'
import { ApiError, HubApi, LiveSocket } from '../src/api'
import { AuthController, LOCK_TITLE, LockNotifier, errorText, needsTotp, type NotifyEnv } from '../src/auth'
import { FakeHub, FakeWS, WSCtor, memoryKV, tick } from './fake-hub'

function setup(hub: FakeHub, o: { kv?: ReturnType<typeof memoryKV>; notify?: NotifyEnv; now?: () => number } = {}) {
  FakeWS.reset()
  const api = new HubApi({ base: 'http://hub.test', fetch: hub.fetch })
  const socket = new LiveSocket('ws://hub.test/ws', {}, WSCtor)
  const kv = o.kv ?? memoryKV()
  let cleared = 0
  const timers: { fn: () => void; ms: number }[] = []
  const ctl = new AuthController({
    api, socket, storage: kv, notifier: new LockNotifier(o.notify), deviceLabel: 'Safari on iPhone',
    clearOfflineData: () => { cleared++ }, now: o.now,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t },
    clearTimer: (t) => { const i = timers.indexOf(t as never); if (i >= 0) timers.splice(i, 1) },
  })
  return { api, socket, kv, ctl, timers, cleared: () => cleared }
}

function notifyEnv(hidden: boolean, permission: NotificationPermission = 'granted') {
  const shown: string[] = []
  const counts = { cleared: 0 }
  const env: NotifyEnv = { permission: () => permission, request: async () => permission, hidden: () => hidden, show: (t) => { shown.push(t) }, clear: () => { counts.cleared++ } }
  return { env, shown, counts, setHidden: (h: boolean) => { hidden = h } }
}

describe('AuthController screens', () => {
  it('picks the screen from GET /api/auth/state and runs the socket only for app and locked', async () => {
    for (const [init, screen, socket] of [
      [{ initialized: false }, 'setup', false],
      [{ locked: true }, 'locked', true],
      [{ signedIn: false }, 'signin', false],
      [{ signedIn: true }, 'app', true],
    ] as const) {
      const t = setup(new FakeHub(init))
      await t.ctl.refresh()
      expect(t.ctl.view.screen).toBe(screen)
      expect(t.socket.isRunning).toBe(socket)
      t.ctl.stop()
    }
  })

  it('first run: setup shows the one-time recovery key, holds it through refreshes, then opens the app', async () => {
    const hub = new FakeHub({ initialized: false })
    const t = setup(hub)
    t.ctl.start()
    await tick()
    expect(t.ctl.view.screen).toBe('setup')
    await t.ctl.setup('a long passphrase here')
    expect(hub.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/auth/setup', body: { password: 'a long passphrase here' } })
    expect(t.ctl.view.screen).toBe('recovery')
    expect(t.ctl.view.recoveryKey).toBe(hub.recoveryKey)
    await t.ctl.refresh() // e.g. the page became visible again
    expect(t.ctl.view.screen).toBe('recovery')
    t.ctl.onHubState(true)
    expect(t.ctl.view.screen).toBe('recovery')
    await t.ctl.confirmRecoverySaved()
    expect(t.ctl.view.screen).toBe('app')
    expect(t.ctl.view.recoveryKey).toBeUndefined()
    expect(t.ctl.view.epoch).toBe(1)
    expect(t.kv.get('hub.signedIn')).toBe('1')
    expect(t.socket.isRunning).toBe(true)
    t.ctl.stop()
  })

  it('removes the old bearer-token session from storage on start', async () => {
    const kv = memoryKV({ 'hub.session': '{"hubUrl":"x","token":"secret"}' })
    const t = setup(new FakeHub({ signedIn: true }), { kv })
    t.ctl.start()
    expect(kv.get('hub.session')).toBeNull()
    t.ctl.stop()
  })
})

describe('AuthController locked hub', () => {
  it('unlocks with password + TOTP (wrong attempts leave it locked), sends the device label, restarts the socket', async () => {
    const hub = new FakeHub({ locked: true, signedIn: true, totp: true })
    const t = setup(hub)
    await t.ctl.refresh()
    expect(t.ctl.view.screen).toBe('locked')
    expect(t.ctl.view.info?.totp).toBe(true)
    const ws1 = FakeWS.last()
    ws1.open()

    const wrong = await t.ctl.login({ password: 'nope' }).catch((e) => e)
    expect(wrong).toBeInstanceOf(ApiError)
    expect(wrong.status).toBe(401)
    expect(errorText(wrong, 'login')).toBe('Wrong password.')
    const noCode = await t.ctl.login({ password: hub.password }).catch((e) => e)
    expect(needsTotp(noCode)).toBe(true)
    expect(t.ctl.view.screen).toBe('locked')

    await t.ctl.login({ password: hub.password, totp: '123456' })
    expect(t.ctl.view.screen).toBe('app')
    expect(hub.lastLoginLabel).toBe('Safari on iPhone')
    expect(FakeWS.all.length).toBe(2) // reconnected with the new cookie
    expect(ws1.readyState).toBe(3)
    t.ctl.stop()
  })

  it('unlocks with the recovery key and remembers it for the new-password prompt', async () => {
    const hub = new FakeHub({ locked: true, signedIn: true })
    const t = setup(hub)
    await t.ctl.refresh()
    await t.ctl.login({ recoveryKey: hub.recoveryKey })
    expect(hub.calls.find((c) => c.path === '/api/auth/login')?.body).toEqual({ recoveryKey: hub.recoveryKey, deviceLabel: 'Safari on iPhone', totp: undefined })
    expect(t.ctl.view.screen).toBe('app')
    expect(t.ctl.view.usedRecoveryKey).toBe(hub.recoveryKey)
    t.ctl.clearUsedRecoveryKey()
    expect(t.ctl.view.usedRecoveryKey).toBeUndefined()
    t.ctl.stop()
  })

  it('hub_state locked: shows the locked screen and notifies once when hidden with permission', async () => {
    const hub = new FakeHub({ signedIn: true })
    const n = notifyEnv(true)
    const t = setup(hub, { notify: n.env })
    await t.ctl.refresh()
    expect(t.ctl.view.screen).toBe('app')
    const ws = FakeWS.last()
    ws.open()
    hub.locked = true
    ws.recv({ t: 'hub_state', locked: true })
    expect(t.ctl.view.screen).toBe('locked')
    expect(t.ctl.view.keepShell).toBe(true)
    expect(n.shown).toEqual([LOCK_TITLE])
    ws.recv({ t: 'hub_state', locked: true }) // another frame (e.g. after a reconnect)
    expect(n.shown.length).toBe(1)

    // unlocked on another device: the hub closes locked sockets with 4001; we re-check and return to the app
    hub.locked = false
    ws.close(4001)
    expect(FakeWS.all.length).toBe(2)
    await tick()
    expect(t.ctl.view.screen).toBe('app')
    expect(t.ctl.view.epoch).toBe(2)

    // the next lock episode notifies again
    FakeWS.last().open()
    FakeWS.last().recv({ t: 'hub_state', locked: true })
    expect(n.shown.length).toBe(2)
    t.ctl.stop()
  })

  it('closes lock notices still on screen once the hub is usable again (unlock here, or opened from a push)', async () => {
    const hub = new FakeHub({ signedIn: true })
    const n = notifyEnv(true)
    const t = setup(hub, { notify: n.env })
    await t.ctl.refresh() // loading -> app: the app was opened, e.g. from a pushed notice
    expect(n.counts.cleared).toBe(1)
    t.ctl.onHubState(true)
    expect(n.counts.cleared).toBe(1)
    hub.locked = false
    await t.ctl.refresh() // locked -> app
    expect(t.ctl.view.screen).toBe('app')
    expect(n.counts.cleared).toBe(2)
    t.ctl.stop()
  })

  it('does not notify while the page is visible or without permission', async () => {
    for (const [hidden, perm] of [[false, 'granted'], [true, 'default'], [true, 'denied']] as const) {
      const n = notifyEnv(hidden, perm)
      const t = setup(new FakeHub({ signedIn: true }), { notify: n.env })
      await t.ctl.refresh()
      t.ctl.onHubState(true)
      expect(t.ctl.view.screen).toBe('locked')
      expect(n.shown).toEqual([])
      t.ctl.stop()
    }
  })

  it('a 423 from an ordinary call shows the locked screen; hub_state unlocked re-checks', async () => {
    const hub = new FakeHub({ signedIn: true })
    const t = setup(hub)
    await t.ctl.refresh()
    hub.locked = true
    await t.api.threads().catch(() => {})
    expect(t.ctl.view.screen).toBe('locked')
    hub.locked = false
    t.ctl.onHubState(false)
    await tick()
    expect(t.ctl.view.screen).toBe('app')
    t.ctl.stop()
  })

  it('locked screen: a hub that drops and comes back still locked clears the offline note', async () => {
    const hub = new FakeHub({ locked: true, signedIn: true })
    const t = setup(hub)
    await t.ctl.refresh()
    hub.down = true
    await t.ctl.refresh()
    expect(t.ctl.view).toMatchObject({ screen: 'locked', offline: true })
    hub.down = false
    t.ctl.onHubState(true) // the reconnected socket's first frame
    expect(t.ctl.view).toMatchObject({ screen: 'locked', offline: false })
    t.ctl.stop()
  })

  it('Lock now locks the hub and marks the lock as ours', async () => {
    const hub = new FakeHub({ signedIn: true })
    const t = setup(hub)
    await t.ctl.refresh()
    await t.ctl.lockNow()
    expect(hub.locked).toBe(true)
    expect(t.ctl.view.screen).toBe('locked')
    expect(t.ctl.view.lockedHere).toBe(true)
    expect(t.socket.isRunning).toBe(true)
    t.ctl.stop()
  })
})

describe('AuthController sessions', () => {
  it('a 401 from an ordinary call signs out locally: sign-in screen with a notice, cached data cleared, socket stopped', async () => {
    const hub = new FakeHub({ signedIn: true })
    const t = setup(hub)
    await t.ctl.refresh()
    expect(t.kv.get('hub.signedIn')).toBe('1')
    hub.signedIn = false
    await t.api.machines().catch(() => {})
    expect(t.ctl.view.screen).toBe('signin')
    expect(t.ctl.view.notice).toMatch(/session ended/)
    expect(t.cleared()).toBeGreaterThan(0)
    expect(t.kv.get('hub.signedIn')).toBeNull()
    expect(t.socket.isRunning).toBe(false)
    await tick()
    expect(t.ctl.view.notice).toMatch(/session ended/) // kept after the follow-up state check
    t.ctl.stop()
  })

  it('a socket that cannot connect triggers a (throttled) state check', async () => {
    const hub = new FakeHub({ signedIn: true })
    let now = 1_000_000
    const t = setup(hub, { now: () => now })
    await t.ctl.refresh()
    hub.signedIn = false // revoked from another device; the hub now rejects the /ws upgrade
    FakeWS.last().fail()
    await tick()
    expect(t.ctl.view.screen).toBe('signin')
    const checks = hub.paths().filter((p) => p === 'GET /api/auth/state').length
    t.ctl.onSocketClose({ code: 1006, opened: false })
    now += 1000
    t.ctl.onSocketClose({ code: 1006, opened: false })
    await tick()
    expect(hub.paths().filter((p) => p === 'GET /api/auth/state').length).toBe(checks)
    t.ctl.stop()
  })

  it('passkey sign-in: 423 while locked goes to the locked screen; success opens the app', async () => {
    const hub = new FakeHub({ signedIn: false })
    hub.passkeys.push({ id: 'pk1', createdAt: '' })
    const t = setup(hub)
    await t.ctl.refresh()
    expect(t.ctl.view.info?.passkeys).toBe(1)
    const seen: unknown[] = []
    const authenticate = async (o: unknown) => { seen.push(o); return { id: 'cred-1' } }
    await t.ctl.passkeyLogin(authenticate)
    expect(seen).toEqual([{ challenge: 'c-login', rpId: 'hub.test', allowCredentials: [] }])
    expect(hub.calls.find((c) => c.path === '/api/auth/passkey/login/verify')?.body).toEqual({ response: { id: 'cred-1' } })
    expect(t.ctl.view.screen).toBe('app')

    await t.ctl.logout()
    hub.locked = true
    const e = await t.ctl.passkeyLogin(authenticate).catch((x) => x)
    expect(e.status).toBe(423)
    expect(t.ctl.view.screen).toBe('locked')
    expect(t.ctl.view.notice).toMatch(/password/)
    t.ctl.stop()
  })

  it('logout posts, clears cached data and shows the sign-in screen', async () => {
    const hub = new FakeHub({ signedIn: true })
    const t = setup(hub)
    await t.ctl.refresh()
    await t.ctl.logout()
    expect(hub.paths()).toContain('POST /api/auth/logout')
    expect(hub.signedIn).toBe(false)
    expect(t.cleared()).toBe(1)
    expect(t.ctl.view.screen).toBe('signin')
    expect(t.socket.isRunning).toBe(false)
    t.ctl.stop()
  })
})

describe('AuthController offline', () => {
  it('never signed in here + hub down: unreachable screen that retries with backoff', async () => {
    const hub = new FakeHub({ signedIn: true })
    hub.down = true
    const t = setup(hub)
    await t.ctl.refresh()
    expect(t.ctl.view.screen).toBe('unreachable')
    expect(t.ctl.view.error).toMatch(/Cannot reach/)
    expect(t.timers.map((x) => x.ms)).toEqual([5000])
    t.timers.shift()!.fn()
    await tick()
    expect(t.timers.map((x) => x.ms)).toEqual([10000])
    hub.down = false
    t.timers.shift()!.fn()
    await tick()
    expect(t.ctl.view.screen).toBe('app')
    expect(t.timers).toEqual([])
    t.ctl.stop()
  })

  it('signed in before + hub down: opens the app on cached data, back online bumps the epoch', async () => {
    const hub = new FakeHub({ signedIn: true })
    hub.down = true
    const t = setup(hub, { kv: memoryKV({ 'hub.signedIn': '1' }) })
    await t.ctl.refresh()
    expect(t.ctl.view).toMatchObject({ screen: 'app', offline: true, epoch: 1 })
    hub.down = false
    t.ctl.onOnline()
    await tick()
    expect(t.ctl.view).toMatchObject({ screen: 'app', offline: false, epoch: 2 })
    t.ctl.stop()
  })
})

describe('errorText', () => {
  it('turns API and WebAuthn errors into short sentences', () => {
    expect(errorText(new ApiError(0, 'x'))).toMatch(/Cannot reach the hub/)
    expect(errorText(new ApiError(429, 'x', 'rate_limited', 125))).toBe('Too many attempts. Try again in 2:05.')
    expect(errorText(new ApiError(401, 'x', 'bad_totp'), 'login')).toBe('The authenticator code is missing or wrong.')
    expect(errorText(new ApiError(401, 'x', 'bad_credentials'), 'recovery')).toBe('Wrong recovery key.')
    expect(errorText(new ApiError(423, 'x', 'locked'))).toMatch(/locked/)
    expect(errorText(Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' }))).toMatch(/cancelled/)
    expect(errorText({ name: 'WebAuthnError', code: 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED', message: 'x' })).toMatch(/already has a passkey/)
  })
})
