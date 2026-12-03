// @vitest-environment jsdom
/**
 * Push support, permission, notification buttons, the service worker registration and the device label as the
 * running browser reports them.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { PushRegistration } from '../src/client/device.ts'
import { browserPushEnvironment, deviceLabel } from '../src/client/environment.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const UA = {
  iPhoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
  iPhoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  iPhoneFirefox: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
  iPodSafari: 'Mozilla/5.0 (iPod touch; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1',
  iPadSafari: 'Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15',
  macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  androidChrome: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  androidSamsung: 'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  androidFirefox: 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
  androidEdge: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.2903.87',
  androidOpera: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 OPR/86.0.4363.59',
  iPhoneEdge: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/131.2903.86 '
    + 'Mobile/15E148 Safari/605.1.15',
  iPhoneOpera: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OPT/5.1.0 Mobile/15E148',
  windowsEdge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  windowsOpera: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/116.0.0.0',
  windowsFirefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  linuxChrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  chromeOS: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  unknown: 'curl/8.5.0',
} as const

/** The service worker registration face the environment reads and returns. */
interface WorkerRegistration extends PushRegistration {
  readonly active: object | null
}

/** The service worker container face the environment reads. */
interface WorkerContainer {
  getRegistration(): Promise<WorkerRegistration | undefined>
  readonly ready: Promise<WorkerRegistration>
}

function workerRegistration(active: boolean): WorkerRegistration {
  return {
    scope: 'https://dsh.example/app/',
    active: active ? {} : null,
    pushManager: { getSubscription: async () => null, subscribe: () => Promise.reject(new Error('this suite never subscribes')) },
  }
}

function container(registration?: WorkerRegistration, ready: Promise<WorkerRegistration> = new Promise(() => {})): WorkerContainer {
  return { getRegistration: async () => registration, ready }
}

/** What one browser reports; an omitted API is absent. */
interface Browser {
  readonly userAgent: string
  readonly maxTouchPoints?: number
  /** Whether `(display-mode: standalone)` matches. */
  readonly displayStandalone?: boolean
  /** Safari's `navigator.standalone`. */
  readonly standalone?: boolean
  readonly serviceWorker?: WorkerContainer
  readonly secure?: boolean
  readonly pushManager?: boolean
  readonly notification?: { permission: NotificationPermission; readonly maxActions?: number }
}

function stubNavigator(name: string, value: unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, name)
  Object.defineProperty(navigator, name, { configurable: true, value })
  onTestFinished(() => {
    if (descriptor === undefined) Reflect.deleteProperty(navigator, name)
    else Object.defineProperty(navigator, name, descriptor)
  })
}

function browser(options: Browser): void {
  stubNavigator('userAgent', options.userAgent)
  stubNavigator('maxTouchPoints', options.maxTouchPoints ?? 0)
  if (options.standalone !== undefined) stubNavigator('standalone', options.standalone)
  if (options.serviceWorker !== undefined) stubNavigator('serviceWorker', options.serviceWorker)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(display-mode: standalone)' && options.displayStandalone === true }))
  vi.stubGlobal('isSecureContext', options.secure ?? true)
  if (options.pushManager === true) vi.stubGlobal('PushManager', { supportedContentEncodings: ['aes128gcm'] })
  if (options.notification !== undefined) vi.stubGlobal('Notification', options.notification)
}

