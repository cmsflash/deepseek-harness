/**
 * On-screen keyboard fit. A browser that keeps the layout viewport at full
 * height while an on-screen keyboard is open (iOS Safari ignores the viewport
 * meta's `interactive-widget=resizes-content`) keeps the mount point's
 * `height: 100%` at the full layout viewport and pans the whole page up to
 * reveal the focused field, so the top of the frame leaves the screen. While a
 * keyboard-sized part of the layout viewport is hidden at zoom 1, this watcher
 * publishes the visible height as {@link KEYBOARD_FIT_PROPERTY} on the root
 * element, which `base.css` applies to the mount point, and scrolls the page pan
 * back to the top. Where the browser resizes the layout viewport itself, both
 * heights agree and nothing is written.
 *
 * With either browser, while an on-screen keyboard is open for the focused text
 * field, the watcher marks the root element with {@link ONSCREEN_KEYBOARD_ATTRIBUTE}
 * and keeps a focused form control inside the mount point within its scrollable
 * container(s) without scrolling the document viewport: a field already inside
 * the view stays put, and a field outside the view is aligned to the bottom of
 * the view.
 * @module @deepseek-ai/dsh-client-web/src/keyboard-fit
 */

/** The root custom property `base.css` sizes the mount point by; set only while the fit applies. */
export const KEYBOARD_FIT_PROPERTY = '--dsh-keyboard-fit-height'

/** The root attribute present, with an empty value, while an on-screen keyboard is open for the focused text field. */
export const ONSCREEN_KEYBOARD_ATTRIBUTE = 'data-onscreen-keyboard'

/**
 * Smallest hidden height, in CSS pixels, counted as an on-screen keyboard: above
 * what browser toolbars and an iPad's hardware-keyboard shortcut bar hide, below
 * every phone keyboard. A shorter cover keeps the browser's own pan.
 */
const KEYBOARD_MIN_HEIGHT = 150

/** Distance of the visual viewport's scale from 1 still treated as unzoomed. */
const ZOOM_TOLERANCE = 0.01

/**
 * Largest page pan, in CSS pixels, left in place. A pan can settle on a fraction
 * of a pixel that scrolling to the top cannot clear, and every reset raises
 * another scroll event.
 */
const PAN_TOLERANCE = 0.5

/**
 * Milliseconds after a reveal during which a browser-initiated scroll that
 * moves the focused field out of view is corrected; cancelled on user input.
 */
const SETTLE_WINDOW_MS = 500

/** `<input>` types whose focus raises no on-screen keyboard. */
const KEYLESS_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])

/** How the shell installs the keyboard fit. */
export interface KeyboardFitOptions {
  /** The mount point the fit resizes. The pan is reset only while focus is inside it or on no element. */
  readonly container: HTMLElement
  /**
   * Schedules one frame callback and returns its canceller. The callback runs
   * asynchronously, as `requestAnimationFrame` does.
   */
  readonly scheduleFrame?: (frame: () => void) => () => void
  /**
   * Schedules one timer callback and returns its canceller. Defaults to
   * `setTimeout` on the mount point's window.
   */
  readonly scheduleTimer?: (callback: () => void, ms: number) => () => void
}

/** Scroll positions of overflowing vertical ancestors captured for one form control. */
interface ScrollSnapshot {
  readonly target: HTMLElement
  readonly scrollers: readonly { readonly element: HTMLElement; readonly scrollTop: number }[]
}

/**
 * Watch the visual viewport and fit the mount point to the part of it an
 * on-screen keyboard leaves visible. Installs nothing where the window has no
 * visual viewport.
 * @param options - the mount point and the frame scheduling seam.
 * @returns a disposer that stops watching, drops any pending frame, and restores the full height and the unmarked root.
 */
