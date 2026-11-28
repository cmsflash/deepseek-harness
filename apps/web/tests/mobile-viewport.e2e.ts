// Web e2e scenario: at phone viewports the thread list and the conversation
// are two full-screen views, and the browser's back action leaves the top
// one. The fullscreen right panel is one more view a back action closes.
// Widths come from getBoundingClientRect through the real engine: jsdom
// resolves no layout, and the package specs cover the state transitions.
// The golden records viewport-relative facts, never installed-font pixels.
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const LAYOUT_EXPECTED = join(fileURLToPath(new URL('./expected/mobile-viewport', import.meta.url)), 'layout.expected.md')
const MODE = webSnapshotMode()
const PHONE = { width: 390, height: 844 } as const
const SMALL_PHONE = { width: 375, height: 812 } as const
const LANDSCAPE = { width: 844, height: 390 } as const

interface FrameGeometry {
  phoneView: boolean
  listShown: boolean
  listLeft: number
  listWidth: number
  centerLeft: number
  centerWidth: number
  documentScrollWidth: number
  viewportWidth: number
  backPresent: boolean
  depth: number
}

/** Read the frame's resolved geometry. */
async function readFrame(page: Page): Promise<FrameGeometry> {
  return page.evaluate(() => {
    const frame = document.querySelector('[class*="frame"]')
    if (frame === null) throw new Error('no frame element')
    const center = frame.querySelector('[class*="centerCol"]')
    if (center === null) throw new Error('no center column')
    const list = frame.querySelector('[class*="sidebarCol"]')
    if (list === null) throw new Error('no sidebar column')
    const listBox = list.getBoundingClientRect()
    const centerBox = center.getBoundingClientRect()
    const pageBox = (frame.querySelector('[data-thread-page]') ?? center).getBoundingClientRect()
    return {
      phoneView: frame.hasAttribute('data-phone-view'),
      listShown: !list.hasAttribute('inert'),
      listLeft: Math.round(listBox.left),
      listWidth: Math.round(listBox.width),
      centerLeft: Math.round(Math.max(centerBox.left, pageBox.left)),
      centerWidth: Math.round(centerBox.width),
      documentScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      backPresent: frame.querySelector('[class*="backButton"]') !== null,
      depth: (history.state as { dshPhoneDepth?: number } | null)?.dshPhoneDepth ?? 0,
    }
  })
}

/** Wait for a view transition to settle at the requested level. */
async function settledFrame(page: Page, listShown: boolean): Promise<FrameGeometry> {
  await expect.poll(async () => {
    const frame = await readFrame(page)
    return frame.listShown === listShown && (listShown
      ? frame.listLeft === 0 && frame.centerLeft >= frame.viewportWidth
      : frame.centerLeft === 0 && frame.listLeft < 0)
  }, { timeout: 10_000 }).toBe(true)
  return readFrame(page)
}

