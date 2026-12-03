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
 * and scrolls a focused form control inside the mount point into view once per
 * opening, after the styles that answer the mark apply.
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
  let revealed: Element | undefined
  let cancelPending: (() => void) | undefined
  let cancelReveal: (() => void) | undefined

  const unpublish = (): void => {
    if (published === undefined) return
    root.style.removeProperty(KEYBOARD_FIT_PROPERTY)
    published = undefined
  }

  const mark = (open: boolean, focused: Element | null): void => {
    if (open !== marked) {
      if (open) root.setAttribute(ONSCREEN_KEYBOARD_ATTRIBUTE, '')
      else root.removeAttribute(ONSCREEN_KEYBOARD_ATTRIBUTE)
      marked = open
    }
    if (!open) {
      revealed = undefined
      return
    }
    // Outside the mount point, the pan the browser made still reveals the field.
    if (focused === revealed || !isFormControl(focused) || !container.contains(focused)) return
    revealed = focused
    cancelReveal?.()
    cancelReveal = scheduleFrame(() => {
      cancelReveal = undefined
      if (doc.activeElement === focused) focused.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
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
    mark(!zoomed && typing && covered >= KEYBOARD_MIN_HEIGHT, focused)
    if (zoomed || layout.height - viewport.height < KEYBOARD_MIN_HEIGHT) {
      unpublish()
      return
    }
    // Rounding down keeps the focused field wholly visible, so the browser does not pan to reveal it again.
    const height = `${Math.floor(viewport.height)}px`
    if (height !== published) {
      root.style.setProperty(KEYBOARD_FIT_PROPERTY, height)
      published = height
    }
    // A field outside the mount point, such as a portalled dialog's, keeps the pan the browser made to reveal it.
    if (focused !== doc.body && !container.contains(focused)) return
    if (win.scrollY > PAN_TOLERANCE || viewport.offsetTop > PAN_TOLERANCE) win.scrollTo(win.scrollX, 0)
  }

  const schedule = (): void => {
    cancelPending ??= scheduleFrame(fit)
  }

  viewport.addEventListener('resize', schedule)
  viewport.addEventListener('scroll', schedule)
  win.addEventListener('scroll', schedule, { passive: true })
  doc.addEventListener('focusin', schedule)
  doc.addEventListener('focusout', schedule)
  schedule()

  return () => {
    viewport.removeEventListener('resize', schedule)
    viewport.removeEventListener('scroll', schedule)
    win.removeEventListener('scroll', schedule)
    doc.removeEventListener('focusin', schedule)
    doc.removeEventListener('focusout', schedule)
    cancelPending?.()
    cancelPending = undefined
    cancelReveal?.()
    cancelReveal = undefined
    unpublish()
    mark(false, null)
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
function isFormControl(element: Element | null): element is HTMLElement {
  return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
}

/** Schedule one frame through the browser's animation frame queue. */
function defaultScheduleFrame(frame: () => void): () => void {
  const handle = requestAnimationFrame(frame)
  return () => { cancelAnimationFrame(handle) }
}
