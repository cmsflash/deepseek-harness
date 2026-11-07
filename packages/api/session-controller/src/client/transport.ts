/** Session-specific adapters for Gateway-owned Remote stream lifecycles. */

import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  RemoteJournalStream,
  RemoteSnapshotStream,
  RemoteStreamCarrierError,
  type ClientRemote,
  type RemoteStreamCarrierFailure,
  type RemoteJournalChange,
  type RemoteJournalFrame,
  type RemoteJournalResumePoint,
} from '@deepseek-ai/dsh-api-gateway/client'
import type {
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionAssistantStreamFrame,
  SessionControlFrame,
  SessionFollowResume,
  SessionHistoryRecord,
  SessionPage,
  SessionPageRequest,
  SessionProjectionBaseline,
  SessionStepDetail,
} from '../types.ts'
import { tailPageStart } from './sessions/buffered-pages.ts'
import {
  historyEntries,
  historyRecordFirstSeq,
  historyRecordLastSeq,
  historyRecords,
} from './sessions/history-records.ts'
import type { SessionEventLikeEntry, SessionLiveEventEntry } from './contract/events.ts'
import type { SessionRemotes } from './sessions/remotes.ts'
import { assertSessionWireEvent } from './session-wire-event.ts'

export {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from '../types.ts'

/** Pagination fields bound to an already-addressed Session journal. */
export type ClientSessionPageRequest = Omit<SessionPageRequest, 'address' | 'throughSeq' | 'fromSeq'>

/** Complete generated `ctx.remote.session` namespace. */
export type SessionRemote = ClientRemote['session']

/** Opening metadata carried only by a follow snapshot, never by loadOlder pages; digests ride both. */
interface SessionJournalPage extends SessionPage {
  readonly projections?: SessionProjectionBaseline
  readonly assistantStream?: SessionAssistantStreamBaseline
}

/** One complete publication from the Session journal stream. */
export type SessionJournalChange =
  | {
    readonly type: 'replace' | 'prepend'
    readonly page: SessionJournalPage
    readonly entries: readonly SessionEventLikeEntry[]
    readonly hasMore: boolean
  }
  | {
    /** A reconnect continued the held window: `entries` are every full-detail event after it. */
    readonly type: 'resume'
    readonly page: SessionJournalPage
    readonly entries: readonly SessionEventLikeEntry[]
  }
  | { readonly type: 'append'; readonly entry: SessionLiveEventEntry }
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

function toSessionJournalChange(
  change: RemoteJournalChange<
    SessionJournalPage, SessionHistoryRecord, SessionAssistantStreamFrame
  >,
): SessionJournalChange {
  switch (change.type) {
    case 'replace':
    case 'prepend':
    case 'resume':
      return { ...change, entries: historyEntries(change.entries) }
    case 'append': {
      return {
        type: 'append',
        entry: change.entry as unknown as SessionLiveEventEntry,
      }
    }
    case 'notification':
      return { type: 'assistant-stream', frame: change.notification }
  }
}

/**
 * Describe a held window by the chain link of its newest record. A record
 * without a link cannot name the window, so that generation opens with a
 * snapshot.
 * @param held - the journal's resume point, when the window holds a record.
 * @returns the follow request's resume point, or `undefined` to request a snapshot.
 */
function resumePoint(
  held: RemoteJournalResumePoint<SessionHistoryRecord, number> | undefined,
): SessionFollowResume | undefined {
  const newest = held?.entries.at(-1)
  const link = newest?.link
  if (held === undefined || link === undefined) return undefined
  return { afterSeq: held.after, link }
}

/**
 * The held window a snapshot opening already ends at. Equal links at the same
 * seq identify byte-identical log prefixes, so the window holds every event the
 * snapshot carries, and the snapshot's baselines are as of that same cursor.
 * @param records - records of the snapshot opening.
 * @param cursor - the snapshot's cursor.
 * @param resume - the resume point this generation offered.
 * @returns the resume point the opening ends at, or `undefined` when it opens a new window.
 */
function continuation(
  records: readonly SessionHistoryRecord[],
  cursor: number,
  resume: SessionFollowResume | undefined,
): SessionFollowResume | undefined {
  const newest = records.at(-1)
  if (resume === undefined || cursor !== resume.afterSeq || newest === undefined) return undefined
  return historyRecordLastSeq(newest) === resume.afterSeq && newest.link === resume.link ? resume : undefined
}

type SessionControlBaselineFrame = Extract<SessionControlFrame, { type: 'baseline' }>
type SessionControlDeltaFrame = Exclude<SessionControlFrame, SessionControlBaselineFrame>

/** Gateway-owned control snapshot stream configured for Session frames. */
export type SessionControlStream = RemoteSnapshotStream<
  SessionControlBaselineFrame,
  SessionControlDeltaFrame
>

/** Domain sinks used by the Host-wide Session control stream. */
export interface SessionControlStreamOptions {
  /** Apply a complete baseline or one later update. */
  readonly accept: (frame: SessionControlFrame) => void
  /** Observe a retryable carrier loss before reconnection. */
  readonly carrierFailed?: (error: RemoteStreamCarrierFailure) => void
  /** Publish a terminal business or protocol failure. */
  readonly failed: (error: unknown) => void
}

/** Domain sinks used by one addressed Session event journal. */
export interface SessionEventStreamOptions {
  /** Resolve the current consumer requirement for every physical follow and page read. */
  readonly stepDetail?: () => SessionStepDetail
  /** Apply one complete event-window change. */
  readonly publish: (change: SessionJournalChange) => void
  /** Observe a retryable carrier loss before reconnection. */
  readonly carrierFailed?: (error: RemoteStreamCarrierFailure) => void
  /** Publish a terminal stream, page, or protocol failure after opening. */
  readonly failed: (error: unknown) => void
}

/**
 * Create the Host-wide Session control snapshot stream.
 * @param remote - generated Session namespace and Gateway stream factory.
 * @param options - Session state destinations.
 * @returns an unstarted stream owned by the Client Session runtime.
 */
export function createSessionControlStream(
  remote: SessionRemotes,
  options: SessionControlStreamOptions,
): SessionControlStream {
  const stream = remote.$stream<SessionControlFrame>({
    name: 'session control stream',
    open: signal => remote.session.control(signal),
    ended: accepted => accepted
      ? new RemoteStreamCarrierError('session control stream ended without a terminal result')
      : new Error('session control stream ended before its opening snapshot'),
    ...(options.carrierFailed === undefined ? {} : { carrierFailed: options.carrierFailed }),
  })
  return new RemoteSnapshotStream(stream, {
    name: 'session control stream',
    isSnapshot: (frame): frame is SessionControlBaselineFrame => frame.type === 'baseline',
    replace: options.accept,
    update: options.accept,
    failed: options.failed,
  })
}

/** Older records the published window released into memory, served to page reads before the Host. */
interface BufferedRecords {
  /** Contiguous records before the published window, oldest first. */
  records: readonly SessionHistoryRecord[]
  /** Whether the Host has history before `records`. */
  hostHasMore: boolean
}

/**
 * Gateway-owned event journal bound to one ordinary or direct-subagent Session address. Pages before the published
 * window come from buffered records first and from the Host after they run out; a replaced window drops the buffer.
 */
export class SessionEventStream extends RemoteJournalStream<
  SessionJournalPage,
  SessionHistoryRecord,
  number,
  ClientSessionPageRequest,
  SessionAssistantStreamFrame
> {
  private readonly stepDetail: (() => SessionStepDetail) | undefined

  /**
   * @param remote - generated Session namespace and Gateway stream factory.
   * @param address - durable ordinary-Session or direct-subagent address.
   * @param options - Session event-window destinations.
   */
  constructor(
    private readonly remote: SessionRemotes,
    private readonly address: SessionAddress,
    options: SessionEventStreamOptions,
  ) {
    const buffered: BufferedRecords = { records: [], hostHasMore: false }
    super(remote, {
      name: 'session event stream',
      emptyCursor: -1,
      entries: page => page.records,
      hasMore: page => page.hasMore,
      first: historyRecordFirstSeq,
      last: historyRecordLastSeq,
      compare: (left, right) => left - right,
      follows: (left, right) => right === left + 1,
      resumeEntries: 1,
      publish: (change) => {
        if (change.type === 'replace') buffered.records = []
        options.publish(toSessionJournalChange(change))
      },
      ...(options.carrierFailed === undefined
        ? {}
        : { carrierFailed: options.carrierFailed }),
      failed: options.failed,
    })
    this.buffered = buffered
    this.stepDetail = options.stepDetail
  }

  private readonly buffered: BufferedRecords

  /**
   * Release the start of the published window into memory; later pages before the window return it without a
   * request.
   * @param entries - durable entries at the window's start, oldest first, that the window no longer shows.
   * @param firstSeq - seq of the first entry the window still shows.
   * @param hostHasMore - whether the Host has history before `entries`; ignored while older entries are buffered.
   */
  bufferOlder(entries: readonly SessionLiveEventEntry[], firstSeq: number, hostHasMore: boolean): void {
    if (this.buffered.records.length === 0) this.buffered.hostHasMore = hostHasMore
    this.buffered.records = [...this.buffered.records, ...historyRecords(entries)]
    this.releaseBefore(firstSeq)
  }

  /**
   * Read every durable event in the currently held interval, without reopening follow.
   * @param fromSeq - inclusive head of the caller's loaded window.
   * @returns complete records through the cursor captured when the request starts.
   */
  async readFullRange(fromSeq: number): Promise<readonly SessionHistoryRecord[]> {
    const throughSeq = this.cursor()
    const result = await this.remote.session.page(
      { address: this.address, fromSeq, throughSeq, stepDetail: 'full' },
      this.signal,
    )
    if (!result.ok) throw result.error
    const { records, digests } = result.value
    for (const record of records) assertSessionWireEvent(record.event)
    if (records.length !== throughSeq - fromSeq + 1
      || records.some((record, index) => record.event.seq !== fromSeq + index || record.covers !== undefined)
      || (digests !== undefined && digests.length > 0)) {
      throw new RemoteError('gateway/internal', 'session full-detail interval is incomplete', { fromSeq, throughSeq })
    }
    return records
  }

  private resolveRequest(request: ClientSessionPageRequest): ClientSessionPageRequest {
    return this.stepDetail === undefined ? request : { ...request, stepDetail: this.stepDetail() }
  }

  /**
   * Read back the events one collapsed page withheld from a turn, at the
   * journal's current cursor so the result never outruns the published window.
   * @param turn - the turn the reader expanded.
   * @param fromSeq - lowest seq the caller's window holds.
   * @param signal - caller cancellation for the read.
   * @returns the withheld records, ascending by seq.
   */
  async expandSteps(turn: number, fromSeq: number, signal?: AbortSignal): Promise<readonly SessionHistoryRecord[]> {
    const result = await this.remote.session.expandSteps(
      { address: this.address, throughSeq: this.cursor(), turn, fromSeq },
      signal ?? this.signal,
    )
    if (!result.ok) throw result.error
    for (const record of result.value.records) assertSessionWireEvent(record.event)
    return result.value.records
  }

  /** @inheritdoc */
  protected override async * follow(
    request: ClientSessionPageRequest,
    signal: AbortSignal,
    held: RemoteJournalResumePoint<SessionHistoryRecord, number> | undefined,
  ): AsyncIterable<RemoteJournalFrame<
    SessionHistoryRecord, number, SessionJournalPage, SessionAssistantStreamFrame
  >> {
    let assistantRevision: number | undefined
    const resolved = this.resolveRequest(request)
    const resume = resumePoint(held)
    for await (const frame of this.remote.session.follow({
      address: this.address,
      activate: true,
      assistantStream: true,
      ...this.repairRequest(resolved),
      ...(resume === undefined ? {} : { resume }),
    }, signal)) {
      if (frame.type === 'snapshot' || frame.type === 'resumed') {
        for (const record of frame.records) assertSessionWireEvent(record.event)
        if (frame.assistantStream === undefined) {
          throw new RemoteError(
            'gateway/internal',
            'session assistant stream omitted its opted-in opening baseline',
            {},
          )
        }
        assistantRevision = frame.assistantStream.revision
        if (frame.type === 'resumed') {
          if (resume === undefined) {
            throw new RemoteError('gateway/internal', 'session follow resumed a window it was not offered', {})
          }
          yield {
            type: 'resumed',
            after: frame.after,
            cursor: frame.cursor,
            page: {
              records: frame.records,
              // A resumed page continues the held window; it carries no older-history bound.
              hasMore: false,
              projections: frame.projections,
              assistantStream: frame.assistantStream,
            },
          }
          continue
        }
        const continues = continuation(frame.records, frame.cursor, resume)
        if (continues !== undefined) {
          yield {
            type: 'resumed',
            after: continues.afterSeq,
            cursor: continues.afterSeq,
            page: {
              records: [],
              // The snapshot already ends at the held window, so continuing it carries no entry.
              hasMore: false,
              projections: frame.projections,
              assistantStream: frame.assistantStream,
            },
          }
          continue
        }
        yield {
          type: 'opened',
          cursor: frame.cursor,
          page: {
            records: frame.records,
            hasMore: frame.hasMore,
            ...(frame.digests === undefined ? {} : { digests: frame.digests }),
            projections: frame.projections,
            assistantStream: frame.assistantStream,
          },
        }
        continue
      }
      if (frame.type === 'assistant-stream') {
        const expected = (assistantRevision ?? 0) + 1
        if (frame.frame.revision !== expected) {
          throw new RemoteStreamCarrierError(
            `session assistant stream skipped revision ${String(expected)}`,
          )
        }
        assistantRevision = frame.frame.revision
        yield { type: 'notification', notification: frame.frame }
        continue
      }
      assertSessionWireEvent(frame.event)
      yield { type: 'entry', entry: frame }
    }
  }

  /** @inheritdoc */
  protected override async readPage(
    request: ClientSessionPageRequest,
    throughSeq: number,
    signal: AbortSignal,
  ): Promise<SessionJournalPage> {
    const buffered = this.buffered.records
    // Only a page before the window reads the buffer; a gap repair without beforeSeq reads the Host.
    if (request.beforeSeq !== undefined && buffered.length > 0) {
      const start = tailPageStart(buffered, request.turnWindow)
      this.buffered.records = buffered.slice(0, start)
      return { records: buffered.slice(start), hasMore: start > 0 || this.buffered.hostHasMore }
    }
    const result = await this.remote.session.page(
      { address: this.address, throughSeq, ...this.resolveRequest(request) },
      signal,
    )
    if (!result.ok) throw result.error
    for (const record of result.value.records) assertSessionWireEvent(record.event)
    return result.value
  }

  /** @inheritdoc */
  protected override repairRequest(
    request: ClientSessionPageRequest,
  ): ClientSessionPageRequest {
    return {
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
      ...(request.stepDetail === undefined ? {} : { stepDetail: request.stepDetail }),
    }
  }
}
