/** Copy-backed Session history that Client Sessions read before asking the Host. */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionChainLink, SessionHistoryRecord, SessionPageRequest, StepDigest } from '../../types.ts'

/** One record read from the local copy. */
export interface LocalHistoryRecord extends SessionHistoryRecord {
  /** Bytes of stored event text this record holds in memory after stripping. */
  readonly bytes: number
  /** The recorded stream was cut to its first-token prefix; the full event stays on disk. */
  readonly stripped?: true
  /** SHA-256 hex of the `request/header` header JSON; identical headers share it. */
  readonly headerKey?: string
}

/** One page read from the local copy, shaped like a Host page. */
export interface LocalHistoryPage {
  readonly records: readonly LocalHistoryRecord[]
  readonly hasMore: boolean
  readonly digests?: readonly StepDigest[]
  /** Last seq the page covers; the copy's head for an opening. */
  readonly cursor: number
  /** An opening read from a copy that does not yet hold the whole log; set only on openings. */
  readonly partial?: true
}

/** The events a local copy holds after one seq, read for a window held without a follow. */
export interface LocalHistoryTail {
  /** Every event after the requested seq, oldest first, each with its Host chain link. */
  readonly records: readonly LocalHistoryRecord[]
  /** Last seq the tail covers: the copy's head, or the requested seq when `records` is empty. */
  readonly cursor: number
}

/** Window fields of a local read; `full` turns off stripping and collapse. */
export type LocalHistoryWindow = Pick<SessionPageRequest, 'maxMessages' | 'turnWindow' | 'stepDetail'> & { readonly full: boolean }

/**
 * A browser copy of Session logs, installed through `ISessions.registerHistorySource`.
 * Sessions treat a rejected read like `undefined` and read from the Host.
 */
export interface SessionHistorySource {
  /**
   * Read the newest window of a complete copy, or of a partial copy while the Host is unreachable.
   * @param sessionId - the Session to open.
   * @param window - the opening window.
   * @returns the page, marked `partial` when the copy is partial, or `undefined` to open from the Host.
   */
  opening(sessionId: SessionId, window: LocalHistoryWindow): Promise<LocalHistoryPage | undefined>
  /**
   * Read one older page at a cut.
   * @param sessionId - the Session.
   * @param request - the window, the exclusive `beforeSeq` and the inclusive cut.
   * @returns the page, or `undefined` when the copy does not cover it.
   */
  page(
    sessionId: SessionId,
    request: LocalHistoryWindow & { readonly beforeSeq?: number; readonly throughSeq: number },
  ): Promise<LocalHistoryPage | undefined>
  /**
   * Read every event of an inclusive interval.
   * @param sessionId - the Session.
   * @param request - the interval and whether to keep heavy parts.
   * @returns the records, or `undefined` when the copy does not cover the interval.
   */
  interval(
    sessionId: SessionId,
    request: { readonly fromSeq: number; readonly throughSeq: number; readonly full: boolean },
  ): Promise<readonly LocalHistoryRecord[] | undefined>
  /**
   * Read the events a collapsed page withheld from one turn.
   * @param sessionId - the Session.
   * @param request - the turn, the window head, the cut and whether to keep heavy parts.
   * @returns the records, or `undefined` when the copy does not cover the turn.
   */
  elided(
    sessionId: SessionId,
    request: {
      readonly turn: number
      readonly fromSeq?: number
      readonly throughSeq: number
      readonly full: boolean
    },
  ): Promise<readonly LocalHistoryRecord[] | undefined>
  /**
   * Read every event the copy holds after one held event, for a window held without a follow.
   * @param sessionId - the Session.
   * @param request - the held window's newest seq with its Host chain link, whether to keep heavy
   *   parts, and the most events to return.
   * @returns the events after `afterSeq` through the copy's head, with no records when the copy
   *   ends there; or `undefined` when the copy cannot continue the window: it is not a complete
   *   verified copy, its link at `afterSeq` differs from `afterLink`, or more than `maxEvents`
   *   events follow.
   */
  tail(
    sessionId: SessionId,
    request: {
      readonly afterSeq: number
      readonly afterLink: SessionChainLink
      readonly full: boolean
      readonly maxEvents: number
    },
  ): Promise<LocalHistoryTail | undefined>
  /**
   * Offer stored lines that arrived live or in a resumed opening, in seq order.
   * @param sessionId - the Session.
   * @param lines - consecutive stored lines with the Host's links.
   */
  append(sessionId: SessionId, lines: readonly { readonly seq: number; readonly line: string; readonly link: SessionChainLink }[]): void
  /**
   * Record that the Session was opened on this device, which raises its download priority.
   * @param sessionId - the Session.
   */
  opened(sessionId: SessionId): void
  /**
   * Report that a Host snapshot replaced a window this copy opened, so the copy is checked and repaired.
   * @param sessionId - the Session.
   */
  diverged(sessionId: SessionId): void
  /**
   * Report that the Host announced a newer end of a Session's log, so the copy downloads what it lacks.
   * @param sessionId - the Session.
   * @param seq - seq of the newest durable event the Host announced.
   */
  advanced(sessionId: SessionId, seq: number): void
  /**
   * Observe complete copies as they store events, so a window held without a follow appends the
   * copy's tail while it is off screen.
   * @param listener - called with a Session's identity and its copy's new head after the copy,
   *   complete through that head, stored events for it.
   * @returns the disposer that stops the calls.
   */
  watch(listener: (sessionId: SessionId, head: number) => void): () => void
}

/** Device budgets supplied with a history source. */
export interface SessionHistorySourceOptions {
  /** Device-wide bytes of event text that live Sessions may hold in memory. */
  readonly memoryBudgetBytes: number
  /** How long a released Session keeps following before it suspends. */
  readonly warmFollowGraceMs: number
  /** How long a page the reader's own older-history load added stays out of eviction. */
  readonly readerLoadGraceMs: number
  /**
   * Most events a window held without a follow appends from the copy in one read. A copy further
   * ahead leaves the catch-up to the Host's opening on the window's return, which then replaces it.
   */
  readonly tailEvents: number
}
