/** Decision and answer notifications: what the decision store's frames raise, when a thread's notification leaves, and what it says. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AlertDelivery, AlertDevice } from '../src/alerts.ts'
import { copyFor } from '../src/copy.ts'
import { DecisionNotices } from '../src/decisions.ts'
import type { WebPushDeviceId, WebPushEventPreferences, WebPushMessage } from '../src/types.ts'

const START = Date.parse('2026-12-02T20:00:00Z')
const QUIET = 60_000
const everything: WebPushEventPreferences = {
  decision: true, answer: true, finished: true, failed: true, question: true, approval: true, progress: true,
}

interface Sent {
  readonly deviceId: WebPushDeviceId
  readonly message: WebPushMessage
  readonly delivery: AlertDelivery
}

/** One catalog row as the decision store's `follow` stream sends it. */
interface Row {
  readonly id: string
  readonly sessionId: string
  readonly kind: string
  readonly label: string
  readonly title: string
  readonly move: string
  readonly unseenAnswer?: boolean
  readonly updatedAt: string
}

/** A decision store whose catalog frames the test sends; `item()` reads the records in `items`. */
class DecisionStore {
  readonly items = new Map<string, unknown>()
  readonly unreadable = new Map<string, Error>()
  readonly reads: string[] = []
  readonly signals: AbortSignal[] = []
  private readonly queue: unknown[] = []
  private handled = Promise.withResolvers<undefined>()
  private wake: (() => void) | undefined
  private failure: Error | undefined
  private ended = false

  constructor(private readonly onAbort: 'reject' | 'end' = 'reject') {}

  /** Resolves once the follower handled every frame and asks for the next one. */
  push(...frames: unknown[]): Promise<undefined> {
    this.handled = Promise.withResolvers()
    this.queue.push(...frames)
    this.wake?.()
    return this.handled.promise
  }

  fail(error: Error): void {
    this.failure = error
    this.wake?.()
  }

  end(): void {
    this.ended = true
    this.wake?.()
  }

  async * follow(signal: AbortSignal): AsyncGenerator {
    this.signals.push(signal)
    for (;;) {
      while (this.queue.length > 0) yield this.queue.shift()
      if (this.failure !== undefined) throw this.failure
      if (this.ended) return
      this.handled.resolve(undefined)
      await new Promise<void>((resolve) => {
        this.wake = resolve
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
      if (signal.aborted && this.onAbort === 'end') return
      if (signal.aborted) throw new Error('the follow was aborted', { cause: signal.reason })
    }
  }

  item(id: string): Promise<unknown> {
    this.reads.push(id)
    const failure = this.unreadable.get(id)
    return failure === undefined ? Promise.resolve(this.items.get(id) ?? null) : Promise.reject(failure)
  }
}

function at(offset: number): string {
  return new Date(START + offset).toISOString()
}

function row(id: string, change: Partial<Row> = {}): Row {
  return { id, sessionId: 'thread', kind: 'decision', label: 'D1', title: 'Pick the database', move: 'user', updatedAt: at(1_000), ...change }
}

function qaRow(id: string, change: Partial<Row> = {}): Row {
  return row(id, { kind: 'qa', label: 'Q3', title: 'Is the PR merged?', move: 'thread', unseenAnswer: true, ...change })
}

function itemFrame(item: Row) {
  return { type: 'item', item }
}

function decisionRecord(change: Readonly<Record<string, unknown>> = {}) {
  return {
    kind: 'decision',
    options: [{ letter: 'A', text: 'SQLite' }, { letter: 'B', text: 'Postgres\n  with  replicas' }],
    recommendation: { option: 'B' },
    followUps: [],
    history: [{ by: 'user' }, { by: 'thread' }],
    ...change,
  }
}

function qaRecord(...entries: readonly object[]) {
  return { kind: 'qa', entries }
}

function device(name: string, events: Partial<WebPushEventPreferences> = {}, locale = 'en'): AlertDevice {
  return { deviceId: brandString<WebPushDeviceId>(name), maxActions: 2, events: { ...everything, ...events }, copy: copyFor(locale) }
}

function shown(sent: readonly Sent[]): string[][] {
  return sent.map(({ deviceId, message }) => message.type === 'show' ? [deviceId, message.title, message.body] : [deviceId, message.type])
}

function warnings(ctx: Context): unknown[] {
  return ctx.logger.buffer.filter(message => message.type === 'warn').map((message): unknown => message.args[0])
}

function turn(session: Session, number: number): () => void {
  session.append('turn/start', { turn: number })
  return () => { session.append('turn/end', { turn: number, reason: { kind: 'completed' } }) }
}

const roots: Context[] = []

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.useRealTimers()
})

