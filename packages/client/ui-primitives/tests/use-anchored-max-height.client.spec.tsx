// @vitest-environment jsdom
/**
 * `useAnchoredMaxHeight` clamps a bottom-anchored overlay to the space above
 * its bottom edge, keeping a 12px viewport margin that widens to the frame's
 * published `--dsh-frame-top-clearance` (the macOS window strip).
 */
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useAnchoredMaxHeight } from '../src/client/useAnchoredMaxHeight.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.style.removeProperty('--dsh-frame-top-clearance')
})

/** Render the hook against an element whose bottom edge sits at `bottom`. */
function Probe({ cap, margin }: { cap: number; margin?: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const maxHeight = useAnchoredMaxHeight(ref, cap, 0, margin)
  return <div ref={ref} data-testid="probe" data-max-height={maxHeight} />
}

/** Pin jsdom's zero-size layout to a fixed bottom edge. */
function stubBottom(bottom: number): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, bottom - 100, 200, 100),
  )
}

describe('useAnchoredMaxHeight', () => {
  it('clamps to the space above the bottom edge minus the 12px margin', () => {
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={400} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('288')
  })

  it('widens the margin to the frame top clearance when published', () => {
    document.documentElement.style.setProperty('--dsh-frame-top-clearance', '48px')
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={400} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('232')
  })

  it('keeps a caller-raised margin over a published smaller clearance', () => {
    document.documentElement.style.setProperty('--dsh-frame-top-clearance', '48px')
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={400} margin={84} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('216')
  })

  it('never exceeds the design cap', () => {
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={100} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('100')
  })

  it('clamps below a vertical clipping ancestor and refits on visualViewport and ResizeObserver updates', () => {
    const viewport = new EventTarget()
    vi.stubGlobal('visualViewport', viewport)
    const observed: Element[] = []
    let resizeCallback: ResizeObserverCallback | undefined
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resizeCallback = callback }
      observe(target: Element) { observed.push(target) }
      unobserve() {}
      disconnect = disconnect
    })

    let probeBottom = 300
    let scrollerTop = 100
    function Nested() {
      const ref = useRef<HTMLDivElement>(null)
      const maxHeight = useAnchoredMaxHeight(ref, 400, 0, 12)
      return (
        <div data-testid="scroller" style={{ overflowY: 'auto' }}>
          <div data-testid="anchor">
            <div ref={ref} data-testid="probe" data-max-height={maxHeight} />
          </div>
        </div>
      )
    }

    const getRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'scroller') return new DOMRect(0, scrollerTop, 390, 400)
      return new DOMRect(0, probeBottom - 100, 200, 100)
    })
    const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'probe' ? this.parentElement : null
    })

    const { getByTestId, unmount } = render(<Nested />)
    // Scroller top 100 + 8px clip gap = 108; 300 - 108 = 192.
    expect(getByTestId('probe').dataset.maxHeight).toBe('192')
    expect(observed).toContain(getByTestId('scroller'))
    expect(observed).toContain(getByTestId('anchor'))
    expect(observed).toContain(document.documentElement)

    // Keyboard shrinks visualViewport and moves the anchor up.
    probeBottom = 220
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(getByTestId('probe').dataset.maxHeight).toBe('112')

    // Layout container resize updates the clamp even without window resize.
    scrollerTop = 120
    act(() => { resizeCallback?.([], {} as ResizeObserver) })
    expect(getByTestId('probe').dataset.maxHeight).toBe('92')

    unmount()
    expect(disconnect).toHaveBeenCalledTimes(1)
    getRect.mockRestore()
    offsetParent.mockRestore()
  })

  it('works cleanly without visualViewport or ResizeObserver', () => {
    vi.stubGlobal('visualViewport', undefined)
    vi.stubGlobal('ResizeObserver', undefined)
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={400} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('288')
  })
})
