// @vitest-environment jsdom
/**
 * Specs for the reader's place across a content replacement: which block is
 * remembered, how it is found again after insertions, deletions and edits, and
 * how long late layout is held to it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureAnchor, holdAnchor, restoreAnchor } from '../src/client/document/scroll-anchor.ts'

const ROW = 20

/** A scrollport whose blocks are stacked 20px rows; rects follow `scrollTop`. */
function scrollport(): HTMLElement {
  const port = document.createElement('div')
  document.body.append(port)
  vi.spyOn(port, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 100, 300, 200))
  return port
}

/** Replace the content with rows: a string is a paragraph, an array a `pre` of lines. */
function fill(port: HTMLElement, rows: readonly (string | readonly string[])[]): void {
  port.replaceChildren()
  const root = document.createElement('div')
  port.append(root)
  let top = 0
  const place = (element: HTMLElement, height: number): void => {
    const from = top
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 100 + from - port.scrollTop, 300, height))
  }
  for (const row of rows) {
    if (typeof row === 'string') {
      const block = row.startsWith('img:') ? Object.assign(document.createElement('img'), { src: row.slice(4) }) : document.createElement('p')
      if (!row.startsWith('img:')) block.textContent = row
      place(block, ROW)
      root.append(block)
      top += ROW
      continue
    }
    const pre = document.createElement('pre')
    place(pre, ROW * row.length)
    for (const text of row) {
      const line = document.createElement('span')
      line.className = 'line'
      line.textContent = text
      place(line, ROW)
      pre.append(line)
      top += ROW
    }
    root.append(pre)
  }
}

/** The text of the block whose top edge is at or first below the viewport's. */
function topBlock(port: HTMLElement): string | null | undefined {
  return [...port.querySelectorAll<HTMLElement>('p, .line, img')].find(block => block.getBoundingClientRect().top >= 100)?.textContent
}

const prose = (count: number, prefix = 'Paragraph number'): string[] => Array.from({ length: count }, (_, index) => `${prefix} ${index}`)

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('captureAnchor', () => {
  it('remembers nothing at the start of the document or without a block in view', () => {
    const port = scrollport()
    fill(port, prose(5))
    expect(captureAnchor(port)).toBeUndefined()
    port.scrollTop = 500
    expect(captureAnchor(port)).toBeUndefined()
  })

  it('remembers the innermost block reaching into the viewport, with its neighbors nearest first', () => {
    const port = scrollport()
    fill(port, ['Intro paragraph', ['line one', 'line two', 'line three'], 'Outro paragraph'])
    port.scrollTop = 45
    const anchor = captureAnchor(port)!
    expect(anchor.scrollTop).toBe(45)
    expect(anchor.entries.map(entry => [entry.relative, entry.key, entry.offset])).toEqual([
      [0, 'line two', -5], [-1, 'line one', -25], [1, 'line three', 15],
      [-2, 'line oneline twoline three', -25], [2, 'Outro paragraph', 35], [-3, 'Intro paragraph', -45],
    ])
  })
})

describe('restoreAnchor', () => {
  it.each([
    ['an insertion above', (rows: string[]) => ['New heading', 'New paragraph', ...rows]],
    ['a deletion above', (rows: string[]) => rows.slice(3)],
    ['an edit above and an insertion below', (rows: string[]) => ['Rewritten opening', ...rows.slice(1), 'Appended']],
  ])('keeps the block at its viewport offset across %s', (_name, change) => {
    const port = scrollport()
    const rows = prose(30)
    fill(port, rows)
    port.scrollTop = 205
    const anchor = captureAnchor(port)!
    fill(port, change(rows))
    expect(restoreAnchor(port, anchor)).toBe(true)
    expect(topBlock(port)).toBe('Paragraph number 11')
    expect(port.querySelectorAll('p')[change(rows).indexOf('Paragraph number 10')]!.getBoundingClientRect().top).toBe(95)
  })

  it('leaves the scroll offset alone when nothing moved', () => {
    const port = scrollport()
    fill(port, prose(30))
    port.scrollTop = 205.4
    const anchor = captureAnchor(port)!
    fill(port, prose(30))
    expect(restoreAnchor(port, anchor)).toBe(true)
    expect(port.scrollTop).toBe(205.4)
  })

  it('follows a neighbor when the block itself was deleted', () => {
    const port = scrollport()
    const rows = prose(30)
    fill(port, rows)
    port.scrollTop = 200
    const anchor = captureAnchor(port)!
    fill(port, ['Inserted', ...rows.filter(row => row !== 'Paragraph number 10')])
    expect(restoreAnchor(port, anchor)).toBe(true)
    // The block after the deleted one stays where it was; the one before takes the vacated place.
    expect(topBlock(port)).toBe('Paragraph number 9')
    expect(port.scrollTop).toBe(200)
  })

  it('tells repeated lines apart by their neighbors and ignores them without one', () => {
    const port = scrollport()
    const body = ['}', '', 'function alpha() {', '}', '', 'function beta() {', '}', '', 'function gamma() {', '}']
    fill(port, [body])
    port.scrollTop = 120
    const anchor = captureAnchor(port)!
    expect(anchor.entries[0]!.key).toBe('}')
    fill(port, [['// header', '', ...body]])
    expect(restoreAnchor(port, anchor)).toBe(true)
    expect(port.scrollTop).toBe(160)
    fill(port, ['}', 'Something else'])
    expect(restoreAnchor(port, anchor)).toBe(false)
    expect(port.scrollTop).toBe(120)
  })

  it('prefers the candidate nearest the old position among equally supported ones', () => {
    const port = scrollport()
    const stanza = ['Chorus line one', 'Chorus line two']
    fill(port, [...stanza, 'Verse one', ...stanza, 'Verse two', ...stanza])
    port.scrollTop = 60
    const anchor = captureAnchor(port)!
    expect(anchor.entries[0]!.key).toBe('Chorus line one')
    fill(port, [...stanza, 'Changed', ...stanza, 'Changed', ...stanza])
    expect(restoreAnchor(port, anchor)).toBe(true)
    expect(port.scrollTop).toBe(60)
  })

  it('follows an edited block near its old position when no remembered text survives', () => {
    const port = scrollport()
    fill(port, prose(30, 'A fairly long sentence that is about topic'))
    port.scrollTop = 200
    const anchor = captureAnchor(port)!
    const rewritten = prose(32, 'Different words entirely for item')
    rewritten[12] = 'A fairly long sentence, now edited, that is about topic 10'
    rewritten[13] = 'A fairly long sentence that was once topic 99'
    fill(port, rewritten)
    expect(restoreAnchor(port, anchor)).toBe(true)
    expect(port.scrollTop).toBe(240)
  })

  it('keeps the scroll offset when the content shares nothing with the remembered blocks', () => {
    const port = scrollport()
    fill(port, prose(30))
    port.scrollTop = 200
    const anchor = captureAnchor(port)!
    fill(port, prose(30, 'Unrelated'))
    port.scrollTop = 0
    expect(restoreAnchor(port, anchor)).toBe(false)
    expect(port.scrollTop).toBe(200)
    fill(port, ['a', 'b', 'c', 'd'])
    port.scrollTop = 40
    const short = captureAnchor(port)!
    fill(port, ['e', 'f'])
    expect(restoreAnchor(port, short)).toBe(false)
  })

  it('identifies an image by its source', () => {
    const port = scrollport()
    fill(port, ['First', 'img:https://example.test/diagram.png', 'Last'])
    port.scrollTop = 20
    const anchor = captureAnchor(port)!
    expect(anchor.entries[0]!.key).toBe('https://example.test/diagram.png')
    fill(port, ['Zeroth', 'First', 'img:https://example.test/diagram.png', 'Last'])
    expect(restoreAnchor(port, anchor)).toBe(true)
    expect(port.scrollTop).toBe(40)
  })
})

