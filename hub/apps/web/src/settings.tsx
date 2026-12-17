// Settings: pairing, machines, signed-in devices, passkeys, TOTP, password, lock notifications, lock, sign out.
import { useEffect, useState } from 'preact/hooks'
import type { MachineInfo } from '@hub/protocol'
import { ApiError, type DeviceSession, type HubApi, type Passkey, type PushInfo } from './api'
import { errorText, type AuthController, type AuthView, type NotifyEnv } from './auth'
import type { AppDeps, PushEnv, WebAuthnDeps } from './deps'
import { formatAgo, formatCountdown, formatDate, groupSecret, toMs } from './format'
import { acceptablePassword } from './password'
import { ConfirmButton, PasswordInput, QrCode, RateLimitNote, StrengthMeter, useRateLimit, useTicker } from './ui'

export function SettingsPanel({ ctl, view, api, deps, label }: { ctl: AuthController; view: AuthView; api: HubApi; deps: AppDeps; label: string }) {
  const resetting = !!view.usedRecoveryKey
  // the reset form disappears once it succeeds, so its confirmation lives here
  const [done, setDone] = useState('')
  return (
    <section class="settings pad scroll">
      {resetting && <p class="notice">You signed in with your recovery key. Choose a new password now.</p>}
      {done && <p class="ok" role="status">{done}</p>}
      {resetting && <PasswordSection api={api} ctl={ctl} now={deps.now} recoveryKey={view.usedRecoveryKey} onDone={setDone} />}
      <PairSection api={api} origin={deps.origin} now={deps.now} copy={deps.copy} />
      <MachinesSection api={api} now={deps.now} />
      <SessionsSection api={api} ctl={ctl} now={deps.now} />
      <PasskeysSection api={api} ctl={ctl} webauthn={deps.webauthn} defaultLabel={label} />
      <TotpSection api={api} ctl={ctl} enabled={!!view.info?.totp} now={deps.now} />
      {!resetting && <PasswordSection api={api} ctl={ctl} now={deps.now} />}
      <NotifySection api={api} push={deps.push} notify={deps.notify} />
      <HubSection ctl={ctl} />
    </section>
  )
}

function HubSection({ ctl }: { ctl: AuthController }) {
  const [err, setErr] = useState('')
  const lock = async () => { setErr(''); try { await ctl.lockNow() } catch (x) { setErr(errorText(x)) } }
  return (
    <section class="card">
      <h3>This hub</h3>
      <p class="meta">Locking drops the data key from the hub's memory: threads stay encrypted and machines are cut off
        until someone signs in with the password.</p>
      <div class="row">
        <ConfirmButton label="Lock now" confirm="Tap again to lock" danger onConfirm={() => void lock()} />
        <button type="button" class="ghost" onClick={() => void ctl.logout()}>Sign out</button>
      </div>
      <Status err={err} />
    </section>
  )
}

function Status({ err, msg }: { err?: string; msg?: string }) {
  return <>{err && <p class="err" role="alert">{err}</p>}{msg && <p class="ok" role="status">{msg}</p>}</>
}

/** Pairing codes expire after 5 minutes; fall back to that if the hub's expiry looks off (clock skew). */
function expiry(v: string | number, now: number): number {
  const t = toMs(v)
  return t === undefined || t <= now || t - now > 15 * 60_000 ? now + 5 * 60_000 : t
}

