/** Ordered Chat rows, local echoes, and running status share the flow slot's parent. */
import { memo, useCallback, useMemo, useState, type ReactElement } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationGroupedView, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import { ChatNodeSeat } from './ChatNodeSeat.tsx'
import { ChatGroupSeat } from './ChatGroupSeat.tsx'
import { CollapsedStepsRow } from './CollapsedStepsRow.tsx'
import { PendingSteeringBubble, PendingSubmissionBubble } from './MessageItem.tsx'
import { chatRenderKey } from './render-entry.ts'
import { estimateChatBody, TranscriptWindow } from './transcript-window.ts'
import { RunningStatus } from './RunningStatus.tsx'
import { collapseSettledSteps, type ChatFlowRow } from './step-collapse.ts'
import css from './ChatView.module.css'

/** Replace each group reference with its member references, in order. */
function flattenGroups(
  entries: readonly RenderEntry[],
  grouped: ConversationGroupedView<unknown> | undefined,
): readonly RenderEntry[] {
  if (!entries.some(entry => entry.kind === 'group')) return entries
  return entries.flatMap(entry => entry.kind === 'group'
    ? grouped?.groupSource(entry.key).getSnapshot()?.members ?? []
    : [entry])
}

function sameEntries(left: readonly RenderEntry[], right: readonly RenderEntry[]): boolean {
  return left === right || (left.length === right.length && left.every((entry, index) => {
    const other = right[index] as RenderEntry
    return entry.kind === other.kind && entry.key === other.key
      && (entry.kind === 'group' || (other.kind === 'node' && entry.groupPart === other.groupPart))
  }))
}

/** A local submission echo, or a Host-pending steering item without a local submission. */
type PendingInput = ChatFlowSlotProps['pendingInputs'][number]

/** Whether the echo is a local submission rather than a Host-pending steering item. */
function isLocalSubmission(item: PendingInput): item is PendingSubmission {
  return 'requestId' in item
}

/** Whether the echo is a local submission that opens a new Turn. */
function isTranscriptEcho(item: PendingInput): boolean {
  return isLocalSubmission(item) && item.placement === 'transcript'
}

