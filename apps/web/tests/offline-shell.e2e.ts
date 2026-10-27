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
