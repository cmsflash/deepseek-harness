/** Browser-safe request, result, and lifecycle vocabulary for the Session Remote service. */

import type {} from '@deepseek-ai/dsh-agent/types'
import type { NativeFileApplication } from '@deepseek-ai/dsh-native-command/types'
import type {
  ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId, MessageId } from '@deepseek-ai/dsh-llm/types'
import type { LlmModelBadge, TextBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionOrigin, SessionSeq, SessionSeqCursor, TurnEndCancelCause, TurnEndReason } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionSummaryExcluded, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection/types'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { TurnTokenUsage } from '@deepseek-ai/dsh-token-meter/turn-usage'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

export type { SessionListMetadata } from '@deepseek-ai/dsh-session-query/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Eligible latest failed turn/end for an empty prompt, or null. */
    conversationContinuation: SessionSeq | null
    /** Whether the latest turn is open or how it ended; null before the first turn. */
    latestTurn: LatestTurnState | null
    /**
     * Image-intake limits enforced by the Session prompt endpoint. Boot
     * constant, excluded from Session summary payloads: every Session shares
     * it, so a list row would repeat one host-wide fact.
     */
    imageLimits: SessionProjectionSummaryExcluded<ImageAttachmentLimits>
  }
}

/** `open` from a `turn/start` until its `turn/end`, then that end's reason kind. */
export type LatestTurnStatus = 'open' | TurnEndReason['kind']

/**
 * The latest turn boundary in a Session log. A cold Session-list row reports
 * an `open` turn as `interrupted`: no Agent runs it, and the next resume
 * appends that closer.
 */
export interface LatestTurnState {
  readonly status: LatestTurnStatus
  /** Cancellation cause kind of an `aborted` end; null for every other status. */
  readonly cancelCause: TurnEndCancelCause['kind'] | null
}

/**
 * Summary wire values a Session-list row carries. A `sequenced` block carries
 * every summary key computed at its `asOfSeq`; a `cached` block carries the
 * values the persisted cache holds and may omit keys or trail the Session.
 * The block omits the keys whose unit declares `summary: false`. `kind` and `asOfSeq` are independent facts: `kind` says
 * which sequence space `asOfSeq` belongs to, and therefore how a client may
 * merge the block; `asOfSeq` is the producer's watermark in that space.
 */
export interface SessionProjectionHints {
  /**
   * `sequenced`: the Host's live registry produced the block for an attached
   * Session, so `asOfSeq` is comparable with baselines and frames of the same
   * connection. `cached`: a header-only listing viewed the block from the
   * persisted projection cache, so `asOfSeq` is the stored record's own
   * watermark and must not be compared with the connected Session's values.
   */
  readonly kind: 'cached' | 'sequenced'
  /** Watermark of the block in the sequence space named by `kind`. */
  readonly asOfSeq: number
  /** Provider-validated summary values present in the block; omitted keys remain unknown. */
  readonly values: Partial<SessionProjectionSummaryValues>
}

/**
 * Projection values at an exact Session event cursor: every value, or, in
 * answer to a request that said which values it holds, the values that changed
 * since then and the keys of the rest.
 */
export interface SessionProjectionBaseline {
  readonly asOfSeq: number
  /** Provider-validated values; a key in neither this nor `retained` is an absent capability at this cut. */
  readonly values: SessionProjectionValues
  /** Session log chain link at `asOfSeq`, when the Host keeps a chain for the log. */
  readonly link?: SessionChainLink
  /**
   * Keys whose values the Host left out because the requester holds them: the
   * value of each at `asOfSeq` is the one the requester has. Present only in
   * answer to a {@link SessionFollowRequest} with `projections` or a
   * {@link SessionControlRequest} with `delta`.
   */
  readonly retained?: readonly string[]
  /**
   * Present when the Host omitted `summary: false` keys because the caller
   * requested a summary-only control baseline for Sessions it does not yet
   * hold. Such blocks carry no `link` and do not clear already-held keys.
   */
  readonly summary?: true
}

/**
 * The projection values a Client holds for one Session: the values the Host
 * computed at `asOfSeq`, when the Session log's chain link there was `link`.
 */
