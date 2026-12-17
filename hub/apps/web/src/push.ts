// Lock notices by Web Push (owner decision D6 A): keeping this device's subscription registered at the hub.
import type { HubApi } from './api'
import type { PushEnv } from './deps'

/**
 * Re-sends this browser's subscription after every sign-in or app start, so the hub keeps it even when the browser
 * rotated the endpoint or the hub's push.json was restored from an older backup. Only acts when the browser already
 * has a subscription, i.e. the owner turned lock notices on here. When the hub's key changed (push.json replaced),
 * it tries to subscribe again with the new key; browsers that only allow that during a tap leave it off, and Settings
 * shows "Turn on" again.
 */
export async function syncPush(api: HubApi, env: PushEnv | undefined): Promise<'synced' | 'resubscribed' | 'skipped'> {
  if (!env || env.support() !== 'ready' || env.permission() !== 'granted') return 'skipped'
  const cur = await env.current().catch(() => null)
  if (!cur?.sub?.endpoint) return 'skipped'
  const info = await api.pushInfo().catch(() => undefined)
  if (!info?.enabled || !info.publicKey) return 'skipped'
  let sub = cur.sub
  let how: 'synced' | 'resubscribed' = 'synced'
  if (cur.serverKey && cur.serverKey !== info.publicKey) {
    try { sub = await env.subscribe(info.publicKey); how = 'resubscribed' } catch { return 'skipped' }
  }
  await api.pushSubscribe(sub)
  return how
}

/** base64url text to bytes (the VAPID key for pushManager.subscribe). */
export function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  const out = new Uint8Array(new ArrayBuffer(b.length))
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out
}

/** bytes to base64url text (to compare a subscription's applicationServerKey with the hub's). */
export function bytesToB64url(buf: ArrayBuffer | ArrayBufferView | null | undefined): string | undefined {
  if (!buf) return undefined
  const u = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  let s = ''
  for (const c of u) s += String.fromCharCode(c)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
