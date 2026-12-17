// Owner sign-in state machine for the PWA (contract [B]). Pure TypeScript: no DOM access, everything injected,
// so it is unit-tested with a fake fetch and a fake WebSocket.
//
// Screens: loading -> setup -> recovery (one-time key) -> app; locked (vault locked, password needed);
// signin (unlocked, no session); unreachable (no hub and never signed in on this device).
// The live socket runs while the screen is 'app' or 'locked': a locked hub accepts /ws, sends
// { t: 'hub_state', locked: true } and closes it with 4001 when it unlocks, which makes us re-check.
import { ApiError, CLOSE_UNLOCKED, type AuthState, type HubApi, type LiveSocket } from './api'
import { formatCountdown } from './format'

export type Screen = 'loading' | 'unreachable' | 'setup' | 'recovery' | 'locked' | 'signin' | 'app'

export interface AuthView {
  screen: Screen
  /** last GET /api/auth/state */
  info?: AuthState
  /** the last state check could not reach the hub (cached app data, or a note on the auth screens) */
  offline: boolean
  /** +1 each time the app (re)enters 'app', so the thread UI reloads its data */
  epoch: number
  /** keep the thread UI mounted (hidden) behind the locked screen once it was shown */
  keepShell: boolean
  /** this client pressed "Lock now" */
  lockedHere: boolean
  /** the one-time recovery key, only while screen === 'recovery' */
  recoveryKey?: string
  /** set after signing in with the recovery key, so Settings can offer to set a new password */
  usedRecoveryKey?: string
  /** one-line message for the auth screens ("Your session ended. Sign in again.") */
  notice?: string
  /** why the hub is unreachable */
  error?: string
}

/** Tiny key-value store (localStorage in the browser). Only non-secret flags are stored. */
export interface KV { get(k: string): string | null; set(k: string, v: string): void; del(k: string): void }

export interface NotifyEnv {
  permission(): NotificationPermission | 'unsupported'
  request(): Promise<NotificationPermission | 'unsupported'>
  hidden(): boolean
  show(title: string, body: string): Promise<void> | void
  /** close lock notifications still on screen (shown by the page or pushed by the hub) */
  clear?(): void
}

export const LOCK_TITLE = 'Agent Hub is locked — sign in to unlock'
export const LOCK_BODY = 'The hub restarted. Thread data stays encrypted until you enter your password.'

/** System notification when the hub locks while the page is hidden; at most once per lock episode. */
export class LockNotifier {
  private seen = false
  constructor(private env?: NotifyEnv) {}
  /** Returns true when a notification was shown. */
  locked(): boolean {
    if (this.seen || !this.env) return false
    this.seen = true
    try {
      if (!this.env.hidden() || this.env.permission() !== 'granted') return false
      void Promise.resolve(this.env.show(LOCK_TITLE, LOCK_BODY)).catch(() => {})
      return true
    } catch { return false }
  }
  unlocked() { this.seen = false; this.dismiss() }
  /** The hub is usable again: a lock notice still on screen is stale. */
  dismiss() { try { this.env?.clear?.() } catch { /* ignore */ } }
}

export interface ControllerOptions {
  api: HubApi
  socket?: LiveSocket
  storage?: KV
  notifier?: LockNotifier
  /** drop the service worker's cached thread data (sign-out, session ended) */
  clearOfflineData?: () => unknown
  deviceLabel?: string
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

const SIGNED_IN_KEY = 'hub.signedIn' // "this device was signed in": lets the app open its offline copy
const OLD_TOKEN_KEY = 'hub.session' // pre-round-4 bearer token; removed on start

export class AuthController {
  view: AuthView = { screen: 'loading', offline: false, epoch: 0, keepShell: false, lockedHere: false }
  private subs = new Set<(v: AuthView) => void>()
  private seq = 0
  private lastCloseCheck = -Infinity
  private lastVisibleCheck = -Infinity
  private retryTimer: unknown
  private retryDelay = 5000
  private offSocket?: () => void
  private now: () => number
  private setTimer: (fn: () => void, ms: number) => unknown
  private clearTimer: (t: unknown) => void

