/** Follow-tail ownership, saved-position restoration, and sampled reader movement. */
import { useLayoutEffect, useState } from 'react'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ChatScrollPosition, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatViewport, ViewportLanding, ViewportScroll } from './use-chat-viewport.ts'
import { useScrollFollow, type ScrollFollow } from './use-scroll-follow.ts'

const FOLLOW_THRESHOLD = 24
const SCROLL_SAMPLE_INTERVAL_MS = 500

/** Reading facts that affect Chat chrome and initial rail placement. */
export interface ChatReadingState {
  readonly initialized: boolean
  readonly followingTail: boolean
  readonly activeTurn: number | null
}

/** Settled reader position delivered to history-navigation policy. */
export interface ReadingSample {
  readonly position: ChatScrollPosition | null
  readonly movedByReader: boolean
  readonly followingTail: boolean
}

type PositionStore = ChatViewSlotProps['chatScroll']

interface ChatReadingRecovery {
  readonly resolveAnchorSeq: (anchorKey: string) => number | null
  readonly loadThrough: ChatViewSlotProps['loadThrough']
  readonly firstSeq: number | null
  readonly hasMore: boolean
}

/** Owns reading policy and its cancellable sampling work, without DOM access. */
export class ChatReading {
  private sampleTimer: number | null = null
  private probeFrame: number | null = null
  private restoreFrame: number | null = null
  private recoveryAttempt: string | null = null
  private restoringAnchor: string | null = null
  private sampled: ((sample: ReadingSample) => void) | null = null

  constructor(
    private readonly viewport: ChatViewport,
    private store: PositionStore,
    private state: ChatReadingState,
    private readonly onChange: (state: ChatReadingState) => void,
    private readonly follow: ScrollFollow,
    private recovery?: ChatReadingRecovery,
  ) {}

  /**
   * Expose pending reader ownership to navigation and resize handlers.
   * @returns whether reader input still awaits interval or scrollend sampling.
   */
  get pending(): boolean { return this.sampleTimer !== null }
  /**
   * Expose the active follow policy.
   * @returns whether content growth retains bottom-follow ownership.
   */
  get followingTail(): boolean { return this.state.followingTail }
  /**
   * Expose an unfinished saved-anchor recovery to content commits.
   * @returns whether restoration still needs the saved semantic row.
   */
  get restoring(): boolean { return this.restoringAnchor !== null }

  /**
   * Adopt the committed Session's scroll memory.
   * @param store - scroll memory for the current Session.
   */
  setStore(store: PositionStore): void { this.store = store }

  /**
   * Adopt the current Session's sequence resolver and older-history loader.
   * @param recovery - semantic anchor recovery operations.
   */
  setRecovery(recovery: ChatReadingRecovery | undefined): void { this.recovery = recovery }

  /**
   * Connect history policy to settled reading observations.
   * @param sampled - receives settled reader positions.
   * @returns a disposer that disconnects only this listener.
   */
  connect(sampled: (sample: ReadingSample) => void): () => void {
    this.sampled = sampled
    return () => { if (this.sampled === sampled) this.sampled = null }
  }

  /** Cancel timers and animation frames and detach the sample listener. */
  dispose(): void {
    this.cancelPending()
    if (this.restoreFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.restoreFrame)
    this.restoreFrame = null
    this.recoveryAttempt = null
    this.restoringAnchor = null
    this.sampled = null
  }

  /** Release bottom follow and pending sampling for an explicit navigation. */
  pauseFollowing(): void {
    this.cancelPending()
    this.publish({ ...this.state, followingTail: false })
  }

  /**
   * Land at the current floor and clear saved reader position.
   * @param behavior - immediate positioning, or one native animation when the reader's own input moved the tail.
   */
  followTail(behavior: 'instant' | 'smooth' = 'instant'): void {
    this.restoringAnchor = null
    this.recoveryAttempt = null
    const landing = this.viewport.scrollToBottom(this.follow, behavior)
    if (landing === null) return
    this.cancelPending()
    this.commit(landing, true, this.viewport.latestTurn)
  }

  /**
   * Follow the tail on the active fold's animation clock.
   * @param input - whether the reader's own input requests the landing rather than a content change.
   * @returns whether a fold batch owns the tail movement instead of a separate scroll animation.
   */
  followInputFold(input: boolean): boolean {
    this.cancelPending()
    return this.viewport.followInputFold(this.follow, input)
  }