describe('push support', () => {
  it('lets a secure page with a service worker, push and notifications subscribe', () => {
    const notification: { permission: NotificationPermission; maxActions: number } = { permission: 'default', maxActions: 2 }
    browser({ userAgent: UA.androidChrome, maxTouchPoints: 5, serviceWorker: container(), pushManager: true, notification })
    const environment = browserPushEnvironment(() => 'fr')
    expect(environment).toMatchObject({ unsupported: undefined, maxActions: 2, label: 'Android Chrome' })
    expect(environment.locale()).toBe('fr')
    expect(environment.permission()).toBe('default')
    notification.permission = 'granted'
    expect(environment.permission()).toBe('granted')
  })

  it.each([
    ['an iPhone browser tab', { userAgent: UA.iPhoneSafari, maxTouchPoints: 5 }, 'install'],
    ['an iPad browser tab with a desktop user agent', { userAgent: UA.macSafari, maxTouchPoints: 5 }, 'install'],
    ['an iPhone Home Screen app without Web Push', { userAgent: UA.iPhoneSafari, maxTouchPoints: 5, displayStandalone: true, serviceWorker: container() }, 'browser'],
    ['an iPhone Home Screen app reporting navigator.standalone', { userAgent: UA.iPhoneSafari, maxTouchPoints: 5, standalone: true }, 'browser'],
    ['a Mac browser without Web Push', { userAgent: UA.macSafari, serviceWorker: container() }, 'browser'],
    ['a page served over plain HTTP', {
      userAgent: UA.androidChrome, maxTouchPoints: 5, secure: false, serviceWorker: container(), pushManager: true, notification: { permission: 'default' },
    }, 'browser'],
    ['a browser without notifications', { userAgent: UA.linuxChrome, serviceWorker: container(), pushManager: true }, 'browser'],
    ['a browser without service workers', { userAgent: UA.windowsFirefox, pushManager: true, notification: { permission: 'default' } }, 'browser'],
  ] satisfies [string, Browser, 'install' | 'browser'][])('reports %s as unable to subscribe for reason %s', (_case, options, unsupported) => {
    browser(options)
    expect(browserPushEnvironment(() => 'en').unsupported).toBe(unsupported)
  })

  it('denies notifications and shows no buttons without the Notification API', () => {
    browser({ userAgent: UA.iPhoneSafari, maxTouchPoints: 5 })
    const environment = browserPushEnvironment(() => 'en')
    expect(environment.permission()).toBe('denied')
    expect(environment.maxActions).toBe(0)
    expect(environment.label).toBe('iPhone Safari')
  })

  it('shows no buttons where notifications report no action limit', () => {
    browser({
      userAgent: UA.macSafari, serviceWorker: container(), pushManager: true, notification: { permission: 'granted' },
    })
    const environment = browserPushEnvironment(() => 'en')
    expect(environment).toMatchObject({ unsupported: undefined, maxActions: 0, label: 'Mac Safari' })
    expect(environment.permission()).toBe('granted')
  })

  it('names a touch Mac user agent as an iPad', () => {
    browser({ userAgent: UA.macSafari, maxTouchPoints: 5 })
    expect(browserPushEnvironment(() => 'en').label).toBe('iPad Safari')
  })
})

describe('service worker registration', () => {
  it('returns the registration whose worker is already active without waiting', async () => {
    const active = workerRegistration(true)
    browser({ userAgent: UA.androidChrome, serviceWorker: container(active) })
    vi.useFakeTimers()
    await expect(browserPushEnvironment(() => 'en').registration()).resolves.toBe(active)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['a worker that is still installing', workerRegistration(false)],
    ['no worker registered yet', undefined],
  ])('waits for %s to become ready', async (_case, current) => {
    const ready = Promise.withResolvers<WorkerRegistration>()
    browser({ userAgent: UA.androidChrome, serviceWorker: container(current, ready.promise) })
    vi.useFakeTimers()
    const settled = vi.fn<(registration: PushRegistration | undefined) => void>()
    const waiting = browserPushEnvironment(() => 'en').registration().then(settled)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(settled).not.toHaveBeenCalled()
    const activated = workerRegistration(true)
    ready.resolve(activated)
    await waiting
    expect(settled).toHaveBeenCalledExactlyOnceWith(activated)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives up after 10 seconds when no worker becomes ready', async () => {
    browser({ userAgent: UA.androidChrome, serviceWorker: container() })
    vi.useFakeTimers()
    const settled = vi.fn<(registration: PushRegistration | undefined) => void>()
    const waiting = browserPushEnvironment(() => 'en').registration().then(settled)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await waiting
    expect(settled).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('device label', () => {
  it.each([
    [UA.iPhoneSafari, true, 'iPhone Safari'],
    [UA.iPhoneChrome, true, 'iPhone Chrome'],
    [UA.iPhoneFirefox, true, 'iPhone Firefox'],
    [UA.iPodSafari, true, 'iPhone Safari'],
    [UA.iPadSafari, true, 'iPad Safari'],
    [UA.macSafari, true, 'iPad Safari'],
    [UA.macSafari, false, 'Mac Safari'],
    [UA.macChrome, false, 'Mac Chrome'],
    [UA.androidChrome, false, 'Android Chrome'],
    [UA.androidSamsung, false, 'Android Samsung Internet'],
    [UA.androidFirefox, false, 'Android Firefox'],
    [UA.androidEdge, false, 'Android Edge'],
    [UA.androidOpera, false, 'Android Opera'],
    [UA.iPhoneEdge, true, 'iPhone Edge'],
    [UA.iPhoneOpera, true, 'iPhone Opera'],
    [UA.windowsEdge, false, 'Windows Edge'],
    [UA.windowsOpera, false, 'Windows Opera'],
    [UA.windowsFirefox, false, 'Windows Firefox'],
    [UA.linuxChrome, false, 'Linux Chrome'],
    [UA.chromeOS, false, 'ChromeOS Chrome'],
    [UA.unknown, false, 'Device browser'],
  ])('names %s (Apple touch device: %s) as %s', (userAgent, apple, label) => {
    expect(deviceLabel(userAgent, apple)).toBe(label)
  })
})
