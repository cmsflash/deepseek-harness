/**
 * The browser plugin mounts the webPush Remote, registers the Notifications page whose operations drive this
 * browser's subscription, and opens the threads notifications name, except in the desktop window.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel, type StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { WebPushDeviceId, WebPushDeviceView, WebPushEventPreferences, WebPushStatus, WebPushTestResult } from '../src/types.ts'
import type { PushSubscriptionLike, WebPushApi } from '../src/client/device.ts'
import { apply, inject, type NotificationsSectionInjected } from '../src/client/index.ts'
import { NotificationsSection } from '../src/client/NotificationsSection.tsx'
import { en, zh } from '../src/client/locales.ts'
import { decisionsTag, notificationTag } from '../src/notification.ts'

const { contribution } = vi.hoisted(() => ({ contribution: { package: '@deepseek-ai/dsh-client-web-push', descriptors: [] } }))

// The generated Remote contribution exists only in the built lib/; the Remote double below records its mount.
vi.mock('@deepseek-ai/dsh-client-web-push/remote', () => ({ default: contribution }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const HOST_KEY = 'BP7PQ3xmxObQTeP7-8tYc1VJdkbFNz8Yh5szGGhH3dxF'
const ENDPOINT = 'https://push.example/send/phone'
const SCOPE = 'https://dsh.example/app/'
const KEYS = { p256dh: 'BBrowserPublicKey', auth: 'browserAuthSecret' }
const EVERY_KIND: WebPushEventPreferences = {
  decision: true, answer: true, question: true, approval: true, failed: true, finished: true, progress: true,
}
const DEVICE: WebPushDeviceView = {
  deviceId: brandString<WebPushDeviceId>('phone'), label: 'Android Chrome', maxActions: 2, events: EVERY_KIND, createdAt: Date.UTC(2026, 11, 1),
}
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) '
  + 'Version/18.6 Mobile/15E148 Safari/604.1'
const SESSION_A = brandString<SessionId>('session-a')
const SESSION_B = brandString<SessionId>('session-b')

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

function row(id: SessionId, retainedBy: SessionSummary['retainedBy'] = {}): SessionSummary {
  return { id, displayTitle: id, running: false, retainedBy, blank: false, updatedAt: 1 }
}

/** Every notification tag of one thread, in the order the plugin closes them. */
function tags(sessionId: SessionId): string[] {
  return [notificationTag(sessionId), decisionsTag(sessionId)]
}

/** Let promise chains started by the plugin settle; every double resolves without timers. */
async function flush(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 0) })
}

class FakeDocument extends EventTarget {
  readonly visibilityState: DocumentVisibilityState = 'visible'
}

/** The app's service worker: its registration with the push manager and shown notifications, and its messages to the page. */
class FakeServiceWorker extends EventTarget {
  /** Tags of the notifications closed so far, in closing order. */
  readonly closed: string[] = []
  private held: PushSubscriptionLike | null = null
  readonly subscription = {
    endpoint: ENDPOINT,
    toJSON: () => ({ endpoint: ENDPOINT, keys: KEYS }),
    unsubscribe: vi.fn(async () => {
      this.held = null
      return true
    }),
  }

  readonly pushManager = {
    getSubscription: vi.fn(async () => this.held),
    subscribe: vi.fn(async (_options: { userVisibleOnly: true; applicationServerKey: BufferSource }) => {
      this.held = this.subscription
      return this.subscription
    }),
  }

  private readonly registration = {
    scope: SCOPE,
    active: {},
    pushManager: this.pushManager,
    getNotifications: async ({ tag = '' }: GetNotificationOptions = {}) => [{ close: () => { this.closed.push(tag) } }],
  }

  readonly getRegistration = vi.fn(async () => this.registration)

