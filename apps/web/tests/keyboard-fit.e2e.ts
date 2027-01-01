// Web e2e scenario: an on-screen keyboard shrinks the application above it
// instead of panning it off the top of the screen, and the composer leaves the
// layout while the keyboard serves another field in the conversation. Chromium
// has no on-screen keyboard, so the page runs with a stand-in `visualViewport`
// that reports one the way iOS Safari does, and a shorter viewport stands in
// for one that shortens the layout viewport.
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import {
  compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const EXPECTED_DIR = fileURLToPath(new URL('./expected/keyboard-fit', import.meta.url))
const KEYBOARD_EXPECTED = join(EXPECTED_DIR, 'keyboard.expected.md')
const FIELD_EXPECTED = join(EXPECTED_DIR, 'field.expected.md')
const FIELD_PLUGIN = fileURLToPath(new URL('./fixtures/plugins/fixture-keyboard-field', import.meta.url))
const FIELD_FIXTURE = createChatScrollFixture({ markerPrefix: 'KEYBOARD_FIELD', title: 'KEYBOARD_FIELD keyboard fixture', turns: 1 })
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
 * `scrollTo` moves it back. Chromium has no on-screen keyboard to emulate. A
 * resize of the page's own viewport reaches the stand-in as the browser's does.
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
  native.addEventListener('resize', () => { viewport.dispatchEvent(new Event('resize')) })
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
      frameBottom: Math.round(box('[data-phone-view]').bottom),
      composerBottom: Math.round(box('[data-composer-input]').bottom),
      frameTop: Math.round(box('[data-phone-view]').top),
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
    await page.locator('[data-phone-view]').waitFor({ timeout: 30_000 })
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

  it('docks the hero composer above the keyboard and keeps the command menu unclipped when the keyboard opens', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-keyboard-hero-menu'))
    await page.locator('[data-phone-view]').waitFor({ timeout: 30_000 })
    const launcher = page.locator('[data-composer-card] button[aria-haspopup="listbox"]')
    await launcher.click()
    const menu = page.locator('[data-trigger-menu]')
    await menu.waitFor({ timeout: 10_000 })

    // Keyboard opens after the menu mounts, as on iOS Safari when tapping `+` focuses the editor.
    await page.evaluate((height) => {
      (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(height)
    }, KEYBOARD_HEIGHT)
    const visible = PHONE.height - KEYBOARD_HEIGHT
    await expect.poll(async () => page.evaluate(() => {
      const card = document.querySelector<HTMLElement>('[data-composer-card]')!
      const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const overlay = document.querySelector<HTMLElement>('[data-trigger-menu]')!
      const cardRect = card.getBoundingClientRect()
      const scrollerRect = scroller.getBoundingClientRect()
      const menuRect = overlay.getBoundingClientRect()
      return {
        marked: document.documentElement.hasAttribute('data-onscreen-keyboard'),
        gapBelowCard: Math.round(window.visualViewport!.height - cardRect.bottom),
        menuClippedTop: menuRect.top < scrollerRect.top,
        menuAboveCard: menuRect.bottom <= cardRect.top,
        menuHeight: Math.round(menuRect.height),
      }
    }), { timeout: 10_000 }).toEqual(expect.objectContaining({
      marked: true,
      menuClippedTop: false,
      menuAboveCard: true,
    }))
    const layout = await page.evaluate(() => {
      const card = document.querySelector<HTMLElement>('[data-composer-card]')!
      return {
        gapBelowCard: Math.round(window.visualViewport!.height - card.getBoundingClientRect().bottom),
        rootHeight: Math.round(document.querySelector('#root')!.getBoundingClientRect().height),
      }
    })
    expect(layout.rootHeight).toBe(visible)
    expect(layout.gapBelowCard).toBeGreaterThanOrEqual(0)
    expect(layout.gapBelowCard).toBeLessThanOrEqual(16)

    await page.keyboard.press('Escape')
    await page.evaluate(() => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(0) })
    await expect.poll(async () => (await readKeyboardGeometry(page)).rootHeight, { timeout: 10_000 }).toBe(PHONE.height)
  }, 90_000)
})