  /**
   * Let fold batches read follow intent and commit their tail landings.
   * @returns a disposer that disconnects this reading policy from the viewport.
   */
  bindFolds(): () => void {
    return this.viewport.bindReader({
      follow: this.follow,
      landedAtTail: (landing) => {
        this.cancelPending()
        this.commit(landing, true, this.viewport.latestTurn)
      },
      pending: () => this.pending,
    })
  }

  /** Stop a native follow animation where it is; the next sampled position decides follow intent. */
  interruptFollow(): void {
    this.viewport.interruptFollow(this.follow)
  }

  /**
   * Restore the Session's semantic position, or follow the tail when none is saved. A restored
   * position stays retained until the reader acts, because a view that mounts with its rows
   * already loaded can still reflow, for example when the content width is published after mount.
   */
  restore(): void {
    const saved = this.store.read()
    if (saved === null) {
      this.recoveryAttempt = null
      this.followTail()
      return
    }
    const landing = this.viewport.restore(saved)
    if (landing === null) return
    if (saved.anchorSeq !== undefined && landing.position === null && this.recovery !== undefined) {
      this.restoringAnchor = saved.anchorKey
      if (this.recovery.hasMore && (this.recovery.firstSeq === null || this.recovery.firstSeq > saved.anchorSeq)) {
        this.recover(saved.anchorKey, saved.anchorSeq)
      }
      return
    }
    this.restoringAnchor = null
    this.cancelPending()
    const following = this.follow.nearBottom(landing.metrics)
    this.commit(landing, following, following ? this.viewport.latestTurn : this.state.activeTurn, following)
    if (!this.state.followingTail) {
      const position = landing.position ?? this.viewport.capturePosition()
      if (position !== null) {
        if (landing.position === null) this.savePosition(position)
        this.viewport.beginPreserving(position)
      }
    }
    this.refreshActiveTurn()
  }

  /** Fetch an evicted semantic anchor instead of converting a clamped raw fallback into bottom-follow. */
  private recover(anchorKey: string, anchorSeq: number): void {
    if (this.recoveryAttempt === anchorKey || this.restoreFrame !== null || this.recovery === undefined) return
    this.recoveryAttempt = anchorKey
    const settled = (): void => {
      if (this.recoveryAttempt !== anchorKey || this.restoreFrame !== null) return
      this.recoveryAttempt = null
      const restore = (): void => {
        this.restoreFrame = null
        const current = this.store.read()
        if (current?.anchorKey === anchorKey && current.anchorSeq === anchorSeq) this.restore()
      }
      if (typeof requestAnimationFrame === 'function') this.restoreFrame = requestAnimationFrame(restore)
      else restore()
    }
    void this.recovery.loadThrough(SessionSeq(anchorSeq)).then(settled, settled)
  }

  /**
   * Adopt a known landing without rediscovering its anchor.
   * @param landing - measured navigation result that replaces pending reader input.
   */
  acceptNavigation(landing: ViewportLanding): void {
    this.restoringAnchor = null
    this.recoveryAttempt = null
    this.cancelPending()
    const following = this.follow.nearBottom(landing.metrics)
    this.commit(landing, following, landing.turn ?? (following ? this.viewport.latestTurn : this.state.activeTurn))
  }

  /**
   * Retain reading policy while history changes the anchor's geometry.
   * @param landing - compensated position that retains the current reading policy.
   */
  preservePosition(landing: ViewportLanding): void {
    this.cancelPending()
    this.commit(landing, this.state.followingTail, this.state.activeTurn)
  }

  /**
   * Handle pinned layout movement and reader arrivals at the floor immediately.
   * @param scroll - attributed scroll delivery; other reader movement remains pending until sampled.
   */
  readonly onScroll = (scroll: ViewportScroll): void => {
    // Native follow animation progress is not reader movement; scrollend settles it.
    if (this.follow.animating) return
    if ((!scroll.movedByReader && this.state.followingTail)
      || (scroll.movedByReader && Math.abs(scroll.metrics.top - scroll.metrics.floor) < 1)) {
      this.followTail()
      this.sampled?.({ position: null, movedByReader: scroll.movedByReader, followingTail: true })
      return
    }
    this.sampleTimer ??= window.setTimeout(this.flushSample, SCROLL_SAMPLE_INTERVAL_MS)
  }

  /**
   * Settle pending reader movement; only the outer scroller can finish its native follow animation.
   * @param outer - whether the event belongs to the outer scroller rather than a process body.
   */
  readonly onScrollEnd = (outer = true): void => {
    if (this.follow.animating) {
      if (!outer) return
      const scroll = this.viewport.readScroll()
      if (scroll === null) return
      if (this.follow.settle(scroll.metrics)) {
        this.followTail()
        return
      }
      this.viewport.acknowledge(scroll.metrics)
      this.publish({ ...this.state, followingTail: false })
      this.refreshActiveTurn()
      return
    }
    this.flushSample()
  }