export interface SessionProjectionsHeld {
  readonly asOfSeq: number
  readonly link: SessionChainLink
}

/** Typed known projections plus JSON-safe values contributed outside this compilation face. */
export type SessionProjectionValues = Partial<SessionProjectionMap>
  & Readonly<Record<string, SessionProjectionValue>>

/**
 * Browser-submitted prompt content; the Host promotes image bytes to durable
 * references. File parts carry the opaque receipt returned by a preceding
 * upload on the same Session; the receipt of an image upload enters the
 * message as that image.
 */
export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }

/** Complete model selection for one Session. */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
  /** Provider-authored label shown beside the name; display data only. */
  readonly badge?: LlmModelBadge
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** One client-requested mutation of a still-pending queue item. */
export type QueueAction =
  | {
    readonly kind: 'edit'
    /** Non-empty text-only replacement content. */
    readonly content: readonly TextBlock[]
  }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/** One Session list entry. */
export interface SessionSummary {
  /** Whether this Session currently owns a live Agent. */
  readonly agentAvailable: boolean
  /** Current for attached Sessions; otherwise the persistence format status when reported. */
  readonly formatStatus?: 'current' | 'migration-required'
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: SessionId
  readonly origin?: SessionOrigin
  readonly cwd?: string
  readonly projections?: SessionProjectionHints
}

/** One session-content search result. */
export interface SessionSearchItem {
  readonly sessionId: SessionId
  readonly snippet: string
}

/** Maximum number of Sessions returned by one search. */
export const SESSION_SEARCH_RESULT_LIMIT = 20

/** Maximum search snippet length in Unicode code points. */
export const SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS = 240

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A wait observation ended before a stopping state; the caller should reread. */
    'session/observation-ended': Record<string, never>
    /** No state arrived before the deadline; a timeout after a state returns its value instead. */
    'session/wait-timeout': Record<string, never>
    'session/provider-credentials-unavailable': Record<string, never>
    'session/provider-models-unavailable': { readonly provider: string }
    'session/model-unavailable': { readonly provider: string; readonly model: string }
    'session/conflict': {
      readonly sessionId: SessionId
      readonly requestedCwd: string
      readonly existingCwd?: string
    }
    'session/projections-unavailable': Record<string, never>
    'session/writer-held': { readonly sessionId: SessionId }
    'session/agent-busy': { readonly reason: string }
    'session/invalid-time-zone': { readonly value: string }
    'session/workspace-attach-failed': { readonly sessionId: SessionId; readonly workspaceId: string }
    'agent-preset/conflict': {
      readonly sessionId: SessionId
      readonly requestedPreset: string
    }
    'session/attachment-invalid': { readonly reason: string }
    'session/queue-item-not-found': { readonly itemId: MessageId }
    'session/steer-unavailable': { readonly itemId: MessageId }
    'session/title-invalid': { readonly sessionId: SessionId }
    'session/fork-unavailable': { readonly sessionId: SessionId }
    'session/migration-required': { readonly sessionId: SessionId }
    'subagent/not-found': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
    }
    'subagent/catalog-diagnostic': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
      readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    }
  }
}

/** Session-addressed request for the human-invocable skill catalog. */
export interface SkillListRequest {
  readonly sessionId: SessionId
}

/** One skill available to the Session's human-facing composer. */
export interface SkillEntry {
  /** Absolute SKILL.md path when supplied by a filesystem provider. */
  readonly path?: string
  /** Kebab-case identifier referenced as `/name`. */
  readonly name: string
  /** Short routing description. */
  readonly description: string
  /** Optional extra routing guidance. */
  readonly whenToUse?: string
  /** Whether the same skill is also advertised to the model. */
  readonly modelInvocable: boolean
}

/** Human-invocable skills visible through one Session's composition. */
export interface SkillListValue {
  readonly skills: readonly SkillEntry[]
}

/** Session list request. */
export interface SessionListRequest {
  readonly cursor?: string
}

/** Session list response value. */
export interface SessionListValue {
  readonly items: readonly SessionSummary[]
}

