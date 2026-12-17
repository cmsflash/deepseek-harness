// Everything the app needs from the browser, injected so components run under tests with fakes.
// The real implementations are in browser.ts.
import type { FetchLike } from './api'
import type { KV, NotifyEnv } from './auth'

export interface WebAuthnDeps {
  supported(): boolean
  /** @simplewebauthn/browser startAuthentication({ optionsJSON }) */
  authenticate(optionsJSON: unknown): Promise<unknown>
  /** @simplewebauthn/browser startRegistration({ optionsJSON }) */
  register(optionsJSON: unknown): Promise<unknown>
}

/** This browser's subscription as PushSubscription.toJSON() gives it. */
export interface PushSubJSON { endpoint?: string; expirationTime?: number | null; keys?: Record<string, string> }

/** Web Push in this browser, for the hub's lock notice (owner decision D6 A). */
export interface PushEnv {
  /** 'ready': can subscribe; 'needs-home-screen': iPhone/iPad outside a Home Screen app; 'unsupported' */
  support(): 'ready' | 'needs-home-screen' | 'unsupported'
  permission(): NotificationPermission | 'unsupported'
  /** this browser's subscription and the VAPID key it was made with (base64url), or null */
  current(): Promise<{ sub: PushSubJSON; serverKey?: string } | null>
  /** subscribes with the hub's VAPID key (the browser asks for notification permission if needed). Call it first
   *  thing in a tap handler: Safari only allows it during the tap. Replaces a subscription made with another key. */
  subscribe(publicKey: string): Promise<PushSubJSON>
  unsubscribe(): Promise<void>
}

export interface AppDeps {
  /** URL prefix for REST calls: '' (same origin) in the browser */
  base: string
  /** page origin, e.g. "https://hub.example.com": the /ws URL and the `hubd pair --hub` hint */
  origin: string
  fetch: FetchLike
  WebSocket: new (url: string) => WebSocket
  storage: KV
  webauthn: WebAuthnDeps
  notify?: NotifyEnv
  push?: PushEnv
  copy?: (text: string) => Promise<void>
  clearOfflineData?: () => Promise<void>
  /** hand the last-viewed thread to the service worker for offline reading */
  cacheThread?: (msg: unknown) => void
  userAgent: string
  touch?: boolean
  now: () => number
  /** page became visible again / browser came back online; returns an unsubscribe */
  onPageEvent?: (cb: (e: 'visible' | 'online') => void) => () => void
  /** warn before leaving the page (while the one-time recovery key is on screen) */
  guardUnload?: (on: boolean) => void
}
