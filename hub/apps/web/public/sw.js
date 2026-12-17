// Agent Hub service worker: caches the app shell and the events of threads the user viewed,
// so threads stay readable offline. Events are cached by the app (postMessage) and by
// network-first fetches of /api/threads/*/events.
const SHELL = 'hub-shell-v1'
const DATA = 'hub-data-v1'

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/', '/index.html', '/manifest.webmanifest', '/icon.svg'])).then(() => self.skipWaiting()))
})
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL && k !== DATA).map((k) => caches.delete(k)))).then(() => self.clients.claim()))
})

// The app posts {t:'cache-thread', threadId, events, thread} after loading a thread, and {t:'clear-data'} when
// the owner signs out or the session ends (cached thread data is dropped; the app shell stays).
self.addEventListener('message', (e) => {
  const m = e.data
  if (!m) return
  if (m.t === 'clear-data') { e.waitUntil(caches.delete(DATA)); return }
  if (m.t !== 'cache-thread') return
  e.waitUntil(caches.open(DATA).then((c) => c.put(`/__offline/thread/${encodeURIComponent(m.threadId)}`, new Response(JSON.stringify({ thread: m.thread, events: m.events }), { headers: { 'content-type': 'application/json' } }))))
})

// Lock notices pushed by the hub (owner decision D6 A). The payload is {t:'locked', reason:'restart'|'manual'} or
// {t:'test'}; the text shown is fixed here, so a push can never carry other wording. Must match LOCK_TITLE in auth.ts.
const NOTICE = {
  lockedTitle: 'Agent Hub is locked — sign in to unlock',
  restart: 'The hub restarted. Thread data stays encrypted until you enter your password.',
  manual: 'The hub was locked from another device. Thread data stays encrypted until you enter your password.',
  testTitle: 'Agent Hub test notice',
  test: 'Lock notices reach this device.',
}
self.addEventListener('push', (e) => {
  let m = {}
  try { m = (e.data && e.data.json()) || {} } catch { m = {} }
  const n = m.t === 'test' ? { title: NOTICE.testTitle, body: NOTICE.test, tag: 'hub-test' }
    : m.t === 'locked' ? { title: NOTICE.lockedTitle, body: m.reason === 'manual' ? NOTICE.manual : NOTICE.restart, tag: 'hub-locked' }
      : { title: 'Agent Hub', body: 'Open the app for details.', tag: 'hub-other' }
  // every push must show a notification (userVisibleOnly), or browsers revoke the subscription
  e.waitUntil(self.registration.showNotification(n.title, { body: n.body, tag: n.tag, icon: '/icon.svg', data: { url: '/' } }))
})
// The browser replaced the subscription (Firefox does this): subscribe again with the same key and tell the hub.
self.addEventListener('pushsubscriptionchange', (e) => {
  const key = e.oldSubscription && e.oldSubscription.options && e.oldSubscription.options.applicationServerKey
  if (!key) return
  e.waitUntil(self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
    .then((s) => fetch('/api/push/subscriptions', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: s.toJSON() }) }))
    .catch(() => {}))
})

// Lock notifications (shown by the app through the registration, or pushed): focus or open the app.
self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const url = (e.notification.data && e.notification.data.url) || '/'
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    for (const c of cs) if (new URL(c.url).origin === self.location.origin && 'focus' in c) return c.focus()
    return self.clients.openWindow ? self.clients.openWindow(url) : undefined
  }))
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/__offline/')) {
    e.respondWith(caches.open(DATA).then((c) => c.match(url.pathname)).then((r) => r || new Response('null', { status: 404 })))
    return
  }
  if (url.pathname.startsWith('/api/')) {
    // network-first for reads; cache thread list and event pages for offline reading
    if (url.pathname === '/api/threads' || url.pathname === '/api/machines' || /^\/api\/threads\/[^/]+(\/events)?$/.test(url.pathname)) {
      e.respondWith(fetch(req).then((r) => {
        if (r.ok) { const copy = r.clone(); caches.open(DATA).then((c) => c.put(req, copy)) }
        return r
      }).catch(() => caches.open(DATA).then((c) => c.match(req)).then((r) => r || new Response('[]', { status: 503, headers: { 'content-type': 'application/json' } }))))
    }
    return
  }
  if (url.pathname === '/ws' || url.pathname === '/mcp') return
  // navigations: network-first so a new deploy's index.html (new hashed asset names) is picked up;
  // cached index.html when offline
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put('/index.html', copy)) }
      return r
    }).catch(() => caches.match('/index.html')))
    return
  }
  // hashed assets and static files: cache-first, then network
  e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((r) => {
    if (r.ok && (url.pathname.startsWith('/assets/') || req.mode === 'navigate')) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(req, copy)) }
    return r
  }).catch(() => req.mode === 'navigate' ? caches.match('/index.html') : Response.error())))
})