/** Session search request. */
export interface SessionSearchRequest {
  readonly query: string
}

/** Session search response value. */
export interface SessionSearchValue {
  readonly items: readonly SessionSearchItem[]
  readonly hasMore: boolean
}

/** Request for a Session for a new conversation. */
export interface SessionCreateRequest {
  /** Workspace the Session joins; exclusive with `cwd`. */
  readonly workspaceId?: WorkspaceId
  /** Directory the Session owns when no Workspace is named. */
  readonly cwd?: string
  /** Blank Session to reuse while it is reusable, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Preset the Session runs, replacing a reused Session's recorded preset; the configured default when omitted. */
  readonly agentPreset?: string
}

/** Session creation response value. */
export interface SessionCreateValue {
  /** The created or reused Session, which may differ from the requested `sessionId`. */
  readonly sessionId: SessionId
  /** Preset the Session runs, when the deployment composes a preset roster. */
  readonly agentPreset?: string
}

/** Session model-selection request. */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: SessionId
}

/** Accepted model selection after Host resolution. */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** Session rename request. */
export interface SessionRenameRequest {
  readonly sessionId: SessionId
  readonly title: string
}

/** Normalized title and the durable event position that committed it. */
export interface SessionRenameValue {
  readonly title: string
  readonly seq: number
}

/** Session fork request. */
export interface SessionForkRequest {
  readonly sessionId: SessionId
  /** Exact inclusive source event seq; omission selects the latest completed-turn prefix. */
  readonly atSeq?: number
  /** False asks the Host to check for required migration before forking. Defaults to true. */
  readonly allowMigration?: boolean
  /** Durable classification of the child; omission creates an ordinary Session. */
  readonly origin?: 'side'
}

/** Identity of a newly forked Session. */
export interface SessionForkValue {
  readonly sessionId: SessionId
}

/** Session prompt request. */
export interface SessionPromptRequest {
  /** Client-minted identity persisted on the accepted inbox input, including empty continuation. */
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  /** Non-whitespace text or attachments; an empty array continues an eligible failed idle Session. */
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
}

/** Receipt after one prompt enters the target Agent inbox. */
export interface SessionPromptValue {
  readonly accepted: true
}

/** Durable image read request. */
export interface SessionAttachmentRequest {
  /** Gateway permission scope only; neither Session existence nor its image references are checked. */
  readonly sessionId: SessionId
  readonly attachment: ImageAttachmentRef
}

/** Durable image read response value. */
export interface SessionAttachmentValue {
  /** Supplied reference after ID, format, byte length, and dimensions verification; display fields are preserved. */
  readonly attachment: ImageAttachmentRef
  readonly data: string
}

/** Pending queue mutation request. */
export interface SessionUpdateQueueRequest {
  readonly sessionId: SessionId
  readonly itemId: MessageId
  readonly action: QueueAction
}

/** Receipt after one pending queue mutation commits. */
export interface SessionUpdateQueueValue {
  readonly accepted: true
}

/** Active-turn cancellation request. */
export interface SessionCancelRequest {
  readonly sessionId: SessionId
}

/** Receipt after cancellation is admitted to the live Agent. */
export interface SessionCancelValue {
  readonly accepted: true
}

/** Request to open one path prepared by a Session-aware caller on the Host desktop. */
export interface SessionOpenWorkspacePathRequest {
  /** File-manager navigation when requested; omission uses the default application. */
  readonly action?: 'reveal'
  /** Registered application identifier; ignored for reveal. Omission preserves the operating system default. */
  readonly application?: string
  /** Path after best-effort Session workspace resolution, in Host filesystem syntax. */
  readonly path: string
}

/** Confirmation that the Host handed a workspace path to its native opener. */
export interface SessionOpenWorkspacePathValue {
  readonly opened: true
}

/** Client-minted prompt identity used to reconcile optimistic and durable messages. */
export type SessionRequestId = Branded<'session-request-id'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Browser prompt correlation, optional Host-validated time zone, and the
     * caller that submitted the prompt. `principal` is written only for a
     * caller other than the owner, so an absent `principal` means the owner.
     */
    'user-rpc': { kind: 'user'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
    /** Empty retry user message with browser prompt correlation and caller metadata. */
    'retry-rpc': { kind: 'retry'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
  }
}

