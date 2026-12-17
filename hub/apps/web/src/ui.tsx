// Small shared UI pieces for the auth screens and settings.
import { useEffect, useMemo, useState } from 'preact/hooks'
import { ApiError } from './api'
import type { AuthController, AuthView } from './auth'
import { formatCountdown } from './format'
import { passwordStrength } from './password'
import { encodeQr, qrPath } from './qr'

/** Re-renders every `ms` while `active` (countdowns read the clock themselves). */
export function useTicker(active: boolean, ms = 1000) {
  const [, setN] = useState(0)
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setN((n) => n + 1), ms)
    return () => clearInterval(id)
  }, [active, ms])
}

/** Subscribes a component to the controller's view. */
export function useAuthView(ctl: AuthController): AuthView {
  const [v, setV] = useState(ctl.view)
  useEffect(() => { setV(ctl.view); return ctl.subscribe(setV) }, [ctl])
  return v
}

/** 429 handling for a form: remembers until when submitting is blocked (Retry-After). */
export function useRateLimit(now: () => number) {
  const [until, setUntil] = useState(0)
  const left = until - now()
  useTicker(left > 0)
  return {
    limited: left > 0,
    left,
    /** call with any error; returns true when it was a 429 */
    hit(e: unknown): boolean {
      if (!(e instanceof ApiError) || e.status !== 429) return false
      setUntil(now() + (e.retryAfter ?? 60) * 1000)
      return true
    },
  }
}

export function RateLimitNote({ left }: { left: number }) {
  return <p class="err" role="alert">Too many attempts. Try again in {formatCountdown(left)}.</p>
}

export function StrengthMeter({ password }: { password: string }) {
  const s = passwordStrength(password)
  return (
    <div class={`strength s${s.score}`} aria-live="polite">
      <div class="bars" aria-hidden="true">{[1, 2, 3, 4].map((i) => <span key={i} class={password && s.score >= i ? 'on' : ''} />)}</div>
      <div class="meta">{s.label && <strong>{s.label}. </strong>}{s.hint}</div>
    </div>
  )
}

/** First tap arms the button for 4 s; the second tap confirms. */
export function ConfirmButton({ label, confirm = 'Tap again to confirm', onConfirm, disabled, danger }: {
  label: string; confirm?: string; onConfirm: () => void; disabled?: boolean; danger?: boolean
}) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const id = setTimeout(() => setArmed(false), 4000)
    return () => clearTimeout(id)
  }, [armed])
  return (
    <button type="button" class={armed ? 'danger' : danger ? 'ghost danger-text' : 'ghost'} disabled={disabled}
      onClick={() => { if (armed) { setArmed(false); onConfirm() } else setArmed(true) }}>
      {armed ? confirm : label}
    </button>
  )
}

/** QR code as inline SVG (always dark on white so scanners read it in dark mode too). */
export function QrCode({ text, label = 'QR code' }: { text: string; label?: string }) {
  const q = useMemo(() => { try { return encodeQr(text, 'M') } catch { return null } }, [text])
  if (!q) return null
  const n = q.size + 8
  return (
    <svg class="qr" viewBox={`0 0 ${n} ${n}`} role="img" aria-label={label} xmlns="http://www.w3.org/2000/svg">
      <rect width={n} height={n} fill="#fff" />
      <path d={qrPath(q, 4)} fill="#000" />
    </svg>
  )
}

/** Password input with a show/hide toggle. */
export function PasswordInput({ name, value, onInput, autocomplete, label, autofocus }: {
  name: string; value: string; onInput: (v: string) => void; autocomplete: string; label: string; autofocus?: boolean
}) {
  const [show, setShow] = useState(false)
  // one element for both states keeps focus and caret when toggling; Preact's input typings are a union per type
  const type = { type: show ? 'text' : 'password' } as { type: 'text' }
  return (
    <label class="field">
      <span>{label}</span>
      <span class="pw">
        <input name={name} {...type} autocomplete={autocomplete} autoFocus={autofocus}
          autocapitalize="off" spellcheck={false} value={value} onInput={(e) => onInput(e.currentTarget.value)} />
        <button type="button" class="ghost small" aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow(!show)}>{show ? 'Hide' : 'Show'}</button>
      </span>
    </label>
  )
}
