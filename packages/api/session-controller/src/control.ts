/** Live Session projection state with reconnect baselines, change frames, and splices. */

import type { Context } from '@deepseek-ai/cordis'
import { Deque } from '@deepseek-ai/dsh-deque'
import type {
  Session, SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionLogChain } from '@deepseek-ai/dsh-session-persistence'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { chainLink } from './history.ts'
import type { ProjectionChanges } from './projection-changes.ts'
import type {
  SessionChainLink,
  SessionControlBaseline,
  SessionControlFrame,
  SessionControlKnown,
  SessionControlRequest,
  SessionProjectionBaseline,
  SessionProjectionUpdate,
  SessionProjectionValue,
  SessionProjectionValues,
} from './types.ts'

/** One change of one projection key, as a whole value or a splice. */
type ChangeFrame = Exclude<SessionControlFrame, { readonly type: 'baseline' }>

/** Owns the Host-wide Session control stream. */
export class SessionControlController {
  private readonly streams = new Set<ControlQueue>()

  /**
   * @param ctx - Host context carrying live Agent and projection services.
   * @param changes - the record of observed projection changes; this controller is its only writer.
   */
  constructor(private readonly ctx: Context, private readonly changes: ProjectionChanges) {
    ctx.sessionProjections.onEventChanged((session, changes, seq) => {
      // Every projection definition validates its value before change publication,
      // so both entry lists restate the feed's values without further checks.
      const whole = changes.map(change => ({ key: change.key, val: change.val as SessionProjectionValue }))
      const stated = changes.map((change) => {
        const splice = this.changes.observe(session.id, change.key, change.val as JsonValue, seq)
        return splice === undefined
          ? { key: change.key, val: change.val as SessionProjectionValue }
          : { key: change.key, ...splice }
      })
      for (const stream of this.streams) {
        stream.push({ type: 'projection', sessionId: session.id, seq, changes: stream.delta ? stated : whole }, session)
      }
    })
    ctx.on('session/disposed', (session: Session) => { changes.forget(session.id) })
    ctx.on('session/created', (session: Session) => { this.announceValues(session) })
    ctx.effect(() => () => {
      for (const stream of this.streams) stream.end()
      this.streams.clear()
    }, 'session-controller.control')
  }

  /**
   * Open one generation of Host-wide live control state.
   * @param request - Sessions the Client already holds, and whether it applies splices and partial blocks.
   * @param signal - Remote stream cancellation.
   * @returns one baseline, omitting the Sessions the caller holds at the same
   *   cut and, with `delta`, the values the caller's versions already hold,
   *   followed by live change frames, including every value of a Session that
   *   becomes live later. Only a `delta` stream receives splices. The last frame
   *   of one Session event carries the Session log chain link at its seq.
   */
  async *control(request: SessionControlRequest, signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    signal.throwIfAborted()
    const delta = request.delta === true
    const summaryBaseline = request.summaryBaseline === true
    const queue = new ControlQueue(delta, summaryBaseline, (session, seq) => this.frameLink(session, seq))
    this.streams.add(queue)
    try {
      yield { type: 'baseline', value: this.projectionBaseline(this.ctx.sessions.list(), request.known ?? [], delta, summaryBaseline) }
      yield* queue.iterate(signal)
    } finally {
      this.streams.delete(queue)
      queue.end()
    }
  }

  private liveChain(sessionId: SessionId): SessionLogChain | undefined {
    return this.ctx.get('sessionPersistence')?.liveChain?.(sessionId)
  }

  /**
   * The chain link at `seq` for a frame `session` produced. A frame can wait
   * in a stream's queue past its Session's disposal, and the chain then live
   * under the same id belongs to another log. Frames flushed while the Host
   * context unloads find no Session store and carry no link.
   */
  private frameLink(session: Session, seq: number): SessionChainLink | undefined {
    return this.ctx.get('sessions')?.get(session.id) === session ? chainLink(this.liveChain(session.id), seq) : undefined
  }

  /**
   * One baseline over the live Sessions, relative to the versions a caller holds.
   * @param sessions - live Sessions with readable projections.
   * @param known - versions the caller holds, one per Session.
   * @param delta - whether the caller applies blocks that list retained keys.
   * @param summaryBaseline - whether Sessions absent from `known` receive summary keys only.
   * @returns blocks by Session, and the omitted Sessions whose values the caller keeps.
   */
  private projectionBaseline(
    sessions: readonly Session[],
    known: readonly SessionControlKnown[],
    delta: boolean,
    summaryBaseline: boolean,
  ): Pick<SessionControlBaseline, 'projections' | 'retained'> {
    const heldBy = new Map(known.map(entry => [entry.sessionId, entry]))
    const blocks = Object.create(null) as Record<SessionId, SessionProjectionBaseline>
    const retained: SessionId[] = []
    const summaryKeys = summaryBaseline ? this.ctx.sessionProjections.summaryKeys() : undefined
    for (const session of sessions) {
      const held = heldBy.get(session.id)
      if (held === undefined && summaryKeys !== undefined) {
        const snapshot = this.ctx.sessionProjections.snapshot(session, summaryKeys)
        blocks[session.id] = {
          asOfSeq: snapshot.asOfSeq,
          values: snapshot.values as SessionProjectionValues,
          summary: true,
        }
        continue
      }
      const snapshot = this.ctx.sessionProjections.snapshot(session)
      const chain = this.liveChain(session.id)
      const link = chainLink(chain, snapshot.asOfSeq)
      const block: SessionProjectionBaseline = {
        asOfSeq: snapshot.asOfSeq,
        // Every projection definition validates its value before snapshot publication.
        values: snapshot.values as SessionProjectionValues,
        ...(link === undefined ? {} : { link }),
      }
      // Only a link the caller also holds proves the values behind it are the
      // same ones, so an unlinked block always travels in full.
      if (held !== undefined && block.link !== undefined
        && held.asOfSeq === block.asOfSeq && held.link === block.link) {
        retained.push(session.id)
        continue
      }
      blocks[session.id] = held === undefined || !delta
        ? block
        : this.changes.relativeTo(session.id, block, held, chain)
    }
    return { projections: blocks, ...(retained.length === 0 ? {} : { retained }) }
  }