/** Durable identity selecting an ordinary Session or one direct subagent child. */
export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | {
    readonly kind: 'subagent'
    readonly parentSessionId: SessionId
    readonly childSessionId: SessionId
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }

/** One non-activating Session projection read. */
export interface SessionProjectionsRequest {
  readonly sessionId: SessionId
}

/** Exact projections carry their event cut; required migration returns sequence-free cache hints. Null means absent. */
export type SessionProjectionsValue =
  | (SessionProjectionBaseline & { readonly kind: 'sequenced' })
  | { readonly kind: 'migration-required'; readonly values: SessionProjectionValues }
  | null

/** One raw Session event with history-derived metadata in the Remote journal. */
export interface SessionEventEntry {
  readonly type: 'event'
  readonly event: SessionWireEvent
  /**
   * Whole-turn accounting on a turn/end served by `events`, `page`, or `follow`, independent of
   * the page; null when exact usage is unavailable. Pure `observeEvent` subscriptions omit it.
   */
  readonly turnUsage?: TurnTokenUsage | null
  /**
   * Session log chain link of the event, or of the last event a covering
   * record stands for, on `follow`, `page`, and `events` records whose log the
   * Host keeps a chain for; `observeEvent` frames, `wait` records and step
   * expansions omit it.
   */
  readonly link?: SessionChainLink
}

/**
 * One durable event sent as its stored log line instead of a decoded
 * {@link SessionEventEntry}. `session/follow` sends these only when the
 * request sets `lines`, and only for events whose stored line the Host
 * checked against its Session log chain.
 */
export interface SessionLineEntry {
  readonly type: 'line'
  readonly seq: number
  /** The event's stored JSONL line without its newline; its UTF-8 bytes link to `link`. */
  readonly line: string
  /** Session log chain link of the event. */
  readonly link: SessionChainLink
  /** Whole-turn accounting on a `turn/end`, as on {@link SessionEventEntry}. */
  readonly turnUsage?: TurnTokenUsage | null
}

/** Current logical Session metadata carried on the browser wire. */
export interface SessionWireHeader {
  readonly version: number
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  /** Whether the Session contains a fork-inherited prefix. */
  readonly isSeeded: boolean
  readonly origin?: SessionOrigin
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

/** Browser wire surface operation; replacement endpoints are earlier event seqs in surface order. */
export type SessionWireSurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/** Inclusive seq range one collapsed-page record stands for (see {@link SessionHistoryRecord}). */
export interface SessionHistoryCoverage {
  readonly from: number
  readonly to: number
}

/**
 * One history-page record with compact Assistant streams embedded inside events.
 *
 * Under collapsed step detail a record may stand for withheld neighbours: the
 * elided events immediately before it, and for a page's last record also those
 * after it, so a page's records still partition its seq range and the journal
 * stays gap-free without carrying the interiors.
 */
export interface SessionHistoryRecord extends SessionEventEntry {
  /** Inclusive seq range this record stands for; absent when it stands for its event alone. */
  readonly covers?: SessionHistoryCoverage
}

/**
 * Exact Session event envelope accepted by the Client journal adapter.
 * Surface events require surfaceOp; only non-Assistant surface events may cite earlier sources.
 * Durable readers own recognition of merge-extensible event names.
 */
export interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: JsonValue
  readonly ignorable?: true
  /** Earlier sources on current surface events; opaque JSON on unknown ignorable events. */
  readonly sourceEventSeqs?: JsonValue
  /** Canonical placement on current surface events; opaque JSON on unknown ignorable events. */
  readonly surfaceOp?: JsonValue
}

/**
 * How much of each step a history page carries.
 *
 * `full` serves every event. `collapsed` serves a turn's *elidable* steps as
 * their `step/start` / `step/end` boundaries plus one {@link StepDigest},
 * withholding the interior until an expand request asks for it. A step is
 * elidable only when the reader would not be looking at it: the turn's highest
 * step and the step carrying the turn's closing assistant text are always
 * served whole, as is every event with no step coordinate.
 *
 * Boundaries are never elided, so the page stays one contiguous seq range and
 * a client's window remains gap-free; only the interior of an elided step is
 * absent, which that step's digest accounts for.
 */