export function installKeyboardFit(options: KeyboardFitOptions): () => void {
  const { container } = options
  const doc = container.ownerDocument
  const win = doc.defaultView
  const viewport = win?.visualViewport
  if (win == null || viewport == null) return () => {}
  const root = doc.documentElement
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame
  const scheduleTimer = options.scheduleTimer ?? ((callback, ms) => defaultScheduleTimer(win, callback, ms))
  // A keyboard that shortens the layout viewport itself opens only on a touch-first device; elsewhere a window made
  // shorter at the same width is an ordinary resize.
  const coarsePointer = win.matchMedia('(pointer: coarse)')
  /** The published height, or undefined while the mount point keeps its full height. */
  let published: string | undefined
  /**
   * The layout viewport height without a keyboard at `restingWidth`: the current height while no text field holds
   * focus, and the tallest height seen since while one does. A width change, such as a rotation, starts it again.
   */
  let restingHeight = 0
  let restingWidth: number | undefined
  let marked = false
  /** The form control the current opening scrolled into view. */
  let revealed: HTMLElement | undefined
  let revealedHeight = Number.POSITIVE_INFINITY
  let pendingTap: ScrollSnapshot | undefined
  let settled: ScrollSnapshot | undefined
  let cancelPending: (() => void) | undefined
  let cancelReveal: (() => void) | undefined
  let cancelSettle: (() => void) | undefined

  const unpublish = (): void => {
    if (published === undefined) return
    root.style.removeProperty(KEYBOARD_FIT_PROPERTY)
    published = undefined
  }

  const disarmSettle = (): void => {
    cancelSettle?.()
    cancelSettle = undefined
    settled = undefined
  }

  const snapshot = (target: HTMLElement): ScrollSnapshot => ({
    target,
    scrollers: verticalScrollers(target, container, win).map(element => ({ element, scrollTop: element.scrollTop })),
  })

  const scheduleReveal = (focused: HTMLElement): void => {
    cancelReveal?.()
    cancelReveal = scheduleFrame(() => {
      cancelReveal = undefined
      if (doc.activeElement !== focused) return
      if (pendingTap?.target === focused) {
        restoreSnapshot(pendingTap)
        pendingTap = undefined
      }
      revealInContainer(focused, container, win)
      // Guard briefly against an asynchronous iOS focus-scroll jump after the keyboard finishes animating.
      disarmSettle()
      settled = snapshot(focused)
      cancelSettle = scheduleTimer(() => {
        cancelSettle = undefined
        settled = undefined
      }, SETTLE_WINDOW_MS)
    })
  }

  const mark = (open: boolean, focused: Element | null, visibleHeight: number, panned: boolean): void => {
    if (open !== marked) {
      if (open) root.setAttribute(ONSCREEN_KEYBOARD_ATTRIBUTE, '')
      else root.removeAttribute(ONSCREEN_KEYBOARD_ATTRIBUTE)
      marked = open
    }
    if (!open || !isFormControl(focused) || !container.contains(focused)) {
      revealed = undefined
      revealedHeight = Number.POSITIVE_INFINITY
      cancelReveal?.()
      cancelReveal = undefined
      disarmSettle()
      return
    }
    const needsReveal = focused !== revealed || visibleHeight < revealedHeight || (panned && settled?.target === focused)
    revealed = focused
    revealedHeight = visibleHeight
    if (needsReveal) scheduleReveal(focused)
  }

  const fit = (): void => {
    cancelPending = undefined
    // The root element keeps `height: 100%`, so its box is the height the mount point fills without the fit.
    const layout = root.getBoundingClientRect()
    const focused = doc.activeElement
    const typing = holdsKeyboard(focused)
    restingHeight = typing && layout.width === restingWidth ? Math.max(restingHeight, layout.height) : layout.height
    restingWidth = layout.width
    const zoomed = Math.abs(viewport.scale - 1) > ZOOM_TOLERANCE
    const covered = (coarsePointer.matches ? restingHeight : layout.height) - viewport.height
    const open = !zoomed && typing && covered >= KEYBOARD_MIN_HEIGHT
    let panned = false
    if (zoomed || layout.height - viewport.height < KEYBOARD_MIN_HEIGHT) {
      unpublish()
    } else {
      // Rounding down keeps the focused field wholly visible, so the browser does not pan to reveal it again.
      const height = `${Math.floor(viewport.height)}px`
      if (height !== published) {
        root.style.setProperty(KEYBOARD_FIT_PROPERTY, height)
        published = height
      }
      // A field outside the mount point, such as a portalled dialog's, keeps the pan the browser made to reveal it.
      if (focused === doc.body || container.contains(focused)) {
        if (win.scrollY > PAN_TOLERANCE || viewport.offsetTop > PAN_TOLERANCE) {
          win.scrollTo(win.scrollX, 0)
          panned = true
        }
      }
    }
    mark(open, focused, Math.floor(viewport.height), panned)
  }

  const schedule = (): void => {
    cancelPending ??= scheduleFrame(fit)
  }

  const onTouchStart = (event: Event): void => {
    disarmSettle()
    const target = event.target
    pendingTap = isFormControl(target) && container.contains(target) ? snapshot(target) : undefined
  }

  const onTouchMove = (): void => {
    pendingTap = undefined
    disarmSettle()
  }

  const onUserGesture = (event: Event): void => {
    disarmSettle()
    if (event.target !== pendingTap?.target) pendingTap = undefined
  }

  const onFocusIn = (): void => {
    if (doc.activeElement !== pendingTap?.target) pendingTap = undefined
    schedule()
  }

  const onContainerScroll = (event: Event): void => {
    const guard = settled
    if (guard === undefined || doc.activeElement !== guard.target) return
    const scroller = event.target
    if (!(scroller instanceof HTMLElement) || !guard.scrollers.some(entry => entry.element === scroller)) return
    if (isVisibleInScroller(guard.target.getBoundingClientRect(), scroller.getBoundingClientRect())) return
    pendingTap = guard
    disarmSettle()
    scheduleReveal(guard.target)
  }

  viewport.addEventListener('resize', schedule)
  viewport.addEventListener('scroll', schedule)
  win.addEventListener('scroll', schedule, { passive: true })
  doc.addEventListener('focusin', onFocusIn)
  doc.addEventListener('focusout', schedule)
  doc.addEventListener('touchstart', onTouchStart, { capture: true, passive: true })
  doc.addEventListener('touchmove', onTouchMove, { capture: true, passive: true })
  doc.addEventListener('wheel', onUserGesture, { capture: true, passive: true })
  doc.addEventListener('mousedown', onUserGesture, { capture: true, passive: true })
  doc.addEventListener('keydown', onUserGesture, { capture: true, passive: true })
  container.addEventListener('scroll', onContainerScroll, { capture: true, passive: true })
  schedule()

  return () => {
    viewport.removeEventListener('resize', schedule)
    viewport.removeEventListener('scroll', schedule)
    win.removeEventListener('scroll', schedule)
    doc.removeEventListener('focusin', onFocusIn)
    doc.removeEventListener('focusout', schedule)
    doc.removeEventListener('touchstart', onTouchStart, { capture: true })
    doc.removeEventListener('touchmove', onTouchMove, { capture: true })
    doc.removeEventListener('wheel', onUserGesture, { capture: true })
    doc.removeEventListener('mousedown', onUserGesture, { capture: true })
    doc.removeEventListener('keydown', onUserGesture, { capture: true })
    container.removeEventListener('scroll', onContainerScroll, { capture: true })
    cancelPending?.()
    cancelPending = undefined
    pendingTap = undefined
    unpublish()
    mark(false, null, Number.POSITIVE_INFINITY, false)
  }
}

