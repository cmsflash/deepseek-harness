/**
 * Keeps the reader's place when a document's content is replaced under them.
 *
 * A file changes by whole-content replacement, so nothing says which block was
 * inserted or removed. The block at the top of the viewport is remembered by its
 * text together with its neighbors' texts, found again in the replaced content,
 * and put back at the same viewport offset. Matching falls back from the block
 * itself to a neighbor, then to a block near the same position that shares most
 * of its text; with no match the scroll offset is kept.
 */

/** Blocks a reader's position can be tied to, across the Markdown, code, and plain renderers. */
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, pre, tr, hr, img, dt, dd, [data-textpreview-line], .line'
/** Neighbors remembered on each side of the anchor block. */
const NEIGHBORS = 8
/** Blocks searched on each side of the anchor's former position for an edited version of it. */
const NEARBY = 40
/** Characters of a block's text that identify it. */
const KEY_LENGTH = 200
/** Shortest text that identifies a block without a matching neighbor. */
const DISTINCT_LENGTH = 8
/** Share of an edited block's text that must survive at its ends. */
const SIMILARITY = 0.5
/** How long content that is still laying out is held to the anchor, in ms. */
const SETTLE_MS = 1000

/** One remembered block. */
interface AnchorEntry {
  /** Position relative to the anchor block, in blocks. */
  readonly relative: number
  readonly key: string
  /** Distance from the scrollport's top edge to the block's, in px. */
  readonly offset: number
}

/** A reader's position, captured before a content replacement. */
export interface ScrollAnchor {
  readonly scrollTop: number
  /** The anchor block's position among the document's blocks. */
  readonly index: number
  /** The anchor block and its neighbors, nearest first and the preceding one before the following. */
  readonly entries: readonly AnchorEntry[]
}

function blocksOf(scrollport: HTMLElement): HTMLElement[] {
  return [...scrollport.querySelectorAll<HTMLElement>(BLOCKS)]
}

function keyOf(block: HTMLElement): string {
  const text = block instanceof HTMLImageElement ? block.src : block.textContent
  return text.replace(/\s+/gu, ' ').trim().slice(0, KEY_LENGTH)
}

/**
 * Remember the block at the top of the viewport and its neighbors.
 * @param scrollport - the scrolling element, before its content is replaced.
 * @returns the position, or `undefined` at the document's start, where a reader stays at the start.
 */
export function captureAnchor(scrollport: HTMLElement): ScrollAnchor | undefined {
  if (scrollport.scrollTop <= 0) return undefined
  const top = scrollport.getBoundingClientRect().top
  const blocks = blocksOf(scrollport)
  let index = -1
  let innermost: HTMLElement | undefined
  for (const [candidate, block] of blocks.entries()) {
    const rect = block.getBoundingClientRect()
    if (rect.bottom <= top + 1) continue
    // The first block reaching into the viewport, then the innermost block inside it that does.
    if (innermost !== undefined && !innermost.contains(block)) break
    index = candidate
    innermost = block
  }
  if (index === -1) return undefined
  const entries: AnchorEntry[] = []
  for (let distance = 0; distance <= NEIGHBORS; distance++) {
    for (const relative of distance === 0 ? [0] : [-distance, distance]) {
      const block = blocks[index + relative]
      if (block !== undefined) entries.push({ relative, key: keyOf(block), offset: block.getBoundingClientRect().top - top })
    }
  }
  return { scrollTop: scrollport.scrollTop, index, entries }
}

