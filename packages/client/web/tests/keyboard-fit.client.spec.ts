// @vitest-environment jsdom
/**
 * The on-screen keyboard fit, driven through a stand-in visual viewport and the
 * frame scheduling seam: each keyboard state and every frame is the test's
 * decision.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  installKeyboardFit, KEYBOARD_FIT_PROPERTY, ONSCREEN_KEYBOARD_ATTRIBUTE, type KeyboardFitOptions,
} from '../src/keyboard-fit.ts'

/** The layout viewport height the root element reports, in CSS pixels. */
const LAYOUT_HEIGHT = 664
/** The layout viewport width the root element reports, in CSS pixels. */
const LAYOUT_WIDTH = 390

/** A visual viewport whose geometry the test sets. */
class StubViewport extends EventTarget {
  height = LAYOUT_HEIGHT
  scale = 1
  offsetTop = 0
}

const win = document.defaultView!
let viewport: StubViewport
let layout: { width: number; height: number }
let coarsePointer: boolean
let container: HTMLDivElement
let frames: (() => void)[]
let timers: { callback: () => void; ms: number; cancelled: boolean }[]
let scrollTo: MockInstance<Window['scrollTo']>
/** Every fit a test installed; the window and document listeners outlive a test unless disposed. */
const installed: (() => void)[] = []

/**
 * Install a fit that the suite disposes after the test.
 * @param options - the fit's options; the queued frame seam unless replaced.
 * @returns the fit's disposer.
 */
function install(options: KeyboardFitOptions = { container, scheduleFrame, scheduleTimer }): () => void {
  const stop = installKeyboardFit(options)
  installed.push(stop)
  return stop
}

/** The frame seam: queue each frame until the test runs it. */
function scheduleFrame(frame: () => void): () => void {
  frames.push(frame)
  return () => { frames = frames.filter(queued => queued !== frame) }
}

/** The timer seam: queue each timer until the test fires or cancels it. */
function scheduleTimer(callback: () => void, ms: number): () => void {
  const entry = { callback, ms, cancelled: false }
  timers.push(entry)
  return () => {
    entry.cancelled = true
    timers = timers.filter(queued => queued !== entry)
  }
}

/** Run every queued frame. */
function runFrames(): void {
  for (const frame of frames.splice(0)) frame()
}

/** Run every queued timer. */
function runTimers(): void {
  for (const timer of timers.splice(0)) {
    if (!timer.cancelled) timer.callback()
  }
}

/** The height the fit currently publishes, or `''` while the mount point keeps its full height. */
function fitHeight(): string {
  return document.documentElement.style.getPropertyValue(KEYBOARD_FIT_PROPERTY)
}

/** Set the window's vertical scroll position. */
function scrollWindow(top: number): void {
  Object.defineProperty(win, 'scrollY', { configurable: true, writable: true, value: top })
}

/**
 * Report a visual viewport change the way a browser opening or closing a keyboard does.
 * @param height - the visible height.
 * @param offsetTop - how far the browser panned the visual viewport down.
 */
function keyboard(height: number, offsetTop = 0): void {
  viewport.height = height
  viewport.offsetTop = offsetTop
  viewport.dispatchEvent(new Event('resize'))
}

/** Focus a new text field appended to `parent`. */
function focusField(parent: HTMLElement): HTMLTextAreaElement {
  const field = document.createElement('textarea')
  parent.append(field)
  field.focus()
  return field
}

/**
 * Focus `element` after appending it to `parent`, recording its `scrollIntoView` calls.
 * @returns the element and its `scrollIntoView` record.
 */
function focusRevealable<E extends HTMLElement | SVGElement>(parent: HTMLElement, element: E) {
  const reveal = vi.fn<(options?: ScrollIntoViewOptions) => void>()
  Object.defineProperty(element, 'scrollIntoView', { configurable: true, value: reveal })
  parent.append(element)
  element.focus()
  return { element, reveal }
}

