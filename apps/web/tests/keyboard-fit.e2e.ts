// Web e2e scenario: an on-screen keyboard shrinks the application above it
// instead of panning it off the top of the screen. Chromium has no on-screen
// keyboard, so the page runs with a stand-in `visualViewport` that reports one
// the way iOS Safari does.
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const KEYBOARD_EXPECTED = join(fileURLToPath(new URL('./expected/keyboard-fit', import.meta.url)), 'keyboard.expected.md')
const MODE = webSnapshotMode()
/** iPhone 14/15 logical size. */
const PHONE = { width: 390, height: 844 } as const
/** An iPhone keyboard with its suggestion bar, in CSS pixels. */
const KEYBOARD_HEIGHT = 380

/** The stand-in keyboard the init script installs, as the page sees it. */
interface KeyboardStandIn {
  /** Open the keyboard at `height`, or close it with 0, panning the page the way iOS Safari does. */
  show(height: number): void
  /** The current page pan. */
  pan(): number
}

/**
 * Replace the visual viewport with one that reports an on-screen keyboard the
 * way iOS Safari does: the layout viewport keeps its height, the visual
 * viewport shrinks, and the page pans down by the keyboard height until
 * `scrollTo` moves it back. Chromium has no on-screen keyboard to emulate.
 */
function installKeyboardStandIn(): void {
  const native = window.visualViewport!
  const viewport = new EventTarget()
  let keyboard = 0
  let pan = 0
  for (const name of ['width', 'offsetLeft', 'pageLeft', 'scale'] as const) {
    Object.defineProperty(viewport, name, { get: () => native[name] })
  }
  Object.defineProperty(viewport, 'height', { get: () => native.height - keyboard })
  Object.defineProperty(viewport, 'offsetTop', { get: () => pan })
  Object.defineProperty(viewport, 'pageTop', { get: () => window.scrollY + pan })
  Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => viewport })
  const scrollTo = window.scrollTo.bind(window)
  window.scrollTo = ((...args: Parameters<typeof window.scrollTo>) => {
    pan = 0
    scrollTo(...args)
    viewport.dispatchEvent(new Event('scroll'))
  }) as typeof window.scrollTo
  const standIn: KeyboardStandIn = {
    show: (height) => {
      keyboard = height
      pan = height
      viewport.dispatchEvent(new Event('resize'))
    },
    pan: () => pan,
  }
  ;(window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard = standIn
}

/** Where the keyboard leaves the phone's application, as the browser resolved it. */
interface KeyboardGeometry {
  viewportMeta: string
  rootHeight: number
  frameBottom: number
  composerBottom: number
  frameTop: number
  pan: number
}

/**
 * Read the mount point, frame, and composer boxes and the page pan.
 * @param page - the page under test.
 * @returns the measured geometry.
 */
async function readKeyboardGeometry(page: Page): Promise<KeyboardGeometry> {
  return page.evaluate(() => {
    const box = (selector: string): DOMRect => {
      const element = document.querySelector(selector)
      if (element === null) throw new Error(`no ${selector}`)
      return element.getBoundingClientRect()
    }
    return {
      viewportMeta: document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '',
      rootHeight: Math.round(box('#root').height),
      frameBottom: Math.round(box('[data-sidebar-drawer]').bottom),
      composerBottom: Math.round(box('[data-composer-input]').bottom),
      frameTop: Math.round(box('[data-sidebar-drawer]').top),
      pan: (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.pan(),
    }
  })
}

describe('web e2e: an on-screen keyboard shrinks the phone application', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold()
    browser = await chromium.launch()
    // The workspace connects at a desktop width, where its controls are in the sidebar column.
    page = await newEnglishPage(browser)
    await page.setViewportSize({ width: 1280, height: 900 })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    await page.setViewportSize(PHONE)
    await page.addInitScript(installKeyboardStandIn)
    await page.reload({ waitUntil: 'load' })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    expect(tripwire.pageErrors).toEqual([])
  })

  it('shrinks the frame above an on-screen keyboard instead of panning it off the top', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-keyboard-fit'))
    await page.locator('[data-sidebar-drawer]').waitFor({ timeout: 30_000 })
    const composer = page.locator('[data-composer-input][contenteditable="true"]')
    await composer.click()

    await page.evaluate((height) => {
      (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(height)
    }, KEYBOARD_HEIGHT)
    const visible = PHONE.height - KEYBOARD_HEIGHT
    await expect.poll(async () => (await readKeyboardGeometry(page)).rootHeight, { timeout: 10_000 }).toBe(visible)
    const open = await readKeyboardGeometry(page)
    expect(open.viewportMeta).toContain('interactive-widget=resizes-content')
    expect(open.frameBottom).toBe(visible)
    expect(open.composerBottom).toBeLessThanOrEqual(visible)
    expect(open.frameTop).toBe(0)
    expect(open.pan).toBe(0)

    await page.evaluate(() => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(0) })
    await expect.poll(async () => (await readKeyboardGeometry(page)).rootHeight, { timeout: 10_000 }).toBe(PHONE.height)

    const golden = [
      `# Frame geometry under a ${String(KEYBOARD_HEIGHT)}px on-screen keyboard at the 390×844 phone viewport`,
      '',
      '- Viewport meta asks for a content resize: ' + String(open.viewportMeta.includes('interactive-widget=resizes-content')),
      '- Frame ends at the keyboard: ' + String(open.frameBottom === visible),
      '- Composer above the keyboard: ' + String(open.composerBottom <= visible),
      '- Frame starts at the top of the screen: ' + String(open.frameTop === 0),
      '- Page pan scrolled back to the top: ' + String(open.pan === 0),
      '- Full height after the keyboard closes: true',
    ].join('\n')
    await compareOrRefreshGolden(KEYBOARD_EXPECTED, golden, MODE)
  }, 90_000)
})
