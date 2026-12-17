// App root: owns the HubApi, the LiveSocket and the AuthController, and picks the screen.
import { useEffect, useMemo } from 'preact/hooks'
import { HubApi, LiveSocket, wsUrlFor } from './api'
import { AuthController, LockNotifier } from './auth'
import { LoadingScreen, LockedScreen, RecoveryKeyScreen, SetupScreen, SignInScreen, UnreachableScreen } from './auth-screens'
import type { AppDeps } from './deps'
import { deviceLabel } from './format'
import { syncPush } from './push'
import { SettingsPanel } from './settings'
import { Shell } from './shell'
import { useAuthView } from './ui'

export interface Core { api: HubApi; live: LiveSocket; ctl: AuthController; label: string }

export function createCore(deps: AppDeps): Core {
  const api = new HubApi({ base: deps.base, fetch: deps.fetch, now: deps.now })
  const live = new LiveSocket(wsUrlFor(deps.origin), {}, deps.WebSocket, deps.now)
  const label = deviceLabel(deps.userAgent, deps.touch)
  const ctl = new AuthController({
    api, socket: live, storage: deps.storage, notifier: new LockNotifier(deps.notify),
    // the session is over (signed out, revoked, expired): cached threads go, and so does this device's lock notice
    clearOfflineData: async () => {
      await deps.clearOfflineData?.()
      await deps.push?.unsubscribe().catch(() => {})
    },
    deviceLabel: label, now: deps.now,
  })
  return { api, live, ctl, label }
}

export function App({ deps }: { deps: AppDeps }) {
  const core = useMemo(() => createCore(deps), [deps])
  const { api, live, ctl } = core
  const view = useAuthView(ctl)
  useEffect(() => {
    ctl.start()
    const off = deps.onPageEvent?.((e) => (e === 'visible' ? ctl.onVisible() : ctl.onOnline()))
    return () => { off?.(); ctl.stop() }
  }, [core])
  // lock notices: keep this device's push subscription registered at the hub (D6 A)
  const online = view.screen === 'app' && !view.offline
  useEffect(() => { if (online) void syncPush(api, deps.push).catch(() => {}) }, [core, online, view.epoch])
  const showingKey = view.screen === 'recovery'
  useEffect(() => {
    deps.guardUnload?.(showingKey)
    return () => deps.guardUnload?.(false)
  }, [showingKey])

  const s = view.screen
  const shell = s === 'app' || (s === 'locked' && view.keepShell)
  return (
    <>
      {shell && (
        <Shell api={api} live={live} epoch={view.epoch} hidden={s !== 'app'} offline={view.offline} storage={deps.storage}
          cacheThread={deps.cacheThread} openSettings={!!view.usedRecoveryKey}
          settings={() => <SettingsPanel ctl={ctl} view={view} api={api} deps={deps} label={core.label} />} />
      )}
      {s === 'locked' && <LockedScreen ctl={ctl} view={view} now={deps.now} />}
      {s === 'signin' && <SignInScreen ctl={ctl} view={view} now={deps.now} webauthn={deps.webauthn} />}
      {s === 'setup' && <SetupScreen ctl={ctl} view={view} />}
      {s === 'recovery' && <RecoveryKeyScreen ctl={ctl} view={view} copy={deps.copy} />}
      {s === 'loading' && <LoadingScreen />}
      {s === 'unreachable' && <UnreachableScreen ctl={ctl} view={view} />}
    </>
  )
}