  /**
   * Send every value of a Session that became live after the open streams'
   * baselines, in one frame at its cut; change frames carry only the keys
   * an event changed, so a stream would otherwise never hold the rest.
   * A Session without events has nothing durable to state yet.
   * @param session - the Session just announced.
   */
  private announceValues(session: Session): void {
    if (this.streams.size === 0) return
    let needFull = false
    let needSummary = false
    for (const stream of this.streams) {
      if (stream.summaryBaseline) needSummary = true
      else needFull = true
    }
    let full: ReturnType<Context['sessionProjections']['snapshot']> | undefined
    let summary: ReturnType<Context['sessionProjections']['snapshot']> | undefined
    try {
      if (needFull) full = this.ctx.sessionProjections.snapshot(session)
      if (needSummary) summary = this.ctx.sessionProjections.snapshot(session, this.ctx.sessionProjections.summaryKeys())
    } catch (error: unknown) {
      // A throw here would veto the Session's creation; its later change frames still travel.
      this.ctx.logger.warn(`session control: values of "${session.id}" were not sent: ${String(error)}`)
      return
    }
    const makeFrame = (snapshot: ReturnType<Context['sessionProjections']['snapshot']>): ChangeFrame | undefined =>
      snapshot.asOfSeq < 0 ? undefined : {
        type: 'projection',
        sessionId: session.id,
        seq: snapshot.asOfSeq,
        changes: Object.entries(snapshot.values).map(([key, val]) => ({ key, val })) as SessionProjectionUpdate['changes'],
      }
    const fullFrame = full === undefined ? undefined : makeFrame(full)
    const summaryFrame = summary === undefined ? undefined : makeFrame(summary)
    for (const stream of this.streams) {
      const frame = stream.summaryBaseline ? summaryFrame : fullFrame
      if (frame !== undefined) stream.push(frame, session)
    }
  }
}

/** One queued frame, the Session that produced it, and whether no later frame of the same Session and seq was queued behind it. */
interface QueuedFrame {
  readonly frame: ChangeFrame
  readonly session: Session
  last: boolean
}

class ControlQueue {
  private readonly buffer = new Deque<QueuedFrame>()
  /** The newest queued frame of each Session that still has one queued. */
  private readonly newest = new Map<SessionId, QueuedFrame>()
  private wake: (() => void) | undefined
  private done = false

  /**
   * @param delta - whether this stream's Client applies splices.
   * @param linkAt - the chain link at one seq of the log of the Session that produced a frame,
   *   read when the frame leaves the queue.
   */
  constructor(
    readonly delta: boolean,
    readonly summaryBaseline: boolean,
    private readonly linkAt: (session: Session, seq: number) => SessionChainLink | undefined,
  ) {}

  push(frame: ChangeFrame, session: Session): void {
    if (this.done) return
    // Every frame of one Session event is pushed during that event's
    // synchronous dispatch, before the consumer can take any of them.
    const earlier = this.newest.get(frame.sessionId)
    if (earlier?.frame.seq === frame.seq) earlier.last = false
    const queued: QueuedFrame = { frame, session, last: true }
    this.newest.set(frame.sessionId, queued)
    this.buffer.pushBack(queued)
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  end(): void {
    if (this.done) return
    this.done = true
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  /**
   * The frame as it leaves the queue. The persistence backend can link an
   * event after the projection change listener queued its frames, so the link
   * is read here.
   */
  private leaving(queued: QueuedFrame): ChangeFrame {
    if (this.newest.get(queued.frame.sessionId) === queued) this.newest.delete(queued.frame.sessionId)
    const link = queued.last ? this.linkAt(queued.session, queued.frame.seq) : undefined
    return link === undefined ? queued.frame : { ...queued.frame, link }
  }

  async *iterate(signal: AbortSignal): AsyncIterable<ChangeFrame> {
    const onAbort = (): void => { this.end() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!this.done && !signal.aborted) {
        const queued = this.buffer.popFront()
        if (queued !== undefined) {
          yield this.leaving(queued)
          continue
        }
        await new Promise<void>((resolve) => { this.wake = resolve })
      }
      while (this.buffer.size > 0 && !signal.aborted) yield this.leaving(this.buffer.popFront() as QueuedFrame)
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.end()
    }
  }
}
