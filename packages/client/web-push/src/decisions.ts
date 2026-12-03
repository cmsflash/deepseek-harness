/**
 * Decision and answer notifications. The decision store is the `decisions` service of the external plugin
 * `@dsh-external/dsh-decisions`; this module follows its `follow(signal)` stream of catalog frames, reads changed
 * items with `item(id)`, validates the fields it uses, and sends one notification per thread after the turn that
 * raised decisions or answered questions ends.
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-client-ui-session-status'
import { BODY_LIMIT, DETAIL_LIMIT, threadTitle, type AlertDelivery, type AlertDevice, type AlertOutbox, type AlertPolicy } from './alerts.ts'
import { decisionsTag } from './notification.ts'
import { plainExcerpt, truncate } from './text.ts'
import type { WebPushShowMessage } from './types.ts'

/** Store key of one item in the decision store. */
type DecisionItemId = Branded<'DecisionItemId'>

/** The decision store's methods this module calls. */
interface DecisionStoreService {
  follow(signal: AbortSignal): AsyncIterable<unknown>
  item(id: string): Promise<unknown>
}

const instant = z.iso.datetime({ offset: true })

/** One catalog row of `decisions/follow`, reduced to the fields read here. */
const summarySchema = z.looseObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  kind: z.string(),
  label: z.string(),
  title: z.string(),
  move: z.string(),
  unseenAnswer: z.boolean().optional(),
  updatedAt: instant,
})
type Summary = z.infer<typeof summarySchema>

const frameTypeSchema = z.looseObject({ type: z.string() })
const baselineSchema = z.looseObject({ items: z.array(summarySchema) })
const itemFrameSchema = z.looseObject({ item: summarySchema })
const removedSchema = z.looseObject({ id: z.string() })

/** A question with its answer: a Q&A entry or a follow-up under a decision. */
const entrySchema = z.looseObject({
  index: z.number().int().nonnegative(),
  answer: z.string().optional(),
  answeredAt: instant.optional(),
  dropped: z.unknown().optional(),
})

/** A decision or a Q&A family as `decisions/item` returns it, reduced to the fields read here. */
const recordSchema = z.discriminatedUnion('kind', [
  z.looseObject({
    kind: z.literal('decision'),
    options: z.array(z.looseObject({ letter: z.string(), text: z.string() })),
    recommendation: z.looseObject({ option: z.string() }),
    followUps: z.array(entrySchema),
    history: z.array(z.looseObject({ by: z.string() })),
  }),
  z.looseObject({ kind: z.literal('qa'), entries: z.array(entrySchema) }),
])
type ItemRecord = z.infer<typeof recordSchema>

/** What the last frame said about one item. */
interface Known {
  readonly move: string
  readonly unseenAnswer: boolean
  readonly updatedAt: number
}

/** One decision or answer waiting to be sent. */
interface Notice {
  readonly kind: 'decision' | 'answer'
  readonly item: DecisionItemId
  /** `decision` for a decision and its follow-ups, `qa` for a Q&A family. */
  readonly itemKind: 'decision' | 'qa'
  /** Label in the notification body: D12, Q3, Q3.1, D12.1. */
  readonly label: string
  /** The decision's title, or the answer as plain text. */
  readonly text: string
  /** The recommended option, letter and text, for a decision. */
  readonly recommended: string | undefined
  /** The thread's turn that produced it; absent when no turn was running. */
  readonly turn: number | undefined
  /** When its turn ended, or when it arrived while no turn ran; `quietMs` after it, the notice is due. */
  readyAt: number | undefined
}

interface ThreadNotices {
  notices: Notice[]
  timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * Whether a value has the decision store's `follow` and `item` methods.
 * @param value - the `decisions` service.
 * @returns whether this module can follow it.
 */
function isDecisionStore(value: unknown): value is DecisionStoreService {
  return typeof value === 'object' && value !== null
    && 'follow' in value && typeof value.follow === 'function'
    && 'item' in value && typeof value.item === 'function'
}

/** Decisions a thread raises and answers it gives, sent as one notification per thread after the turn ends. */
export class DecisionNotices {
  private readonly known = new Map<DecisionItemId, Known>()
  private readonly threads = new Map<SessionId, ThreadNotices>()
  private readonly running = new Map<SessionId, number>()
  private following = false

  /**
   * @param ctx - Host context supplying Session events, the reading records and the optional `decisions` service.
   * @param policy - `quietMs`, the wait after a turn ends, and `alertTtlSeconds`.
   * @param outbox - message queue of the registered devices.
   */
  constructor(
    private readonly ctx: Context,
    private readonly policy: Pick<AlertPolicy, 'quietMs' | 'alertTtlSeconds'>,
    private readonly outbox: AlertOutbox,
  ) {}