export type SessionStepDetail = 'full' | 'collapsed'

/**
 * What one elided step did, computed over the whole step rather than the
 * loaded window.
 *
 * The client renders its collapsed summary row from these figures instead of
 * folding the events it no longer has, so the row reports the step's real
 * cost even before expansion, and stays correct regardless of where the page
 * boundary fell.
 */
export interface StepDigest {
  readonly turn: number
  readonly step: number
  /** Step-start seq, or the step's first scoped event when its start is unlogged. */
  readonly startSeq: number
  /** Seq of the step's `step/end`, absent for a step whose end is unlogged. */
  readonly endSeq?: number
  /** Elided events withheld from this page, the exact count a later expansion returns. */
  readonly elided: number
  /** Settled model calls in this step: 1, or 0 when the step logged no assistant message. */
  readonly steps: number
  /** Settled tool calls. */
  readonly calls: number
  /** Distinct changed paths, retained so a turn can deduplicate files across its steps. */
  readonly filePaths: readonly string[]
  readonly added: number
  readonly removed: number
  /** `step/start` to final `assistant/message` wall time; 0 when either boundary is unrecorded. */
  readonly elapsedMs: number
  /** Billed prompt-side tokens: uncached input plus cache reads and writes. */
  readonly inputTokens: number
  readonly outputTokens: number
}

/** One message-aligned backwards-history request. */
export interface SessionPageRequest {
  readonly address: SessionAddress
  /**
   * Inclusive log cut; omission selects the observed log end. A follow opening
   * reports the cut it covered so a caller can pin the same point.
   */
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
  /** Stop at a Turn start after both minima, unless maxMessages or history exhaustion wins. */
  readonly turnWindow?: {
    /** Minimum append-origin user/assistant messages; must not exceed maxMessages. */
    readonly minMessages: number
    /** Minimum Turn starts crossed, including the partial Turn at beforeSeq. */
    readonly minTurns: number
  }
  /**
   * Read the exact inclusive interval from this seq through the cut at full detail.
   * Mutually exclusive with `beforeSeq`, `maxMessages`, `turnWindow`, and
   * collapsed detail; the cut plus one returns an empty interval.
   */
  readonly fromSeq?: number
  /** Step detail served; omitted means `full`. */
  readonly stepDetail?: SessionStepDetail
}

/**
 * One event's Session log chain link: 64 lowercase hexadecimal characters of
 * SHA-256 over the previous link and the event's stored line (see
 * `SESSION_LOG_CHAIN_TAG` in `@deepseek-ai/dsh-session-persistence`).
 */
export type SessionChainLink = Branded<'session-chain-link'>

/** The held window a reopening follow continues instead of receiving a snapshot. */
export interface SessionFollowResume {
  /** The last seq the newest held record stands for. */
  readonly afterSeq: number
  /** The chain link the Host sent with that record. */
  readonly link: SessionChainLink
}

/** One live event request for a durable Session address. */
export interface SessionFollowRequest extends Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'> {
  readonly address: SessionAddress
  /** Request background activation; omission leaves the read passive. */
  readonly activate?: boolean
  /** Include process-local assistant presentation frames for the Web client. */
  readonly assistantStream?: true
  /** Step detail served by the opening snapshot; omitted means `full`. */
  readonly stepDetail?: SessionStepDetail
  /**
   * Continue a held window. The Host answers with a `resumed` opening when its
   * chain link at `resume.afterSeq` equals `resume.link` and the gap fits its
   * configured limit, and with a complete `snapshot` otherwise.
   */
  readonly resume?: SessionFollowResume
  /**
   * Send each record of a `resumed` opening and each live event frame as a
   * {@link SessionLineEntry} when the Host can check its stored line; snapshot records stay decoded.
   */
  readonly lines?: true
  /**
   * The projection values the Client holds for this Session. The opening's
   * projections block then carries only the values the Host cannot show to be
   * unchanged since `asOfSeq`, and lists the others in `retained`.
   */
  readonly projections?: SessionProjectionsHeld
}