  /** Reconcile a layout change without overriding unsampled reader input. */
  onResize(): void {
    if (this.pending) return
    if (this.state.followingTail) this.followTail()
    else this.refreshActiveTurn()
  }

  /** Resolve the active turn from tail ownership or a coalesced reading-line probe. */
  refreshActiveTurn(): void {
    if (this.pending) return
    if (this.state.followingTail) {
      this.publish({ ...this.state, initialized: true, activeTurn: this.viewport.latestTurn })
      return
    }
    if (this.probeFrame !== null) return
    if (typeof requestAnimationFrame !== 'function') this.probe()
    else this.probeFrame = requestAnimationFrame(this.probe)
  }

  private savePosition(position: ChatScrollPosition | null): void {
    if (position === null) { this.store.save(null); return }
    const anchorSeq = this.recovery?.resolveAnchorSeq(position.anchorKey) ?? position.anchorSeq
    this.store.save(anchorSeq === undefined ? position : { ...position, anchorSeq })
  }

  private commit(
    landing: ViewportLanding, followingTail: boolean, activeTurn: number | null, initialized = true,
  ): void {
    if (followingTail) this.store.save(null)
    else if (landing.position !== null) this.savePosition(landing.position)
    this.publish({ initialized, followingTail, activeTurn })
  }

  private publish(state: ChatReadingState): void {
    this.follow.setFollowing(state.followingTail)
    if (state.initialized === this.state.initialized && state.followingTail === this.state.followingTail
      && state.activeTurn === this.state.activeTurn) return
    this.state = state
    this.onChange(state)
  }

  private cancelPending(): void {
    if (this.sampleTimer !== null) window.clearTimeout(this.sampleTimer)
    if (this.probeFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.probeFrame)
    this.sampleTimer = null
    this.probeFrame = null
  }

  private readonly probe = (): void => {
    this.probeFrame = null
    if (this.pending) return
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    const activeTurn = this.follow.nearBottom(scroll.metrics) ? this.viewport.latestTurn : this.viewport.readVisibleTurn(scroll.metrics)
    this.publish({ ...this.state, initialized: true, activeTurn })
  }

  private readonly flushSample = (): void => {
    if (!this.pending) return
    this.cancelPending()
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    const followingTail = this.follow.sample(scroll.metrics, scroll.movedByReader)
    let position: ChatScrollPosition | null = null
    if (!scroll.movedByReader && followingTail) this.followTail()
    else {
      position = followingTail ? null : this.viewport.capturePosition()
      this.viewport.acknowledge(scroll.metrics)
      if (followingTail || position !== null) this.savePosition(position)
      const activeTurn = this.follow.nearBottom(scroll.metrics) ? this.viewport.latestTurn : this.viewport.readVisibleTurn(scroll.metrics)
      this.publish({ initialized: true, followingTail, activeTurn })
    }
    this.sampled?.({ position, movedByReader: scroll.movedByReader, followingTail })
  }
}

/**
 * Retain reading policy and expose only changes in visible reading state.
 * @param viewport - turn-aware DOM operations.
 * @param store - Session-owned semantic scroll memory.
 * @param initialTurn - latest loaded turn before the first landing.
 * @param recovery - optional sequence resolver and older-history loader for an evicted saved anchor.
 * @returns the reading owner and its React-visible state.
 */
export function useChatReading(
  viewport: ChatViewport, store: PositionStore, initialTurn: number | null, recovery?: ChatReadingRecovery,
): { reading: ChatReading; state: ChatReadingState } {
  const [state, setState] = useState<ChatReadingState>(() => ({
    initialized: false,
    followingTail: store.read() === null,
    activeTurn: initialTurn,
  }))
  const follow = useScrollFollow(state.followingTail, FOLLOW_THRESHOLD + 1)
  const [reading] = useState(() => new ChatReading(viewport, store, state, setState, follow, recovery))
  useLayoutEffect(() => { reading.setStore(store) }, [reading, store])
  useLayoutEffect(() => { reading.setRecovery(recovery) }, [reading, recovery])
  useLayoutEffect(() => reading.bindFolds(), [reading])
  useLayoutEffect(() => () => { reading.dispose() }, [reading])
  return { reading, state }
}