interface SetupOptions {
  readonly devices?: readonly AlertDevice[]
  readonly baseline?: readonly Row[]
  readonly onAbort?: 'reject' | 'end'
}

async function setup(options: SetupOptions = {}) {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  const sent: Sent[] = []
  const devices = options.devices ?? [device('phone')]
  const notices = new DecisionNotices(ctx, { quietMs: QUIET, alertTtlSeconds: 86_400 }, {
    devices: () => devices,
    enqueue: (deviceId, message, delivery) => { sent.push({ deviceId, message, delivery }) },
  })
  notices.install()
  const store = new DecisionStore(options.onAbort)
  const provider = ctx.plugin((child: Context) => { child.provide('decisions', store) })
  await provider
  await store.push({ type: 'baseline', items: options.baseline ?? [] })
  return { ctx, notices, sent, store, provider }
}

describe('raising notices', () => {
  it('notifies a new decision of an idle thread once the quiet time passed', async () => {
    const { notices, sent, store } = await setup()
    expect(notices.available).toBe(true)
    store.items.set('d1', decisionRecord())
    await store.push(itemFrame(row('d1')))
    await vi.advanceTimersByTimeAsync(QUIET - 1)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toStrictEqual([{
      deviceId: 'phone',
      message: {
        v: 1, type: 'show', tag: 'dsh:thread:decisions', sessionId: 'thread', title: 'Decision · Untitled thread',
        body: 'D1. Pick the database\nRecommended: B. Postgres with replicas', timestamp: START + QUIET, silent: false, renotify: true,
      },
      delivery: { ttlSeconds: 86_400, urgency: 'high' },
    }])
  })

  it('raises no notice for the items the baseline lists or for rows sent again unchanged', async () => {
    const { sent, store } = await setup({ baseline: [row('d1'), qaRow('q3')] })
    store.items.set('d1', decisionRecord())
    store.items.set('q3', qaRecord({ index: 0, answer: 'Merged.', answeredAt: at(5_000) }))
    await store.push(itemFrame(row('d1')), itemFrame(qaRow('q3', { updatedAt: at(500) })))
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
    expect(store.reads).toEqual([])
  })

  it.each(['waiting', 'report'])('notifies a decision that became the user\'s move after the %s move', async (move) => {
    const { sent, store } = await setup({ baseline: [row('d1', { move })] })
    store.items.set('d1', decisionRecord())
    await store.push(itemFrame(row('d1', { updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: B. Postgres with replicas']])
  })

  it('raises no notice for a decision the user made their move again, or one that stays their move', async () => {
    const { sent, store } = await setup({ baseline: [row('d1', { move: 'thread' }), row('d2', { label: 'D2' })] })
    store.items.set('d1', decisionRecord({ history: [{ by: 'thread' }, { by: 'user' }] }))
    store.items.set('d2', decisionRecord())
    await store.push(itemFrame(row('d1', { updatedAt: at(2_000) })), itemFrame(row('d2', { label: 'D2', updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
    expect(store.reads).toEqual(['d1', 'd2'])
  })

  it('notifies the answer to a decision follow-up, whatever the reading record says', async () => {
    const { sent, store } = await setup({ baseline: [row('d1', { move: 'thread' })] })
    store.items.set('d1', decisionRecord({ followUps: [{ index: 1, answer: 'Yes, keep  both.', answeredAt: at(1_500) }] }))
    await store.push(itemFrame(row('d1', { move: 'user', unseenAnswer: false, updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', 'Answer · Untitled thread', 'D1.1. Yes, keep both.']])
  })

  it('notifies the Q&A answers given since the family last changed, labelled by question', async () => {
    const { sent, store } = await setup({ baseline: [qaRow('q3')] })
    store.items.set('q3', qaRecord(
      { index: 0, answer: 'Yes, **merged** in #42.', answeredAt: at(1_500) },
      { index: 1, answer: 'Answered before.', answeredAt: at(500) },
      { index: 2, answer: 'Not yet.', answeredAt: at(1_600) },
    ))
    await store.push(itemFrame(qaRow('q3', { updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', '2 answers · Untitled thread', 'Q3. Yes, merged in #42.\nQ3.2. Not yet.']])
  })

  it('skips dropped and unanswered questions and answers older than the follow', async () => {
    const { sent, store } = await setup()
    store.items.set('q4', qaRecord(
      { index: 0, answer: 'Dropped.', answeredAt: at(1_500), dropped: { at: at(1_600) } },
      { index: 1 },
      { index: 2, answer: 'No time recorded.' },
      { index: 3, answer: 'Before following.', answeredAt: at(-1_000) },
    ))
    await store.push(itemFrame(qaRow('q4', { label: 'Q4' })))
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
    expect(store.reads).toEqual(['q4'])
  })

  it('keeps only the latest notice for one label', async () => {
    const { sent, store } = await setup({ baseline: [qaRow('q3')] })
    store.items.set('q3', qaRecord({ index: 0, answer: 'First draft.', answeredAt: at(1_500) }))
    await store.push(itemFrame(qaRow('q3', { updatedAt: at(2_000) })))
    store.items.set('q3', qaRecord({ index: 0, answer: 'Final answer.', answeredAt: at(2_500) }))
    await store.push(itemFrame(qaRow('q3', { updatedAt: at(3_000) })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', 'Answer · Untitled thread', 'Q3. Final answer.']])
  })

  it('ignores items other than decisions and Q&A families, and items it cannot read', async () => {
    const { sent, store } = await setup()
    store.items.set('d2', decisionRecord({ options: undefined }))
    await store.push(
      itemFrame(row('n1', { kind: 'note', label: 'N1' })),
      itemFrame(row('d9', { label: 'D9' })),
      itemFrame(row('d2', { label: 'D2' })),
    )
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
    expect(store.reads).toEqual(['d9', 'd2'])
  })

  it('treats a removed item that comes back as new', async () => {
    const { sent, store } = await setup({ baseline: [row('d1')] })
    store.items.set('d1', decisionRecord())
    await store.push({ type: 'item-removed', id: 'd1' }, itemFrame(row('d1')))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: B. Postgres with replicas']])
  })
})

describe('timing', () => {
  it('waits for the end of the turn that raised a notice, then for the quiet time', async () => {
    const { ctx, sent, store } = await setup()
    const end = turn(ctx.sessions.create(SessionId('thread')), 1)
    turn(ctx.sessions.create(SessionId('other')), 4)()
    store.items.set('d1', decisionRecord())
    await store.push(itemFrame(row('d1')))
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
    end()
    await vi.advanceTimersByTimeAsync(QUIET - 1)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: B. Postgres with replicas']])
  })

  it('sends a turn\'s notices even when the next turn starts in the quiet time, and holds that turn\'s notices', async () => {
    const { ctx, sent, store } = await setup()
    const session = ctx.sessions.create(SessionId('thread'))
    turn(session, 1)
    store.items.set('d1', decisionRecord())
    store.items.set('d2', decisionRecord())
    await store.push(itemFrame(row('d1')))
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(10_000)
    const end = turn(session, 2)
    await store.push(itemFrame(row('d2', { label: 'D2', title: 'Name the service' })))
    await vi.advanceTimersByTimeAsync(QUIET - 10_000)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: B. Postgres with replicas']])
    end()
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent).at(1)).toEqual(['phone', 'Decision · Untitled thread', 'D2. Name the service\nRecommended: B. Postgres with replicas'])
  })

  it('sends an idle notice on time and holds the notices of a turn that started meanwhile', async () => {
    const { ctx, sent, store } = await setup()
    const session = ctx.sessions.create(SessionId('thread'))
    store.items.set('d1', decisionRecord())
    store.items.set('d2', decisionRecord())
    await store.push(itemFrame(row('d1')))
    await vi.advanceTimersByTimeAsync(10_000)
    const end = turn(session, 1)
    session.append('step/start', { turn: 1, step: 1 })
    await store.push(itemFrame(row('d2', { label: 'D2', title: 'Name the service' })))
    await vi.advanceTimersByTimeAsync(QUIET - 10_000)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: B. Postgres with replicas']])
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toHaveLength(1)
    end()
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent).at(1)).toEqual(['phone', 'Decision · Untitled thread', 'D2. Name the service\nRecommended: B. Postgres with replicas'])
  })

  it('gives a notice whose turn ended after an idle notice its own quiet time', async () => {
    const { ctx, sent, store } = await setup()
    store.items.set('d1', decisionRecord())
    store.items.set('d2', decisionRecord())
    await store.push(itemFrame(row('d1')))
    const end = turn(ctx.sessions.create(SessionId('thread')), 1)
    await store.push(itemFrame(row('d2', { label: 'D2', title: 'Name the service' })))
    await vi.advanceTimersByTimeAsync(QUIET / 2)
    end()
    await vi.advanceTimersByTimeAsync(QUIET / 2)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: B. Postgres with replicas']])
    await vi.advanceTimersByTimeAsync(QUIET / 2 - 1)
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(sent.at(1)?.message).toMatchObject({ body: 'D2. Name the service\nRecommended: B. Postgres with replicas', timestamp: START + 1.5 * QUIET })
  })

  it('sends nothing pending once its context is disposed', async () => {
    const { ctx, sent, store } = await setup()
    store.items.set('d1', decisionRecord())
    await store.push(itemFrame(row('d1')))
    await ctx.fiber.dispose()
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
  })
})

describe('what is still worth sending', () => {
  it('drops the notices of a turn a page acknowledged reading but not the notices raised while idle', async () => {
    const { ctx, sent, store } = await setup({ baseline: [qaRow('q3', { sessionId: 'read' })] })
    ctx.provide('sessionStatus', { readState: (id: SessionId) => id === 'read' ? { readTurn: 2 } : undefined } as never)
    const read = ctx.sessions.create(SessionId('read'))
    const other = ctx.sessions.create(SessionId('other'))
    store.items.set('d1', decisionRecord())
    store.items.set('d2', decisionRecord())
    store.items.set('q3', qaRecord({ index: 0, answer: 'Merged.', answeredAt: at(1_500) }))
    const endRead = turn(read, 2)
    const endOther = turn(other, 1)
    await store.push(itemFrame(row('d1', { sessionId: 'read' })), itemFrame(row('d2', { sessionId: 'other', label: 'D2' })))
    endRead()
    endOther()
    await store.push(itemFrame(qaRow('q3', { sessionId: 'read', updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(sent.map(({ message }) => message.type === 'show' ? [message.sessionId, message.body] : [])).toEqual([
      ['read', 'Q3. Merged.'],
      ['other', 'D2. Pick the database\nRecommended: B. Postgres with replicas'],
    ])
  })

  it('drops a decision that stopped being the user\'s move before it was sent', async () => {
    const { sent, store } = await setup()
    store.items.set('d1', decisionRecord())
    await store.push(itemFrame(row('d1')))
    store.items.set('d1', decisionRecord({ history: [{ by: 'thread' }, { by: 'user' }] }))
    await store.push(itemFrame(row('d1', { move: 'thread', updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
  })

  it('drops a Q&A answer the user read before it was sent', async () => {
    const { sent, store } = await setup({ baseline: [qaRow('q3')] })
    store.items.set('q3', qaRecord({ index: 0, answer: 'Merged.', answeredAt: at(1_500) }))
    await store.push(itemFrame(qaRow('q3', { updatedAt: at(2_000) })))
    await store.push(itemFrame(qaRow('q3', { unseenAnswer: false, updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(5 * QUIET)
    expect(sent).toEqual([])
  })

  it.each(['reject', 'end'] as const)('stops following and drops pending decisions when the decision store goes away and its stream ends with %s', async (onAbort) => {
    const { ctx, notices, sent, store, provider } = await setup({ baseline: [qaRow('q3')], onAbort })
    store.items.set('d1', decisionRecord())
    store.items.set('q3', qaRecord({ index: 0, answer: 'Merged.', answeredAt: at(1_500) }))
    await store.push(itemFrame(row('d1')), itemFrame(qaRow('q3', { updatedAt: at(2_000) })))
    await provider.dispose()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(store.signals.map(signal => signal.aborted)).toEqual([true])
    expect(notices.available).toBe(false)
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', 'Answer · Untitled thread', 'Q3. Merged.']])
    expect(warnings(ctx)).toEqual([])
  })
})

describe('the notification', () => {
  it('sends each device the kinds it chose, titled by what it contains', async () => {
    const { sent, store } = await setup({
      devices: [device('all'), device('decisions', { answer: false }), device('answers', { decision: false }), device('none', { decision: false, answer: false })],
      baseline: [qaRow('q3')],
    })
    store.items.set('d1', decisionRecord())
    store.items.set('q3', qaRecord({ index: 0, answer: 'Merged.', answeredAt: at(1_500) }))
    await store.push(itemFrame(row('d1')), itemFrame(qaRow('q3', { updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([
      ['all', 'Decisions and answers · Untitled thread', 'D1. Pick the database\nQ3. Merged.'],
      ['decisions', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: B. Postgres with replicas'],
      ['answers', 'Answer · Untitled thread', 'Q3. Merged.'],
    ])
  })

  it('counts several decisions in the title and gives each a line', async () => {
    const { sent, store } = await setup()
    store.items.set('d1', decisionRecord())
    store.items.set('d2', decisionRecord())
    await store.push(itemFrame(row('d1')), itemFrame(row('d2', { label: 'D2', title: `Choose\n  the cache ${'x'.repeat(200)}` })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', '2 decisions · Untitled thread', `D1. Pick the database\nD2. Choose the cache ${'x'.repeat(138)}…`]])
  })

  it('cuts a long answer to the body limit', async () => {
    const { sent, store } = await setup({ baseline: [qaRow('q3')] })
    store.items.set('q3', qaRecord({ index: 0, answer: 'a'.repeat(400), answeredAt: at(1_500) }))
    await store.push(itemFrame(qaRow('q3', { updatedAt: at(2_000) })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', 'Answer · Untitled thread', `Q3. ${'a'.repeat(295)}…`]])
  })

  it('names a recommendation by its letter alone when no option carries it', async () => {
    const { sent, store } = await setup()
    store.items.set('d1', decisionRecord({ recommendation: { option: 'C' } }))
    await store.push(itemFrame(row('d1')))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D1. Pick the database\nRecommended: C']])
  })

  it('names the thread by its title in the device language', async () => {
    const { ctx, sent, store } = await setup({ devices: [device('phone', {}, 'zh-CN')] })
    ctx.provide('sessionTitle', { get: () => ({ title: 'Fix CI' }) } as never)
    ctx.sessions.create(SessionId('thread'))
    store.items.set('d1', decisionRecord())
    store.items.set('d2', decisionRecord())
    await store.push(itemFrame(row('d1')), itemFrame(row('d2', { sessionId: 'unloaded', label: 'D2' })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(shown(sent)).toEqual([
      ['phone', '需要决策 · Fix CI', 'D1. Pick the database\n建议：B. Postgres with replicas'],
      ['phone', '需要决策 · 未命名会话', 'D2. Pick the database\n建议：B. Postgres with replicas'],
    ])
  })
})

describe('the decision store stream', () => {
  it('skips malformed frames with a warning and ignores frames it does not read', async () => {
    const { ctx, sent, store } = await setup({ baseline: [row('d1')] })
    store.items.set('d1', decisionRecord())
    store.items.set('d2', decisionRecord())
    await store.push(
      { type: 'baseline', items: 'none' },
      { type: 'item', item: { id: 'd2' } },
      { type: 'item-removed', id: 7 },
      { type: 'thread', sessionId: 'thread' },
      null,
      42,
      itemFrame(row('d1')),
      itemFrame(row('d2', { label: 'D2' })),
    )
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(warnings(ctx)).toEqual([
      'web-push: skipped a malformed baseline frame from the decision store',
      'web-push: skipped a malformed item frame from the decision store',
    ])
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D2. Pick the database\nRecommended: B. Postgres with replicas']])
  })

  it('warns and reports notices off when the stream fails', async () => {
    const { ctx, notices, store } = await setup()
    store.fail(new Error('connection reset'))
    await vi.waitFor(() => { expect(warnings(ctx)).toEqual(['web-push: following the decision store failed: Error: connection reset']) })
    expect(notices.available).toBe(false)
  })

  it('warns and reports notices off when the stream ends', async () => {
    const { ctx, notices, store } = await setup()
    store.end()
    await vi.waitFor(() => {
      expect(warnings(ctx)).toEqual(['web-push: the decision store ended its stream; decision and answer notifications are off'])
    })
    expect(notices.available).toBe(false)
  })

  it('warns about an item it cannot read and goes on with the next frame', async () => {
    const { ctx, notices, sent, store } = await setup()
    store.unreadable.set('d1', new Error('item vanished'))
    store.items.set('d2', decisionRecord())
    await store.push(itemFrame(row('d1')), itemFrame(row('d2', { label: 'D2' })))
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(warnings(ctx)).toEqual(['web-push: reading decision store item d1 failed: Error: item vanished'])
    expect(notices.available).toBe(true)
    expect(shown(sent)).toEqual([['phone', 'Decision · Untitled thread', 'D2. Pick the database\nRecommended: B. Postgres with replicas']])
  })

  it('turns notices off when the decisions service has no follow and item methods', async () => {
    const ctx = new Context()
    roots.push(ctx)
    const notices = new DecisionNotices(ctx, { quietMs: QUIET, alertTtlSeconds: 86_400 }, { devices: () => [], enqueue: () => undefined })
    notices.install()
    ctx.provide('decisions', { follow: () => [] })
    await vi.waitFor(() => {
      expect(warnings(ctx)).toEqual(['web-push: the decisions service has no follow and item methods; decision and answer notifications are off'])
    })
    expect(notices.available).toBe(false)
  })
})
