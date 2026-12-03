/** Opening the thread a notification names, and clearing a thread's notifications once it is on screen. */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SESSION_QUERY_PARAM } from '../notification.ts'

/** Browser objects the navigation reads; tests supply their own. */
export interface NavigationEnvironment {
  readonly location: Pick<Location, 'href'>
  readonly history: Pick<History, 'state' | 'replaceState'>
  readonly document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  /** The service worker container, absent where the page has none. */
  readonly serviceWorker: Pick<ServiceWorkerContainer, 'addEventListener' | 'removeEventListener' | 'getRegistration'> | undefined
}

/** The Session list and thread selection the navigation reads and drives. */
export interface NavigationTarget {
  /** @returns whether the list has loaded and, once it has, whether it lists the thread. */
  listed(sessionId: SessionId): 'loading' | 'listed' | 'missing'
  /** Show one listed thread in the main view. */
  openSession(sessionId: SessionId): void
  /** @returns the thread in the main view, if any. */
  mainSession(): SessionId | undefined
  /**
   * @param listener - called when the list or the main-view thread may have changed.
   * @returns unsubscribe function.
   */
  subscribe(listener: () => void): () => void
}

/**
 * Open the thread named by the launch URL or by a service worker message once the Session list
 * lists it, and close this browser's notifications of the thread in the visible main view.
 * The open runs in a task after the list notification that lists the thread, because the
 * Workspace restores its saved selection in that same notification and would replace an
 * earlier open. Failures are reported to the console and leave the current view as it is.
 * @param environment - browser objects.
 * @param target - Session list and thread selection.
 * @param tagsOf - notification tags of one thread.
 * @returns disposer removing every listener.
 */
export function installNotificationNavigation(
  environment: NavigationEnvironment,
  target: NavigationTarget,
  tagsOf: (sessionId: SessionId) => readonly string[],
): () => void {
  let requested: SessionId | undefined
  let opening: ReturnType<typeof setTimeout> | undefined
  const url = new URL(environment.location.href)
  const launch = url.searchParams.get(SESSION_QUERY_PARAM)
  if (launch !== null) {
    url.searchParams.delete(SESSION_QUERY_PARAM)
    environment.history.replaceState(environment.history.state, '', url.href)
    if (launch !== '') requested = brandString<SessionId>(launch)
  }
  const finish = (sessionId: SessionId): void => {
    if (target.listed(sessionId) === 'missing') {
      console.warn('[web-push] the notification names a thread this Host does not list:', sessionId)
      return
    }
    try {
      target.openSession(sessionId)
    } catch (error: unknown) {
      console.warn('[web-push] the thread a notification names could not be opened:', error)
    }
  }
  const open = (): void => {
    const sessionId = requested
    if (sessionId === undefined || target.listed(sessionId) === 'loading') return
    requested = undefined
    clearTimeout(opening)
    opening = setTimeout(() => {
      opening = undefined
      finish(sessionId)
    }, 0)
  }
  let cleared: SessionId | undefined
  const clear = (): void => {
    const sessionId = target.mainSession()
    if (environment.document.visibilityState !== 'visible' || sessionId === undefined) {
      cleared = undefined
      return
    }
    if (sessionId === cleared || environment.serviceWorker === undefined) return
    cleared = sessionId
    void closeNotifications(environment.serviceWorker, tagsOf(sessionId))
  }
  const update = (): void => {
    open()
    clear()
  }
  const onVisibility = (): void => {
    cleared = undefined
    clear()
  }
  const onMessage = (event: MessageEvent): void => {
    const data: unknown = event.data
    if (typeof data !== 'object' || data === null) return
    const message = data as { readonly type?: unknown; readonly sessionId?: unknown }
    if (message.type !== 'dsh:open-session' || typeof message.sessionId !== 'string') return
    requested = brandString<SessionId>(message.sessionId)
    open()
  }
  environment.serviceWorker?.addEventListener('message', onMessage)
  environment.document.addEventListener('visibilitychange', onVisibility)
  const unsubscribe = target.subscribe(update)
  update()
  return () => {
    clearTimeout(opening)
    environment.serviceWorker?.removeEventListener('message', onMessage)
    environment.document.removeEventListener('visibilitychange', onVisibility)
    unsubscribe()
  }
}

async function closeNotifications(
  worker: Pick<ServiceWorkerContainer, 'getRegistration'>,
  tags: readonly string[],
): Promise<void> {
  try {
    const registration = await worker.getRegistration()
    for (const tag of tags) {
      for (const notification of await registration?.getNotifications({ tag }) ?? []) notification.close()
    }
  } catch (error: unknown) {
    console.warn('[web-push] notifications of the open thread could not be closed:', error)
  }
}
