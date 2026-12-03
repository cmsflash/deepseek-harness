/** Opening the thread a notification names, and closing the notifications of the thread on screen. */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { installNotificationNavigation, type NavigationEnvironment, type NavigationTarget } from '../src/client/navigation.ts'
import { decisionsTag, notificationTag } from '../src/notification.ts'

const SESSION_A = brandString<SessionId>('session-a')
const SESSION_B = brandString<SessionId>('session-b')
const TAG_A = notificationTag(SESSION_A)
const TAG_B = notificationTag(SESSION_B)
const DECISIONS_A = decisionsTag(SESSION_A)
const DECISIONS_B = decisionsTag(SESSION_B)

const disposers: (() => void)[] = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'

  show(visibility: DocumentVisibilityState): void {
    this.visibilityState = visibility
    this.dispatchEvent(new Event('visibilitychange'))
  }
}

/** The page's service worker container: delivers worker messages and lists the notifications shown per tag. */
class FakeServiceWorker extends EventTarget {
  /** Tags of the notifications closed so far, in closing order. */
  readonly closed: string[] = []
  private readonly shown = new Map<string, number>()
  private readonly registration: Pick<ServiceWorkerRegistration, 'getNotifications'> = {
    getNotifications: async ({ tag = '' }: GetNotificationOptions = {}) =>
      Array.from({ length: this.shown.get(tag) ?? 0 }, () => this.notification(tag)),
  }

  readonly getRegistration = vi.fn(async (): Promise<ServiceWorkerRegistration | undefined> =>
    this.registration as ServiceWorkerRegistration)

  /**
   * @param tag - notification tag.
   * @param count - notifications shown with that tag.
   */
  show(tag: string, count: number): void {
    this.shown.set(tag, count)
  }

  post(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  private notification(tag: string): Notification {
    const notification: Pick<Notification, 'close'> = { close: () => { this.closed.push(tag) } }
    return notification as Notification
  }
}

/** The Session list and the main view: whether the list has loaded, the threads it lists, and the thread on screen. */
class FakeTarget implements NavigationTarget {
  loaded = true
  ids: SessionId[] = []
  main: SessionId | undefined = undefined
  readonly openSession: Mock<(sessionId: SessionId) => void> = vi.fn()
  private readonly listeners = new Set<() => void>()

  listed(sessionId: SessionId): 'loading' | 'listed' | 'missing' {
    if (!this.loaded) return 'loading'
    return this.ids.includes(sessionId) ? 'listed' : 'missing'
  }

  mainSession(): SessionId | undefined {
    return this.main
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Change the list or the main view and notify subscribers, as the Session list does. */
  change(update: Partial<Pick<FakeTarget, 'loaded' | 'ids' | 'main'>>): void {
    Object.assign(this, update)
    for (const listener of [...this.listeners]) listener()
  }

  get subscribers(): number {
    return this.listeners.size
  }
}

interface PageOptions {
  readonly href?: string
  readonly worker?: FakeServiceWorker | undefined
  readonly visibility?: DocumentVisibilityState
}

/**
 * Install the navigation on a page whose browser objects the test owns.
 * @param target - Session list and main view.
 * @param options - launch address, service worker container (`undefined` for none) and visibility.
 * @returns the page's objects and the installation's disposer.
 */
function install(target: FakeTarget, options: PageOptions = {}) {
  const document = new FakeDocument()
  document.visibilityState = options.visibility ?? 'visible'
  const worker = 'worker' in options ? options.worker : new FakeServiceWorker()
  const history = { state: { position: 3 }, replaceState: vi.fn<History['replaceState']>() }
  const environment: NavigationEnvironment = {
    location: { href: options.href ?? 'https://dsh.example/app/' }, history, document, serviceWorker: worker,
  }
  const dispose = installNotificationNavigation(environment, target, sessionId => [notificationTag(sessionId), decisionsTag(sessionId)])
  disposers.push(dispose)
  return { document, worker, history, dispose }
}

function silenceWarnings(): Mock<typeof console.warn> {
  return vi.spyOn(console, 'warn').mockImplementation(() => {})
}

/** Let the closing started by the navigation settle; every fake resolves without timers. */
async function flush(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 0) })
}

