// Full-page owner screens: first-run password setup, one-time recovery key, locked hub, sign-in.
import type { ComponentChildren } from 'preact'
import { useState } from 'preact/hooks'
import { errorText, needsTotp, type AuthController, type AuthView } from './auth'
import type { WebAuthnDeps } from './deps'
import { acceptablePassword } from './password'
import { PasswordInput, RateLimitNote, StrengthMeter, useRateLimit } from './ui'

function AuthFrame({ title, children, view }: { title: string; children: ComponentChildren; view?: AuthView }) {
  return (
    <main class="auth">
      <div class="auth-card">
        <div class="brand">Agent Hub</div>
        <h1>{title}</h1>
        {view?.notice && <p class="notice" role="status">{view.notice}</p>}
        {children}
        {view?.offline && <p class="meta">Cannot reach the hub right now.</p>}
      </div>
    </main>
  )
}

export function LoadingScreen() {
  return <main class="auth"><div class="auth-card"><div class="brand">Agent Hub</div><p class="meta">Connecting to the hub…</p></div></main>
}

export function UnreachableScreen({ ctl, view }: { ctl: AuthController; view: AuthView }) {
  return (
    <AuthFrame title="Cannot reach the hub">
      <p>{view.error ?? 'The hub did not answer.'} This page retries on its own.</p>
      <button onClick={() => void ctl.refresh()}>Try again</button>
    </AuthFrame>
  )
}

export function SetupScreen({ ctl, view }: { ctl: AuthController; view: AuthView }) {
  const [pw, setPw] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const ok = acceptablePassword(pw) && pw === confirm
  const submit = async (e: Event) => {
    e.preventDefault()
    if (!ok || busy) return
    setBusy(true); setErr('')
    try { await ctl.setup(pw) } catch (x) { setErr(errorText(x, 'setup')) } finally { setBusy(false) }
  }
  return (
    <AuthFrame title="Set up Agent Hub" view={view}>
      <p>Choose the owner password. It signs you in and encrypts every thread stored on the hub. After a restart the hub
        stays locked until you enter it.</p>
      <form class="stack" onSubmit={submit}>
        <PasswordInput name="password" label="Password" autocomplete="new-password" value={pw} onInput={setPw} autofocus />
        <StrengthMeter password={pw} />
        <PasswordInput name="confirm" label="Confirm password" autocomplete="new-password" value={confirm} onInput={setConfirm} />
        {confirm && pw !== confirm && <p class="err">The passwords do not match.</p>}
        <button type="submit" disabled={!ok || busy}>{busy ? 'Setting up…' : 'Create password'}</button>
        {err && <p class="err" role="alert">{err}</p>}
      </form>
    </AuthFrame>
  )
}

export function RecoveryKeyScreen({ ctl, view, copy }: { ctl: AuthController; view: AuthView; copy?: (t: string) => Promise<void> }) {
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState<'' | 'ok' | 'fail'>('')
  const key = view.recoveryKey ?? ''
  const doCopy = async () => { try { await copy!(key); setCopied('ok') } catch { setCopied('fail') } }
  return (
    <AuthFrame title="Save your recovery key">
      <p class="warn"><strong>Save this now. It is shown only once.</strong></p>
      <p>If you forget your password, this key is the only way to unlock the hub and its encrypted data. Keep it in a
        password manager or on paper, away from this device. Anyone who has it can unlock your hub.</p>
      <code class="recovery-key" aria-label="Recovery key">{key}</code>
      <div class="row">
        {copy && <button type="button" class="ghost" onClick={doCopy}>Copy</button>}
        {copied === 'ok' && <span class="meta" role="status">Copied</span>}
        {copied === 'fail' && <span class="err">Copy failed: select the key and copy it by hand.</span>}
      </div>
      <label class="check">
        <input type="checkbox" name="saved" checked={saved} onChange={(e) => setSaved(e.currentTarget.checked)} />
        <span>I saved my recovery key somewhere safe</span>
      </label>
      <button disabled={!saved} onClick={() => void ctl.confirmRecoverySaved()}>Continue</button>
    </AuthFrame>
  )
}

