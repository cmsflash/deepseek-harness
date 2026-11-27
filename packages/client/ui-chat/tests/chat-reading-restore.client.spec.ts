// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ChatScrollPosition } from '../src/client/contract/slots.ts'
import { ChatReading } from '../src/client/chat/use-chat-reading.ts'
import { ChatViewport, type ViewportLanding } from '../src/client/chat/use-chat-viewport.ts'
import { ScrollFollow } from '../src/client/chat/use-scroll-follow.ts'

const POSITION: ChatScrollPosition = {
  anchorKey: '14:assistant-step4:1', anchorTop: -74, scrollTop: 20_139, anchorSeq: 42,
}
const RAW: ViewportLanding = { metrics: { top: 2_000, floor: 2_000, height: 500 }, position: null, turn: null }

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function fixture(savedPosition: ChatScrollPosition | null) {
  let saved = savedPosition
  const save = vi.fn((position: ChatScrollPosition | null) => { saved = position })
  const viewport = new ChatViewport()
  const restore = vi.spyOn(viewport, 'restore')
  const preserve = vi.spyOn(viewport, 'beginPreserving')
  const gate = Promise.withResolvers<undefined>()
  const loadThrough = vi.fn(() => gate.promise)
  const reading = new ChatReading(viewport, {
    read: () => saved, save,
  }, {
    initialized: false, followingTail: saved === null, activeTurn: 88,
  }, () => {}, new ScrollFollow(saved === null, 24), {
    resolveAnchorSeq: anchorKey => anchorKey === POSITION.anchorKey ? POSITION.anchorSeq! : null,
    loadThrough, firstSeq: 1_000, hasMore: true,
  })
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    nextFrame += 1
    frames.set(nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => { frames.delete(frame) })
  const flushFrames = () => {
    for (const [id, callback] of [...frames]) {
      frames.delete(id)
      callback(0)
    }
  }
  return { viewport, restore, preserve, reading, gate, loadThrough, save, frames, flushFrames,
    saved: () => saved }
}

describe('saved Chat anchor recovery', () => {
  it('loads an evicted anchor instead of converting its clamped raw fallback into bottom-follow', async () => {
    const h = fixture(POSITION)
    h.restore.mockReturnValueOnce(RAW)
    h.reading.restore()
    expect(h.loadThrough).toHaveBeenCalledOnce()
    expect(h.loadThrough).toHaveBeenCalledWith(SessionSeq(42))
    expect(h.reading.restoring).toBe(true)
    expect(h.save).not.toHaveBeenCalled()
    h.gate.resolve(undefined)
    await h.gate.promise
    await vi.waitFor(() => { expect(h.frames.size).toBeGreaterThan(0) })
    h.restore.mockReturnValueOnce({
      metrics: { top: 900, floor: 5_000, height: 500 }, position: POSITION, turn: 4,
    })
    h.flushFrames()
    expect(h.restore).toHaveBeenCalledTimes(2)
    expect(h.preserve).toHaveBeenCalledWith(POSITION)
    expect(h.saved()).toEqual(POSITION)
    expect(h.reading.restoring).toBe(false)
    expect(h.save).not.toHaveBeenCalledWith(null)
    h.reading.dispose()
  })

  it('retains raw-position recovery when a saved anchor has no sequence', () => {
    const position = { ...POSITION, anchorSeq: undefined }
    const h = fixture(position)
    h.restore.mockReturnValueOnce(RAW)
    h.reading.restore()
    expect(h.loadThrough).not.toHaveBeenCalled()
    expect(h.save).toHaveBeenCalledWith(null)
    h.reading.dispose()
  })

  it('ignores a history load completed after disposal', async () => {
    const h = fixture(POSITION)
    h.restore.mockReturnValueOnce(RAW)
    h.reading.restore()
    h.reading.dispose()
    h.gate.resolve(undefined)
    await h.gate.promise
    await Promise.resolve()
    expect(h.frames.size).toBe(0)
    expect(h.restore).toHaveBeenCalledOnce()
    expect(h.save).not.toHaveBeenCalled()
  })
})
