// Renders the real App (Preact) into a minimal fake DOM, against the fake hub and a fake WebSocket.
import { afterEach, describe, expect, it } from 'vitest'
import { h } from 'preact'
import type { Thread, ThreadEvent } from '@hub/protocol'
import { App } from '../src/app'
import type { AppDeps } from '../src/deps'
import { LOCK_TITLE } from '../src/auth'
import { all, button, buttons, check, click, field, hasField, isDisabled, mount, type, type FElement } from './dom'
import { FakeHub, FakeWS, WSCtor, fakePush, memoryKV, waitFor } from './fake-hub'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
let cleanup: (() => void)[] = []
afterEach(() => { for (const f of cleanup.splice(0)) f() })

function start(hub: FakeHub, over: Partial<AppDeps> = {}) {
  FakeWS.reset()
  const copied: string[] = []
  const shown: string[] = []
  let hidden = false
  let clock = Date.now()
  const deps: AppDeps = {
    base: 'http://hub.test', origin: 'https://hub.test', fetch: hub.fetch, WebSocket: WSCtor, storage: memoryKV(),
    webauthn: { supported: () => true, authenticate: async () => ({ id: 'cred-1' }), register: async () => ({ id: 'new-cred' }) },
    notify: { permission: () => 'granted', request: async () => 'granted', hidden: () => hidden, show: (t) => { shown.push(t) } },
    copy: async (t) => { copied.push(t) },
    userAgent: IPHONE,
    now: () => clock,
    ...over,
  }
  const m = mount(h(App, { deps }))
  cleanup.push(m.unmount)
  return {
    ...m, deps, copied, shown,
    page: () => m.root.textContent,
    setHidden: (v: boolean) => { hidden = v },
    advance: (ms: number) => { clock += ms },
  }
}
const row = (root: FElement, text: string) => {
  const li = all(root, (e) => e.localName === 'li' && e.textContent.includes(text))[0]
  if (!li) throw new Error(`no row ${text}`)
  return li
}
const loginCalls = (hub: FakeHub) => hub.calls.filter((c) => c.path === '/api/auth/login')
/** Wait until a button with this text exists and is enabled (Preact re-renders asynchronously), then click it. */
async function press(root: FElement, text: string | RegExp, within?: () => FElement) {
  await waitFor(() => { try { return !isDisabled(button(within ? within() : root, text)) } catch { return false } }, `button ${text}`)
  click(button(within ? within() : root, text))
}
const thread = (id: string, title: string): Thread => ({ id, title, harness: 'server', machineId: 'm_hub', state: 'idle', origin: 'hub', lastSeq: 1, createdAt: '2026-11-26T09:00:00Z', updatedAt: '2026-11-26T10:00:00Z' })
const msg = (seq: number, text: string): ThreadEvent => ({ threadId: 't1', seq, at: '2026-11-26T10:00:00Z', body: { kind: 'message', role: 'assistant', content: [{ type: 'text', text }] } })

describe('first run', () => {
  it('create password (strength, confirmation), one-time recovery key with copy + "I saved it", then the app', async () => {
    const hub = new FakeHub({ initialized: false })
    const t = start(hub)
    await waitFor(() => t.page().includes('Set up Agent Hub'), 'setup screen')
    expect(isDisabled(button(t.root, 'Create password'))).toBe(true)
    type(field(t.root, 'password'), 'password1234')
    await waitFor(() => t.page().includes('Easy to guess'), 'weak hint')
    type(field(t.root, 'password'), 'correct horse battery staple')
    type(field(t.root, 'confirm'), 'correct horse battery stapl')
    await waitFor(() => t.page().includes('do not match'), 'mismatch')
    expect(t.page()).toContain('Strong')
    expect(isDisabled(button(t.root, 'Create password'))).toBe(true)
    type(field(t.root, 'confirm'), 'correct horse battery staple')
    await waitFor(() => !isDisabled(button(t.root, 'Create password')), 'submit enabled')
    click(button(t.root, 'Create password'))

    await waitFor(() => t.page().includes('Save your recovery key'), 'recovery screen')
    expect(t.page()).toContain('It is shown only once')
    expect(t.page()).toContain(hub.recoveryKey)
    expect(hub.calls.find((c) => c.path === '/api/auth/setup')?.body).toEqual({ password: 'correct horse battery staple' })
    click(button(t.root, 'Copy'))
    await waitFor(() => t.page().includes('Copied'), 'copied')
    expect(t.copied).toEqual([hub.recoveryKey])
    expect(isDisabled(button(t.root, 'Continue'))).toBe(true)
    check(field(t.root, 'saved'))
    await waitFor(() => !isDisabled(button(t.root, 'Continue')), 'continue enabled')
    click(button(t.root, 'Continue'))
    await waitFor(() => t.page().includes('No threads'), 'app')
    expect(t.page()).not.toContain(hub.recoveryKey)
    expect(FakeWS.all.length).toBe(1) // live socket started for the app
  })
})