/** Render the flow without adding a DOM parent or changing keyed row positions. */
export const ChatFlow = memo(function ChatFlow({
  entries, pendingInputs, lastInputTurn, deferCollapse, restoreAnchorKey, commitHistory, useConversation,
  useSession, useChat, useChatNode, useChatNodeBottom, useChatNodeProcess, useChatGroup, usePresentation, useConnectionState,
  useRunningKnown, useHistoryRenderQuietMs,
  useStore, actions, renderSlot, renderFactorySlot, t, useGroupAction, useGroupHeaderAction, expandTurn,
  cwd, openFile, inspectCall, inspectRequest, forkAt, loadImage,
}: ChatFlowSlotProps) {
  const nodeStore = useChat(snapshot => snapshot.nodes)
  // The Node store keeps its identity across publications, so the fold also depends on the order.
  const order = useChat(snapshot => snapshot.order)
  const timeline = useChat(snapshot => snapshot.timeline)
  const running = useSession(snapshot => snapshot.running)
  const disconnected = useConnectionState(state => state === 'disconnected' || state === 'connecting')
  const runningKnown = useRunningKnown(known => known)
  const stepDigests = useSession(snapshot => snapshot.stepDigests)
  const stepAccounts = useSession(snapshot => snapshot.stepAccounts)
  const expandingTurns = useSession(snapshot => snapshot.expandingTurns)
  const foldSettledSteps = usePresentation(policy => policy.foldSettledSteps)
  // Collapsed steps renders process groups flat, so the fold reads their members as rows.
  const foldEntries = useConversation(
    snapshot => foldSettledSteps ? flattenGroups(entries, snapshot.views.grouped('chat')) : entries,
    sameEntries,
  )
  // Reader-owned and deliberately not persisted: a fresh mount starts collapsed again.
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const toggleGroup = useCallback((group: string, turn: number, withheld: boolean) => {
    // The disclosure opens at once; the row reports loading until the withheld steps arrive.
    if (withheld) void expandTurn(turn)
    setExpandedGroups((current) => {
      const next = new Set(current)
      if (!next.delete(group)) next.add(group)
      return next
    })
  }, [expandTurn])
  const flow = useMemo<readonly ChatFlowRow[]>(
    () => foldSettledSteps
      ? collapseSettledSteps(foldEntries, nodeStore, expandedGroups, timeline, stepDigests, stepAccounts)
      : entries,
    [foldSettledSteps, entries, foldEntries, nodeStore, order, expandedGroups, timeline, stepDigests, stepAccounts],
  )
  const latestTurnAnchor = useChat(snapshot => snapshot.navigation.items().at(-1)?.anchorKey)
  const runningStartTime = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return location?.kind === 'turn' || location?.kind === 'step'
      ? location.turn.status === 'open' ? location.turn.start?.time : undefined
      : undefined
  })
  const latestTurnOpen = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return (location?.kind === 'turn' || location?.kind === 'step') && location.turn.status === 'open'
  })
  const holding = !running && latestTurnOpen
  const seatProps = {
    nodeStore, useChatNode, useChatNodeBottom, useChatNodeProcess, usePresentation,
    useStore, actions, renderSlot, t, useGroupAction, deferCollapse,
    cwd, openFile, inspectCall, inspectRequest, forkAt, loadImage,
  }
  const quietMs = useHistoryRenderQuietMs(value => value)
  const transcriptWindow = useMemo(() => new TranscriptWindow(quietMs, commitHistory), [quietMs, commitHistory])
  // The newest rich body paints before the first viewport observation or tail landing.
  const eagerBody = flow.findLastIndex(entry => entry.kind === 'node'
    && estimateChatBody(nodeStore.get(entry.key) as ChatNode | undefined, entry.groupPart) !== null)
  const rows = flow.map((entry, index) => {
    switch (entry.kind) {
      case 'node': {
        const anchorKey = entry.groupPart === undefined || entry.groupPart === 'response'
          ? entry.key : JSON.stringify([entry.key, entry.groupPart])
        return <ChatNodeSeat {...seatProps} key={chatRenderKey(entry)} nodeKey={entry.key}
          transcriptWindow={index !== eagerBody && anchorKey !== restoreAnchorKey ? transcriptWindow : undefined}
          {...entry.groupPart === undefined ? {} : { groupPart: entry.groupPart }} />
      }
      case 'group':
        return <ChatGroupSeat {...seatProps} key={chatRenderKey(entry)} groupKey={entry.key}
          useChatGroup={useChatGroup} useGroupHeaderAction={useGroupHeaderAction} />
      case 'collapsed': {
        const key = `collapsed:${entry.key}`
        return (
          <div key={key} className={css.flowItem} data-chat-anchor-key={key} data-chat-flow-key={key}
            data-chat-flow-kind="collapsed-steps" data-chat-turn={entry.turn}>
            <CollapsedStepsRow
              turn={entry.turn}
              startStep={entry.startStep}
              keys={entry.keys}
              metrics={entry.metrics}
              expanded={expandedGroups.has(entry.key)}
              loading={expandedGroups.has(entry.key) && expandingTurns.has(entry.turn)}
              onToggle={() => { toggleGroup(entry.key, entry.turn, entry.withheld) }}
              renderSlot={renderSlot}
              t={t}
            />
          </div>
        )
      }
      default:
        return assertNever(entry)
    }
  })
  // Transcript echoes open the running Turn and precede the status; steering
  // and Inbox echoes follow it, so the status stays on the running Turn's tail.
  // The first transcript echo opens the next Turn, whose first claim takes the
  // steering already pending ahead of it before that prompt; those echoes lead
  // the same Turn in claim order.
  const firstTranscript = pendingInputs.findIndex(isTranscriptEcho)
  const leadingRows: ReactElement[] = []
  const openingRows: ReactElement[] = []
  const pendingRows: ReactElement[] = []
  for (const [index, item] of pendingInputs.entries()) {
    const row = isLocalSubmission(item)
      ? <PendingSubmissionBubble key={item.requestId} submission={item}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
      : <PendingSteeringBubble key={item.id} content={item.content}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
    if (index <= firstTranscript) leadingRows.push(row)
    else if (isTranscriptEcho(item)) openingRows.push(row)
    else pendingRows.push(row)
  }
  const tail = entries.at(-1)
  const node = tail?.kind === 'node' ? nodeStore.get(tail.key) : undefined
  // An empty opening control follows the echoes that lead its Turn.
  // All rows share this keyed list so inserting the control keeps the echoes mounted.
  if (node?.kind === 'turn-process' && node.location.kind === 'turn'
    && node.location.turn.status === 'open' && node.location.turn.turn !== lastInputTurn) {
    rows.splice(rows.length - 1, 0, ...leadingRows.splice(0))
  }
  // Rows enter before the keyed status and echoes after it, so React never moves its DOM node. The
  // running bit and the Turn's end arrive separately: after the bit clears, an open latest Turn keeps
  // the status slot (hidden) until its actions row takes the slot in the same commit. While the Host
  // is unreachable the bit is clear without saying the Turn stopped, so the slot says that instead.
  return [
    ...rows, ...leadingRows, ...openingRows,
    ...running || holding ? [<RunningStatus key="running" startTime={runningStartTime} paused={disconnected}
      holding={holding} unknown={holding && !runningKnown} t={t} />] : [],
    ...pendingRows,
  ]
})
