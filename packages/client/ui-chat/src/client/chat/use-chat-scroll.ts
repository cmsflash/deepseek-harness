/** Composes viewport operations, reading policy, and history navigation for Chat. */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { TranscriptViewMode } from '../../chat-settings.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import { useChatNavigation, type ChatNavigation, type ChatNavigationInput } from './use-chat-navigation.ts'
import { useChatReading, type ChatReadingState } from './use-chat-reading.ts'
import { useChatViewport } from './use-chat-viewport.ts'
import type { FlowMotionRows } from './flow-motion.ts'

/** Minimum distance between reader-range reports. */
const VIEW_REPORT_INTERVAL_MS = 1000

/** Committed content and Session operations used to reconcile scroll ownership. */
export interface ChatScrollInput extends ChatNavigationInput {
  readonly chatScroll: ChatViewSlotProps['chatScroll']
  readonly order: readonly string[]
  readonly lastKey: string | null
  readonly lastIsUser: boolean
  readonly steeringId: string | null
  readonly submissionId: string | null
  /** The latest visible submission steers the running Turn instead of opening a new one. */
  readonly submissionSteers: boolean
  readonly running: boolean
  /** Enable the browser-local delayed-fold experiment and its input reveal animation. */
  readonly deferCompletedTurns: boolean
  /** A changed work-details preference resets fold reservations after the layout settles. */
  readonly transcriptView: TranscriptViewMode
  readonly loadedTurns: ReturnType<ChatSnapshot['navigation']['items']>
  /** Report the Session seq range the reader sees, so memory eviction keeps the visible pages. */
  readonly markViewed?: ((fromSeq: SessionSeq, toSeq: SessionSeq) => void) | undefined
  /**
   * Resolve one anchor row's Chat position through the Chat node data, or null when it names no event.
   * Synthetic rows stand between event seqs, so a position can be fractional.
   */
  readonly seqOfRow?: ((anchorKey: string, turn: number | null) => number | null) | undefined
}

interface ChatScrollState extends ChatReadingState {
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly columnRef: RefObject<HTMLDivElement | null>
  readonly busyTurn: number | null
  readonly navigateToTurn: ChatNavigation['navigateToTurn']
  readonly loadEarlier: ChatNavigation['loadEarlier']
  readonly historyInputHeld: boolean
  readonly historyProcessing: boolean
  readonly historyPending: boolean
  readonly historyEdgeRef: (element: HTMLDivElement | null) => void
  readonly returnToBottom: () => void
  readonly commitHistory: (commit: () => void) => void
  readonly motion: FlowMotionRows
}

/**
 * Coordinate scroll policy after Chat content commits. Initial history must be available
 * before automatic scroll or resize handling can initialize reading state and fold motion.
 * New submitted input supersedes pending reader sampling.
 * @param input - current Chat content, scroll memory, and history operations.
 * @returns element refs, visible reading state, and navigation callbacks.
 */