describe('web e2e: the phone view stack', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold()
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await page.setViewportSize({ width: 1280, height: 900 })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    expect(tripwire.pageErrors).toEqual([])
  })

  it('shows the thread list and the conversation as full-screen views and returns through back actions', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-mobile-viewport'))
    await page.setViewportSize(PHONE)
    await expect.poll(async () => (await readFrame(page)).phoneView, { timeout: 15_000 }).toBe(true)

    const thread = await settledFrame(page, false)
    expect(thread.centerWidth).toBe(PHONE.width)
    expect(thread.backPresent).toBe(true)
    expect(thread.depth).toBe(1)
    expect(thread.documentScrollWidth).toBe(thread.viewportWidth)
    // The back control sits on the header's control row, not below it.
    const rowCenters = await page.evaluate(() => [
      document.querySelector('[data-thread-page] [class*="backButton"]'),
      document.querySelector('[data-thread-page] header button'),
    ].map((control) => {
      const box = control?.getBoundingClientRect()
      return box === undefined ? null : box.top + box.height / 2
    }))
    expect(rowCenters[0]).not.toBeNull()
    expect(rowCenters[0]).toBe(rowCenters[1])

    await page.getByRole('button', { name: 'Back', exact: true }).click()
    const list = await settledFrame(page, true)
    expect(list.listWidth).toBe(PHONE.width)
    expect(list.centerLeft).toBeGreaterThanOrEqual(PHONE.width)
    expect(list.documentScrollWidth).toBe(list.viewportWidth)
    await expect.poll(async () => (await readFrame(page)).depth).toBe(0)

    await page.getByRole('button', { name: 'New session', exact: true }).first().click()
    expect((await settledFrame(page, false)).depth).toBe(1)
    await page.goBack()
    const popped = await settledFrame(page, true)

    const golden = [
      '# Frame geometry at the 390×844 phone viewport',
      '',
      '- Phone view stack active: ' + (thread.phoneView ? 'true' : 'false'),
      '- Conversation spans the viewport: ' + (thread.centerWidth === PHONE.width ? 'true' : 'false'),
      '- Thread list spans the viewport: ' + (list.listWidth === PHONE.width ? 'true' : 'false'),
      '- Back control returns to the list: ' + (list.listShown ? 'true' : 'false'),
      '- Browser back returns to the list: ' + (popped.listShown ? 'true' : 'false'),
      '- No horizontal page scroll: ' + (thread.documentScrollWidth === thread.viewportWidth && list.documentScrollWidth === list.viewportWidth ? 'true' : 'false'),
    ].join('\n').trimEnd()
    await compareOrRefreshGolden(LAYOUT_EXPECTED, golden, MODE)
  }, 90_000)

  it('opens the right panel over the conversation and closes it on a browser back action', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-mobile-viewport-rightbar'))
    await page.setViewportSize(PHONE)
    await expect.poll(async () => (await readFrame(page)).phoneView, { timeout: 15_000 }).toBe(true)
    if ((await readFrame(page)).listShown) await page.getByRole('button', { name: 'New session', exact: true }).first().click()
    await settledFrame(page, false)
    const panel = page.locator('[data-rightbar-col] [data-sidebar-right-panel]')
    await page.locator('[data-sidebar-right-expand]').click()
    await expect.poll(() => panel.getAttribute('data-sidebar-right-panel'), { timeout: 10_000 }).toBe('fullscreen')
    await expect.poll(async () => (await panel.boundingBox())?.x, { timeout: 10_000 }).toBeLessThanOrEqual(0)
    const box = await panel.boundingBox()
    // The docked composer can consume the bottom, and the shell permits a 1px border seam.
    expect(box?.x).toBeGreaterThanOrEqual(-1)
    expect(box?.x).toBeLessThanOrEqual(0)
    expect(box?.y).toBe(0)
    expect(box?.width).toBeGreaterThanOrEqual(PHONE.width)
    expect(box?.width).toBeLessThanOrEqual(PHONE.width + 1)
    expect((await readFrame(page)).documentScrollWidth).toBe(PHONE.width)
    await expect.poll(async () => (await readFrame(page)).depth, { timeout: 10_000 }).toBe(2)
    await page.goBack()
    await expect.poll(() => page.locator('[data-rightbar-col] [data-sidebar-right-open]').count(), { timeout: 10_000 }).toBe(0)
    const thread = await settledFrame(page, false)
    expect(thread.centerWidth).toBe(PHONE.width)
    expect(thread.depth).toBe(1)
  }, 60_000)

  it('holds the single-track layout on a smaller phone', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-mobile-viewport-small'))
    await page.setViewportSize(SMALL_PHONE)
    await expect.poll(async () => {
      const frame = await readFrame(page)
      return [frame.centerWidth, frame.listWidth]
    }, { timeout: 15_000 }).toEqual([SMALL_PHONE.width, SMALL_PHONE.width])
    const geometry = await readFrame(page)
    expect(geometry.phoneView).toBe(true)
    expect(geometry.listWidth).toBe(SMALL_PHONE.width)
    expect(geometry.documentScrollWidth).toBe(geometry.viewportWidth)
  }, 60_000)

  it('keeps the list or conversation and its history depth through rotation', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-mobile-viewport-rotation'))
    await page.setViewportSize(PHONE)
    await expect.poll(async () => (await readFrame(page)).phoneView, { timeout: 15_000 }).toBe(true)
    if (!(await readFrame(page)).listShown) await page.getByRole('button', { name: 'Back', exact: true }).click()
    await settledFrame(page, true)
    await expect.poll(async () => (await readFrame(page)).depth).toBe(0)
    const listHistoryLength = await page.evaluate(() => history.length)

    await page.setViewportSize(LANDSCAPE)
    await expect.poll(async () => {
      const frame = await readFrame(page)
      return [!frame.phoneView, frame.listWidth, frame.centerLeft]
    }, { timeout: 15_000 }).toEqual([true, 280, 280])
    await page.setViewportSize(PHONE)
    const list = await settledFrame(page, true)
    expect(list.depth).toBe(0)
    expect(await page.evaluate(() => history.length)).toBe(listHistoryLength)

    await page.getByRole('button', { name: 'New session', exact: true }).first().click()
    await settledFrame(page, false)
    await expect.poll(async () => (await readFrame(page)).depth).toBe(1)
    const conversationHistoryLength = await page.evaluate(() => history.length)
    await page.setViewportSize(LANDSCAPE)
    await expect.poll(async () => (await readFrame(page)).phoneView, { timeout: 15_000 }).toBe(false)
    await page.setViewportSize(PHONE)
    const conversation = await settledFrame(page, false)
    expect(conversation.centerWidth).toBe(PHONE.width)
    expect(conversation.depth).toBe(1)
    expect(await page.evaluate(() => history.length)).toBe(conversationHistoryLength)
  }, 90_000)

  it('returns to the column layout when the window widens back to desktop', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-mobile-viewport-restore'))
    await page.setViewportSize({ width: 1280, height: 900 })
    await expect.poll(async () => (await readFrame(page)).phoneView, { timeout: 15_000 }).toBe(false)
    const geometry = await readFrame(page)
    expect(geometry.listWidth).toBeGreaterThan(0)
    expect(geometry.centerLeft).toBe(geometry.listWidth)
    expect(geometry.centerWidth).toBeLessThan(1280)
    expect(geometry.backPresent).toBe(false)
  }, 60_000)
})