function TotpInput({ value, onInput }: { value: string; onInput: (v: string) => void }) {
  return (
    <label class="field">
      <span>Authenticator code</span>
      <input name="totp" inputMode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxLength={8} value={value}
        onInput={(e) => onInput(e.currentTarget.value.replace(/\D/g, '').slice(0, 8))} />
    </label>
  )
}

/** Password (or recovery key) + optional TOTP form shared by the locked and sign-in screens. */
function CredentialForm({ ctl, view, now, submitLabel, busyLabel }: { ctl: AuthController; view: AuthView; now: () => number; submitLabel: string; busyLabel: string }) {
  const [mode, setMode] = useState<'password' | 'recovery'>('password')
  const [secret, setSecret] = useState('')
  const [totp, setTotp] = useState('')
  const [askTotp, setAskTotp] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const rl = useRateLimit(now)
  const showTotp = !!view.info?.totp || askTotp
  const submit = async (e: Event) => {
    e.preventDefault()
    if (busy || rl.limited || !secret.trim()) return
    setBusy(true); setErr('')
    try {
      const t = totp || undefined
      await ctl.login(mode === 'password' ? { password: secret, totp: t } : { recoveryKey: secret.trim(), totp: t })
    } catch (x) {
      if (needsTotp(x)) setAskTotp(true)
      if (!rl.hit(x)) setErr(errorText(x, mode === 'password' ? 'login' : 'recovery'))
      setFailed(true)
    } finally { setBusy(false) }
  }
  const switchMode = () => { setMode(mode === 'password' ? 'recovery' : 'password'); setSecret(''); setErr('') }
  return (
    <>
      <form class="stack" onSubmit={submit}>
        {mode === 'password'
          ? <PasswordInput name="password" label="Password" autocomplete="current-password" value={secret} onInput={setSecret} autofocus />
          : (
            <label class="field">
              <span>Recovery key</span>
              <input name="recoveryKey" autocomplete="off" autocapitalize="characters" spellcheck={false} value={secret}
                onInput={(e) => setSecret(e.currentTarget.value)} />
            </label>
          )}
        {showTotp && <TotpInput value={totp} onInput={setTotp} />}
        <button type="submit" disabled={busy || rl.limited || !secret.trim()}>{busy ? busyLabel : submitLabel}</button>
        {rl.limited && <RateLimitNote left={rl.left} />}
        {err && !rl.limited && <p class="err" role="alert">{err}</p>}
      </form>
      <div class="links">
        <button type="button" class="link" onClick={switchMode}>{mode === 'password' ? 'Use recovery key' : 'Use password'}</button>
        {failed && !showTotp && <button type="button" class="link" onClick={() => setAskTotp(true)}>Enter an authenticator code</button>}
      </div>
    </>
  )
}

export function LockedScreen({ ctl, view, now }: { ctl: AuthController; view: AuthView; now: () => number }) {
  return (
    <AuthFrame title={view.lockedHere ? 'Hub is locked' : 'Hub restarted and is locked'} view={view}>
      <p>Thread data stays encrypted until you enter your password. Machines reconnect once the hub is unlocked.</p>
      <CredentialForm ctl={ctl} view={view} now={now} submitLabel="Unlock" busyLabel="Unlocking…" />
    </AuthFrame>
  )
}

export function SignInScreen({ ctl, view, now, webauthn }: { ctl: AuthController; view: AuthView; now: () => number; webauthn: WebAuthnDeps }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const canPasskey = (view.info?.passkeys ?? 0) > 0 && webauthn.supported()
  const passkey = async () => {
    setBusy(true); setErr('')
    try { await ctl.passkeyLogin((o) => webauthn.authenticate(o)) } catch (x) { setErr(errorText(x, 'passkey')) } finally { setBusy(false) }
  }
  return (
    <AuthFrame title="Sign in" view={view}>
      {canPasskey && (
        <>
          <button type="button" class="passkey" disabled={busy} onClick={passkey}>{busy ? 'Waiting for passkey…' : 'Sign in with a passkey'}</button>
          {err && <p class="err" role="alert">{err}</p>}
          <div class="or"><span>or use your password</span></div>
        </>
      )}
      <CredentialForm ctl={ctl} view={view} now={now} submitLabel="Sign in" busyLabel="Signing in…" />
    </AuthFrame>
  )
}