/**
 * Request for the events one collapsed page elided from a single turn.
 *
 * The turn is the expansion unit because that is the unit the reader opens.
 * `fromSeq` bounds the result to the window the caller holds: a turn routinely
 * starts before the page that shows it, and its earlier steps belong to pages
 * the client has not loaded, so returning them would splice events below the
 * window head and leave that head describing a range with a hole.
 */
export interface SessionExpandStepsRequest {
  readonly address: SessionAddress
  /** Inclusive log cut obtained from the corresponding follow opening frame. */
  readonly throughSeq: number
  readonly turn: number
  /** Lowest seq the caller's window holds; omitted expands the whole turn. */
  readonly fromSeq?: number
}

/**
 * The events one collapsed page withheld from a turn, ascending by seq. A turn
 * absent from the log yields no records rather than failing: the window it was
 * requested for may have been rewritten by a compaction between page and click.
 */
export interface SessionExpandStepsValue {
  readonly records: readonly SessionHistoryRecord[]
}

/** One active assistant attempt in a reconnect opening snapshot. */
export interface SessionAssistantStreamAttempt {
  readonly attemptId: LlmAttemptId
  /** Last durable Session seq observed when this attempt started. */
  readonly startedAfterSeq: SessionSeqCursor
  readonly turn: number
  readonly step: number
  /** Dense position expected for the next live chunk frame. */
  readonly nextIndex: number
  /** Compact detached stream accumulated at this opening revision. */
  readonly stream: readonly JsonValue[]
}

/** Complete process-local assistant state at one follow opening. */
export interface SessionAssistantStreamBaseline {
  readonly revision: number
  readonly activeAttempt?: SessionAssistantStreamAttempt
}

/** Browser wire form of one process-local assistant frame. */
export type SessionAssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly startedAfterSeq: SessionSeqCursor
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly index: number
    readonly time: number
    readonly chunk: JsonValue
  }
  | {
    readonly type: 'end'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Number of chunk frames represented by this terminal marker. */
    readonly index: number
    readonly outcome:
      | {
        readonly kind: 'committed'
        readonly eventType: 'assistant/message' | 'assistant/attempt'
        readonly seq: number
      }
      | { readonly kind: 'abandoned' }
  }

/** One contiguous backwards page of a Session log. */
export interface SessionPage {
  readonly records: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
  /** One entry per elided step, ascending by `startSeq`; absent under `full` detail. */
  readonly digests?: readonly StepDigest[]
}

/**
 * Complete opening window, or the continuation of a held window, followed by
 * ordered durable events and opted-in assistant frames.
 */
export type SessionFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly header: SessionWireHeader
    readonly cursor: number
    readonly records: readonly SessionHistoryRecord[]
    readonly hasMore: boolean
    /** One entry per elided step, ascending by `startSeq`; absent under `full` detail. */
    readonly digests?: readonly StepDigest[]
    readonly projections: SessionProjectionBaseline
    readonly assistantStream?: SessionAssistantStreamBaseline
  }
  | {
    /** Answers a request's `resume`: `records` hold every event after `after` through `cursor`, at full detail. */
    readonly type: 'resumed'
    readonly header: SessionWireHeader
    /** The request's `resume.afterSeq`. */
    readonly after: number
    readonly cursor: number
    readonly records: readonly (SessionHistoryRecord | SessionLineEntry)[]
    readonly projections: SessionProjectionBaseline
    readonly assistantStream?: SessionAssistantStreamBaseline
  }
  | SessionEventEntry
  | SessionLineEntry
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

/**
 * Live control baseline emitted once per control stream generation. With the
 * request's `known` and `delta`, a block carries only the values that changed
 * since the Client's cut and lists the rest in its own `retained`.
 */
export interface SessionControlBaseline {
  readonly projections: Readonly<Record<SessionId, SessionProjectionBaseline>>
  /** Known Sessions the baseline omits because their projections are unchanged at the same cut and link. */
  readonly retained?: readonly SessionId[]
}