  constructor(private o: ControllerOptions) {
    this.now = o.now ?? (() => Date.now())
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
    o.api.onAuthError = (status) => this.onApiAuthError(status)
    this.offSocket = o.socket?.listen({ onHubState: (l) => this.onHubState(l), onClose: (i) => this.onSocketClose(i) })
  }

  subscribe(fn: (v: AuthView) => void): () => void { this.subs.add(fn); return () => { this.subs.delete(fn) } }

  start() {
    this.o.storage?.del(OLD_TOKEN_KEY)
    void this.refresh()
  }
  stop() {
    this.offSocket?.()
    this.o.socket?.stop()
    if (this.retryTimer !== undefined) this.clearTimer(this.retryTimer)
    this.retryTimer = undefined
    this.subs.clear()
  }

  // ---- state checks ----
  /** GET /api/auth/state and move to the matching screen. Only the latest call's answer is applied. */
  async refresh(): Promise<void> {
    const n = ++this.seq
    let s: AuthState
    try { s = await this.o.api.authState() } catch (e) {
      if (n === this.seq) this.unreachable(e)
      return
    }
    if (n === this.seq) this.apply(s)
  }

  private apply(raw: AuthState) {
    const info: AuthState = {
      initialized: !!raw?.initialized, locked: !!raw?.locked, signedIn: !!raw?.signedIn,
      totp: !!raw?.totp, passkeys: Number(raw?.passkeys) || 0,
    }
    const v = this.view
    if (v.screen === 'recovery') return this.set({ info, offline: false }) // hold until the key is confirmed saved
    const screen: Screen = !info.initialized ? 'setup' : info.locked ? 'locked' : info.signedIn ? 'app' : 'signin'
    if (screen === 'app') this.remember(true)
    let notice = screen === v.screen ? v.notice : undefined
    if ((screen === 'signin' || screen === 'setup') && v.screen !== screen) {
      // the session is gone (expired, revoked, signed out elsewhere): drop cached thread data too
      if (screen === 'signin' && v.keepShell) notice = v.notice ?? 'Your session ended. Sign in again.'
      this.remember(false)
      void this.forget()
    }
    this.set({ screen, info, offline: false, notice, error: undefined })
  }

  private unreachable(e: unknown) {
    const v = this.view
    if (v.screen !== 'loading' && v.screen !== 'unreachable') return this.set({ offline: true })
    // signed in here before: open the app on the service worker's cached copies
    if (this.o.storage?.get(SIGNED_IN_KEY) === '1') return this.set({ screen: 'app', offline: true })
    this.set({ screen: 'unreachable', offline: true, error: errorText(e) })
  }

  // ---- events ----
  /** 401/423 from an ordinary API call. */
  onApiAuthError(status: 401 | 423) {
    const v = this.view
    if (status === 423) {
      if (v.screen === 'setup' || v.screen === 'recovery' || v.screen === 'locked') return
      this.set({ screen: 'locked', info: v.info && { ...v.info, locked: true, signedIn: false } })
      void this.refresh()
    } else if (v.screen === 'app') {
      this.remember(false)
      void this.forget()
      this.set({ screen: 'signin', notice: 'Your session ended. Sign in again.' })
      void this.refresh()
    }
  }

  /** `hub_state` frame from /ws. */
  onHubState(locked: boolean) {
    const v = this.view
    if (locked) {
      if (v.screen === 'locked') { if (v.offline) this.set({ offline: false }); return } // the hub is reachable again
      if (v.screen === 'setup' || v.screen === 'recovery') return
      this.set({ screen: 'locked', offline: false, info: v.info && { ...v.info, locked: true, signedIn: false } })
    } else if (v.screen === 'locked' || v.offline) void this.refresh()
  }

