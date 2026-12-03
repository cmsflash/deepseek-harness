/** The browser's push, notification and service worker facts, read once per page. */
import type { PushEnvironment, PushRegistration } from './device.ts'

/** Longest wait for the app's service worker to activate before the page counts as unable to subscribe. */
const WORKER_READY_MS = 10_000

/**
 * Read this page's push support and capabilities.
 * @param locale - reads the interface language at registration.
 * @returns the environment of the running browser.
 */
export function browserPushEnvironment(locale: () => string): PushEnvironment {
  const userAgent = navigator.userAgent
  const apple = /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && navigator.maxTouchPoints > 1)
  const standalone = matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { readonly standalone?: boolean }).standalone === true
  const capable = 'serviceWorker' in navigator && window.isSecureContext && 'PushManager' in window && 'Notification' in window
  const unsupported = capable ? undefined : apple && !standalone ? 'install' : 'browser'
  const notification = 'Notification' in window ? Notification as typeof Notification & { readonly maxActions?: number } : undefined
  return {
    unsupported,
    permission: () => notification?.permission ?? 'denied',
    registration: () => workerRegistration(),
    maxActions: notification?.maxActions ?? 0,
    label: deviceLabel(userAgent, apple),
    locale,
  }
}

async function workerRegistration(): Promise<PushRegistration | undefined> {
  const existing = await navigator.serviceWorker.getRegistration()
  if (existing?.active != null) return existing
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => { resolve(undefined) }, WORKER_READY_MS) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Name the device by platform and browser for the Host's records.
 * @param userAgent - the browser's user agent string.
 * @param apple - whether the device is an iPhone or iPad.
 * @returns for example `Android Chrome` or `iPhone Safari`.
 */
export function deviceLabel(userAgent: string, apple: boolean): string {
  const platform = /iPad/.test(userAgent) || (apple && /Macintosh/.test(userAgent)) ? 'iPad'
    : /iPhone|iPod/.test(userAgent) ? 'iPhone'
      : /Android/.test(userAgent) ? 'Android'
        : /Macintosh|Mac OS X/.test(userAgent) ? 'Mac'
          : /Windows/.test(userAgent) ? 'Windows'
            : /CrOS/.test(userAgent) ? 'ChromeOS'
              : /Linux/.test(userAgent) ? 'Linux' : 'Device'
  const browser = /SamsungBrowser/.test(userAgent) ? 'Samsung Internet'
    : /Edg(?:A|iOS)?\//.test(userAgent) ? 'Edge'
      : /OPR\/|OPT\//.test(userAgent) ? 'Opera'
        : /Firefox\/|FxiOS/.test(userAgent) ? 'Firefox'
          : /Chrome\/|CriOS/.test(userAgent) ? 'Chrome'
            : /Safari\//.test(userAgent) ? 'Safari' : 'browser'
  return `${platform} ${browser}`
}