/** One Session whose projections the Client holds at a linked cut. */
export interface SessionControlKnown extends SessionProjectionsHeld {
  readonly sessionId: SessionId
}

/** One `session/control` opening. */
export interface SessionControlRequest {
  /** Sessions the Client holds; the baseline omits those unchanged and lists them in `retained`. */
  readonly known?: readonly SessionControlKnown[]
  /**
   * The Client applies splice entries in change frames and baseline blocks
   * that list `retained` keys. Without it, every entry and block carries whole
   * values.
   */
  readonly delta?: true
  /**
   * Send only summary projection keys (without `link`) for live Sessions absent
   * from `known`, and for Sessions that become live later. Sessions listed in
   * `known` keep complete delta baselines.
   */
  readonly summaryBaseline?: true
}

/** Path of the authenticated route that serves a Session's stored log lines, oldest first. */
export const SESSION_LINES_PATH = '/api/session/lines'

/** First line of a {@link SESSION_LINES_PATH} response body; the stored lines follow it, one per line. */
export interface SessionLinesHead {
  readonly type: 'dsh-session-lines'
  readonly version: 1
  readonly sessionId: SessionId
  /** Seq of the first line sent: one past the highest checkpoint that matched, or 0. */
  readonly start: number
  /** Seq of the last line sent; `start - 1` when none was sent. */
  readonly through: number
  /** The Host's last seq when the lines were read. */
  readonly cursor: number
  /** Chain link at `through`; null when `through` is -1. */
  readonly link: SessionChainLink | null
  /** The stored header line, present only when `start` is 0. */
  readonly header?: string
  /** Chain link of the header line, present only when `start` is 0. */
  readonly headerLink?: SessionChainLink
}

/**
 * One changed projection value of a committed event: the key's new whole
 * value, or — on a control stream opened with {@link SessionControlRequest.delta}
 * — an array value stated as a splice of the value the same key had before it.
 */
export type SessionProjectionChangeEntry =
  | {
    /** Key whose view the event changed. */
    readonly key: string
    /** The key's new whole value. */
    readonly val: SessionProjectionValue
  }
  | {
    /** Key whose view the event changed. */
    readonly key: string
    /**
     * Seq of the change that produced the earlier value. That value is the
     * key's value at every seq from `base` through the event's `seq - 1`.
     */
    readonly base: number
    /** Number of elements in the earlier value. */
    readonly length: number
    /** Index of the first element that differs from the earlier value; at least 1. */
    readonly start: number
    /** The new value's elements from `start` on. */
    readonly items: readonly JsonValue[]
  }

/**
 * Projection changes caused by one committed Session event; the Host emits one
 * update per event that changed at least one client-visible projection view.
 */
export interface SessionProjectionUpdate {
  readonly sessionId: SessionId
  /** Seq of the committed event that caused every listed change. */
  readonly seq: number
  /**
   * One entry per client-visible key whose view the event changed, in
   * registration order without duplicate keys. A whole-value entry carries the
   * key's new value as `val`; a splice entry states an array value by keeping
   * the elements before `start` of the value the key had at `base` and
   * replacing the rest with `items`, and reaches only a control stream opened
   * with `delta`. A key absent from `changes` is unchanged; unlike a baseline,
   * absence does not mean an absent capability.
   */
  readonly changes: readonly SessionProjectionChangeEntry[]
  /**
   * Session log chain link at `seq`, when the Host keeps a chain for the log,
   * on the last frame the Host sends for the Session's event at `seq` only: a
   * Client that received it holds every change through `seq`.
   */
  readonly link?: SessionChainLink
}

/**
 * Host-wide live state stream. Each generation starts with exactly one
 * baseline. A splice entry inside a `projection` frame's `changes` reaches
 * only a stream opened with {@link SessionControlRequest.delta}; every other
 * stream receives the same change as a whole-value entry.
 */
export type SessionControlFrame =
  | { readonly type: 'baseline'; readonly value: SessionControlBaseline }
  | ({ readonly type: 'projection' } & SessionProjectionUpdate)