  /** Whether the decision store is present and followed. */
  get available(): boolean {
    return this.following
  }

  /** Track running turns and follow the decision store while it is present. */
  install(): void {
    this.ctx.on('session/event', (session, event) => { this.observe(session.id, event) })
    this.ctx.inject(['decisions'], (inner) => {
      const service: unknown = inner.get('decisions')
      if (!isDecisionStore(service)) {
        this.ctx.logger.warn('web-push: the decisions service has no follow and item methods; decision and answer notifications are off')
        return
      }
      const stop = new AbortController()
      this.following = true
      inner.effect(() => () => {
        stop.abort()
        this.following = false
        this.known.clear()
      }, 'web-push: follow the decision store')
      void this.follow(service, stop.signal)
    })
    this.ctx.effect(() => () => {
      for (const thread of this.threads.values()) clearTimeout(thread.timer)
      this.threads.clear()
      this.running.clear()
    }, 'web-push: decision notice timers')
  }

  private observe(sessionId: SessionId, event: SessionEvent): void {
    if (event.type === 'turn/start') {
      this.running.set(sessionId, event.data.turn)
    } else if (event.type === 'turn/end') {
      this.running.delete(sessionId)
      const thread = this.threads.get(sessionId)
      if (thread === undefined) return
      const now = Date.now()
      for (const notice of thread.notices) {
        if (notice.readyAt === undefined && notice.turn !== undefined && notice.turn <= event.data.turn) notice.readyAt = now
      }
      this.schedule(sessionId, thread)
    }
  }

  private async follow(store: DecisionStoreService, signal: AbortSignal): Promise<void> {
    const since = Date.now()
    try {
      for await (const frame of store.follow(signal)) await this.frame(store, frame, since)
      if (!signal.aborted) this.ctx.logger.warn('web-push: the decision store ended its stream; decision and answer notifications are off')
    } catch (error: unknown) {
      if (!signal.aborted) this.ctx.logger.warn(`web-push: following the decision store failed: ${String(error)}`)
    } finally {
      if (!signal.aborted) this.following = false
    }
  }

  private async frame(store: DecisionStoreService, frame: unknown, since: number): Promise<void> {
    const head = frameTypeSchema.safeParse(frame)
    switch (head.success ? head.data.type : undefined) {
      case 'baseline': {
        const baseline = baselineSchema.safeParse(frame)
        if (!baseline.success) {
          this.malformed('baseline frame')
          return
        }
        this.known.clear()
        for (const item of baseline.data.items) this.remember(item)
        return
      }
      case 'item': {
        const parsed = itemFrameSchema.safeParse(frame)
        if (!parsed.success) {
          this.malformed('item frame')
          return
        }
        await this.changed(store, parsed.data.item, since)
        return
      }
      case 'item-removed': {
        const removed = removedSchema.safeParse(frame)
        if (removed.success) this.known.delete(brandString<DecisionItemId>(removed.data.id))
        return
      }
      // Thread frames, and frame types a later store version adds, change nothing a notification shows.
      default:
        return
    }
  }

  private malformed(what: string): void {
    this.ctx.logger.warn(`web-push: skipped a malformed ${what} from the decision store`)
  }

  private remember(summary: Summary): Known | undefined {
    const id = brandString<DecisionItemId>(summary.id)
    const before = this.known.get(id)
    this.known.set(id, { move: summary.move, unseenAnswer: summary.unseenAnswer === true, updatedAt: Date.parse(summary.updatedAt) })
    return before
  }

  private async changed(store: DecisionStoreService, summary: Summary, since: number): Promise<void> {
    const before = this.remember(summary)
    if (summary.kind !== 'decision' && summary.kind !== 'qa') return
    // A thread frame re-sends rows whose reading state changed; their content did not.
    if (before !== undefined && Date.parse(summary.updatedAt) <= before.updatedAt) return
    let read: unknown
    try {
      read = await store.item(summary.id)
    } catch (error: unknown) {
      this.ctx.logger.warn(`web-push: reading decision store item ${summary.id} failed: ${String(error)}`)
      return
    }
    const parsed = recordSchema.safeParse(read)
    if (!parsed.success) return
    const record = parsed.data
    const threshold = before?.updatedAt ?? since
    const sessionId = brandString<SessionId>(summary.sessionId)
    const item = brandString<DecisionItemId>(summary.id)
    const turn = this.running.get(sessionId)
    const entries = record.kind === 'decision' ? record.followUps : record.entries
    const answered = entries.flatMap(({ index, answer, answeredAt, dropped }) =>
      dropped === undefined && answer !== undefined && answeredAt !== undefined && Date.parse(answeredAt) > threshold
        ? [{ index, answer }]
        : [])
    for (const { index, answer } of answered) {
      this.add(sessionId, {
        kind: 'answer', item, itemKind: record.kind, label: index === 0 ? summary.label : `${summary.label}.${index}`,
        text: plainExcerpt(answer, BODY_LIMIT), recommended: undefined, turn, readyAt: undefined,
      })
    }
    if (record.kind === 'decision' && answered.length === 0 && summary.move === 'user' && before?.move !== 'user'
      && record.history.at(-1)?.by === 'thread') {
      this.add(sessionId, {
        kind: 'decision', item, itemKind: 'decision', label: summary.label, text: summary.title, recommended: recommendedOf(record), turn,
        readyAt: undefined,
      })
    }
  }