/** Create a vertical scroll container with jsdom-backed geometry and clamped `scrollTop`. */
function createScroller(parent: HTMLElement, config: {
  readonly top: number
  height: number
  readonly scrollHeight: number
  scrollTop?: number
  readonly overflowY?: string
}) {
  const scroller = document.createElement('div')
  scroller.style.overflowY = config.overflowY ?? 'auto'
  let top = config.scrollTop ?? 0
  const max = (): number => Math.max(0, config.scrollHeight - config.height)
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => config.height })
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => config.scrollHeight })
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => { top = Math.max(0, Math.min(value, max())) },
  })
  Object.defineProperty(scroller, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top: config.top,
      bottom: config.top + config.height,
      height: config.height,
      left: 0,
      right: LAYOUT_WIDTH,
      width: LAYOUT_WIDTH,
    }),
  })
  parent.append(scroller)
  return { scroller, config }
}

/** Mount a field inside `scroller` whose viewport box tracks `scroller.scrollTop`. */
function mountField<E extends HTMLElement>(
  scroller: HTMLElement,
  element: E,
  geometry: { readonly contentTop: number; readonly height: number },
  parent: HTMLElement = scroller,
): E {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => {
      const view = scroller.getBoundingClientRect()
      const top = view.top + geometry.contentTop - scroller.scrollTop
      return { top, bottom: top + geometry.height, height: geometry.height, left: 0, right: LAYOUT_WIDTH, width: LAYOUT_WIDTH }
    },
  })
  parent.append(element)
  return element
}

/**
 * Report a layout viewport the browser resized itself, as Chromium does for an on-screen keyboard under
 * `interactive-widget=resizes-content`: the visual viewport follows it.
 */
function resizeLayout(height: number, width = layout.width): void {
  layout = { width, height }
  viewport.height = height
  viewport.dispatchEvent(new Event('resize'))
}

/** Whether the root element carries the on-screen keyboard mark. */
function marked(): boolean {
  return document.documentElement.hasAttribute(ONSCREEN_KEYBOARD_ATTRIBUTE)
}

/** Run the most recently queued frame alone, before the frames queued ahead of it. */
function runLastFrame(): void {
  frames.pop()!()
}

beforeEach(() => {
  viewport = new StubViewport()
  layout = { width: LAYOUT_WIDTH, height: LAYOUT_HEIGHT }
  coarsePointer = false
  frames = []
  timers = []
  Object.defineProperty(win, 'visualViewport', { configurable: true, value: viewport })
  // jsdom has no scrollIntoView; a test that observes the reveal records it per element.
  Object.defineProperty(win.Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  Object.defineProperty(win, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({ get matches() { return query === '(pointer: coarse)' && coarsePointer } }),
  })
  Object.defineProperty(document.documentElement, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ ...layout }),
  })
  scrollTo = vi.spyOn(win, 'scrollTo').mockImplementation(() => {})
  scrollWindow(0)
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  for (const stop of installed.splice(0)) stop()
  Reflect.deleteProperty(win, 'visualViewport')
  Reflect.deleteProperty(win, 'matchMedia')
  Reflect.deleteProperty(win.Element.prototype, 'scrollIntoView')
  Reflect.deleteProperty(document.documentElement, 'getBoundingClientRect')
  scrollWindow(0)
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute(ONSCREEN_KEYBOARD_ATTRIBUTE)
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('keyboard fit installation', () => {
  it('installs nothing where the window has no visual viewport', () => {
    Reflect.deleteProperty(win, 'visualViewport')
    const stop = install()
    expect(frames).toHaveLength(0)
    stop()
    expect(fitHeight()).toBe('')
  })

  it('installs nothing for a mount point outside a browsing context', () => {
    const detached = document.implementation.createHTMLDocument('detached')
    const mount = detached.createElement('div')
    detached.body.append(mount)
    const stop = install({ container: mount, scheduleFrame })
    expect(frames).toHaveLength(0)
    stop()
  })

  it('fits through the animation frame queue by default', () => {
    const queued: FrameRequestCallback[] = []
    const cancelled: number[] = []
    const queuedTimers: { fn: () => void; ms: number }[] = []
    const clearedTimers: number[] = []
    focusField(container)
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => queued.push(frame))
    vi.stubGlobal('cancelAnimationFrame', (handle: number) => { cancelled.push(handle) })
    vi.spyOn(win, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => queuedTimers.push({ fn, ms })) as typeof win.setTimeout)
    vi.spyOn(win, 'clearTimeout').mockImplementation(((handle: number) => { clearedTimers.push(handle) }) as typeof win.clearTimeout)
    viewport.height = 300
    const stop = install({ container })
    expect(queued).toHaveLength(1)
    queued.splice(0, 1)[0]!(0)
    expect(fitHeight()).toBe('300px')
    expect(queued).toHaveLength(1)
    queued.splice(0, 1)[0]!(0)
    expect(queuedTimers).toHaveLength(1)
    expect(queuedTimers[0]!.ms).toBe(500)

    keyboard(280)
    expect(queued).toHaveLength(1)
    stop()
    expect(cancelled).toEqual([1])
    expect(clearedTimers).toEqual([1])
    expect(fitHeight()).toBe('')
  })
})