export function useChatScroll(input: ChatScrollInput): ChatScrollState {
  const {
    isOpen, order, firstSeq, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running,
    deferCompletedTurns, loadedTurns, chatScroll, hasMore, loadingOlder, historyLoadStatus,
    loadOlder, consumeOlder, loadThrough, transcriptView,
    markViewed, seqOfRow,
  } = input
  const { viewport, listRef, columnRef } = useChatViewport()
  const [historyInputHeld, setHistoryInputHeld] = useState(false)
  const recovery = useMemo(() => ({
    resolveAnchorSeq: (anchorKey: string): number | null => seqOfRow?.(anchorKey, null) ?? null,
    loadThrough, firstSeq, hasMore,
  }), [firstSeq, hasMore, loadThrough, seqOfRow])
  const { reading, state } = useChatReading(viewport, chatScroll, loadedTurns.at(-1)?.turn ?? null, recovery)
  const navigationInput = useMemo(() => ({
    firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough,
  }), [firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough])
  const { navigation, busyTurn, historyPending, historyProcessing } = useChatNavigation(viewport, reading, navigationInput)
  const content = useRef<{ input: ChatScrollInput; applied: ChatScrollInput | null; opened: boolean }>({
    input, applied: null, opened: false,
  })
  const lastViewReport = useRef(0)
  const reportedOpened = useRef(false)
  // A fold batch owns layout and scrolling until it lands: at the tail for own input or a following
  // reader, otherwise with the reader's content still. Growth consumes any room the landing installed.
  const cancelPendingFollow = useCallback(() => { viewport.motion.cancelInput() }, [viewport])
  // Geometry measuring is the host's choice: the memory reporter reads rows
  // only when the host binds both the reader-range sink and the mapping.
  const reportsViewed = markViewed !== undefined && seqOfRow !== undefined
  const reportViewed = useCallback(() => {
    const list = listRef.current
    if (list === null || markViewed === undefined || seqOfRow === undefined) return
    if (!content.current.opened) return
    const now = Date.now()
    if (now - lastViewReport.current < VIEW_REPORT_INTERVAL_MS) return
    const scroller = list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    const bounds = scroller.getBoundingClientRect()
    let from: number | null = null
    let to: number | null = null
    for (const row of list.querySelectorAll<HTMLElement>('[data-chat-anchor-key]:not([hidden]):not([hidden] *)')) {
      const rect = row.getBoundingClientRect()
      if (rect.height === 0 || rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue
      const key = row.dataset.chatAnchorKey
      /* v8 ignore next -- the selector matches only rows that carry the attribute */
      if (key === undefined) continue
      const turnValue = row.dataset.chatTurn === undefined ? NaN : Number(row.dataset.chatTurn)
      const seq = seqOfRow(key, Number.isSafeInteger(turnValue) ? turnValue : null)
      if (seq === null) continue
      if (from === null || seq < from) from = seq
      if (to === null || seq > to) to = seq
    }
    if (from === null || to === null) return
    lastViewReport.current = now
    // Widen fractional row positions to the whole seqs around them.
    markViewed(SessionSeq(Math.max(0, Math.floor(from))), SessionSeq(Math.max(0, Math.ceil(to))))
  }, [reportsViewed, listRef, markViewed, seqOfRow])

  const processContent = useCallback(() => {
    const current = content.current.input
    if (!current.isOpen && !content.current.opened) return
    const previous = content.current.applied
    const steeringInput = current.steeringId !== null && current.steeringId !== previous?.steeringId
      && current.steeringId !== previous?.submissionId
    const submissionInput = current.submissionId !== null && current.submissionId !== previous?.submissionId
      && current.submissionId !== previous?.steeringId
    const ownInput = (current.lastIsUser && current.lastKey !== previous?.lastKey) || steeringInput || submissionInput
    if (reading.pending && !ownInput) return
    content.current.applied = current
    if (current.isOpen && !content.current.opened) {
      content.current.opened = true
      navigation.reset()
      reading.restore()
      return
    }
    if (ownInput) {
      navigation.cancel()
      if (current.deferCompletedTurns && reading.followInputFold(true)) return
      // Steering lands at once: the running Turn keeps streaming above its echo, and that growth would push
      // the echo down under a native animation.
      const steering = steeringInput || (submissionInput && current.submissionSteers)
      reading.followTail(current.deferCompletedTurns && !steering ? 'smooth' : 'instant')
      return
    }
    if (reading.restoring) {
      reading.restore()
      return
    }
    if (navigation.contentCommitted()) {
      navigation.reconcile()
      return
    }
    const tipChanged = previous === null || current.isOpen !== previous.isOpen
      || current.firstSeq !== previous.firstSeq || current.lastKey !== previous.lastKey
      || current.order.length !== previous.order.length || current.running !== previous.running
      || current.steeringId !== previous.steeringId || current.submissionId !== previous.submissionId
    if (tipChanged && reading.followingTail) {
      navigation.cancel()
      if (current.deferCompletedTurns && reading.followInputFold(false)) return
      reading.followTail()
    } else navigation.reconcile()
  }, [reading, navigation])

  useLayoutEffect(() => {
    const disconnectViewport = viewport.connect({
      scroll: (event) => {
        if (!content.current.opened) return
        if (!event.movedByReader && viewport.motion.foldActive()) return
        reading.onScroll(event)
        reportViewed()
      },
      scrollEnd: (outer) => {
        reading.onScrollEnd(outer)
        navigation.requestHistoryCheck()
        navigation.readerSettled()
        reportViewed()
      },
      interact: () => { navigation.readerInteracted() },
      history: () => {
        setHistoryInputHeld(viewport.historyInputHeld)
        if (content.current.opened) navigation.requestHistoryCheck()
      },
      intent: () => { cancelPendingFollow(); reading.interruptFollow() },
      resize: () => {
        if (!content.current.opened) return
        navigation.requestHistoryCheck()
        if (navigation.contentCommitted()) {
          navigation.reconcile()
          return
        }
        if (!content.current.input.deferCompletedTurns || !viewport.motion.foldActive()) reading.onResize()
        navigation.reconcile()
      },
    })
    const disconnectReading = reading.connect((sample) => {
      navigation.readerSampled(sample)
      processContent()
      navigation.requestHistoryCheck()
    })
    return () => {
      disconnectViewport()
      disconnectReading()
      content.current.opened = false
      content.current.applied = null
    }
  }, [viewport, reading, navigation, processContent, cancelPendingFollow, reportViewed])

  useLayoutEffect(() => {
    const previous = content.current.input
    content.current.input = {
      order, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running, loadedTurns,
      chatScroll, deferCompletedTurns, transcriptView, ...navigationInput,
    }
    if (!deferCompletedTurns) {
      cancelPendingFollow()
      reading.interruptFollow()
    }
    viewport.updateTurns(loadedTurns)
    const layoutChanged = previous.order !== order || previous.isOpen !== isOpen
    const historyConsumed = previous.historyLoadStatus === 'pendingConsumption' && historyLoadStatus === 'idle'
    if (!isOpen || historyLoadStatus === 'error') viewport.cancelHistoryPrepend()
    else if (layoutChanged || historyConsumed) {
      const landing = viewport.finishHistoryPrepend()
      if (landing !== null) reading.preservePosition(landing)
    }
    if (layoutChanged) viewport.invalidate()
    viewport.reclaimBelow()
    processContent()
    // The first mounted report runs regardless of the scroll rhythm; later
    // ones stay throttled inside the report itself.
    if (content.current.opened && !reportedOpened.current) {
      reportedOpened.current = true
      lastViewReport.current = 0
      reportViewed()
    }
    if (layoutChanged && content.current.opened) reading.refreshActiveTurn()
    if (content.current.opened) navigation.requestHistoryCheck()
  }, [
    viewport, reading, processContent, navigationInput, isOpen, order, lastKey, lastIsUser,
    steeringId, submissionId, submissionSteers, running, loadedTurns, chatScroll, deferCompletedTurns, transcriptView,
    cancelPendingFollow, reportViewed,
  ])

  const previousView = useRef(transcriptView)
  useLayoutEffect(() => {
    if (previousView.current === transcriptView) return
    previousView.current = transcriptView
    cancelPendingFollow()
    reading.interruptFollow()
    return viewport.motion.onFoldIdle(() => {
      viewport.resetBelow()
      if (content.current.opened) reading.onResize()
    })
  }, [transcriptView, viewport, reading, cancelPendingFollow])

  const returnToBottom = useCallback(() => {
    cancelPendingFollow()
    navigation.cancel()
    reading.followTail()
  }, [navigation, reading, cancelPendingFollow])

  return {
    listRef, columnRef, ...state, busyTurn, motion: viewport.motion,
    navigateToTurn: navigation.navigateToTurn,
    loadEarlier: navigation.loadEarlier,
    historyPending,
    historyProcessing,
    historyInputHeld,
    historyEdgeRef: viewport.setHistoryEdge,
    returnToBottom,
    commitHistory: viewport.commitHistory,
  }
}