function similarity(left: string, right: string): number {
  const shortest = Math.min(left.length, right.length)
  let prefix = 0
  while (prefix < shortest && left[prefix] === right[prefix]) prefix++
  let suffix = 0
  while (suffix < shortest - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++
  return (prefix + suffix) / Math.max(left.length, right.length)
}

/** One block of the replaced content. */
interface Candidate {
  readonly index: number
  readonly block: HTMLElement
  readonly key: string
}

/** The replaced content's block standing for a remembered one, and that one's viewport offset. */
function locate(anchor: ScrollAnchor, candidates: readonly Candidate[]): { block: HTMLElement; offset: number } | undefined {
  const byKey = new Map<string, Candidate[]>()
  for (const candidate of candidates) {
    const held = byKey.get(candidate.key)
    if (held === undefined) byKey.set(candidate.key, [candidate])
    else held.push(candidate)
  }
  let best: { block: HTMLElement; offset: number; cost: number } | undefined
  for (const entry of anchor.entries) {
    const matches = byKey.get(entry.key) ?? []
    for (const { index, block } of matches) {
      let agreeing = 0
      for (const other of anchor.entries) {
        if (other !== entry && candidates[index + other.relative - entry.relative]?.key === other.key) agreeing++
      }
      // Repeated text such as blank lines says nothing without a neighbor that agrees.
      if (agreeing === 0 && (matches.length > 1 || entry.key.length < DISTINCT_LENGTH)) continue
      // More agreeing neighbors first, then the block nearest the anchor, then the least moved.
      const cost = (NEIGHBORS * 2 - agreeing) * 1e6 + Math.abs(entry.relative) * 1e4
        + Math.min(Math.abs(index - anchor.index - entry.relative), 9999)
      if (best === undefined || cost < best.cost) best = { block, offset: entry.offset, cost }
    }
  }
  if (best !== undefined) return best
  const [origin] = anchor.entries
  /* v8 ignore next -- a captured anchor always holds its own block first. */
  if (origin === undefined || origin.key.length < DISTINCT_LENGTH) return undefined
  let edited: { block: HTMLElement; score: number } | undefined
  for (const { block, key } of candidates.slice(Math.max(0, anchor.index - NEARBY), anchor.index + NEARBY + 1)) {
    const score = similarity(origin.key, key)
    if (score >= SIMILARITY && (edited === undefined || score > edited.score)) edited = { block, score }
  }
  return edited === undefined ? undefined : { block: edited.block, offset: origin.offset }
}

/**
 * Put a remembered block back at its viewport offset.
 * @param scrollport - the scrolling element, holding the replaced content.
 * @param anchor - the position captured before the replacement.
 * @returns whether a remembered block was found; without one the earlier scroll offset is applied.
 */
export function restoreAnchor(scrollport: HTMLElement, anchor: ScrollAnchor): boolean {
  const found = locate(anchor, blocksOf(scrollport).map((block, index) => ({ index, block, key: keyOf(block) })))
  if (found === undefined) {
    scrollport.scrollTop = anchor.scrollTop
    return false
  }
  const drift = found.block.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - found.offset
  if (Math.abs(drift) >= 1) scrollport.scrollTop += drift
  return true
}

/**
 * Restore a remembered position and hold it while late layout, such as an image
 * that finishes loading, moves the content. The hold ends after a short settling
 * period, at the reader's first scroll gesture or key press, or once the scroll
 * offset is no longer where the hold left it: momentum from an earlier touch
 * keeps scrolling without a new gesture, and writing the offset back would fight it.
 * @param scrollport - the scrolling element, holding the replaced content.
 * @param anchor - the position captured before the replacement.
 * @returns a disposer ending the hold.
 */
export function holdAnchor(scrollport: HTMLElement, anchor: ScrollAnchor): () => void {
  if (!restoreAnchor(scrollport, anchor)) return () => {}
  let held = scrollport.scrollTop
  const moved = (): boolean => Math.abs(scrollport.scrollTop - held) > 1
  const observer = new ResizeObserver(() => {
    if (moved()) {
      release()
      return
    }
    restoreAnchor(scrollport, anchor)
    held = scrollport.scrollTop
  })
  for (const child of scrollport.children) observer.observe(child)
  const gestures = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
  const scrolled = (): void => { if (moved()) release() }
  const release = (): void => {
    observer.disconnect()
    clearTimeout(timer)
    scrollport.removeEventListener('scroll', scrolled)
    for (const gesture of gestures) scrollport.removeEventListener(gesture, release)
  }
  const timer = setTimeout(release, SETTLE_MS)
  scrollport.addEventListener('scroll', scrolled, { passive: true })
  for (const gesture of gestures) scrollport.addEventListener(gesture, release, { passive: true })
  return release
}