function PairSection({ api, origin, now, copy }: { api: HubApi; origin: string; now: () => number; copy?: (t: string) => Promise<void> }) {
  const [code, setCode] = useState<{ code: string; exp: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const left = code ? code.exp - now() : 0
  useTicker(left > 0)
  const cmd = `hubd pair --hub ${origin}`
  const make = async () => {
    setBusy(true); setErr('')
    try { const r = await api.pairingCode(); setCode({ code: String(r.code), exp: expiry(r.expiresAt, now()) }) }
    catch (x) { setErr(errorText(x)) } finally { setBusy(false) }
  }
  return (
    <section class="card">
      <h3>Pair a machine</h3>
      <p class="meta">On the machine, run <code>{cmd}</code>{copy && <button type="button" class="ghost small" onClick={() => void copy(cmd).catch(() => {})}>Copy</button>} and type the code when asked.</p>
      {code && left > 0 && (
        <>
          <div class="pair-code" aria-label="Pairing code">{code.code}</div>
          <p class="meta" role="timer">Expires in {formatCountdown(left)}. Works once.</p>
        </>
      )}
      {code && left <= 0 && <p class="meta">The code expired.</p>}
      <div class="row"><button type="button" disabled={busy} onClick={make}>{code ? 'New code' : 'Pair a machine'}</button></div>
      <Status err={err} />
    </section>
  )
}

function MachinesSection({ api, now }: { api: HubApi; now: () => number }) {
  const [list, setList] = useState<MachineInfo[] | null>(null)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const load = () => api.machines().then(setList, (x) => setErr(errorText(x)))
  useEffect(() => { void load() }, [api])
  const revoke = async (m: MachineInfo) => {
    setErr(''); setMsg('')
    try { await api.revokeMachine(m.id); setMsg(`Revoked ${m.name || m.id}. It must be paired again to reconnect.`); await load() }
    catch (x) { setErr(errorText(x)) }
  }
  return (
    <section class="card">
      <h3>Machines</h3>
      {list === null && !err && <p class="meta">Loading…</p>}
      {list?.length === 0 && <p class="meta">No machines yet.</p>}
      <ul class="list">
        {(list ?? []).map((m) => (
          <li key={m.id}>
            <div class="grow">
              <strong>{m.name || m.id}</strong> <span class={`badge ${m.online ? 'idle' : 'offline'}`}>{m.online ? 'online' : 'offline'}</span>
              <div class="meta">{m.id}{m.lastSeen ? ` · last seen ${formatAgo(m.lastSeen, now())}` : ''}</div>
            </div>
            <ConfirmButton label="Revoke" confirm="Tap again to revoke" danger onConfirm={() => void revoke(m)} />
          </li>
        ))}
      </ul>
      <Status err={err} msg={msg} />
    </section>
  )
}

function SessionsSection({ api, ctl, now }: { api: HubApi; ctl: AuthController; now: () => number }) {
  const [list, setList] = useState<DeviceSession[] | null>(null)
  const [err, setErr] = useState('')
  const load = () => api.sessions().then((l) => setList(sortSessions(l ?? [])), (x) => setErr(errorText(x)))
  useEffect(() => { void load() }, [api])
  const revoke = async (s: DeviceSession) => {
    setErr('')
    if (s.current) return void ctl.logout()
    try { await api.revokeSession(s.id); await load() } catch (x) { setErr(errorText(x)) }
  }
  const t = now()
  return (
    <section class="card">
      <h3>Signed-in devices</h3>
      <p class="meta">Each device stays signed in for 30 days.</p>
      {list === null && !err && <p class="meta">Loading…</p>}
      <ul class="list">
        {(list ?? []).map((s) => (
          <li key={s.id}>
            <div class="grow">
              <strong>{s.label || 'Unnamed device'}</strong> {s.current && <span class="badge open">this device</span>}
              {s.lockNotices && <span class="badge idle">lock notices</span>}
              <div class="meta">
                {[s.createdAt && `signed in ${formatDate(s.createdAt)}`, s.lastSeen && `active ${formatAgo(s.lastSeen, t)}`, s.expiresAt && `expires ${formatAgo(s.expiresAt, t)}`].filter(Boolean).join(' · ')}
              </div>
            </div>
            <ConfirmButton label={s.current ? 'Sign out' : 'Revoke'} confirm={s.current ? 'Tap again to sign out' : 'Tap again to revoke'} danger onConfirm={() => void revoke(s)} />
          </li>
        ))}
      </ul>
      <Status err={err} />
    </section>
  )
}

function sortSessions(l: DeviceSession[]): DeviceSession[] {
  return [...l].sort((a, b) => Number(!!b.current) - Number(!!a.current) || (toMs(b.lastSeen) ?? 0) - (toMs(a.lastSeen) ?? 0))
}

function PasskeysSection({ api, ctl, webauthn, defaultLabel }: { api: HubApi; ctl: AuthController; webauthn: WebAuthnDeps; defaultLabel: string }) {
  const [list, setList] = useState<Passkey[] | null>(null)
  const [name, setName] = useState(defaultLabel)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const supported = webauthn.supported()
  const load = () => api.passkeys().then((l) => setList(l ?? []), (x) => setErr(errorText(x)))
  useEffect(() => { void load() }, [api])
  const add = async () => {
    setBusy(true); setErr(''); setMsg('')
    try {
      const options = await api.passkeyRegisterOptions()
      const response = await webauthn.register(options)
      await api.passkeyRegisterVerify(response, name.trim() || defaultLabel)
      setMsg('Passkey added. You can sign in with it on this device.')
      await load()
      void ctl.refresh()
    } catch (x) { setErr(errorText(x, 'passkey')) } finally { setBusy(false) }
  }
  const remove = async (p: Passkey) => {
    setErr(''); setMsg('')
    try { await api.removePasskey(p.id); await load(); void ctl.refresh() } catch (x) { setErr(errorText(x)) }
  }
  return (
    <section class="card">
      <h3>Passkeys</h3>
      <p class="meta">Sign in with Face ID, Touch ID, Windows Hello or a security key. After a restart the password is still
        needed once to unlock the hub.</p>
      <ul class="list">
        {(list ?? []).map((p) => (
          <li key={p.id}>
            <div class="grow">
              <strong>{p.label || p.name || 'Passkey'}</strong>
              <div class="meta">{[p.createdAt && `added ${formatDate(p.createdAt)}`, p.lastUsed && `used ${formatDate(p.lastUsed)}`].filter(Boolean).join(' · ')}</div>
            </div>
            <ConfirmButton label="Remove" confirm="Tap again to remove" danger onConfirm={() => void remove(p)} />
          </li>
        ))}
      </ul>
      {list?.length === 0 && <p class="meta">No passkeys yet.</p>}
      {supported ? (
        <div class="row">
          <input name="passkeyName" aria-label="Passkey name" value={name} onInput={(e) => setName(e.currentTarget.value)} />
          <button type="button" disabled={busy} onClick={add}>{busy ? 'Waiting…' : 'Add a passkey'}</button>
        </div>
      ) : <p class="meta">This browser does not support passkeys.</p>}
      <Status err={err} msg={msg} />
    </section>
  )
}

function TotpSection({ api, ctl, enabled, now }: { api: HubApi; ctl: AuthController; enabled: boolean; now: () => number }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const rl = useRateLimit(now)
  const fail = (x: unknown) => {
    if (rl.hit(x)) return
    setErr(errorText(x, 'totp'))
    if (x instanceof ApiError && x.status === 401) void ctl.refresh() // also notices an ended session
  }
  const start = async () => {
    setBusy(true); setErr(''); setMsg('')
    try { setSetup(await api.totpSetup()); setCode('') } catch (x) { fail(x) } finally { setBusy(false) }
  }
  const enable = async (e: Event) => {
    e.preventDefault()
    setBusy(true); setErr('')
    try { await api.totpEnable(code); setSetup(null); setCode(''); setMsg('Two-factor codes are on.'); await ctl.refresh() }
    catch (x) { fail(x) } finally { setBusy(false) }
  }
  const disable = async (e: Event) => {
    e.preventDefault()
    setBusy(true); setErr('')
    try { await api.totpDisable(code); setCode(''); setMsg('Two-factor codes are off.'); await ctl.refresh() }
    catch (x) { fail(x) } finally { setBusy(false) }
  }
  const codeInput = (
    <input name="totpCode" aria-label="6-digit code" inputMode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxLength={8}
      placeholder="123456" value={code} onInput={(e) => setCode(e.currentTarget.value.replace(/\D/g, '').slice(0, 8))} />
  )
  return (
    <section class="card">
      <h3>Two-factor codes</h3>
      {enabled ? (
        <>
          <p class="meta">On. Password sign-in also asks for a 6-digit code from your authenticator app.</p>
          <form class="row" onSubmit={disable}>
            {codeInput}
            <button type="submit" class="ghost" disabled={busy || rl.limited || code.length < 6}>Turn off</button>
          </form>
        </>
      ) : setup ? (
        <>
          <p class="meta">Scan this with an authenticator app, then enter the 6-digit code it shows.</p>
          <QrCode text={setup.uri} label="QR code for your authenticator app" />
          <p class="meta">Cannot scan? Enter this key: <code class="secret">{groupSecret(setup.secret)}</code></p>
          <p class="meta uri">Setup link: <code>{setup.uri}</code></p>
          <p class="meta"><a href={setup.uri}>Open in an authenticator app on this device</a></p>
          <form class="row" onSubmit={enable}>
            {codeInput}
            <button type="submit" disabled={busy || rl.limited || code.length < 6}>Turn on</button>
            <button type="button" class="ghost" onClick={() => { setSetup(null); setCode('') }}>Cancel</button>
          </form>
        </>
      ) : (
        <>
          <p class="meta">Off. Add a 6-digit code from an authenticator app to password sign-in.</p>
          <div class="row"><button type="button" disabled={busy} onClick={start}>Set up</button></div>
        </>
      )}
      {rl.limited && <RateLimitNote left={rl.left} />}
      <Status err={rl.limited ? '' : err} msg={msg} />
    </section>
  )
}

function PasswordSection({ api, ctl, now, recoveryKey, onDone }: { api: HubApi; ctl: AuthController; now: () => number; recoveryKey?: string; onDone?: (msg: string) => void }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const rl = useRateLimit(now)
  const ok = acceptablePassword(next) && next === confirm && (!!recoveryKey || !!current)
  const submit = async (e: Event) => {
    e.preventDefault()
    if (!ok || busy || rl.limited) return
    setBusy(true); setErr(''); setMsg('')
    try {
      await api.changePassword(recoveryKey ?? current, next)
      setCurrent(''); setNext(''); setConfirm('')
      setMsg('Password changed.')
      onDone?.('Password changed. Use it from now on.')
      ctl.clearUsedRecoveryKey()
    } catch (x) {
      if (!rl.hit(x)) setErr(errorText(x, 'password'))
      if (x instanceof ApiError && x.status === 401) void ctl.refresh()
    } finally { setBusy(false) }
  }
  return (
    <section class="card">
      <h3>{recoveryKey ? 'Set a new password' : 'Password'}</h3>
      <form class="stack" onSubmit={submit}>
        {!recoveryKey && <PasswordInput name="current" label="Current password" autocomplete="current-password" value={current} onInput={setCurrent} />}
        <PasswordInput name="next" label="New password" autocomplete="new-password" value={next} onInput={setNext} />
        <StrengthMeter password={next} />
        <PasswordInput name="confirmNext" label="Confirm new password" autocomplete="new-password" value={confirm} onInput={setConfirm} />
        {confirm && next !== confirm && <p class="err">The passwords do not match.</p>}
        <div class="row"><button type="submit" disabled={!ok || busy || rl.limited}>Change password</button></div>
      </form>
      {rl.limited && <RateLimitNote left={rl.left} />}
      <Status err={rl.limited ? '' : err} msg={msg} />
    </section>
  )
}

/** Lock notices: Web Push when this browser has it and the hub sends it (D6 A); otherwise the in-page notification. */
function NotifySection({ api, push, notify }: { api: HubApi; push?: PushEnv; notify?: NotifyEnv }) {
  const [info, setInfo] = useState<PushInfo | null | 'failed'>(null)
  const ready = push?.support() === 'ready'
  useEffect(() => { if (ready) api.pushInfo().then(setInfo, () => setInfo('failed')) }, [api, ready])
  if (!push || !ready || info === 'failed' || (info && !info.enabled)) {
    return <PageNotifySection notify={notify} homeScreen={push?.support() === 'needs-home-screen'} hubOff={!!info && info !== 'failed' && !info.enabled} />
  }
  if (!info) return <section class="card"><h3>Lock notifications</h3><p class="meta">Loading…</p></section>
  return <PushNotifySection api={api} push={push} publicKey={info.publicKey ?? ''} registered={!!info.subscriptions?.some((s) => s.current)} />
}

function PushNotifySection({ api, push, publicKey, registered }: { api: HubApi; push: PushEnv; publicKey: string; registered: boolean }) {
  const [on, setOn] = useState<boolean | null>(null)
  const [perm, setPerm] = useState(push.permission())
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  useEffect(() => {
    push.current().then((c) => setOn(!!c?.sub?.endpoint && registered), () => setOn(false))
  }, [push, registered])
  const turnOn = async () => {
    setBusy(true); setErr(''); setMsg('')
    try {
      const sub = await push.subscribe(publicKey) // first: Safari allows it only during the tap
      await api.pushSubscribe(sub)
      setOn(true); setMsg('On. Send a test to check that it arrives.')
    } catch (x) {
      setPerm(push.permission())
      setErr(push.permission() === 'denied' ? '' : x instanceof ApiError ? errorText(x) : `Could not turn it on: ${(x as Error)?.message || x}`)
    } finally { setBusy(false) }
  }
  const turnOff = async () => {
    setBusy(true); setErr(''); setMsg('')
    try { await api.pushUnsubscribe(); await push.unsubscribe(); setOn(false) } catch (x) { setErr(errorText(x)) } finally { setBusy(false) }
  }
  const test = async () => {
    setBusy(true); setErr(''); setMsg('')
    try {
      const r = await api.pushTest()
      if (r.ok) setMsg('Sent. It should appear within a few seconds, even with the app closed.')
      else if (r.gone) { setOn(false); setErr('The push service no longer knows this device. Turn lock notices on again.') }
      else setErr(`The push service refused it (${r.status || 'no answer'}).`)
    } catch (x) { setErr(errorText(x)) } finally { setBusy(false) }
  }
  return (
    <section class="card">
      <h3>Lock notifications</h3>
      {perm === 'denied' ? (
        <p class="meta">Notifications are blocked for this site. Allow them in the browser's site settings, then turn this on.</p>
      ) : on === null ? <p class="meta">Loading…</p> : on ? (
        <>
          <p class="meta">On. This device gets a notification when the hub restarts or is locked from another device, even
            with the app closed. It says only that the hub is locked.</p>
          <div class="row">
            <button type="button" class="ghost" disabled={busy} onClick={test}>Send a test</button>
            <button type="button" class="ghost" disabled={busy} onClick={turnOff}>Turn off</button>
          </div>
        </>
      ) : (
        <>
          <p class="meta">Get a notification on this device when the hub restarts and needs your password, even with the app closed.</p>
          <div class="row"><button type="button" disabled={busy || !publicKey} onClick={turnOn}>Turn on lock notices</button></div>
        </>
      )}
      <Status err={err} msg={msg} />
    </section>
  )
}

/** Notification shown by the page itself while it is open in the background (no Web Push here). */
function PageNotifySection({ notify, homeScreen, hubOff }: { notify?: NotifyEnv; homeScreen: boolean; hubOff: boolean }) {
  const [perm, setPerm] = useState(notify ? notify.permission() : 'unsupported')
  const [msg, setMsg] = useState('')
  const ask = async () => { if (notify) setPerm(await notify.request().catch(() => 'denied' as const)) }
  const test = async () => {
    try { await notify?.show('Agent Hub test notification', 'Lock notifications work on this device.'); setMsg('Sent.') }
    catch { setMsg('This browser refused to show it.') }
  }
  return (
    <section class="card">
      <h3>Lock notifications</h3>
      {homeScreen && <p class="meta">To get them with the app closed, add Agent Hub to the Home Screen (Share, then Add to Home
        Screen) and open it from there.</p>}
      {hubOff && <p class="meta">This hub does not send push notices, so only an open page can notify you.</p>}
      {perm === 'granted' && (
        <>
          <p class="meta">On. When the hub locks while this page is in the background, this device shows a notification.</p>
          <div class="row"><button type="button" class="ghost" onClick={test}>Send a test</button>{msg && <span class="meta">{msg}</span>}</div>
        </>
      )}
      {perm === 'default' && (
        <>
          <p class="meta">Get a system notification when the hub restarts and needs your password.</p>
          <div class="row"><button type="button" onClick={ask}>Turn on notifications</button></div>
        </>
      )}
      {perm === 'denied' && <p class="meta">Blocked in the browser. Allow notifications for this site in the browser settings to turn them on.</p>}
      {perm === 'unsupported' && !homeScreen && <p class="meta">This browser cannot show notifications here.</p>}
    </section>
  )
}