describe('holdAnchor', () => {
  function observers() {
    const made: { callback: ResizeObserverCallback; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = []
    vi.stubGlobal('ResizeObserver', class {
      readonly observe = vi.fn()
      readonly disconnect = vi.fn()
      constructor(callback: ResizeObserverCallback) { made.push({ callback, observe: this.observe, disconnect: this.disconnect }) }
    })
    return made
  }

  function replaced(): { port: HTMLElement; rows: string[]; anchor: NonNullable<ReturnType<typeof captureAnchor>> } {
    const port = scrollport()
    const rows = prose(30)
    fill(port, rows)
    port.scrollTop = 200
    const anchor = captureAnchor(port)!
    fill(port, ['Inserted', ...rows])
    return { port, rows, anchor }
  }

  it('holds the block through late layout until the content settles', () => {
    vi.useFakeTimers()
    const made = observers()
    const { port, rows, anchor } = replaced()
    holdAnchor(port, anchor)
    expect(port.scrollTop).toBe(220)
    expect(made[0]!.observe).toHaveBeenCalledExactlyOnceWith(port.firstElementChild)
    fill(port, ['Inserted', 'Late image', ...rows])
    made[0]!.callback([], {} as ResizeObserver)
    expect(port.scrollTop).toBe(240)
    vi.advanceTimersByTime(1000)
    expect(made[0]!.disconnect).toHaveBeenCalledOnce()
  })

  it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])('releases the block at the reader\'s %s', (gesture) => {
    vi.useFakeTimers()
    const made = observers()
    const { port, anchor } = replaced()
    holdAnchor(port, anchor)
    port.dispatchEvent(new Event(gesture))
    expect(made[0]!.disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    port.dispatchEvent(new Event(gesture))
    expect(made[0]!.disconnect).toHaveBeenCalledOnce()
  })

  it('lets go once the reader has scrolled without a new gesture, as touch momentum does', () => {
    vi.useFakeTimers()
    const made = observers()
    const { port, rows, anchor } = replaced()
    holdAnchor(port, anchor)
    // The scroll event of the hold's own write changes nothing.
    port.dispatchEvent(new Event('scroll'))
    expect(made[0]!.disconnect).not.toHaveBeenCalled()
    port.scrollTop = 300
    port.dispatchEvent(new Event('scroll'))
    expect(made[0]!.disconnect).toHaveBeenCalledOnce()
    expect(port.scrollTop).toBe(300)
    const next = replaced()
    holdAnchor(next.port, next.anchor)
    next.port.scrollTop = 300
    fill(next.port, ['Inserted', 'Late image', ...rows])
    made[1]!.callback([], {} as ResizeObserver)
    expect(next.port.scrollTop).toBe(300)
    expect(made[1]!.disconnect).toHaveBeenCalledOnce()
  })

  it('holds nothing when the block is gone, and its disposer ends a hold early', () => {
    vi.useFakeTimers()
    const made = observers()
    const { port, anchor } = replaced()
    fill(port, prose(30, 'Unrelated'))
    holdAnchor(port, anchor)()
    expect(made).toHaveLength(0)
    const next = replaced()
    holdAnchor(next.port, next.anchor)()
    expect(made[0]!.disconnect).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