describe('locked hub', () => {
  it('password + TOTP form; wrong attempts, then 429 with the Retry-After countdown; recovery key path', async () => {
    const hub = new FakeHub({ locked: true, signedIn: true, totp: true })
    hub.failLimit = 2
    const t = start(hub)
    await waitFor(() => t.page().includes('Hub restarted and is locked'), 'locked screen')
    expect(hasField(t.root, 'password')).toBe(true)
    expect(hasField(t.root, 'totp')).toBe(true)
    expect(buttons(t.root, 'Use recovery key').length).toBe(1)
    expect(buttons(t.root, /passkey/i).length).toBe(0) // a passkey cannot unlock the vault

    type(field(t.root, 'password'), 'wrong')
    await press(t.root, 'Unlock')
    await waitFor(() => t.page().includes('Wrong password.'), 'wrong password')
    type(field(t.root, 'password'), hub.password)
    await press(t.root, 'Unlock')
    await waitFor(() => t.page().includes('authenticator code is missing or wrong'), 'totp error')
    await press(t.root, 'Unlock')
    await waitFor(() => t.page().includes('Too many attempts. Try again in 15:00.'), 'rate limit')
    expect(isDisabled(button(t.root, 'Unlock'))).toBe(true)
    expect(loginCalls(hub).length).toBe(3)

    // after the wait (clock moves; any re-render lifts the block), unlock with the recovery key + code
    hub.failures = 0
    t.advance(900_000)
    click(button(t.root, 'Use recovery key'))
    await waitFor(() => hasField(t.root, 'recoveryKey'), 'recovery key field')
    type(field(t.root, 'recoveryKey'), ` ${hub.recoveryKey} `)
    type(field(t.root, 'totp'), '123 456')
    await press(t.root, 'Unlock')
    await waitFor(() => t.page().includes('Set a new password'), 'new password prompt')
    expect(loginCalls(hub).at(-1)?.body).toEqual({ recoveryKey: hub.recoveryKey, totp: '123456', deviceLabel: 'Safari on iPhone' })

    type(field(t.root, 'next'), 'a brand new long passphrase')
    type(field(t.root, 'confirmNext'), 'a brand new long passphrase')
    await press(t.root, 'Change password')
    await waitFor(() => t.page().includes('Password changed.'), 'changed')
    expect(hub.calls.find((c) => c.path === '/api/auth/password')?.body).toEqual({ current: hub.recoveryKey, next: 'a brand new long passphrase' })
    expect(hub.password).toBe('a brand new long passphrase')
  })

  it('hub_state locked over /ws: locked screen, system notification when hidden; 4001 after unlock elsewhere returns to the app', async () => {
    const hub = new FakeHub({ signedIn: true })
    hub.threads = [thread('t1', 'Fix the build')]
    const t = start(hub)
    await waitFor(() => t.page().includes('Fix the build'), 'thread list')
    const ws = FakeWS.last()
    ws.open()
    expect(ws.sent).toContainEqual({ t: 'subscribe_index' })
    t.setHidden(true)
    hub.locked = true
    ws.recv({ t: 'hub_state', locked: true })
    await waitFor(() => t.page().includes('Hub restarted and is locked'), 'locked screen')
    expect(t.shown).toEqual([LOCK_TITLE])
    const shell = all(t.root, (e) => (e.getAttribute('class') ?? '').startsWith('shell'))[0]!
    expect(shell.hasAttribute('hidden')).toBe(true) // kept mounted behind the lock, not visible

    hub.locked = false // the owner unlocked on another device
    ws.close(4001)
    expect(FakeWS.all.length).toBe(2) // reconnected at once
    await waitFor(() => !t.page().includes('is locked'), 'back in the app')
    expect(shell.hasAttribute('hidden')).toBe(false)
    expect(t.page()).toContain('Fix the build')
  })
})

