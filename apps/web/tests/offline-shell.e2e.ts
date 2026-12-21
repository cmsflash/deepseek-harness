/** Offline application shell (`apps/web/public/sw.js`) under the shipped Web profile. */
import { chromium } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const EVENTS_PATH = '/offline-shell-test/events'

it('opens an event stream from a page the offline shell controls', async () => {
  const scaffold = await launchWebScaffold()
  onTestFinished(() => scaffold.close())
  // The shipped page streams over the Gateway WebSocket, so the Host serves an event stream for this test.
  scaffold.ctx.effect(() => scaffold.ctx.webServer.register({
    kind: 'exact',
    path: EVENTS_PATH,
    handler: (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(': open\n\n')
    },
  }), 'offline shell test event stream')
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-offline-shell-event-stream'))
  // The page installs its offline shell only outside WebDriver automation.
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true })
  })

  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  await page.reload({ waitUntil: 'load' })
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true)

  const state = await page.evaluate(path => new Promise<string>((resolve) => {
    const source = new EventSource(new URL(path, document.baseURI))
    const timer = setTimeout(() => { source.close(); resolve('still connecting') }, 5_000)
    source.addEventListener('open', () => {
      clearTimeout(timer)
      source.close()
      resolve('open')
    })
  }), EVENTS_PATH.slice(1))
  expect(state).toBe('open')
})

it('stays responsive offline with a large legacy control record and recovers promptly on manual reconnect', async () => {
  const scaffold = await launchWebScaffold()
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-offline-legacy-record-resume'))

  let down = false
  const sockets: Array<{ close(options?: { code?: number; reason?: string }): Promise<void> }> = []
  await page.routeWebSocket('**/api/remote.mux', (client) => {
    if (down) {
      void client.close({ code: 1006, reason: 'test offline' })
      return
    }
    const server = client.connectToServer()
    sockets.push(client)
    client.onMessage((message) => { server.send(message) })
    server.onMessage((message) => { client.send(message) })
  })
  await page.route('**/api/**', async (route) => {
    if (down) {
      await route.fulfill({ status: 502, body: 'Bad Gateway' })
      return
    }
    await route.continue()
  })

  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  // Wait until OfflineReplay persists both $events and session/control records.
  await expect.poll(() => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('dsh-offline-replay')
      req.onsuccess = () => { resolve(req.result) }
      req.onerror = () => { reject(req.error ?? new Error('idb open failed')) }
    })
    try {
      if (!db.objectStoreNames.contains('records')) return 0
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = db.transaction('records', 'readonly').objectStore('records').getAllKeys()
        req.onsuccess = () => { resolve(req.result) }
        req.onerror = () => { reject(req.error ?? new Error('idb keys failed')) }
      })
      return keys.filter(k => typeof k === 'string' && (k.startsWith('stream $events ') || k.startsWith('stream session/control '))).length
    } finally {
      db.close()
    }
  }), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)

  // Inflate the stored session/control record with 3,000 legacy projection frames.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('dsh-offline-replay')
      req.onsuccess = () => { resolve(req.result) }
      req.onerror = () => { reject(req.error ?? new Error('idb open failed')) }
    })
    try {
      const store = db.transaction('records', 'readwrite').objectStore('records')
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = store.getAllKeys()
        req.onsuccess = () => { resolve(req.result) }
        req.onerror = () => { reject(req.error ?? new Error('idb keys failed')) }
      })
      const controlKey = keys.find(k => typeof k === 'string' && k.startsWith('stream session/control '))
      if (controlKey === undefined) throw new Error('missing session/control record')
      const existing = await new Promise<unknown[]>((resolve, reject) => {
        const req = store.get(controlKey)
        req.onsuccess = () => { resolve(req.result as unknown[]) }
        req.onerror = () => { reject(req.error ?? new Error('idb get failed')) }
      })
      const extra = Array.from({ length: 3_000 }, (_, i) => ({
        type: 'projection',
        sessionId: 'legacy-session',
        seq: i + 1,
        changes: [{ key: 'title', val: `Turn ${String(i + 1)}` }],
      }))
      await new Promise<void>((resolve, reject) => {
        const req = store.put([...existing, ...extra], controlKey)
        req.onsuccess = () => { resolve() }
        req.onerror = () => { reject(req.error ?? new Error('idb put failed')) }
      })
    } finally {
      db.close()
    }
  })

  // Simulate Host returning 502 and dropping sockets; the page must enter offline mode without freezing.
  const start = Date.now()
  down = true
  for (const socket of sockets.splice(0)) await socket.close({ code: 1006, reason: 'test offline' }).catch(() => undefined)
  const offlinePill = page.getByRole('button', { name: 'Offline, reconnect now' })
  await offlinePill.waitFor({ timeout: 15_000 })
  // Confirm the main thread paints a frame promptly rather than freezing in a replay storm.
  const frameMs = await page.evaluate(() => new Promise<number>((resolve) => {
    const t0 = performance.now()
    requestAnimationFrame(() => { resolve(performance.now() - t0) })
  }))
  expect(frameMs).toBeLessThan(1_000)
  expect(Date.now() - start).toBeLessThan(10_000)

  // Restore the Host and click the Offline pill: probes and reconnects immediately without waiting 5s.
  down = false
  const recoveryStart = Date.now()
  await offlinePill.click()
  await offlinePill.waitFor({ state: 'detached', timeout: 10_000 })
  expect(Date.now() - recoveryStart).toBeLessThan(4_000)
})
