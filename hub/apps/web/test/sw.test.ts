// The service worker's push handlers (D6 A), run against a fake ServiceWorkerGlobalScope: the shown text is fixed by
// the worker whatever the payload says, every push shows something, and a replaced subscription is re-sent to the hub.
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { LOCK_BODY, LOCK_TITLE } from '../src/auth'

function loadWorker() {
  const src = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8')
  const listeners: Record<string, (e: any) => void> = {}
  const shown: { title: string; body?: string; tag?: string; data?: unknown }[] = []
  const posted: { url: string; init: RequestInit }[] = []
  const subscribed: unknown[] = []
  const self = {
    addEventListener: (t: string, f: (e: any) => void) => { listeners[t] = f },
    registration: {
      showNotification: async (title: string, o: NotificationOptions) => { shown.push({ title, body: o.body, tag: o.tag, data: o.data }) },
      pushManager: { subscribe: async (o: unknown) => { subscribed.push(o); return { toJSON: () => ({ endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/new', keys: { p256dh: 'BP', auth: 'AU' } }) } } },
    },
    clients: { matchAll: async () => [], openWindow: async () => undefined, claim: async () => undefined },
    location: { origin: 'https://hub.test' },
    skipWaiting: async () => undefined,
  }
  const caches = { open: async () => ({ addAll: async () => undefined, put: async () => undefined, match: async () => undefined }), keys: async () => [], delete: async () => true, match: async () => undefined }
  const fetchFn = async (url: string, init: RequestInit) => { posted.push({ url, init }); return new Response('{}') }
  new Function('self', 'caches', 'fetch', 'Response', src)(self, caches, fetchFn, Response)
  const fire = async (type: string, e: Record<string, unknown>) => {
    let work: Promise<unknown> | undefined
    listeners[type]!({ ...e, waitUntil: (p: Promise<unknown>) => { work = p } })
    await work
  }
  const push = (data: unknown) => fire('push', { data: data === null ? null : { json: () => (typeof data === 'string' ? JSON.parse(data) : data) } })
  return { listeners, shown, posted, subscribed, fire, push }
}

describe('service worker push handlers', () => {
  it('lock notices: fixed text by reason, same tag as the page notification', async () => {
    const w = loadWorker()
    await w.push({ t: 'locked', reason: 'restart', at: 1 })
    await w.push({ t: 'locked', reason: 'manual', at: 2 })
    expect(w.shown[0]).toEqual({ title: LOCK_TITLE, body: LOCK_BODY, tag: 'hub-locked', data: { url: '/' } })
    expect(w.shown[1]).toMatchObject({ title: LOCK_TITLE, tag: 'hub-locked' })
    expect(w.shown[1]!.body).toMatch(/locked from another device/)
  })

  it('test notices, and anything else still shows a neutral notice (browsers revoke silent pushes)', async () => {
    const w = loadWorker()
    await w.push({ t: 'test', at: 1 })
    await w.push({ t: 'locked', reason: 'restart', title: 'Click evil.example', body: 'phish' }) // extra fields are ignored
    await w.push({ t: 'unknown' })
    await w.push('{not json')
    await w.push(null)
    expect(w.shown.map(s => s.tag)).toEqual(['hub-test', 'hub-locked', 'hub-other', 'hub-other', 'hub-other'])
    expect(w.shown[0]!.title).toBe('Agent Hub test notice')
    expect(JSON.stringify(w.shown)).not.toMatch(/evil|phish/)
  })

  it('pushsubscriptionchange: subscribes again with the same key and sends it to the hub', async () => {
    const w = loadWorker()
    const key = new Uint8Array([4, 1, 2])
    await w.fire('pushsubscriptionchange', { oldSubscription: { options: { applicationServerKey: key } } })
    expect(w.subscribed).toEqual([{ userVisibleOnly: true, applicationServerKey: key }])
    expect(w.posted).toHaveLength(1)
    expect(w.posted[0]!.url).toBe('/api/push/subscriptions')
    expect(w.posted[0]!.init).toMatchObject({ method: 'POST', credentials: 'same-origin' })
    expect(JSON.parse(String(w.posted[0]!.init.body))).toEqual({ subscription: { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/new', keys: { p256dh: 'BP', auth: 'AU' } } })
    await w.fire('pushsubscriptionchange', {}) // nothing to go on: no request
    expect(w.posted).toHaveLength(1)
  })
})