  onSocketClose(i: { code: number; opened: boolean }) {
    if (i.code === CLOSE_UNLOCKED) { void this.refresh(); return } // the hub unlocked; the socket reconnects at once
    if (i.opened) return
    // a connection that never opened: hub down, offline, or our session is no longer accepted
    const now = this.now()
    if (now - this.lastCloseCheck < 10_000) return
    this.lastCloseCheck = now
    void this.refresh()
  }

  /** The page became visible again (mobile browsers suspend background pages). */
  onVisible() {
    const s = this.view.screen
    if (s === 'setup' || s === 'recovery' || s === 'loading') return
    const now = this.now()
    if (now - this.lastVisibleCheck < 5000) return
    this.lastVisibleCheck = now
    void this.refresh()
  }
  onOnline() { if (this.view.offline || this.view.screen === 'unreachable') void this.refresh() }

  // ---- actions (errors propagate to the calling form) ----
  async setup(password: string) {
    const r = await this.o.api.setup(password)
    this.remember(true)
    if (r && typeof r.recoveryKey === 'string' && r.recoveryKey) this.set({ screen: 'recovery', recoveryKey: r.recoveryKey, notice: undefined })
    else await this.refresh()
  }

  async confirmRecoverySaved() {
    this.set({ screen: 'loading' }) // drops the key from memory
    await this.refresh()
    if (this.view.screen === 'signin') this.set({ notice: 'Setup is done. Sign in with your new password.' })
  }

  async login(b: { password?: string; recoveryKey?: string; totp?: string }) {
    await this.o.api.login({ ...b, deviceLabel: this.o.deviceLabel })
    this.set({ usedRecoveryKey: b.recoveryKey || undefined, notice: undefined })
    await this.refresh()
    if (this.view.screen === 'signin' && !this.view.offline) {
      this.set({ notice: 'Signed in, but this browser did not keep the session cookie. Allow cookies for this site and try again.' })
    }
  }

  /** `authenticate` runs the WebAuthn ceremony (@simplewebauthn/browser startAuthentication). */
  async passkeyLogin(authenticate: (optionsJSON: unknown) => Promise<unknown>) {
    try {
      const options = await this.o.api.passkeyLoginOptions()
      const response = await authenticate(options)
      await this.o.api.passkeyLoginVerify(response)
    } catch (e) {
      if (e instanceof ApiError && e.status === 423) {
        this.set({ screen: 'locked', notice: 'The hub is locked. A passkey cannot unlock it: enter your password.' })
      }
      throw e
    }
    this.set({ usedRecoveryKey: undefined, notice: undefined })
    await this.refresh()
  }

  async logout() {
    try { await this.o.api.logout() } catch { /* signed out locally either way */ }
    this.remember(false)
    await this.forget()
    this.set({ screen: 'signin', notice: undefined, usedRecoveryKey: undefined })
    void this.refresh()
  }

  async lockNow() {
    await this.o.api.lock()
    const v = this.view
    this.set({ screen: 'locked', lockedHere: true, info: v.info && { ...v.info, locked: true, signedIn: false } })
  }

  clearUsedRecoveryKey() { if (this.view.usedRecoveryKey) this.set({ usedRecoveryKey: undefined }) }
  dismissNotice() { if (this.view.notice) this.set({ notice: undefined }) }

  // ---- internals ----
  private remember(on: boolean) {
    try { if (on) this.o.storage?.set(SIGNED_IN_KEY, '1'); else this.o.storage?.del(SIGNED_IN_KEY) } catch { /* ignore */ }
  }
  private async forget() { try { await this.o.clearOfflineData?.() } catch { /* ignore */ } }

