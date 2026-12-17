// Real browser implementations of AppDeps.
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import type { KV, NotifyEnv } from './auth'
import type { AppDeps, PushEnv } from './deps'
import { b64urlToBytes, bytesToB64url } from './push'

/** Must match DATA in public/sw.js (cached thread lists and events for offline reading). */
export const OFFLINE_CACHE = 'hub-data-v1'

const storage: KV = {
  get: (k) => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { localStorage.setItem(k, v) } catch { /* private mode */ } },
  del: (k) => { try { localStorage.removeItem(k) } catch { /* ignore */ } },
}

function notifyEnv(): NotifyEnv {
  const N = typeof Notification === 'function' ? Notification : undefined
  return {
    permission: () => (N ? N.permission : 'unsupported'),
    request: async () => (N ? await N.requestPermission() : 'unsupported'),
    hidden: () => document.visibilityState === 'hidden',
    show: async (title, body) => {
      const opts: NotificationOptions = { body, tag: 'hub-locked', icon: '/icon.svg', data: { url: '/' } }
      // Android Chrome only allows notifications through the service worker registration
      const reg = await navigator.serviceWorker?.getRegistration?.().catch(() => undefined)
      if (reg) return reg.showNotification(title, opts)
      if (N) new N(title, opts)
    },
    clear: () => {
      void navigator.serviceWorker?.getRegistration?.()
        .then((reg) => reg?.getNotifications({ tag: 'hub-locked' }))
        .then((ns) => { for (const n of ns ?? []) n.close() })
        .catch(() => {})
    },
  }
}

/** Web Push (lock notices, D6 A). iPhone/iPad have it only in a Home Screen app (iOS 16.4+). */
function pushEnv(): PushEnv {
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
  const ready = !!sw && typeof window.PushManager === 'function' && typeof Notification === 'function'
  const ua = navigator.userAgent
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
  // known up front, so a tap can go straight to pushManager.subscribe() (Safari allows it only during the tap)
  let reg: ServiceWorkerRegistration | undefined
  void sw?.getRegistration().then((r) => { reg = r }).catch(() => {})
  const registration = async (): Promise<ServiceWorkerRegistration> => {
    reg ??= await sw?.getRegistration()
    if (!reg) throw new Error('The app has not finished installing in this browser. Reload the page and try again.')
    return reg
  }
  return {
    support: () => (ready ? 'ready' : ios && !standalone ? 'needs-home-screen' : 'unsupported'),
    permission: () => (typeof Notification === 'function' ? Notification.permission : 'unsupported'),
    current: async () => {
      if (!ready) return null
      const s = await (await registration()).pushManager.getSubscription()
      return s ? { sub: s.toJSON(), serverKey: bytesToB64url(s.options.applicationServerKey) } : null
    },
    subscribe: async (publicKey) => {
      const r = reg ?? (await registration())
      const applicationServerKey = b64urlToBytes(publicKey)
      try {
        return (await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })).toJSON()
      } catch (e) {
        // a subscription made with another key (the hub's push.json was replaced) has to go first
        const old = await r.pushManager.getSubscription().catch(() => null)
        if (!old || bytesToB64url(old.options.applicationServerKey) === publicKey) throw e
        await old.unsubscribe()
        return (await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })).toJSON()
      }
    },
    unsubscribe: async () => {
      if (!ready) return
      const s = await (await registration()).pushManager.getSubscription().catch(() => null)
      if (s) await s.unsubscribe()
    },
  }
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text)
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  const ok = document.execCommand('copy')
  ta.remove()
  if (!ok) throw new Error('copy failed')
}

export function browserDeps(): AppDeps {
  return {
    base: '',
    origin: location.origin,
    fetch: (i, init) => fetch(i, init),
    WebSocket,
    storage,
    webauthn: {
      supported: () => typeof window.PublicKeyCredential === 'function',
      authenticate: async (o) => (await import('@simplewebauthn/browser')).startAuthentication({ optionsJSON: o as PublicKeyCredentialRequestOptionsJSON }),
      register: async (o) => (await import('@simplewebauthn/browser')).startRegistration({ optionsJSON: o as PublicKeyCredentialCreationOptionsJSON }),
    },
    notify: notifyEnv(),
    push: pushEnv(),
    copy: copyText,
    clearOfflineData: async () => {
      try { await caches.delete(OFFLINE_CACHE) } catch { /* no CacheStorage */ }
      navigator.serviceWorker?.controller?.postMessage({ t: 'clear-data' })
    },
    cacheThread: (m) => navigator.serviceWorker?.controller?.postMessage(m),
    userAgent: navigator.userAgent,
    touch: navigator.maxTouchPoints > 1,
    now: () => Date.now(),
    onPageEvent: (cb) => {
      const vis = () => { if (document.visibilityState === 'visible') cb('visible') }
      const online = () => cb('online')
      document.addEventListener('visibilitychange', vis)
      window.addEventListener('online', online)
      return () => { document.removeEventListener('visibilitychange', vis); window.removeEventListener('online', online) }
    },
    guardUnload: (on) => {
      window.onbeforeunload = on ? (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; return '' } : null
    },
  }
}
