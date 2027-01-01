/**
 * Viewport-fit hook for bottom-anchored overlays (slash menu, popupSelect):
 * the element's bottom edge is laid out independent of its height, so it
 * grows upward and only the top edge can collide with the viewport — clamp
 * the design cap to the space between that edge and the viewport top.
 */
import { useLayoutEffect, useState } from 'react'
import type { RefObject } from 'react'
import { overlayTopMargin } from './overlay-top-margin.ts'

/**
 * Safe distance kept between the overlay and the viewport top edge (mirrors
 * the Menu portal margin); the frame's overlay inset widens it.
 */
const MARGIN = 12

/** Breathing room kept below a vertical clipping ancestor's top edge. */
const CLIP_GAP = 8

/** Overflowing or clipping vertical ancestors inside the document body. */
function clippingAncestors(element: HTMLElement): HTMLElement[] {
  const ancestors: HTMLElement[] = []
  for (
    let ancestor = element.parentElement;
    ancestor !== null && ancestor !== document.body && ancestor !== document.documentElement;
    ancestor = ancestor.parentElement
  ) {
    const overflowY = getComputedStyle(ancestor).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden' || overflowY === 'clip') {
      ancestors.push(ancestor)
    }
  }
  return ancestors
}

/**
 * Clamp a bottom-anchored overlay's max-height to the viewport and any vertical
 * clipping ancestor above it.
 * @param ref - the overlay element; a null current (overlay closed) skips measuring.
 * @param cap - design max-height in px (the clamp never exceeds it).
 * @param signal - re-measure trigger: pass the overlay's render state so anchor
 *   moves (composer growth) re-fit; resize/scroll/visualViewport/ResizeObserver re-fit while mounted.
 * @param margin - viewport top margin floor in px; the frame's overlay
 *   inset widens it. Callers under fixed chrome (the conversation header)
 *   raise it past their chrome's height.
 * @returns the max-height to apply inline, in px.
 */
export function useAnchoredMaxHeight(ref: RefObject<HTMLElement | null>, cap: number, signal: unknown, margin: number = MARGIN): number {
  const [maxHeight, setMaxHeight] = useState(cap)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const ancestors = clippingAncestors(el)
    const fit = () => {
      const topFloor = ancestors.reduce(
        (floor, ancestor) => Math.max(floor, ancestor.getBoundingClientRect().top + CLIP_GAP),
        overlayTopMargin(margin),
      )
      setMaxHeight(Math.min(cap, Math.max(0, el.getBoundingClientRect().bottom - topFloor)))
    }
    fit()
    window.addEventListener('resize', fit)
    window.addEventListener('scroll', fit, true)
    const viewport = window.visualViewport
    viewport?.addEventListener('resize', fit)
    viewport?.addEventListener('scroll', fit)
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(fit)
      for (const ancestor of ancestors) observer.observe(ancestor)
      if (el.offsetParent instanceof HTMLElement) observer.observe(el.offsetParent)
      observer.observe(document.documentElement)
    }
    return () => {
      window.removeEventListener('resize', fit)
      window.removeEventListener('scroll', fit, true)
      viewport?.removeEventListener('resize', fit)
      viewport?.removeEventListener('scroll', fit)
      observer?.disconnect()
    }
  }, [ref, cap, signal, margin])
  return maxHeight
}