  private add(sessionId: SessionId, notice: Notice): void {
    const thread = this.threads.get(sessionId) ?? { notices: [], timer: undefined }
    this.threads.set(sessionId, thread)
    if (notice.turn === undefined) notice.readyAt = Date.now()
    thread.notices = [...thread.notices.filter(earlier => earlier.label !== notice.label), notice]
    this.schedule(sessionId, thread)
  }

  /** Arm the thread's timer for its earliest notice that is waiting only for `quietMs`. */
  private schedule(sessionId: SessionId, thread: ThreadNotices): void {
    if (thread.timer !== undefined) return
    const ready = thread.notices.flatMap(notice => notice.readyAt === undefined ? [] : [notice.readyAt])
    if (ready.length === 0) return
    const wait = Math.max(0, Math.min(...ready) + this.policy.quietMs - Date.now())
    thread.timer = setTimeout(() => { this.flush(sessionId, thread) }, wait)
  }

  private flush(sessionId: SessionId, thread: ThreadNotices): void {
    thread.timer = undefined
    const now = Date.now()
    const due = thread.notices.filter(notice => notice.readyAt !== undefined && now - notice.readyAt >= this.policy.quietMs)
    thread.notices = thread.notices.filter(notice => !due.includes(notice))
    if (thread.notices.length === 0) this.threads.delete(sessionId)
    else this.schedule(sessionId, thread)
    const readTurn = this.ctx.get('sessionStatus')?.readState(sessionId)?.readTurn ?? 0
    const shown = due.filter(notice => (notice.turn === undefined || readTurn < notice.turn) && this.current(notice))
    if (shown.length === 0) return
    const delivery: AlertDelivery = { ttlSeconds: this.policy.alertTtlSeconds, urgency: 'high' }
    for (const device of this.outbox.devices()) {
      const [first, ...rest] = shown.filter(notice => device.events[notice.kind])
      if (first !== undefined) this.outbox.enqueue(device.deviceId, this.message(sessionId, first, rest, device), delivery)
    }
  }

  /** Whether a notice still tells the user something: the decision is still theirs, or the answer still unread. */
  private current(notice: Notice): boolean {
    const known = this.known.get(notice.item)
    if (notice.kind === 'decision') return known?.move === 'user'
    // A decision's follow-up has no reading record; the read turn alone covers it.
    return notice.itemKind === 'decision' || known?.unseenAnswer !== false
  }

  private message(sessionId: SessionId, first: Notice, rest: readonly Notice[], device: AlertDevice): WebPushShowMessage {
    const { copy } = device
    const thread = threadTitle(this.ctx, this.ctx.get('sessions')?.get(sessionId), copy)
    const notices = [first, ...rest]
    const decisions = notices.filter(notice => notice.kind === 'decision').length
    const answers = notices.length - decisions
    const title = answers === 0
      ? decisions === 1 ? copy('title.decision', { thread }) : copy('title.decisions', { count: decisions, thread })
      : decisions === 0
        ? answers === 1 ? copy('title.answer', { thread }) : copy('title.answers', { count: answers, thread })
        : copy('title.decisionsAndAnswers', { thread })
    const body = rest.length === 0
      ? [`${first.label}. ${first.text}`, ...first.recommended === undefined ? [] : [copy('body.recommended', { option: first.recommended })]]
        .join('\n')
      : notices.map(notice => truncate(`${notice.label}. ${notice.text.replace(/\s+/g, ' ')}`, DETAIL_LIMIT)).join('\n')
    return {
      v: 1, type: 'show', tag: decisionsTag(sessionId), sessionId, title, body: truncate(body, BODY_LIMIT),
      timestamp: Date.now(), silent: false, renotify: true,
    }
  }
}

/**
 * The recommended option of a decision, letter and text.
 * @param record - the decision.
 * @returns `B. <option text>`, truncated, or the letter alone when no option carries it.
 */
function recommendedOf(record: Extract<ItemRecord, { kind: 'decision' }>): string {
  const letter = record.recommendation.option
  const option = record.options.find(candidate => candidate.letter === letter)
  return truncate(option === undefined ? letter : `${letter}. ${option.text.replace(/\s+/g, ' ')}`, DETAIL_LIMIT)
}