  post(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

/**
 * A Cordis root with the services the plugin injects: the real slot registry and locale runtime, plus doubles of the
 * Remote service (its mount and the `webPush` namespace), the Session list, and Workspace navigation.
 */
async function bench() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SlotRegistry)
  const slots = ctx.slots
  slots.register({ name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' } } }, (_props: { renderSlot?: unknown }) => null)
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  const webPush = {
    status: vi.fn<WebPushApi['status']>(async () => ok<WebPushStatus>({ publicKey: HOST_KEY, deviceCount: 0, decisions: true })),
    register: vi.fn<WebPushApi['register']>(async () => ok(DEVICE)),
    update: vi.fn<WebPushApi['update']>(async (_endpoint, events) => ok({ ...DEVICE, events })),
    unregister: vi.fn<WebPushApi['unregister']>(async () => ok(undefined)),
    test: vi.fn<WebPushApi['test']>(async () => ok<WebPushTestResult>({ outcome: 'delivered' })),
  }
  const mount = vi.fn(async (_contribution: object) => async () => {})
  ctx.provide('remote', { $mount: mount, webPush })
  const withdraw = ctx.provide('remote.webPush', webPush)
  const list = createSnapshotStore<SessionListState>({ ids: [], byId: {}, phase: 'pending', projectionsBySession: {} })
  ctx.provide('sessions', { list })
  const openSession = vi.fn<(sessionId: SessionId) => void>()
  ctx.provide('uiWorkspace', { openSession })
  return { ctx, slots, locale, webPush, withdraw, mount, list, openSession }
}

interface Page {
  readonly href: string
  readonly userAgent: string
  /** The app's service worker; a page without one also lacks Web Push. */
  readonly worker?: FakeServiceWorker
}

/**
 * Stand in the browser globals the plugin reads: an installed app with Web Push when a service worker is given,
 * otherwise a browser tab without it.
 * @param options - launch address, user agent and service worker.
 * @returns the page's history double.
 */
function page(options: Page) {
  const history = { state: null, replaceState: vi.fn<History['replaceState']>() }
  vi.stubGlobal('location', { href: options.href })
  vi.stubGlobal('history', history)
  vi.stubGlobal('document', new FakeDocument())
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('matchMedia', () => ({ matches: options.worker !== undefined }))
  vi.stubGlobal('navigator', {
    userAgent: options.userAgent, language: 'en-US', maxTouchPoints: 5, standalone: false,
    ...options.worker === undefined ? {} : { serviceWorker: options.worker },
  })
  if (options.worker !== undefined) {
    vi.stubGlobal('PushManager', { supportedContentEncodings: ['aes128gcm'] })
    vi.stubGlobal('Notification', { permission: 'granted', maxActions: 2 })
  }
  return { history }
}

function face(entry: StoredEntry | undefined): NotificationsSectionInjected {
  const resolve = entry?.inject as (() => NotificationsSectionInjected) & NonNullable<StoredEntry['inject']> | undefined
  if (resolve === undefined) throw new Error('the Notifications page registered no inject face')
  return resolve()
}

describe('the Notifications page', () => {
  it('registers a localized settings section whose operations drive this browser\'s subscription and Host registration', async () => {
    const { ctx, slots, locale, webPush, mount } = await bench()
    const worker = new FakeServiceWorker()
    page({ href: SCOPE, userAgent: ANDROID_CHROME, worker })
    await ctx.plugin({ inject, apply }).await()
    expect(mount).toHaveBeenCalledExactlyOnceWith(contribution)
    const [entry] = slots.entries('settings.section')
    expect(entry?.component).toBe(NotificationsSection)
    expect(entry?.options).toMatchObject({ id: 'web-push', order: 5 })
    expect(entry?.locale).toBe('webPush')
    expect(resolveSlotLabel(entry?.options.label)).toBe(en.title)
    locale.setLocale('zh')
    expect(resolveSlotLabel(entry?.options.label)).toBe(zh.title)

    const operations = face(entry)
    const device = operations.hooks.device
    await vi.waitFor(() => { expect(device.getSnapshot()).toMatchObject({ phase: 'off', busy: false, decisions: true }) })
    expect(webPush.status).toHaveBeenCalledExactlyOnceWith(undefined)

    operations.enable()
    expect(worker.pushManager.subscribe).toHaveBeenCalledOnce()
    await vi.waitFor(() => { expect(device.getSnapshot()).toMatchObject({ phase: 'on', busy: false, test: { outcome: 'sent' } }) })
    expect(webPush.register).toHaveBeenCalledExactlyOnceWith({
      subscription: { endpoint: ENDPOINT, keys: KEYS }, maxActions: 2, locale: 'zh', label: 'Android Chrome', scope: SCOPE,
      events: { ...EVERY_KIND, finished: false },
    })
    expect(webPush.test).toHaveBeenCalledExactlyOnceWith(ENDPOINT)

    operations.setEvent('progress', false)
    await vi.waitFor(() => { expect(device.getSnapshot()).toMatchObject({ busy: false, device: { events: { progress: false } } }) })
    expect(webPush.update).toHaveBeenCalledExactlyOnceWith(ENDPOINT, { ...EVERY_KIND, progress: false })

    operations.sendTest()
    await vi.waitFor(() => { expect(webPush.test).toHaveBeenCalledTimes(2) })
    await vi.waitFor(() => { expect(device.getSnapshot().busy).toBe(false) })

    webPush.status.mockResolvedValueOnce(ok({ publicKey: HOST_KEY, device: DEVICE, deviceCount: 1, decisions: true }))
    operations.reload()
    await vi.waitFor(() => { expect(webPush.status).toHaveBeenLastCalledWith(ENDPOINT) })
    await vi.waitFor(() => { expect(device.getSnapshot()).toMatchObject({ phase: 'on', device: DEVICE, busy: false }) })

    operations.disable()
    await vi.waitFor(() => { expect(device.getSnapshot()).toMatchObject({ phase: 'off', device: undefined, busy: false }) })
    expect(webPush.unregister).toHaveBeenCalledExactlyOnceWith(ENDPOINT)
    expect(worker.subscription.unsubscribe).toHaveBeenCalledOnce()
  })

  it('formats delivery times in the interface language', async () => {
    const { ctx, slots, locale } = await bench()
    page({ href: SCOPE, userAgent: ANDROID_CHROME, worker: new FakeServiceWorker() })
    await ctx.plugin({ inject, apply }).await()
    const operations = face(slots.entries('settings.section')[0])
    const at = Date.UTC(2026, 11, 1, 21, 14)
    const english = new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'short' }).format(at)
    const chinese = new Intl.DateTimeFormat('zh', { dateStyle: 'short', timeStyle: 'short' }).format(at)
    expect(english).not.toBe(chinese)
    expect(operations.formatTime(at)).toBe(english)
    locale.setLocale('zh')
    expect(operations.formatTime(at)).toBe(chinese)
  })

  it('asks an iPhone browser tab to install the app without asking the Host', async () => {
    const { ctx, slots, webPush } = await bench()
    page({ href: SCOPE, userAgent: IPHONE_SAFARI })
    await ctx.plugin({ inject, apply }).await()
    const device = face(slots.entries('settings.section')[0]).hooks.device
    await vi.waitFor(() => { expect(device.getSnapshot()).toMatchObject({ phase: 'install', busy: false }) })
    expect(webPush.status).not.toHaveBeenCalled()
  })

  it('leaves with the webPush namespace and returns with it', async () => {
    const { ctx, slots, webPush, withdraw } = await bench()
    page({ href: SCOPE, userAgent: ANDROID_CHROME, worker: new FakeServiceWorker() })
    await ctx.plugin({ inject, apply }).await()
    await vi.waitFor(() => { expect(webPush.status).toHaveBeenCalledOnce() })
    withdraw()
    await vi.waitFor(() => { expect(slots.entries('settings.section')).toEqual([]) })
    ctx.provide('remote.webPush', webPush)
    await vi.waitFor(() => { expect(slots.entries('settings.section')).toHaveLength(1) })
    await vi.waitFor(() => { expect(webPush.status).toHaveBeenCalledTimes(2) })
  })

  it('removes the page and its copy, and stops publishing device results, when the plugin unloads', async () => {
    const { ctx, slots, locale, webPush } = await bench()
    page({ href: SCOPE, userAgent: ANDROID_CHROME, worker: new FakeServiceWorker() })
    const fiber = ctx.plugin({ inject, apply })
    await fiber.await()
    const operations = face(slots.entries('settings.section')[0])
    const device = operations.hooks.device
    await vi.waitFor(() => { expect(device.getSnapshot()).toMatchObject({ phase: 'off', busy: false }) })
    expect(locale.bind('webPush')('title')).toBe(en.title)
    const status = Promise.withResolvers<RemoteResult<WebPushStatus>>()
    webPush.status.mockReturnValueOnce(status.promise)
    operations.reload()
    await vi.waitFor(() => { expect(webPush.status).toHaveBeenCalledTimes(2) })
    const loading = device.getSnapshot()
    expect(loading.busy).toBe(true)
    await fiber.dispose()
    expect(slots.entries('settings.section')).toEqual([])
    expect(locale.bind('webPush')('title')).toBe('title')
    status.resolve(ok({ publicKey: HOST_KEY, device: DEVICE, deviceCount: 1, decisions: true }))
    await flush()
    expect(device.getSnapshot()).toBe(loading)
  })
})