describe('fitting the mount point', () => {
  it('publishes the visible height while a keyboard hides part of the layout viewport', () => {
    install()
    runFrames()
    expect(fitHeight()).toBe('')

    keyboard(300.7)
    runFrames()
    // Rounded down, so the focused field stays wholly inside the visible area.
    expect(fitHeight()).toBe('300px')

    keyboard(LAYOUT_HEIGHT)
    runFrames()
    expect(fitHeight()).toBe('')
  })

  it('counts a cover as a keyboard from the threshold height up', () => {
    install()
    keyboard(LAYOUT_HEIGHT - 149, 149)
    runFrames()
    expect(fitHeight()).toBe('')
    expect(scrollTo).not.toHaveBeenCalled()

    keyboard(LAYOUT_HEIGHT - 150)
    runFrames()
    expect(fitHeight()).toBe(`${String(LAYOUT_HEIGHT - 150)}px`)
  })

  it('stands down while the page is zoomed', () => {
    install()
    keyboard(300)
    runFrames()
    expect(fitHeight()).toBe('300px')

    viewport.scale = 1.5
    keyboard(200, 120)
    runFrames()
    expect(fitHeight()).toBe('')
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('coalesces a burst of viewport changes into one frame and writes an unchanged height once', () => {
    const setProperty = vi.spyOn(document.documentElement.style, 'setProperty')
    install()
    runFrames()
    keyboard(300)
    viewport.dispatchEvent(new Event('scroll'))
    win.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)
    runFrames()
    viewport.dispatchEvent(new Event('scroll'))
    runFrames()
    expect(setProperty).toHaveBeenCalledOnce()
    expect(setProperty).toHaveBeenCalledWith(KEYBOARD_FIT_PROPERTY, '300px')
  })
})

describe('resetting the page pan', () => {
  it('scrolls the visual viewport pan back to the top while the mount point holds focus', () => {
    focusField(container)
    install()
    keyboard(300, LAYOUT_HEIGHT - 300)
    runFrames()
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
  })

  it('scrolls a window scroll back to the top while nothing holds focus', () => {
    install()
    scrollWindow(120)
    keyboard(300)
    runFrames()
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
  })

  it('leaves an unpanned or sub-pixel-panned page alone', () => {
    install()
    keyboard(300)
    runFrames()
    scrollWindow(0.4)
    keyboard(300, 0.3)
    runFrames()
    expect(fitHeight()).toBe('300px')
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('keeps the pan that reveals a field outside the mount point until focus returns inside', () => {
    focusField(document.body)
    install()
    keyboard(300, LAYOUT_HEIGHT - 300)
    runFrames()
    expect(fitHeight()).toBe('300px')
    expect(scrollTo).not.toHaveBeenCalled()

    focusField(container)
    expect(frames).toHaveLength(1)
    runFrames()
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
  })
})

describe('marking an open on-screen keyboard', () => {
  it('marks the root while a keyboard covers the visual viewport of a focused text field', () => {
    focusField(container)
    install()
    runFrames()
    expect(marked()).toBe(false)

    keyboard(LAYOUT_HEIGHT - 150)
    runFrames()
    expect(marked()).toBe(true)
    expect(document.documentElement.getAttribute(ONSCREEN_KEYBOARD_ATTRIBUTE)).toBe('')

    keyboard(LAYOUT_HEIGHT - 149)
    runFrames()
    expect(marked()).toBe(false)
  })

  it('leaves the root unmarked for a keyboard-sized cover while no text field holds focus', () => {
    install()
    keyboard(300)
    runFrames()
    expect(fitHeight()).toBe('300px')
    expect(marked()).toBe(false)

    const button = document.createElement('button')
    container.append(button)
    button.focus()
    runFrames()
    expect(marked()).toBe(false)
  })

  it('unmarks the root once focus leaves the text field, before the keyboard has closed', () => {
    const field = focusField(container)
    install()
    keyboard(300)
    runFrames()
    expect(marked()).toBe(true)
    runFrames()

    field.blur()
    expect(frames).toHaveLength(1)
    runFrames()
    expect(marked()).toBe(false)
    expect(fitHeight()).toBe('300px')
  })

  it('counts text inputs, selects, and editable content, and no other control', () => {
    install()
    keyboard(300)
    runFrames()
    const editable = document.createElement('div')
    Object.defineProperty(editable, 'isContentEditable', { value: true })
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('tabindex', '0')
    const cases: [string, HTMLElement | SVGElement, boolean][] = [
      ['text input', Object.assign(document.createElement('input'), { type: 'text' }), true],
      ['date input', Object.assign(document.createElement('input'), { type: 'date' }), true],
      ['checkbox', Object.assign(document.createElement('input'), { type: 'checkbox' }), false],
      ['range input', Object.assign(document.createElement('input'), { type: 'range' }), false],
      ['select', document.createElement('select'), true],
      ['editable content', editable, true],
      ['focusable graphic', svg, false],
    ]
    for (const [name, element, expected] of cases) {
      focusRevealable(container, element)
      runFrames()
      expect([name, marked()]).toEqual([name, expected])
      element.remove()
      runFrames()
    }
  })

  it('stands down while the page is zoomed', () => {
    focusField(container)
    install()
    viewport.scale = 1.5
    keyboard(300)
    runFrames()
    expect(marked()).toBe(false)
  })
})

describe('a keyboard that shortens the layout viewport', () => {
  it('counts the layout height lost while a text field holds focus on a touch-first device', () => {
    coarsePointer = true
    install()
    runFrames()
    focusField(container)
    runFrames()
    expect(marked()).toBe(false)

    resizeLayout(LAYOUT_HEIGHT - 150)
    runFrames()
    expect(marked()).toBe(true)
    // The browser resized the layout viewport itself, so the mount point keeps its own height.
    expect(fitHeight()).toBe('')

    resizeLayout(LAYOUT_HEIGHT)
    runFrames()
    expect(marked()).toBe(false)
  })

  it('reads a shorter window as a resize without a coarse pointer', () => {
    install()
    runFrames()
    focusField(container)
    resizeLayout(300)
    runFrames()
    expect(marked()).toBe(false)
  })

  it('takes the height a window resize leaves while no text field holds focus as the resting height', () => {
    coarsePointer = true
    install()
    runFrames()
    resizeLayout(400)
    runFrames()
    focusField(container)
    runFrames()
    expect(marked()).toBe(false)

    resizeLayout(240)
    runFrames()
    expect(marked()).toBe(true)
  })

  it('starts the resting height again at a new width, until the keyboard closes and opens there', () => {
    coarsePointer = true
    install()
    runFrames()
    focusField(container)
    resizeLayout(300)
    runFrames()
    expect(marked()).toBe(true)

    // A rotation with the keyboard open: the new width's resting height is unknown.
    resizeLayout(200, 844)
    runFrames()
    expect(marked()).toBe(false)

    resizeLayout(LAYOUT_WIDTH, 844)
    runFrames()
    resizeLayout(200, 844)
    runFrames()
    expect(marked()).toBe(true)
  })
})

describe('revealing the focused field', () => {
  it('leaves an in-view form control untouched and aligns an out-of-view control to the exact bottom of its scroller without scrollIntoView', () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(win.Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    const { scroller, config } = createScroller(container, { top: 52, height: 612, scrollHeight: 3000, scrollTop: 1000 })
    const inView = mountField(scroller, document.createElement('textarea'), { contentTop: 1150, height: 44 })
    const below = mountField(scroller, document.createElement('textarea'), { contentTop: 1450.4, height: 44 })
    const above = mountField(scroller, document.createElement('input'), { contentTop: 500, height: 44 })
    inView.focus()
    install()
    config.height = 248
    keyboard(300)
    runFrames()
    expect(marked()).toBe(true)
    expect(scroller.scrollTop).toBe(1000)
    runFrames()
    // Already inside [52, 300] (202..246): does not jump.
    expect(scroller.scrollTop).toBe(1000)
    expect(scrollIntoView).not.toHaveBeenCalled()

    // Moving focus to a control below the view aligns its bottom to the exact bottom of the view (300).
    below.focus()
    runFrames()
    runFrames()
    expect(scroller.scrollTop).toBe(1247)
    expect(below.getBoundingClientRect().bottom).toBeLessThanOrEqual(300)
    expect(below.getBoundingClientRect().bottom).toBeGreaterThan(299)

    // Moving focus to a control above the view aligns its bottom to the exact bottom of the view as well.
    above.focus()
    runFrames()
    runFrames()
    expect(above.getBoundingClientRect().bottom).toBe(300)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('leaves a control taller than the scrollport alone when it already spans the view', () => {
    const { scroller, config } = createScroller(container, { top: 52, height: 248, scrollHeight: 2000, scrollTop: 500 })
    const tall = mountField(scroller, document.createElement('textarea'), { contentTop: 480, height: 300 })
    tall.focus()
    install()
    config.height = 248
    keyboard(300)
    runFrames()
    runFrames()
    expect(scroller.scrollTop).toBe(500)
  })

  it('skips non-overflowing or hidden wrappers and never scrolls containers outside the mount point', () => {
    const outerOutside = createScroller(document.body, { top: 0, height: 300, scrollHeight: 2000, scrollTop: 0 })
    outerOutside.scroller.append(container)
    const { scroller: realScroller } = createScroller(container, { top: 52, height: 248, scrollHeight: 3000, scrollTop: 800, overflowY: 'scroll' })
    const { scroller: hiddenWrap } = createScroller(realScroller, { top: 52, height: 3000, scrollHeight: 3000, overflowY: 'hidden' })
    const { scroller: nonOverflow } = createScroller(hiddenWrap, { top: 52, height: 3000, scrollHeight: 3000, overflowY: 'auto' })
    const field = mountField(realScroller, document.createElement('textarea'), { contentTop: 1200, height: 44 }, nonOverflow)
    field.focus()
    install()
    keyboard(300)
    runFrames()
    runFrames()
    expect(realScroller.scrollTop).toBe(996)
    expect(hiddenWrap.scrollTop).toBe(0)
    expect(nonOverflow.scrollTop).toBe(0)
    expect(outerOutside.scroller.scrollTop).toBe(0)
  })

  it('re-reveals when a staged keyboard shrink covers the field, and stays quiet when the view grows or holds steady', () => {
    const { scroller, config } = createScroller(container, { top: 52, height: 612, scrollHeight: 3000, scrollTop: 1000 })
    const field = mountField(scroller, document.createElement('textarea'), { contentTop: 1320, height: 44 })
    field.focus()
    install()
    // Stage 1: keyboard opens partway to 500px; field (372..416) is still in view.
    config.height = 448
    keyboard(500)
    runFrames()
    runFrames()
    expect(scroller.scrollTop).toBe(1000)

    // Stage 2: keyboard finishes opening to 300px; field is now below 300 and aligns to the bottom.
    config.height = 248
    keyboard(300)
    runFrames()
    runFrames()
    expect(field.getBoundingClientRect().bottom).toBe(300)
    const settledTop = scroller.scrollTop

    // User scrolls manually while keyboard height holds steady or grows: does not fight the user.
    document.dispatchEvent(new Event('touchstart'))
    scroller.scrollTop = 200
    config.height = 288
    keyboard(340)
    runFrames()
    runFrames()
    expect(scroller.scrollTop).toBe(200)
    expect(settledTop).toBe(1116)
  })

  it('restores a pre-tap scroll position after a browser jump-to-top before reveal', () => {
    const { scroller, config } = createScroller(container, { top: 52, height: 612, scrollHeight: 3000, scrollTop: 1200 })
    const inView = mountField(scroller, document.createElement('textarea'), { contentTop: 1350, height: 44 })
    const below = mountField(scroller, document.createElement('textarea'), { contentTop: 1650, height: 44 })
    install()
    runFrames()

    // Tap an in-view field; browser fires same-target mousedown and jumps scrollTop to 0 before keyboard-fit reveals.
    inView.dispatchEvent(new Event('touchstart', { bubbles: true }))
    inView.dispatchEvent(new Event('mousedown', { bubbles: true }))
    inView.focus()
    scroller.scrollTop = 0
    config.height = 248
    keyboard(300)
    runFrames()
    runFrames()
    // Restored to its exact tapped position (202..246 inside [52, 300]) without jumping.
    expect(scroller.scrollTop).toBe(1200)
    expect(inView.getBoundingClientRect().top).toBe(202)

    // Tap a field that will be covered by the keyboard; browser jumps scrollTop to 0; lands at exact bottom.
    below.dispatchEvent(new Event('touchstart', { bubbles: true }))
    below.focus()
    scroller.scrollTop = 0
    runFrames()
    runFrames()
    expect(below.getBoundingClientRect().bottom).toBe(300)
  })

  it('drops a pending tap snapshot on touchmove, non-control touchstart, other-target mousedown, or focus elsewhere', () => {
    const { scroller, config } = createScroller(container, { top: 52, height: 612, scrollHeight: 3000, scrollTop: 1200 })
    const first = mountField(scroller, document.createElement('textarea'), { contentTop: 1350, height: 44 })
    const second = mountField(scroller, document.createElement('textarea'), { contentTop: 1350, height: 44 })
    const button = document.createElement('button')
    container.append(button)
    install()
    runFrames()

    // Drag cancels pending tap.
    first.dispatchEvent(new Event('touchstart', { bubbles: true }))
    document.dispatchEvent(new Event('touchmove'))
    first.focus()
    scroller.scrollTop = 0
    config.height = 248
    keyboard(300)
    runFrames()
    runFrames()
    // Without the snapshot, below-view field aligns to bottom rather than restoring 1200.
    expect(first.getBoundingClientRect().bottom).toBe(300)

    // Non-control touchstart and other-target mousedown/focusin clear pendingTap cleanly.
    button.dispatchEvent(new Event('touchstart', { bubbles: true }))
    first.dispatchEvent(new Event('touchstart', { bubbles: true }))
    button.dispatchEvent(new Event('mousedown', { bubbles: true }))
    first.dispatchEvent(new Event('touchstart', { bubbles: true }))
    second.focus()
    runFrames()
    runFrames()
    expect(second.getBoundingClientRect().bottom).toBe(300)
  })

  it('recovers from an asynchronous browser scroll jump during the settle window until user input or timeout', () => {
    const { scroller, config } = createScroller(container, { top: 52, height: 248, scrollHeight: 3000, scrollTop: 1200 })
    const unrelated = document.createElement('div')
    container.append(unrelated)
    const field = mountField(scroller, document.createElement('textarea'), { contentTop: 1350, height: 44 })
    field.focus()
    install()
    config.height = 248
    keyboard(300)
    runFrames()
    runFrames()
    expect(scroller.scrollTop).toBe(1200)
    expect(timers).toHaveLength(1)

    // Unrelated scroll targets and small in-view scrolls are ignored.
    unrelated.dispatchEvent(new Event('scroll'))
    container.dispatchEvent(new Event('scroll'))
    scroller.scrollTop = 1210
    scroller.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(0)

    // A late browser pan reset re-checks the field while settling.
    scroller.scrollTop = 0
    keyboard(300, 180)
    runFrames()
    runFrames()
    expect(field.getBoundingClientRect().bottom).toBe(300)
    const settledTop = scroller.scrollTop

    // A late browser jump-to-top without panning is caught by the settle scroll listener.
    scroller.scrollTop = 0
    scroller.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)
    runFrames()
    expect(scroller.scrollTop).toBe(settledTop)

    // Once the settle timer expires, later scroll events are left alone.
    runTimers()
    scroller.scrollTop = 0
    scroller.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(0)

    // A user gesture (wheel / keydown) immediately disarms a freshly armed settle guard.
    keyboard(LAYOUT_HEIGHT)
    runFrames()
    scroller.scrollTop = 1200
    keyboard(300)
    runFrames()
    runFrames()
    expect(timers).toHaveLength(1)
    document.dispatchEvent(new Event('wheel'))
    expect(timers).toHaveLength(0)
    scroller.scrollTop = 0
    scroller.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(0)
  })

  it('ignores settle scroll events after focus leaves the field or when a snapshot scroller detached', () => {
    const { scroller } = createScroller(container, { top: 52, height: 248, scrollHeight: 3000, scrollTop: 1200 })
    const field = mountField(scroller, document.createElement('textarea'), { contentTop: 1350, height: 44 })
    install()
    runFrames()
    field.dispatchEvent(new Event('touchstart', { bubbles: true }))
    field.focus()
    keyboard(300)
    runFrames()
    // Detach the scroller before reveal restores the snapshot, then reattach another check.
    scroller.remove()
    runFrames()
    expect(scroller.scrollTop).toBe(1200)

    container.append(scroller)
    field.focus()
    keyboard(280)
    runFrames()
    runFrames()
    field.blur()
    scroller.scrollTop = 0
    scroller.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)
    runFrames()
    expect(scroller.scrollTop).toBe(0)
  })

  it('leaves fields outside the mount point and editing hosts to the browser', () => {
    const { scroller } = createScroller(container, { top: 52, height: 248, scrollHeight: 3000, scrollTop: 0 })
    const field = mountField(scroller, document.createElement('textarea'), { contentTop: 1200, height: 44 })
    install()
    keyboard(300)
    runFrames()
    const { element: outside, reveal: revealOutside } = focusRevealable(document.body, document.createElement('textarea'))
    runFrames()
    runFrames()
    expect(marked()).toBe(true)
    expect(revealOutside).not.toHaveBeenCalled()

    outside.remove()
    const host = mountField(scroller, document.createElement('div'), { contentTop: 1200, height: 44 })
    Object.defineProperty(host, 'isContentEditable', { value: true })
    host.tabIndex = 0
    host.focus()
    runFrames()
    runFrames()
    expect(marked()).toBe(true)
    expect(scroller.scrollTop).toBe(0)

    field.focus()
    runFrames()
    runFrames()
    expect(field.getBoundingClientRect().bottom).toBe(300)
  })

  it('reveals only the field that still holds focus when its frame runs', () => {
    const { scroller } = createScroller(container, { top: 52, height: 248, scrollHeight: 3000, scrollTop: 0 })
    const first = mountField(scroller, document.createElement('textarea'), { contentTop: 900, height: 44 })
    const second = mountField(scroller, document.createElement('textarea'), { contentTop: 1400, height: 44 })
    const third = mountField(scroller, document.createElement('textarea'), { contentTop: 1900, height: 44 })
    first.focus()
    install()
    keyboard(300)
    runFrames()
    second.focus()
    // The second field's fit replaces the first field's pending reveal.
    runLastFrame()
    runFrames()
    expect(second.getBoundingClientRect().bottom).toBe(300)

    third.focus()
    runFrames()
    const beforeBlur = scroller.scrollTop
    third.blur()
    runFrames()
    expect(scroller.scrollTop).toBe(beforeBlur)
    expect(marked()).toBe(false)
  })
})

describe('disposal', () => {
  it('stops watching, cancels a pending frame, and restores the full height', () => {
    const stop = install()
    keyboard(300)
    runFrames()
    keyboard(280)
    expect(frames).toHaveLength(1)
    stop()
    expect(frames).toHaveLength(0)
    expect(fitHeight()).toBe('')

    keyboard(260)
    win.dispatchEvent(new Event('scroll'))
    focusField(container)
    expect(frames).toHaveLength(0)
  })

  it('removes the mark and drops a pending reveal', () => {
    const { scroller } = createScroller(container, { top: 52, height: 248, scrollHeight: 3000, scrollTop: 0 })
    const field = mountField(scroller, document.createElement('textarea'), { contentTop: 1200, height: 44 })
    field.focus()
    const stop = install()
    keyboard(300)
    runFrames()
    expect(marked()).toBe(true)
    expect(frames).toHaveLength(1)
    stop()
    expect(marked()).toBe(false)
    expect(frames).toHaveLength(0)
    expect(scroller.scrollTop).toBe(0)

    field.blur()
    expect(frames).toHaveLength(0)
  })
})