describe('the thread a launch address names', () => {
  it('removes the session parameter from the address and opens the thread in a task after the Session list lists it', () => {
    vi.useFakeTimers()
    const target = new FakeTarget()
    target.loaded = false
    const { history } = install(target, { href: 'https://dsh.example/app/?view=chat&session=session-a#composer' })
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith({ position: 3 }, '', 'https://dsh.example/app/?view=chat#composer')
    expect(history.replaceState.mock.calls[0]?.[0]).toBe(history.state)
    target.change({ ids: [SESSION_A] })
    vi.runAllTimers()
    expect(target.openSession).not.toHaveBeenCalled()
    target.change({ loaded: true })
    target.change({ ids: [SESSION_A, SESSION_B] })
    expect(target.openSession).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(0)
    expect(target.openSession).toHaveBeenCalledExactlyOnceWith(SESSION_A)
    target.change({ ids: [SESSION_B, SESSION_A] })
    vi.runAllTimers()
    expect(target.openSession).toHaveBeenCalledOnce()
  })

  it('opens the thread after the Workspace restores its saved selection in the same list notification', () => {
    vi.useFakeTimers()
    const target = new FakeTarget()
    target.loaded = false
    const shown: SessionId[] = []
    target.openSession.mockImplementation((sessionId) => { shown.push(sessionId) })
    install(target, { href: 'https://dsh.example/app/?session=session-a' })
    target.subscribe(() => {
      if (target.loaded && shown.length === 0) shown.push(SESSION_B)
    })
    target.change({ loaded: true, ids: [SESSION_A, SESSION_B] })
    vi.runAllTimers()
    expect(shown).toEqual([SESSION_B, SESSION_A])
  })

  it('warns and opens nothing when the Host does not list the thread', () => {
    vi.useFakeTimers()
    const warn = silenceWarnings()
    const target = new FakeTarget()
    target.ids = [SESSION_B]
    install(target, { href: 'https://dsh.example/app/?session=session-a' })
    vi.runAllTimers()
    expect(warn).toHaveBeenCalledExactlyOnceWith('[web-push] the notification names a thread this Host does not list:', SESSION_A)
    target.change({ ids: [SESSION_A, SESSION_B] })
    vi.runAllTimers()
    expect(target.openSession).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledOnce()
  })

  it('warns when the Host stops listing the thread before the open runs', () => {
    vi.useFakeTimers()
    const warn = silenceWarnings()
    const target = new FakeTarget()
    target.ids = [SESSION_A]
    install(target, { href: 'https://dsh.example/app/?session=session-a' })
    target.change({ ids: [SESSION_B] })
    vi.runAllTimers()
    expect(target.openSession).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledExactlyOnceWith('[web-push] the notification names a thread this Host does not list:', SESSION_A)
  })

  it('only cleans the address when the session parameter is empty', () => {
    vi.useFakeTimers()
    const target = new FakeTarget()
    const listed = vi.spyOn(target, 'listed')
    const { history } = install(target, { href: 'https://dsh.example/app/?session=&view=chat' })
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith({ position: 3 }, '', 'https://dsh.example/app/?view=chat')
    target.change({ ids: [SESSION_A] })
    vi.runAllTimers()
    expect(listed).not.toHaveBeenCalled()
    expect(target.openSession).not.toHaveBeenCalled()
  })

  it('leaves an address without a session parameter unchanged', () => {
    const { history } = install(new FakeTarget(), { href: 'https://dsh.example/app/?view=chat' })
    expect(history.replaceState).not.toHaveBeenCalled()
  })

  it('warns and keeps the current view when the thread cannot be opened', () => {
    vi.useFakeTimers()
    const warn = silenceWarnings()
    const target = new FakeTarget()
    target.ids = [SESSION_A]
    const failure = new Error('the Workspace of this thread is closed')
    target.openSession.mockImplementationOnce(() => { throw failure })
    install(target, { href: 'https://dsh.example/app/?session=session-a' })
    expect(() => { vi.runAllTimers() }).not.toThrow()
    expect(warn).toHaveBeenCalledExactlyOnceWith('[web-push] the thread a notification names could not be opened:', failure)
  })

  it('drops an open that has not run when disposed', () => {
    vi.useFakeTimers()
    const target = new FakeTarget()
    target.ids = [SESSION_A]
    const { dispose } = install(target, { href: 'https://dsh.example/app/?session=session-a' })
    expect(vi.getTimerCount()).toBe(1)
    dispose()
    expect(vi.getTimerCount()).toBe(0)
    vi.runAllTimers()
    expect(target.openSession).not.toHaveBeenCalled()
  })
})

describe('the thread a service worker message names', () => {
  it('opens the thread of a clicked notification once the Session list lists it, and again on the next click', () => {
    vi.useFakeTimers()
    const target = new FakeTarget()
    target.loaded = false
    const { worker } = install(target)
    worker?.post({ type: 'dsh:open-session', sessionId: 'session-b' })
    vi.runAllTimers()
    expect(target.openSession).not.toHaveBeenCalled()
    target.change({ loaded: true, ids: [SESSION_B] })
    vi.runAllTimers()
    expect(target.openSession).toHaveBeenCalledExactlyOnceWith(SESSION_B)
    worker?.post({ type: 'dsh:open-session', sessionId: 'session-b' })
    vi.runAllTimers()
    expect(target.openSession).toHaveBeenCalledTimes(2)
  })

  it('opens only the thread named last when a notification is clicked before an earlier open runs', () => {
    vi.useFakeTimers()
    const target = new FakeTarget()
    target.ids = [SESSION_A, SESSION_B]
    const { worker } = install(target, { href: 'https://dsh.example/app/?session=session-a' })
    worker?.post({ type: 'dsh:open-session', sessionId: 'session-b' })
    expect(vi.getTimerCount()).toBe(1)
    vi.runAllTimers()
    expect(target.openSession).toHaveBeenCalledExactlyOnceWith(SESSION_B)
  })

  it('ignores messages that do not name a thread', () => {
    vi.useFakeTimers()
    const target = new FakeTarget()
    target.ids = [SESSION_A]
    const listed = vi.spyOn(target, 'listed')
    const { worker } = install(target)
    for (const data of [
      null, 'dsh:open-session', 7, { type: 'dsh:show', sessionId: 'session-a' }, { type: 'dsh:open-session' },
      { type: 'dsh:open-session', sessionId: 42 },
    ]) worker?.post(data)
    vi.runAllTimers()
    expect(listed).not.toHaveBeenCalled()
    expect(target.openSession).not.toHaveBeenCalled()
  })
})