describe('notification navigation', () => {
  it('opens the thread a notification names after the listing notification and closes the notifications of the thread on screen', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, list, openSession } = await bench()
    const worker = new FakeServiceWorker()
    const { history } = page({ href: `${SCOPE}?session=session-b`, userAgent: ANDROID_CHROME, worker })
    const fiber = ctx.plugin({ inject, apply })
    await fiber.await()
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', SCOPE)
    await flush()
    expect(openSession).not.toHaveBeenCalled()
    const restored = { [SESSION_A]: row(SESSION_A, { mainView: 1 }), [SESSION_B]: row(SESSION_B) }
    list.set({ ids: [SESSION_A, SESSION_B], byId: restored, phase: 'ready', projectionsBySession: {} })
    expect(openSession).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(openSession).toHaveBeenCalledExactlyOnceWith(SESSION_B) })
    await vi.waitFor(() => { expect(worker.closed).toEqual(tags(SESSION_A)) })
    list.set({ ...list.getSnapshot(), byId: { [SESSION_A]: row(SESSION_A), [SESSION_B]: row(SESSION_B, { mainView: 1 }) } })
    await vi.waitFor(() => { expect(worker.closed).toEqual([...tags(SESSION_A), ...tags(SESSION_B)]) })
    worker.post({ type: 'dsh:open-session', sessionId: 'session-z' })
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledExactlyOnceWith('[web-push] the notification names a thread this Host does not list:', 'session-z')
    })
    worker.post({ type: 'dsh:open-session', sessionId: 'session-a' })
    await vi.waitFor(() => { expect(openSession).toHaveBeenLastCalledWith(SESSION_A) })
    await fiber.dispose()
    worker.post({ type: 'dsh:open-session', sessionId: 'session-a' })
    list.set({ ...list.getSnapshot(), byId: { [SESSION_A]: row(SESSION_A, { mainView: 1 }), [SESSION_B]: row(SESSION_B) } })
    await flush()
    expect(openSession).toHaveBeenCalledTimes(2)
    expect(worker.closed).toEqual([...tags(SESSION_A), ...tags(SESSION_B)])
  })

  it('opens the thread a launch address names in a browser tab without a service worker', async () => {
    const { ctx, list, openSession } = await bench()
    list.set({ ids: [SESSION_A], byId: { [SESSION_A]: row(SESSION_A, { mainView: 1 }) }, phase: 'ready', projectionsBySession: {} })
    page({ href: `${SCOPE}?session=session-a`, userAgent: IPHONE_SAFARI })
    await ctx.plugin({ inject, apply }).await()
    await vi.waitFor(() => { expect(openSession).toHaveBeenCalledExactlyOnceWith(SESSION_A) })
  })
})

it('mounts the Remote but registers nothing in the desktop window', async () => {
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
  const { ctx, slots, locale, webPush, mount, openSession } = await bench()
  await ctx.plugin({ inject, apply }).await()
  expect(mount).toHaveBeenCalledExactlyOnceWith(contribution)
  expect(slots.entries('settings.section')).toEqual([])
  expect(locale.bind('webPush')('title')).toBe('title')
  expect(webPush.status).not.toHaveBeenCalled()
  expect(openSession).not.toHaveBeenCalled()
})