/** One pending live-Agent inbox item, preserving placement and content order. */
export interface SessionQueuedItem {
  readonly id: MessageId
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: SessionRequestId
  readonly content: readonly JsonValue[]
}

/** State-owned classification of pending forwarded Remote events. */
export type SessionPendingInput = 'approval' | 'question' | 'other'

/** Passive Session state; a missing live Agent has no readable queue. */
export interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly SessionQueuedItem[] | null
  /**
   * Pending Remote requests sampled when this state was read. A pending change alone does not
   * trigger `observeState`; `wait` refreshes on its own interval.
   */
  readonly pendingInput: readonly SessionPendingInput[]
}

/** Session identity for a passive state read or subscription. */
export interface SessionStateRequest {
  readonly sessionId: SessionId
}

/** Wait bounds and assistant output window; timeout omission uses the fixed 30-second default. */
export interface SessionWaitRequest extends SessionStateRequest {
  readonly timeoutMs?: number
  /** Exclusive output cursor; omission includes all available assistant records. */
  readonly afterSeq?: number
  /** Positive assistant-record limit; omission uses the history message budget. */
  readonly maxMessages?: number
}

/** Assistant messages after afterSeq through the stopping state's cursor, newest first. */
export interface SessionWaitOutput {
  readonly records: readonly SessionHistoryRecord[]
  /** More eligible assistant messages exist in the selected interval. */
  readonly truncated: boolean
}

/** A stopping condition, the last complete passive state and its bounded assistant output. */
export interface SessionWaitValue {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: SessionState
  readonly output: SessionWaitOutput
}

/**
 * One `session.events` page (or its deprecated `page` alias) with its inclusive cut:
 * the supplied `throughSeq`, otherwise the log end it was read at.
 */
export interface SessionEventsPage extends SessionPage {
  readonly cursor: number
}

/** Address for a passive event subscription. */
export interface SessionObserveEventRequest {
  readonly address: SessionAddress
}

/** Readiness confirms subscription only; event continuity starts with the first delivered event. */
export type SessionEventFrame =
  | { readonly type: 'ready' }
  | SessionEventEntry

/** Projection changes caused by one committed event of the observed Session. */
export type SessionProjectionChange = { readonly type: 'projection' } & Omit<SessionProjectionUpdate, 'sessionId'>

/** Subscription readiness without a baseline, followed by one change frame per committed event. */
export type SessionProjectionFrame =
  | { readonly type: 'ready' }
  | SessionProjectionChange

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Session became visible or its Agent was created or disposed.
     * Consumers upsert the summary and replace its current running and availability state.
     * @mode emit
     * @param summary - current list row for the Session.
     */
    'api-session/added'(summary: SessionSummary): void
    /**
     * A Session left the live Host registry.
     * @mode emit
     * @param sessionId - removed Session identity.
     */
    'api-session/removed'(sessionId: SessionId): void
    /**
     * One Agent changed running state.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param running - whether the Agent is running.
     */
    'api-session/status'(sessionId: SessionId, running: boolean): void
    /**
     * One user-authored durable message advanced Session list activity.
     * @mode emit
     * @param sessionId - addressed Session identity.
     * @param updatedAt - durable message time used for list ordering.
     */
    'api-session/activity'(sessionId: SessionId, updatedAt: number): void
    /**
     * One ordinary Session's log grew. Events appended within the configured
     * `headAnnounceMs` of a Session's first unannounced event share one
     * announcement; subagent Sessions are never announced.
     * @mode emit
     * @param sessionId - Session whose log grew.
     * @param seq - newest event seq of that log when the announcement was sent.
     */
    'api-session/head'(sessionId: SessionId, seq: number): void
    /**
     * One Agent failed outside a durable turn position.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param message - user-safe failure chain.
     */
    'api-session/error'(sessionId: SessionId, message: string): void
  }
}

/** JSON-compatible projection value accepted by list consumers. */
export type SessionProjectionValue = JsonValue

/** Application metadata returned by the serving desktop for one file. */
export type SessionWorkspacePathApplication = NativeFileApplication
