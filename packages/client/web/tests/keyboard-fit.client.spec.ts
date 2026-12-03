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
let scrollTo: MockInstance<Window['scrollTo']>
/** Every fit a test installed; the window and document listeners outlive a test unless disposed. */
const installed: (() => void)[] = []

/**
 * Install a fit that the suite disposes after the test.
 * @param options - the fit's options; the queued frame seam unless replaced.
 * @returns the fit's disposer.
 */
function install(options: KeyboardFitOptions = { container, scheduleFrame }): () => void {
  const stop = installKeyboardFit(options)
  installed.push(stop)
  return stop
}

/** The frame seam: queue each frame until the test runs it. */
function scheduleFrame(frame: () => void): () => void {
  frames.push(frame)
  return () => { frames = frames.filter(queued => queued !== frame) }
}

/** Run every queued frame. */
function runFrames(): void {
  for (const frame of frames.splice(0)) frame()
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
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => queued.push(frame))
    vi.stubGlobal('cancelAnimationFrame', (handle: number) => { cancelled.push(handle) })
    viewport.height = 300
    const stop = install({ container })
    expect(queued).toHaveLength(1)
    queued.splice(0, 1)[0]!(0)
    expect(fitHeight()).toBe('300px')

    keyboard(280)
    expect(queued).toHaveLength(1)
    stop()
    expect(cancelled).toEqual([1])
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
  it('scrolls a focused form control inside the mount point into view once per opening, a frame after the mark', () => {
    const { element: first, reveal: revealFirst } = focusRevealable(container, document.createElement('textarea'))
    install()
    keyboard(300)
    runFrames()
    expect(marked()).toBe(true)
    expect(revealFirst).not.toHaveBeenCalled()
    runFrames()
    expect(revealFirst).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', inline: 'nearest' })

    keyboard(290)
    runFrames()
    runFrames()
    expect(revealFirst).toHaveBeenCalledOnce()

    const { reveal: revealSecond } = focusRevealable(container, document.createElement('input'))
    runFrames()
    runFrames()
    expect(revealSecond).toHaveBeenCalledOnce()

    keyboard(LAYOUT_HEIGHT)
    runFrames()
    first.focus()
    keyboard(300)
    runFrames()
    runFrames()
    expect(revealFirst).toHaveBeenCalledTimes(2)
  })

  it('leaves fields outside the mount point and editing hosts to the browser', () => {
    install()
    keyboard(300)
    runFrames()
    const { element: outside, reveal: revealOutside } = focusRevealable(document.body, document.createElement('textarea'))
    runFrames()
    runFrames()
    expect(marked()).toBe(true)
    expect(revealOutside).not.toHaveBeenCalled()

    outside.remove()
    const host = document.createElement('div')
    Object.defineProperty(host, 'isContentEditable', { value: true })
    const { reveal: revealHost } = focusRevealable(container, host)
    runFrames()
    runFrames()
    expect(marked()).toBe(true)
    expect(revealHost).not.toHaveBeenCalled()
  })

  it('reveals only the field that still holds focus when its frame runs', () => {
    const { reveal: revealFirst } = focusRevealable(container, document.createElement('textarea'))
    install()
    keyboard(300)
    runFrames()
    const { reveal: revealSecond } = focusRevealable(container, document.createElement('textarea'))
    // The second field's fit replaces the first field's pending reveal.
    runLastFrame()
    runFrames()
    expect(revealFirst).not.toHaveBeenCalled()
    expect(revealSecond).toHaveBeenCalledOnce()

    const { element: third, reveal: revealThird } = focusRevealable(container, document.createElement('textarea'))
    runFrames()
    third.blur()
    runFrames()
    expect(revealThird).not.toHaveBeenCalled()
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
    const { reveal } = focusRevealable(container, document.createElement('textarea'))
    const stop = install()
    keyboard(300)
    runFrames()
    expect(marked()).toBe(true)
    expect(frames).toHaveLength(1)
    stop()
    expect(marked()).toBe(false)
    expect(frames).toHaveLength(0)
    expect(reveal).not.toHaveBeenCalled()

    focusField(container).blur()
    expect(frames).toHaveLength(0)
  })
})