describe('sign-in', () => {
  it('offers a passkey when one is registered and signs in with it', async () => {
    const hub = new FakeHub({ signedIn: false })
    hub.passkeys.push({ id: 'pk1', createdAt: '2026-11-01T00:00:00Z' })
    const t = start(hub)
    await waitFor(() => t.page().includes('Sign in with a passkey'), 'passkey button')
    expect(hasField(t.root, 'password')).toBe(true)
    click(button(t.root, 'Sign in with a passkey'))
    await waitFor(() => t.page().includes('No threads'), 'app')
    expect(hub.paths()).toEqual(expect.arrayContaining(['POST /api/auth/passkey/login/options', 'POST /api/auth/passkey/login/verify']))
  })

  it('no passkey button without registered passkeys or without WebAuthn; password sign-in works', async () => {
    const hub = new FakeHub({ signedIn: false })
    const t = start(hub)
    await waitFor(() => t.page().includes('Sign in'), 'sign-in screen')
    expect(buttons(t.root, /passkey/i).length).toBe(0)
    type(field(t.root, 'password'), hub.password)
    await press(t.root, 'Sign in')
    await waitFor(() => t.page().includes('No threads'), 'app')
    expect(loginCalls(hub)[0]?.body).toEqual({ password: hub.password, deviceLabel: 'Safari on iPhone' })

    const hub2 = new FakeHub({ signedIn: false })
    hub2.passkeys.push({ id: 'pk1', createdAt: '' })
    const t2 = start(hub2, { webauthn: { supported: () => false, authenticate: async () => ({}), register: async () => ({}) } })
    await waitFor(() => t2.page().includes('Sign in'), 'sign-in screen 2')
    expect(buttons(t2.root, /passkey/i).length).toBe(0)
  })

  it('a session that ends (401 on an ordinary call) returns to sign-in with a notice', async () => {
    const hub = new FakeHub({ signedIn: true })
    const t = start(hub)
    await waitFor(() => t.page().includes('No threads'), 'app')
    hub.signedIn = false
    click(button(t.root, 'Machines & Tools')) // its tool list request now gets 401
    await waitFor(() => t.page().includes('Your session ended. Sign in again.'), 'notice')
    expect(hasField(t.root, 'password')).toBe(true)
  })
})