/**
 * Whether focus on `element` keeps an on-screen keyboard open.
 * @param element - the focused element.
 * @returns true for a text control, a select, or editable content.
 */
function holdsKeyboard(element: Element | null): boolean {
  if (element instanceof HTMLInputElement) return !KEYLESS_INPUT_TYPES.has(element.type)
  return isFormControl(element) || (element instanceof HTMLElement && element.isContentEditable)
}

/**
 * Whether `element` is a form control, whose own box is the area that shows its text. An editing host can extend past
 * a scrolling ancestor that shows part of it, so revealing its box could scroll that ancestor away from the caret.
 * @param element - the focused element.
 * @returns true for an input, a text area, or a select.
 */
function isFormControl(element: EventTarget | null): element is HTMLElement {
  return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
}

/** Overflowing vertical scroll containers strictly inside `container`, nearest first. */
function verticalScrollers(focused: HTMLElement, container: HTMLElement, win: Window): HTMLElement[] {
  const scrollers: HTMLElement[] = []
  for (
    let ancestor = focused.parentElement;
    ancestor !== null && container.contains(ancestor);
    ancestor = ancestor.parentElement
  ) {
    const overflowY = win.getComputedStyle(ancestor).overflowY
    if ((overflowY === 'auto' || overflowY === 'scroll') && ancestor.scrollHeight > ancestor.clientHeight) {
      scrollers.push(ancestor)
    }
  }
  return scrollers
}

/** Whether `box` lies inside `view` (or spans a shorter `view`). */
function isVisibleInScroller(box: DOMRect, view: DOMRect): boolean {
  return (box.top >= view.top - PAN_TOLERANCE && box.bottom <= view.bottom)
    || (box.top <= view.top && box.bottom >= view.bottom - 1)
}

/** Restore captured scroll offsets before checking visibility. */
function restoreSnapshot(saved: ScrollSnapshot): void {
  for (const { element, scrollTop } of saved.scrollers) {
    if (element.isConnected && Math.abs(element.scrollTop - scrollTop) > PAN_TOLERANCE) {
      element.scrollTop = scrollTop
    }
  }
}

/**
 * Keep `focused` inside every overflowing vertical scroll container in `container` without scrolling
 * the document viewport. A field already inside the view stays put; a field outside is aligned to
 * the exact bottom of the view.
 */
function revealInContainer(focused: HTMLElement, container: HTMLElement, win: Window): void {
  for (const scroller of verticalScrollers(focused, container, win)) {
    const view = scroller.getBoundingClientRect()
    const box = focused.getBoundingClientRect()
    if (isVisibleInScroller(box, view)) continue
    scroller.scrollTop += Math.ceil(box.bottom - view.bottom)
  }
}

/** Schedule one frame through the browser's animation frame queue. */
function defaultScheduleFrame(frame: () => void): () => void {
  const handle = requestAnimationFrame(frame)
  return () => { cancelAnimationFrame(handle) }
}

/** Schedule one timer on `win`. */
function defaultScheduleTimer(win: Window, callback: () => void, ms: number): () => void {
  const handle = win.setTimeout(callback, ms)
  return () => { win.clearTimeout(handle) }
}