/** The composer seat and the fixture field as the browser resolved them under the stand-in keyboard. */
interface FieldGeometry {
  /** The on-screen keyboard mark on the root element. */
  marked: boolean
  /** The composer seat takes part in layout. */
  seatShown: boolean
  /** The field lies wholly inside the part of the screen the keyboard leaves. */
  fieldVisible: boolean
  /** The field is the topmost element at its own center. */
  fieldOnTop: boolean
}

/**
 * Read the composer seat and the fixture field.
 * @param page - the page under test.
 * @returns the measured geometry.
 */
async function readFieldGeometry(page: Page): Promise<FieldGeometry> {
  return page.evaluate(() => {
    const seat = document.querySelector<HTMLElement>('[data-composer-seat]')!
    const field = document.querySelector<HTMLElement>('[data-fixture-keyboard-field] textarea')!
    const box = field.getBoundingClientRect()
    const visible = window.visualViewport!.height
    return {
      marked: document.documentElement.hasAttribute('data-onscreen-keyboard'),
      seatShown: getComputedStyle(seat).display !== 'none',
      fieldVisible: box.top >= 0 && box.bottom <= visible,
      fieldOnTop: document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === field,
    }
  })
}

describe('web e2e: an on-screen keyboard for a field outside the composer', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ profile: { packages: [{ dir: FIELD_PLUGIN, enabled: true }] } })
    await seedSession(scaffold, FIELD_FIXTURE.log, 'keyboard-field-web-e2e')
    browser = await chromium.launch()
    // A touch screen makes the primary pointer coarse, which a keyboard that shortens the layout viewport requires.
    page = await browser.newPage({ viewport: PHONE, hasTouch: true, locale: 'en-US', timezoneId: 'Asia/Shanghai' })
    tripwire = watchConsole(page)
    await page.addInitScript(installKeyboardStandIn)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    expect(tripwire.pageErrors).toEqual([])
  })

  it('takes the composer out of the layout while the keyboard serves the field, and brings it back', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-keyboard-field'))
    await page.getByRole('button', { name: 'Search sessions', exact: true }).click()
    await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(FIELD_FIXTURE.markers.user(1))
    const result = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
    await expect.poll(() => result.count(), { timeout: 60_000 }).toBe(1)
    await result.click()
    const tab = page.getByRole('tab', { name: 'Keyboard field', exact: true })
    if (await tab.isVisible()) await tab.click()
    else {
      await page.getByRole('button', { name: 'More conversation views', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Keyboard field' }).click()
    }
    const field = page.getByRole('textbox', { name: 'Fixture field', exact: true })
    await field.waitFor()
    // Resting on the scrollport floor, the field is under the composer.
    await field.evaluate((element) => { element.scrollIntoView({ block: 'end' }) })
    const covered = await page.evaluate(() => {
      const box = document.querySelector('[data-fixture-keyboard-field] textarea')!.getBoundingClientRect()
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('[data-composer-seat]') != null
    })
    expect(covered).toBe(true)

    await field.focus()
    await page.evaluate((height) => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(height) }, KEYBOARD_HEIGHT)
    await expect.poll(() => readFieldGeometry(page), { timeout: 10_000 })
      .toEqual({ marked: true, seatShown: false, fieldVisible: true, fieldOnTop: true })

    await field.blur()
    await page.evaluate(() => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(0) })
    await expect.poll(async () => (await readFieldGeometry(page)).seatShown, { timeout: 10_000 }).toBe(true)
    const restored = await readFieldGeometry(page)

    await field.focus()
    await page.setViewportSize({ width: PHONE.width, height: PHONE.height - KEYBOARD_HEIGHT })
    await expect.poll(() => readFieldGeometry(page), { timeout: 10_000 })
      .toEqual({ marked: true, seatShown: false, fieldVisible: true, fieldOnTop: true })
    await page.setViewportSize(PHONE)
    await expect.poll(async () => (await readFieldGeometry(page)).seatShown, { timeout: 10_000 }).toBe(true)
    const focusKept = await field.evaluate(element => element === document.activeElement)

    const composer = page.locator('[data-composer-input][contenteditable="true"]')
    await composer.focus()
    await page.evaluate((height) => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(height) }, KEYBOARD_HEIGHT)
    await expect.poll(async () => (await readFieldGeometry(page)).marked, { timeout: 10_000 }).toBe(true)
    const composerBox = (await composer.boundingBox())!
    const composerStays = (await readFieldGeometry(page)).seatShown && composerBox.y + composerBox.height <= PHONE.height - KEYBOARD_HEIGHT
    expect(composerStays).toBe(true)

    const golden = [
      `# The composer under a ${String(KEYBOARD_HEIGHT)}px on-screen keyboard that serves another field at the 390×844 phone viewport`,
      '',
      '- The composer covers the field on the scrollport floor before the keyboard opens: ' + String(covered),
      '- A keyboard over the visual viewport takes the composer out and leaves the field wholly visible on top: true',
      '- The composer returns when the field loses focus: ' + String(restored.seatShown && !restored.marked),
      '- A keyboard that shortens the layout viewport takes the composer out the same way: true',
      '- The composer returns when that keyboard closes with the field still focused: ' + String(focusKept),
      '- A composer that holds the focus stays above the keyboard: ' + String(composerStays),
    ].join('\n')
    await compareOrRefreshGolden(FIELD_EXPECTED, golden, MODE)
  }, 120_000)

  it('keeps an in-view field in place, aligns a covered field to the bottom of the view, and recovers from a jump to the top', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-keyboard-field-position'))
    await page.evaluate(() => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(0) })
    const field = page.getByRole('textbox', { name: 'Fixture field', exact: true })
    await field.blur()
    await expect.poll(async () => (await readFieldGeometry(page)).marked, { timeout: 10_000 }).toBe(false)

    // 1. Field already inside the post-keyboard view: opening the keyboard must not jump scrollTop.
    const beforeInView = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const target = document.querySelector<HTMLElement>('[data-fixture-keyboard-field] textarea')!
      scroller.scrollTop += target.getBoundingClientRect().top - 220
      return { scrollTop: scroller.scrollTop, top: Math.round(target.getBoundingClientRect().top) }
    })
    await field.focus()
    await page.evaluate((height) => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(height) }, KEYBOARD_HEIGHT)
    await expect.poll(async () => (await readFieldGeometry(page)).marked, { timeout: 10_000 }).toBe(true)
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
    }))
    const afterInView = await page.evaluate(() => ({
      scrollTop: document.querySelector<HTMLElement>('[data-conversation-scroll]')!.scrollTop,
      top: Math.round(document.querySelector<HTMLElement>('[data-fixture-keyboard-field] textarea')!.getBoundingClientRect().top),
    }))
    expect(afterInView).toEqual(beforeInView)

    // 2. Spurious jump to top during the settle window recovers back to the field instead of staying at 0.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(async () => page.evaluate(() => document.querySelector<HTMLElement>('[data-conversation-scroll]')!.scrollTop), { timeout: 10_000 })
      .toBe(beforeInView.scrollTop)

    // 3. Field outside the post-keyboard view aligns to the exact bottom of the scrollport.
    await field.blur()
    await page.evaluate(() => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(0) })
    await expect.poll(async () => (await readFieldGeometry(page)).marked, { timeout: 10_000 }).toBe(false)
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const target = document.querySelector<HTMLElement>('[data-fixture-keyboard-field] textarea')!
      scroller.scrollTop += target.getBoundingClientRect().top - 640
    })
    await field.focus()
    await page.evaluate((height) => { (window as { __dshKeyboard?: KeyboardStandIn }).__dshKeyboard!.show(height) }, KEYBOARD_HEIGHT)
    await expect.poll(async () => page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const target = document.querySelector<HTMLElement>('[data-fixture-keyboard-field] textarea')!
      const diff = Math.abs(target.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom)
      return diff <= 1 && target.getBoundingClientRect().bottom <= window.visualViewport!.height
    }), { timeout: 10_000 }).toBe(true)
  }, 90_000)
})