describe('settings', () => {
  it('pairing code with countdown, sessions revoke, TOTP setup with QR, passkey add, machine revoke, lock now', async () => {
    const hub = new FakeHub({ signedIn: true })
    const t = start(hub)
    await waitFor(() => t.page().includes('No threads'), 'app')
    click(buttons(t.root, 'Settings')[0]!)
    await waitFor(() => t.page().includes('Chrome on macOS') && t.page().includes('mac'), 'settings loaded')

    click(button(t.root, 'Pair a machine'))
    await waitFor(() => t.page().includes('482913'), 'pairing code')
    expect(t.page()).toMatch(/Expires in [45]:\d\d/)
    expect(t.page()).toContain('hubd pair --hub https://hub.test')
    t.advance(6 * 60_000) // the countdown's 1 s ticker notices the expiry on its next tick
    await waitFor(() => t.page().includes('The code expired.'), 'expired')
    expect(buttons(t.root, 'New code').length).toBe(1)
    click(button(t.root, 'Set up')) // start TOTP setup (checked below)

    // signed-in devices: this device first, revoke the other one with two taps
    expect(row(t.root, 'this device').textContent).toContain('Safari on iPhone')
    await press(t.root, 'Revoke', () => row(t.root, 'Chrome on macOS'))
    await press(t.root, 'Tap again to revoke', () => row(t.root, 'Chrome on macOS'))
    await waitFor(() => !t.page().includes('Chrome on macOS'), 'session revoked')
    expect(hub.paths()).toContain('DELETE /api/auth/sessions/s_mac')

    // TOTP: QR + otpauth URI + secret, wrong code, right code
    await waitFor(() => t.page().includes('otpauth://totp/'), 'totp setup')
    expect(all(t.root, (e) => e.localName === 'svg' && e.getAttribute('class') === 'qr').length).toBe(1)
    expect(all(t.root, (e) => e.localName === 'path' && (e.getAttribute('d') ?? '').startsWith('M4 4h7v1h-7z')).length).toBe(1)
    expect(t.page()).toContain('JBSW Y3DP EHPK 3PXP')
    type(field(t.root, 'totpCode'), '000000')
    await press(t.root, 'Turn on')
    await waitFor(() => t.page().includes('did not match'), 'bad code')
    type(field(t.root, 'totpCode'), '123456')
    await press(t.root, 'Turn on')
    await waitFor(() => t.page().includes('Password sign-in also asks for a 6-digit code'), 'totp on')
    expect(hub.totp).toBe(true)

    // passkey: name defaults to the device label
    click(button(t.root, 'Add a passkey'))
    await waitFor(() => t.page().includes('Passkey added'), 'passkey added')
    expect(hub.passkeys.map((p) => p.label)).toEqual(['Safari on iPhone'])
    expect(hub.calls.find((c) => c.path === '/api/auth/passkey/register/verify')?.body).toEqual({ response: { id: 'new-cred' }, label: 'Safari on iPhone' })

    // machine revoke
    await press(t.root, 'Revoke', () => row(t.root, 'm_mac'))
    await press(t.root, 'Tap again to revoke', () => row(t.root, 'm_mac'))
    await waitFor(() => hub.revokedMachines.length === 1, 'machine revoked')
    expect(hub.revokedMachines).toEqual(['m_mac'])

    // notifications already granted in this fake browser
    expect(t.page()).toContain('this device shows a notification')

    await press(t.root, 'Lock now')
    await press(t.root, 'Tap again to lock')
    await waitFor(() => t.page().includes('Hub is locked'), 'locked by us')
    expect(hub.locked).toBe(true)
    expect(t.shown).toEqual([]) // page visible: no system notification
  })

  it('turns TOTP off, removes a passkey and changes the password (wrong current password first)', async () => {
    const hub = new FakeHub({ signedIn: true, totp: true })
    hub.passkeys.push({ id: 'pk1', label: 'Work laptop', createdAt: '2026-11-01T10:00:00Z' })
    const t = start(hub)
    await waitFor(() => t.page().includes('No threads'), 'app')
    click(buttons(t.root, 'Settings')[0]!)
    await waitFor(() => t.page().includes('Work laptop') && t.page().includes('Password sign-in also asks'), 'settings')

    type(field(t.root, 'totpCode'), '123456')
    await press(t.root, 'Turn off')
    await waitFor(() => t.page().includes('Two-factor codes are off.'), 'totp off')
    expect(hub.totp).toBe(false)

    await press(t.root, 'Remove', () => row(t.root, 'Work laptop'))
    await press(t.root, 'Tap again to remove', () => row(t.root, 'Work laptop'))
    await waitFor(() => !t.page().includes('Work laptop'), 'passkey removed')
    expect(hub.paths()).toContain('DELETE /api/auth/passkeys/pk1')

    type(field(t.root, 'current'), 'not it')
    type(field(t.root, 'next'), 'another long passphrase')
    type(field(t.root, 'confirmNext'), 'another long passphrase')
    await press(t.root, 'Change password')
    await waitFor(() => t.page().includes('The current password is wrong.'), 'wrong current')
    expect(hasField(t.root, 'next')).toBe(true) // still signed in: a 401 here is not a session end
    type(field(t.root, 'current'), hub.password)
    await press(t.root, 'Change password')
    await waitFor(() => t.page().includes('Password changed.'), 'changed')
    expect(hub.password).toBe('another long passphrase')
  })

  it('asks for notification permission only from the settings button', async () => {
    let perm: NotificationPermission = 'default'
    let asked = 0
    const hub = new FakeHub({ signedIn: true })
    const t = start(hub, { notify: { permission: () => perm, request: async () => { asked++; perm = 'granted'; return perm }, hidden: () => false, show: () => {} } })
    await waitFor(() => t.page().includes('No threads'), 'app')
    expect(asked).toBe(0)
    click(buttons(t.root, 'Settings')[0]!)
    await waitFor(() => t.page().includes('Turn on notifications'), 'notify button')
    expect(asked).toBe(0)
    click(button(t.root, 'Turn on notifications'))
    await waitFor(() => t.page().includes('Send a test'), 'granted')
    expect(asked).toBe(1)
  })

  it('sign out from settings', async () => {
    const hub = new FakeHub({ signedIn: true })
    let cleared = 0
    const t = start(hub, { clearOfflineData: async () => { cleared++ } })
    await waitFor(() => t.page().includes('No threads'), 'app')
    click(buttons(t.root, 'Settings')[0]!)
    await waitFor(() => t.page().includes('This hub'), 'settings')
    await press(t.root, 'Sign out', () => row(t.root, 'this device'))
    await press(t.root, 'Tap again to sign out', () => row(t.root, 'this device'))
    await waitFor(() => hasField(t.root, 'password'), 'sign-in screen')
    expect(hub.paths()).toContain('POST /api/auth/logout')
    expect(cleared).toBe(1)
  })
})