  private set(p: Partial<AuthView>) {
    const prev = this.view
    const next: AuthView = { ...prev, ...p }
    if (next.screen === 'app') next.keepShell = true
    else if (next.screen !== 'locked') next.keepShell = false
    if (next.screen !== 'locked') next.lockedHere = false
    if (next.screen !== 'recovery') next.recoveryKey = undefined
    if (next.screen === 'app' && (prev.screen !== 'app' || (prev.offline && !next.offline))) next.epoch = prev.epoch + 1
    this.view = next
    if (next.screen === 'locked' && prev.screen !== 'locked') this.o.notifier?.locked()
    if (next.screen !== 'locked' && prev.screen === 'locked') this.o.notifier?.unlocked()
    else if (next.screen === 'app' && prev.screen !== 'app' && !next.offline) this.o.notifier?.dismiss() // opened from a pushed notice
    this.syncSocket(prev, next)
    this.syncRetry()
    for (const fn of [...this.subs]) fn(next)
  }

  private syncSocket(prev: AuthView, next: AuthView) {
    const s = this.o.socket
    if (!s) return
    const want = next.screen === 'app' || next.screen === 'locked'
    if (!want) { if (s.isRunning) s.stop(); return }
    if (!s.isRunning) s.start()
    // a fresh sign-in or unlock: reconnect so the socket carries the new session cookie
    else if (next.screen === 'app' && prev.screen !== 'app' && prev.screen !== 'loading') s.restart()
  }

  private syncRetry() {
    if (this.view.screen !== 'unreachable') {
      if (this.retryTimer !== undefined) this.clearTimer(this.retryTimer)
      this.retryTimer = undefined
      this.retryDelay = 5000
      return
    }
    if (this.retryTimer !== undefined) return
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = undefined
      this.retryDelay = Math.min(60_000, this.retryDelay * 2)
      void this.refresh()
    }, this.retryDelay)
  }
}

// ---- error text for forms ----
export type ErrorContext = 'login' | 'recovery' | 'setup' | 'totp' | 'password' | 'passkey' | 'generic'

/** True when a failed login says the authenticator code is missing or wrong. */
export function needsTotp(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401 && /totp|two.?factor|2fa|otp|authenticator/i.test(`${e.code ?? ''} ${e.message}`)
}

/** Human text for an error from the auth API or a WebAuthn ceremony. */
export function errorText(e: unknown, ctx: ErrorContext = 'generic'): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return 'Cannot reach the hub. Check the connection and try again.'
    if (e.status === 429) return `Too many attempts. Try again in ${e.retryAfter !== undefined ? formatCountdown(e.retryAfter * 1000) : 'a few minutes'}.`
    if (e.status === 423) return 'The hub is locked. Unlock it with your password.'
    if (e.status === 401) {
      if (ctx === 'totp') return 'That code did not match. Check the time on your phone and try again.'
      if (needsTotp(e)) return 'The authenticator code is missing or wrong.'
      if (ctx === 'login') return 'Wrong password.'
      if (ctx === 'recovery') return 'Wrong recovery key.'
      if (ctx === 'password') return 'The current password is wrong.'
      return 'You are not signed in.'
    }
    if (e.status === 409 && ctx === 'setup') return 'The hub is already set up. Reload to sign in.'
    return e.code && e.code !== 'network' ? `${e.code} (${e.status})` : e.message
  }
  const err = e as { name?: string; code?: string; message?: string; cause?: { name?: string } } | undefined
  const name = err?.cause?.name ?? err?.name
  if (err?.code === 'ERROR_CEREMONY_ABORTED' || name === 'NotAllowedError' || name === 'AbortError') return 'The passkey prompt was cancelled or timed out.'
  if (err?.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || name === 'InvalidStateError') return 'This device already has a passkey for the hub.'
  if (err?.code === 'ERROR_INVALID_RP_ID' || err?.code === 'ERROR_INVALID_DOMAIN' || name === 'SecurityError') return 'Passkeys need the hub opened at its own address (HUB_ORIGIN) over HTTPS or localhost.'
  return err?.message || String(e)
}