describe('the notifications of the thread on screen', () => {
  it('closes the notifications of the visible main-view thread under each of its tags once, and those of the next thread shown', async () => {
    const target = new FakeTarget()
    target.main = SESSION_A
    const worker = new FakeServiceWorker()
    worker.show(TAG_A, 2)
    worker.show(DECISIONS_A, 1)
    worker.show(DECISIONS_B, 1)
    install(target, { worker })
    await vi.waitFor(() => { expect(worker.closed).toEqual([TAG_A, TAG_A, DECISIONS_A]) })
    target.change({ ids: [SESSION_A] })
    expect(worker.getRegistration).toHaveBeenCalledOnce()
    target.change({ main: SESSION_B })
    await vi.waitFor(() => { expect(worker.closed).toEqual([TAG_A, TAG_A, DECISIONS_A, DECISIONS_B]) })
  })

  it('closes them again when the page returns to the foreground', async () => {
    const target = new FakeTarget()
    target.main = SESSION_A
    const worker = new FakeServiceWorker()
    worker.show(TAG_A, 1)
    const { document } = install(target, { worker })
    await vi.waitFor(() => { expect(worker.closed).toEqual([TAG_A]) })
    document.show('hidden')
    target.change({ ids: [SESSION_A] })
    expect(worker.getRegistration).toHaveBeenCalledOnce()
    document.show('visible')
    await vi.waitFor(() => { expect(worker.closed).toEqual([TAG_A, TAG_A]) })
  })

  it('closes nothing while the page is hidden', () => {
    const target = new FakeTarget()
    target.main = SESSION_A
    const { worker } = install(target, { visibility: 'hidden' })
    target.change({ ids: [SESSION_A] })
    expect(worker?.getRegistration).not.toHaveBeenCalled()
  })

  it('closes nothing while no thread is on screen', () => {
    const target = new FakeTarget()
    const { worker, document } = install(target)
    document.show('visible')
    expect(worker?.getRegistration).not.toHaveBeenCalled()
  })

  it('closes nothing when the page has no service worker registration', async () => {
    const warn = silenceWarnings()
    const target = new FakeTarget()
    target.main = SESSION_A
    const worker = new FakeServiceWorker()
    worker.show(TAG_A, 1)
    worker.getRegistration.mockResolvedValueOnce(undefined)
    install(target, { worker })
    await flush()
    expect(worker.getRegistration).toHaveBeenCalledOnce()
    expect(worker.closed).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns when the notifications cannot be read', async () => {
    const warn = silenceWarnings()
    const target = new FakeTarget()
    target.main = SESSION_A
    const worker = new FakeServiceWorker()
    const failure = new DOMException('Failed to get the service worker registration.', 'InvalidStateError')
    worker.getRegistration.mockRejectedValueOnce(failure)
    install(target, { worker })
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledExactlyOnceWith('[web-push] notifications of the open thread could not be closed:', failure)
    })
  })
})

it('opens notification threads on a page without a service worker container', () => {
  vi.useFakeTimers()
  const target = new FakeTarget()
  target.ids = [SESSION_A]
  target.main = SESSION_B
  const { document } = install(target, { href: 'https://dsh.example/app/?session=session-a', worker: undefined })
  vi.runAllTimers()
  expect(target.openSession).toHaveBeenCalledExactlyOnceWith(SESSION_A)
  expect(() => { document.show('visible') }).not.toThrow()
})

it('stops opening threads, closing notifications and following the Session list once disposed', async () => {
  const target = new FakeTarget()
  target.main = SESSION_A
  target.ids = [SESSION_A, SESSION_B]
  const worker = new FakeServiceWorker()
  worker.show(TAG_A, 1)
  worker.show(TAG_B, 1)
  const { document, dispose } = install(target, { worker })
  await vi.waitFor(() => { expect(worker.closed).toEqual([TAG_A]) })
  expect(target.subscribers).toBe(1)
  dispose()
  expect(target.subscribers).toBe(0)
  worker.post({ type: 'dsh:open-session', sessionId: 'session-b' })
  document.show('hidden')
  document.show('visible')
  target.change({ main: SESSION_B })
  await flush()
  expect(target.openSession).not.toHaveBeenCalled()
  expect(worker.getRegistration).toHaveBeenCalledOnce()
  expect(worker.closed).toEqual([TAG_A])
})