describe('thread UI', () => {
  it('still lists threads, loads history over REST and appends live events from /ws', async () => {
    const hub = new FakeHub({ signedIn: true })
    hub.threads = [thread('t1', 'Fix the build')]
    hub.events.t1 = [msg(1, 'first answer')]
    const t = start(hub)
    await waitFor(() => t.page().includes('Fix the build'), 'thread list')
    const ws = FakeWS.last()
    ws.open()
    click(row(t.root, 'Fix the build'))
    await waitFor(() => t.page().includes('first answer'), 'history')
    await waitFor(() => ws.sent.some((m) => m.t === 'subscribe' && m.threadId === 't1'), 'subscribed')
    ws.recv({ t: 'events', threadId: 't1', events: [msg(2, 'live answer')] })
    await waitFor(() => t.page().includes('live answer'), 'live event')
    expect(hub.paths()).toContain('GET /api/threads/t1/events?after=0&limit=1000')
  })

  it('threads archived in Codex sit under Archived, loaded when opened, by last activity, with a note before sending (D12 B)', async () => {
    const hub = new FakeHub({ signedIn: true })
    const codex = (id: string, title: string, activityAt: string, archived?: boolean): Thread =>
      ({ ...thread(id, title), harness: 'codex', machineId: 'm_mac', origin: 'mirrored', updatedAt: '2026-11-26T12:00:00Z', activityAt, ...(archived ? { archived } : {}) })
    hub.threads = [
      codex('a1', 'Active session', '2026-11-25T10:00:00Z'),
      codex('z1', 'July session', '2026-07-01T10:00:00Z', true),
      codex('z2', 'November session', '2026-11-20T10:00:00Z', true),
      { ...thread('m1', 'Migrated away'), state: 'archived' },
    ]
    for (let i = 0; i < 205; i++) hub.threads.push(codex(`p${i}`, `Paged ${i}`, `2026-05-01T00:00:${String(i % 60).padStart(2, '0')}Z`, true))
    const t = start(hub)
    await waitFor(() => t.page().includes('Active session'), 'thread list')
    expect(hub.paths()).toContain('GET /api/threads?archived=0')
    expect(t.page()).not.toContain('July session')
    expect(t.page()).not.toContain('Migrated away') // a thread that migrated away is archived too
    expect(hub.paths().some((p) => p.includes('archived=1'))).toBe(false) // not loaded until opened
    click(button(t.root, /Archived/))
    await waitFor(() => t.page().includes('July session'), 'archived list')
    expect(hub.paths()).toContain('GET /api/threads?archived=1&limit=10000')
    expect(button(t.root, /Archived/).textContent).toContain('(208)')
    const titles = all(t.root, (e) => e.localName === 'li' && e.textContent.includes('session')).map((e) => e.textContent)
    expect(titles.findIndex((x) => x.includes('November session'))).toBeLessThan(titles.findIndex((x) => x.includes('July session')))
    expect(row(t.root, 'July session').textContent).toContain('2026-07-01')
    // 200 drawn, then the rest
    expect(t.page()).not.toContain('Paged 0')
    click(button(t.root, /Show more \(8 more\)/))
    await waitFor(() => t.page().includes('Paged 0'), 'more archived')
    // open one: badge and the note about unarchiving
    click(row(t.root, 'July session'))
    await waitFor(() => t.page().includes('archived in Codex'), 'badge')
    expect(t.page()).toContain('Archived in Codex: sending a message unarchives it there first.')
    // the live index can unarchive it: back in the main list
    const ws = FakeWS.last()
    ws.open()
    ws.recv({ t: 'thread', thread: codex('z1', 'July session', '2026-11-26T11:00:00Z') })
    await waitFor(() => !t.page().includes('Archived in Codex: sending'), 'note gone')
    const main = all(t.root, (e) => e.localName === 'ul' && e.getAttribute?.('class') === 'tree')[0]!
    expect(main.textContent).toContain('July session')
  })
})

