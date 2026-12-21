// Offline application shell: same-origin GETs go to the network first and fall
// back to the last successful copy, so the page boots while the Host is
// unreachable. Host data is replayed by the client (api-gateway offline replay),
// not here; /api requests other than file reads, and event streams, pass through
// untouched.
//
// Web Push: the Host's `webPush` plugin sends one JSON message per push
// (WebPushMessage in @deepseek-ai/dsh-client-web-push/types). `show` replaces the
// thread's notification, `close` removes it, and a notification button answers
// a question or approval through the `webPush/answer` Remote method. Subscriptions
// at Apple's push service get declarative messages, which the system shows itself.
const CACHE = 'dsh-shell-v1'
const NETWORK_TIMEOUT_MS = 2500
// A proxy in front of a stopped Host answers with these instead of failing the request.
const GATEWAY_FAILURES = new Set([502, 503, 504])
// The page reads this query parameter on boot and opens that thread.
const SESSION_PARAM = 'session'

self.addEventListener('install', () => { self.skipWaiting() })
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()) })

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  // An event stream never ends, so copying it would hold its HTTP connection for
  // the worker's lifetime; six held connections stall every request to the Host.
  if (request.headers.get('accept')?.includes('text/event-stream')) return
  const url = new URL(request.url)
  const scope = new URL(self.registration.scope)
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return
  const path = url.pathname.slice(scope.pathname.length)
  if (path.startsWith('api/') && path !== 'api/file') return
  if (request.mode === 'navigate') {
    // A sign-in token redirect must reach the Host directly without cache intervention.
    if (url.searchParams.has('token')) return
    // The index is the only page; its query (a sign-in token or a thread to open) never selects content.
    if (path !== '' && path !== 'index.html') return
    event.respondWith(respond(event, request, scope.href, false))
    return
  }
  event.respondWith(respond(event, request, request.url, isImmutableAsset(path, url)))
})

// Vite content-hashed assets and revision-keyed plugin bundles never change at a given URL.
function isImmutableAsset(path, url) {
  if (path.startsWith('assets/')) return true
  return path.startsWith('plugins/') && url.searchParams.has('rev')
}

async function respond(event, request, key, immutable) {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(key)
  if (immutable && cached !== undefined) return cached
  // Abort timed-out fetches when a cached fallback exists so blackholed VPN/Host
  // connections cannot pile up and exhaust the browser's per-origin connection pool.
  const controller = cached === undefined ? undefined : new AbortController()
  const timer = controller === undefined ? undefined : setTimeout(() => { controller.abort() }, NETWORK_TIMEOUT_MS)
  try {
    const response = request.mode === 'navigate'
      ? await fetch(request.url, { credentials: 'same-origin', ...(controller === undefined ? {} : { signal: controller.signal }) })
      : await fetch(request, controller === undefined ? undefined : { signal: controller.signal })
    if (response.ok && response.type === 'basic' && !/\bno-store\b/i.test(response.headers.get('cache-control') ?? '')) {
      event.waitUntil(cache.put(key, response.clone()).catch(() => {}))
    }
    if (cached !== undefined && GATEWAY_FAILURES.has(response.status)) return cached
    return response
  } catch (error) {
    if (cached !== undefined) return cached
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

self.addEventListener('push', (event) => { event.waitUntil(receive(event.data)) })

async function receive(data) {
  let message
  try {
    message = data?.json()
  } catch {
    // A push must show a notification, so an unreadable payload shows one naming the Host.
    message = undefined
  }
  if (message?.v === 1 && message.type === 'close') {
    const shown = await self.registration.getNotifications({ tag: message.tag })
    for (const notification of shown) {
      if (message.interaction === undefined || notification.data?.interaction === message.interaction) notification.close()
    }
    // Chrome shows its own "updated in the background" notification after a push that leaves none.
    if (message.fallback !== undefined && (await self.registration.getNotifications()).length === 0 && !await appVisible()) {
      await self.registration.showNotification(message.fallback.title, notificationOptions({
        body: message.fallback.body, tag: message.tag, silent: true, data: { sessionId: message.sessionId },
      }))
    }
    return
  }
  // Apple's push service receives declarative messages, which a browser without
  // declarative support hands to this worker instead of showing them itself.
  if (message?.web_push === 8030 && typeof message.notification?.title === 'string') {
    const shown = message.notification
    const sessionId = new URL(shown.navigate, self.registration.scope).searchParams.get(SESSION_PARAM) ?? undefined
    await self.registration.showNotification(shown.title, notificationOptions({
      body: shown.body, tag: shown.tag, silent: shown.silent, data: { sessionId },
    }))
    return
  }
  if (message?.v !== 1 || message.type !== 'show') {
    await self.registration.showNotification(new URL(self.registration.scope).host, notificationOptions({}))
    return
  }
  // Progress is for a phone in a pocket; while the app is on screen it would only pile up in
  // the tray, and a push needs no notification while a page of the app is visible.
  if (message.silent && await appVisible()) return
  await self.registration.showNotification(message.title, notificationOptions({
    body: message.body,
    tag: message.tag,
    renotify: message.renotify,
    silent: message.silent,
    timestamp: message.timestamp,
    actions: message.actions,
    data: { sessionId: message.sessionId, interaction: message.interaction, answerFailure: message.answerFailure },
  }))
}

async function appVisible() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return windows.some(client => client.visibilityState === 'visible' && client.focused)
}

function notificationOptions(options) {
  const icon = new URL('icon-192.png', self.registration.scope).href
  const badge = new URL('notification-badge.png', self.registration.scope).href
  const shown = { icon, badge, data: {}, ...options }
  if (shown.actions === undefined) delete shown.actions
  if (shown.tag === undefined) delete shown.renotify
  return shown
}

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification
  const data = notification.data ?? {}
  notification.close()
  event.waitUntil(event.action !== '' && data.interaction !== undefined
    ? answer(notification, data, event.action)
    : openThread(data.sessionId))
})

async function answer(notification, data, action) {
  try {
    const subscription = await self.registration.pushManager.getSubscription()
    const response = await fetch(new URL('api/webPush/answer', self.registration.scope), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: crypto.randomUUID(),
        method: 'webPush/answer',
        payload: { args: { interaction: data.interaction, action, ...subscription === null ? {} : { endpoint: subscription.endpoint } } },
      }),
    })
    const envelope = response.ok ? await response.json() : undefined
    if (envelope?.result?.ok === true && envelope.result.value?.outcome === 'answered') return
  } catch {
    // An unreachable Host or a signed-out app leaves the answer unsent; the notification below says so.
  }
  await self.registration.showNotification(data.answerFailure?.title ?? notification.title, notificationOptions({
    body: data.answerFailure?.body ?? notification.body,
    tag: notification.tag,
    data: { sessionId: data.sessionId },
  }))
}

async function openThread(sessionId) {
  const scope = new URL(self.registration.scope)
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const open = windows.find(client => client.url.startsWith(scope.href))
  if (open !== undefined) {
    try {
      const focused = await open.focus()
      if (sessionId !== undefined) focused.postMessage({ type: 'dsh:open-session', sessionId })
      return
    } catch {
      // A window this worker may not focus is left alone; a new one opens the thread instead.
    }
  }
  const target = new URL(scope)
  if (sessionId !== undefined) target.searchParams.set(SESSION_PARAM, sessionId)
  await self.clients.openWindow(target.href)
}