describe('lock notices by push (D6 A)', () => {
  const openSettings = async (t: ReturnType<typeof start>) => {
    await waitFor(() => t.page().includes('No threads'), 'app')
    click(buttons(t.root, 'Settings')[0]!)
    await waitFor(() => t.page().includes('Lock notifications'), 'settings')
  }

  it('turn on, send a test, turn off', async () => {
    const hub = new FakeHub({ signedIn: true })
    const p = fakePush()
    const t = start(hub, { push: p.env })
    await openSettings(t)
    await press(t.root, 'Turn on lock notices')
    await waitFor(() => t.page().includes('Send a test'), 'on')
    expect(p.st.keys).toEqual([hub.push.publicKey])
    expect(hub.calls.find((c) => c.path === '/api/push/subscriptions')?.body).toEqual({ subscription: p.st.sub })
    await press(t.root, 'Send a test')
    await waitFor(() => t.page().includes('Sent. It should appear'), 'sent')
    expect(hub.push.tests).toBe(1)
    await press(t.root, 'Turn off')
    await waitFor(() => t.page().includes('Turn on lock notices'), 'off')
    expect(hub.paths()).toContain('DELETE /api/push/subscriptions/current')
    expect(p.st.unsubscribed).toBe(1)
    expect(hub.push.subs).toEqual([])
  })

  it('blocked notifications: says how to allow them', async () => {
    const t = start(new FakeHub({ signedIn: true }), { push: fakePush({ refuse: true }).env })
    await openSettings(t)
    await press(t.root, 'Turn on lock notices')
    await waitFor(() => t.page().includes('Notifications are blocked for this site'), 'blocked')
  })

  it('iPhone Safari outside the Home Screen: explains how to get them', async () => {
    const t = start(new FakeHub({ signedIn: true }), {
      push: fakePush({ support: 'needs-home-screen' }).env,
      notify: { permission: () => 'unsupported', request: async () => 'unsupported', hidden: () => false, show: () => {} },
    })
    await openSettings(t)
    await waitFor(() => t.page().includes('add Agent Hub to the Home Screen'), 'hint')
    expect(t.page()).not.toContain('Turn on lock notices')
  })

  it('a hub without push: falls back to the open-page notification', async () => {
    const hub = new FakeHub({ signedIn: true })
    hub.push.enabled = false
    const t = start(hub, { push: fakePush().env })
    await openSettings(t)
    await waitFor(() => t.page().includes('This hub does not send push notices'), 'fallback')
  })

  it('start re-registers this device; signing out removes the browser subscription; sessions show who has notices', async () => {
    const hub = new FakeHub({ signedIn: true })
    hub.sessions[1]!.lockNotices = true
    const p = fakePush({ perm: 'granted', sub: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'BP', auth: 'AU' } }, serverKey: hub.push.publicKey })
    const t = start(hub, { push: p.env })
    await waitFor(() => hub.paths().includes('POST /api/push/subscriptions'), 'synced on start')
    click(buttons(t.root, 'Settings')[0]!)
    await waitFor(() => t.page().includes('This hub'), 'settings')
    await waitFor(() => row(t.root, 'Chrome on macOS').textContent.includes('lock notices'), 'badge')
    expect(row(t.root, 'this device').textContent).not.toContain('lock notices')
    await press(t.root, 'Sign out', () => row(t.root, 'this device'))
    await press(t.root, 'Tap again to sign out', () => row(t.root, 'this device'))
    await waitFor(() => p.st.unsubscribed === 1, 'browser unsubscribed')
  })
})
