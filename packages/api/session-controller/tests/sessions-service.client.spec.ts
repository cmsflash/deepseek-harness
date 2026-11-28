/** Client catalog projection, explicitly retained scopes, streams, and Host operations. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, onTestFinished, vi, type Mock } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionReference } from '../src/client/contract/sessions.ts'
import type {
  LocalHistoryRecord, LocalHistoryTail, SessionHistorySource,
} from '../src/client/contract/history-source.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId } from '@deepseek-ai/dsh-llm'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { ok, streamHandle, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { ClientSessions, SessionCreateError, SessionForkError } from '../src/client/sessions/service.ts'
import { Session } from '../src/client/sessions/session.ts'
import { scopeOf } from '../src/client/scope.ts'
import type {
  SessionAssistantStreamBaseline, SessionFollowFrame, SessionFollowRequest, SessionHistoryRecord,
} from '../src/types.ts'
import {
  FOLLOW, err, followResumed, followScript, history, linkFor, linkRecords, pushAssistantStream, sessionWorld,
} from './remote/session.client.ts'
import { entries, plainTurn } from './event-script.client.ts'

const sid = (s: string): SessionId => s as SessionId
/** ClientSessions uses the Gateway client for stream supervision and the native Remote mocks for responses. */
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
/** The first client boot pays the cold module transform of the api cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

interface Bench {
  ctx: Context
  mock: RemoteMock
  svc: ClientSessions
  unblock: Array<() => void>
}

type BenchFactory = () => Bench

const it = createClientTest({ roster: API_ROSTER }).extend<{ bench: BenchFactory }>({
  bench: async ({ mock, start }, use) => {
    mock.load(sessionWorld)
    const client = await start()
    const benches: Bench[] = []
    try {
      await use(() => {
        const ctx = new Context()
        const svc = new ClientSessions(ctx, client.ctx.remote)
        const b = { ctx, mock, svc, unblock: [] as Array<() => void> }
        benches.push(b)
        return b
      })
    } finally {
      for (const b of benches) for (const finish of b.unblock) finish()
      await Promise.all(benches.map(b => b.ctx.fiber.dispose()))
    }
  },
})

/** Refresh the manager list from programmable rows and flush the microtask batch. */
type FeedRow = {
  id: string
  cwd?: string
  parentId?: string
  origin?: 'subagent'
  running?: boolean
  blank?: boolean
  projections?: import('../src/types.ts').SessionProjectionValues
}

async function feedList(b: Bench, rows: FeedRow[]): Promise<void> {
  b.mock.remote.session.list.mockResolvedValue(ok({
    items: rows.map(r => ({ agentAvailable: true,
      sessionId: sid(r.id), updatedAt: 1, running: r.running ?? false, blank: r.blank ?? false,
      ...(r.cwd !== undefined ? { cwd: r.cwd } : {}),
      ...(r.parentId !== undefined ? { parentSessionId: sid(r.parentId) } : {}),
      ...(r.origin !== undefined ? { origin: r.origin } : {}),
      ...(r.projections === undefined
        ? {}
        : { projections: { kind: 'sequenced' as const, asOfSeq: 0, values: r.projections } }),
    })),
  }))
  await b.svc.refresh()
  await Promise.resolve() // manager notifier flush
}

describe('list store projection', () => {
  it('publishes whether running values state what the Host runs now', async ({ mock, start }) => {
    mock.load(sessionWorld)
    const { ctx: { remote } } = await start()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const host = { offline: false }
    const svc = new ClientSessions(ctx, {
      $stream: options => remote.$stream(options),
      commands: remote.commands,
      session: remote.session,
      subagents: remote.subagents,
      $offline: { getSnapshot: () => host.offline, subscribe: () => () => {} },
    })
    const row = { agentAvailable: true, sessionId: sid('s1'), updatedAt: 1, running: true, blank: false }
    mock.remote.session.list.mockResolvedValue(ok({ items: [row] }))
    const published: boolean[] = []
    svc.runningKnown.subscribe(() => { published.push(svc.runningKnown.getSnapshot()) })
    const settle = async (): Promise<void> => {
      await svc.refresh()
      await Promise.resolve()
    }

    await settle()
    expect(svc.runningKnown.getSnapshot()).toBe(true)
    expect(svc.list.getSnapshot().byId[sid('s1')]?.running).toBe(true)

    host.offline = true
    svc.handleConnected()
    await settle()
    expect(svc.runningKnown.getSnapshot()).toBe(false)
    expect(svc.list.getSnapshot().byId[sid('s1')]?.running).toBe(false)

    host.offline = false
    svc.handleConnected()
    await settle()
    expect(svc.list.getSnapshot().byId[sid('s1')]?.running).toBe(true)
    expect(published).toEqual([false, true])
  })

  it('publishes format-status changes and preserves a newer update over an in-flight list', async ({ bench }) => {
    const b = bench()
    const historical = {
      sessionId: sid('s1'), updatedAt: 1, running: false, blank: false, agentAvailable: false,
      formatStatus: 'migration-required' as const,
    }
    b.mock.remote.session.list.mockResolvedValue(ok({ items: [historical] }))
    await b.svc.refresh()
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]?.formatStatus).toBe('migration-required')

    const pending = Promise.withResolvers<Awaited<ReturnType<typeof b.mock.remote.session.list>>>()
    b.unblock.push(() => { pending.resolve(ok({ items: [historical] })) })
    b.mock.remote.session.list.mockReturnValueOnce(pending.promise)
    const refreshing = b.svc.refresh()
    b.svc.handleSessionAdded({ ...historical, formatStatus: 'current' })
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]?.formatStatus).toBe('current')
    pending.resolve(ok({ items: [historical] }))
    await refreshing
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]?.formatStatus).toBe('current')
    expect(b.mock.remote.session.projections).not.toHaveBeenCalled()
  })

  it('publishes the projection watermark each Host list refresh carries', async ({ bench }) => {
    const b = bench()
    const row = { sessionId: sid('s1'), updatedAt: 1, running: false, blank: false, agentAvailable: true }
    b.mock.remote.session.list.mockResolvedValue(ok({ items: [
      { ...row, projections: { kind: 'sequenced' as const, asOfSeq: 41, values: { title: 'Cut' } } },
      { ...row, sessionId: sid('s2') },
    ] }))
    await b.svc.refresh()
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]?.projectionsAsOfSeq).toBe(41)
    expect(b.svc.list.getSnapshot().byId[sid('s2')]).not.toHaveProperty('projectionsAsOfSeq')
    b.mock.remote.session.list.mockResolvedValue(ok({ items: [
      { ...row, projections: { kind: 'sequenced' as const, asOfSeq: 57, values: { title: 'Cut' } } },
    ] }))
    await b.svc.refresh()
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]?.projectionsAsOfSeq).toBe(57)
  })

  it('projects durable titles separately from cwd/id display fallbacks and parent links', async ({ bench }) => {
    const b = bench()
    b.svc.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'title', val: 'Durable title' }], seq: 2,
    })
    await feedList(b, [
      { id: 's1', cwd: '/home/u/proj-a/' },
      { id: 's2', parentId: 's1', origin: 'subagent', running: true },
    ])
    const state = b.svc.list.getSnapshot()
    expect(state.ids).toEqual(['s1', 's2'])
    expect(state.byId[sid('s1')]).toMatchObject({ title: 'Durable title', displayTitle: 'Durable title', cwd: '/home/u/proj-a/' })
    expect(state.byId[sid('s2')]).toMatchObject({
      displayTitle: 's2', parentId: 's1', origin: 'subagent', running: true,
    })
    expect(state.byId[sid('s2')]?.title).toBeUndefined()
  }, COLD_BOOT_TIMEOUT_MS)

  it('reprojects a blank session from the generic agent-preset projection', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1', blank: true, projections: { agentPreset: 'standard' } }])
    expect(b.svc.list.getSnapshot().byId[sid('s1')]?.projectionValues?.agentPreset).toBe('standard')

    b.svc.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'agentPreset', val: 'minimal' }], seq: 1,
    })
    await Promise.resolve()

    expect(b.svc.list.getSnapshot().byId[sid('s1')]?.projectionValues?.agentPreset).toBe('minimal')
  })

  it('reflects live increments (host stream via manager) into the store', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1' }])
    b.svc.handleSessionAdded({ agentAvailable: true,
      sessionId: sid('s2'), updatedAt: 2, running: false, blank: true,
    })
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().ids).toContain('s2')
  })
})

describe('search', () => {
  it('delegates transient content search without changing the list snapshot', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1' }])
    const before = b.svc.list.getSnapshot()
    b.mock.remote.session.search.mockResolvedValue(ok({
      items: [{ sessionId: sid('s1'), snippet: 'matching excerpt' }],
      hasMore: false,
    }))
    const signal = new AbortController().signal
    const call = vi.spyOn(b.mock.rpc, 'call')

    await expect(b.svc.search('needle', signal)).resolves.toEqual({
      ok: true,
      value: {
        items: [{ sessionId: 's1', snippet: 'matching excerpt' }],
        hasMore: false,
      },
    })
    expect(call.mock.calls.find(([, endpoint]) => endpoint === 'session/search')?.[3]).toBe(signal)
    expect(b.svc.list.getSnapshot()).toBe(before)
  })
})

describe('scope tree', () => {
  it('opens a conversation from follow projections without a second projection request', async ({ bench }) => {
    const b = bench()
    b.mock.stream(FOLLOW, followScript(ok({
      cursor: 0, records: [], hasMore: false,
      projections: { asOfSeq: 0, values: { subagentCatalog: [{
        id: sid('child'), createdAt: 1, mode: 'one-shot',
      }] } },
    })))
    await feedList(b, [{ id: 's1' }])
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    await vi.waitFor(() => {
      expect(b.svc.list.getSnapshot().projectionsBySession[sid('s1')]?.values.subagentCatalog)
        .toEqual([{ id: sid('child'), createdAt: 1, mode: 'one-shot' }])
    })
    expect(b.mock.remote.session.projections).not.toHaveBeenCalled()
  })

  it('publishes the final Assistant message before retiring transient chunks at Step end', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1' }])
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    const binding = b.svc.binding(sid('s1'))
    if (binding === undefined) throw new Error('expected Session binding')
    await vi.waitFor(() => {
      expect(binding.session.getSnapshot().openState).toBe('open')
    })
    const attemptId = brandString<LlmAttemptId>('web-live-attempt')
    const durableMessage = {
      type: 'event' as const,
      event: {
        type: 'assistant/message', seq: 0, time: 2,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'live' }],
            source: { kind: 'model', provider: 'p', model: 'm' },
            id: 'message-1',
          },
          stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['live'] }],
        },
        surfaceOp: 'append' as const,
      },
    }
    const publications: string[][] = []
    const dispose = binding.eventSource.subscribe(() => {
      publications.push(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
    })

    b.mock.streams.push(FOLLOW, {
      type: 'assistant-stream',
      frame: {
        type: 'start', attemptId, revision: 1, startedAfterSeq: -1,
        turn: 1, step: 1,
      },
    })
    await b.mock.streams.drained(FOLLOW)
    b.mock.streams.push(FOLLOW, {
      type: 'assistant-stream',
      frame: {
        type: 'chunk', attemptId, revision: 2, index: 0,
        time: 1,
        chunk: { type: 'text-delta', index: 0, text: 'live' },
      },
    })
    await b.mock.streams.drained(FOLLOW)
    await vi.waitFor(() => {
      expect(binding.eventSource.getSnapshot().entries).toHaveLength(1)
    })
    b.mock.streams.push(FOLLOW, durableMessage)
    await b.mock.streams.drained(FOLLOW)
    await Promise.resolve()
    expect(binding.eventSource.getSnapshot().entries).toHaveLength(1)

    b.mock.streams.push(FOLLOW, {
      type: 'assistant-stream',
      frame: {
        type: 'end', attemptId, revision: 3, index: 1,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq: 0 },
      },
    })
    await b.mock.streams.drained(FOLLOW)
    await vi.waitFor(() => {
      expect(binding.eventSource.getSnapshot().entries).toHaveLength(2)
    })

    expect(publications).toEqual([
      ['assistant/live-chunk'],
      ['assistant/live-chunk', 'assistant/message'],
    ])
    b.mock.streams.push(FOLLOW, {
      type: 'event', event: { type: 'step/end', seq: 1, time: 3, data: { turn: 1, step: 1 } },
    })
    await b.mock.streams.drained(FOLLOW)
    expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
      .toEqual(['assistant/message', 'step/end'])
    expect(binding.eventSource.getSnapshot().change).toEqual({ kind: 'settle-assistant', attemptId })
    dispose()
  })

  it('replaces an active assistant baseline on reconnect without duplicate chunks', async ({ bench }) => {
    const b = bench()
    const attemptId = brandString<LlmAttemptId>('reconnect-attempt')
    let records: SessionHistoryRecord[] = []
    let assistantStreamBaseline: SessionAssistantStreamBaseline = {
      revision: 2,
      activeAttempt: {
        attemptId, startedAfterSeq: -1, turn: 1, step: 1,
        nextIndex: 1,
        stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['a'] }],
      },
    }
    b.mock.stream(FOLLOW, followScript(
      () => ok({ cursor: records.at(-1)?.event.seq ?? -1, records, hasMore: false }),
      { assistantStream: () => assistantStreamBaseline },
    ))
    await feedList(b, [{ id: 's1' }])
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    const binding = b.svc.binding(sid('s1'))
    if (binding === undefined) throw new Error('expected Session binding')
    await vi.waitFor(() => {
      expect(binding.eventSource.getSnapshot().entries).toHaveLength(1)
    })

    records = []
    assistantStreamBaseline = {
      revision: 3,
      activeAttempt: {
        attemptId, startedAfterSeq: -1, turn: 1, step: 1,
        nextIndex: 2,
        stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['a', 'b'] }],
      },
    }
    b.mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('lost'))
    await vi.waitFor(() => {
      expect(b.mock.log.requests(FOLLOW)).toHaveLength(2)
      expect(binding.eventSource.getSnapshot().entries).toHaveLength(2)
    })

    expect(binding.eventSource.getSnapshot().entries.map(entry => (
      entry.event.type === 'assistant/live-chunk' && entry.event.data.chunk.type === 'text-delta'
        ? entry.event.data.chunk.text
        : undefined
    ))).toEqual(['a', 'b'])
  })

  it('stages a post-opening assistant settlement behind its exact active attempt', async ({ bench }) => {
    const b = bench()
    const attemptId = brandString<LlmAttemptId>('reconnect-settlement-attempt')
    const priorMessage = {
      type: 'event' as const,
      event: {
        type: 'assistant/message', seq: 0, time: 30,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'retry ' }],
            source: { kind: 'model', provider: 'p', model: 'm' },
            id: 'prior-attempt-message',
          },
          stream: [{ type: 'text-chunks', time0: 10, index: 0, dt: [], texts: ['retry '] }],
        },
        surfaceOp: 'append' as const,
      },
    }
    const currentMessage = {
      type: 'event' as const,
      event: {
        type: 'assistant/message', seq: 1, time: 19,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'settled' }],
            source: { kind: 'model', provider: 'p', model: 'm' },
            id: 'current-attempt-message',
          },
          stream: [{ type: 'text-chunks', time0: 20, index: 0, dt: [], texts: ['settled'] }],
        },
        surfaceOp: 'append' as const,
      },
    }
    const history = ok({
      cursor: priorMessage.event.seq,
      records: [priorMessage] as never[],
      hasMore: false,
    })
    const assistantStreamBaseline: SessionAssistantStreamBaseline = {
      revision: 2,
      activeAttempt: {
        attemptId,
        startedAfterSeq: SessionSeq(0),
        turn: 1,
        step: 1,
        nextIndex: 1,
        stream: currentMessage.event.data.stream,
      },
    }
    b.mock.stream(FOLLOW, followScript(history, { assistantStream: assistantStreamBaseline }))
    await feedList(b, [{ id: 's1' }])
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    const binding = b.svc.binding(sid('s1'))
    if (binding === undefined) throw new Error('expected Session binding')
    await vi.waitFor(() => {
      expect(binding.session.getSnapshot().openState).toBe('open')
    })

    expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
      .toEqual(['assistant/message', 'assistant/live-chunk'])
    expect(binding.eventSource.getSnapshot().entries[0]?.event).toBe(priorMessage.event)

    b.mock.streams.push(FOLLOW, currentMessage)
    await b.mock.streams.drained(FOLLOW)
    await Promise.resolve()
    expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
      .toEqual(['assistant/message', 'assistant/live-chunk'])

    b.mock.streams.push(FOLLOW, {
      type: 'assistant-stream',
      frame: {
        type: 'end', attemptId, revision: 3, index: 1,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 },
      },
    })
    await b.mock.streams.drained(FOLLOW)
    await vi.waitFor(() => {
      expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
        .toEqual(['assistant/message', 'assistant/live-chunk', 'assistant/message'])
    })
    expect(binding.eventSource.getSnapshot().change).toEqual({
      kind: 'append', entries: [currentMessage],
    })
  })

  it('keeps a staged settlement when a reconnect resumes after its attempt ended', async ({ bench }) => {
    const b = bench()
    const attemptId = brandString<LlmAttemptId>('resumed-settlement-attempt')
    const prior = {
      type: 'event' as const,
      event: { type: 'turn/start', seq: 0, time: 19, data: { turn: 1 } },
    }
    const settlement = {
      type: 'event' as const,
      link: linkFor(1),
      event: {
        type: 'assistant/message', seq: 1, time: 21,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'settled' }],
            source: { kind: 'model', provider: 'p', model: 'm' },
            id: 'resumed-attempt-message',
          },
          stream: [{ type: 'text-chunks', time0: 20, index: 0, dt: [], texts: ['settled'] }],
        },
        surfaceOp: 'append' as const,
      },
    }
    b.mock.stream(FOLLOW, followScript(ok({ cursor: 0, records: [prior] as never[], hasMore: false }), {
      assistantStream: {
        revision: 2,
        activeAttempt: {
          attemptId, startedAfterSeq: SessionSeq(0), turn: 1, step: 1, nextIndex: 1, stream: settlement.event.data.stream,
        },
      },
    }))
    await feedList(b, [{ id: 's1' }])
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    const binding = b.svc.binding(sid('s1'))
    if (binding === undefined) throw new Error('expected Session binding')
    await vi.waitFor(() => { expect(binding.session.getSnapshot().openState).toBe('open') })
    b.mock.streams.push(FOLLOW, settlement)
    await b.mock.streams.drained(FOLLOW)
    expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
      .toEqual(['turn/start', 'assistant/live-chunk'])
    // The attempt's end frame is lost with the carrier; the reconnect baseline has no active attempt.
    b.mock.stream(FOLLOW, async ([request], stream) => {
      stream.push(followResumed(request as SessionFollowRequest, [], { revision: 3 }))
    })

    b.mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('lost'))
    await vi.waitFor(() => {
      expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
        .toEqual(['turn/start', 'assistant/message'])
    })

    expect((b.mock.log.requests(FOLLOW)[1] as SessionFollowRequest).resume).toEqual({
      afterSeq: 1,
      link: linkFor(1),
    })
    expect(binding.eventSource.getSnapshot().entries[1]?.event).toBe(settlement.event)
  })

  it('shows a settlement once when the carrier is lost between its attempt start and first chunk', async ({ bench }) => {
    const b = bench()
    const attemptId = brandString<LlmAttemptId>('started-before-loss-attempt')
    const prior = {
      type: 'event' as const,
      event: { type: 'turn/start', seq: 0, time: 19, data: { turn: 1 } },
    }
    const settlement = {
      type: 'event' as const,
      event: {
        type: 'assistant/message', seq: 1, time: 21,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'settled' }],
            source: { kind: 'model', provider: 'p', model: 'm' },
            id: 'started-before-loss-message',
          },
          stream: [{ type: 'text-chunks', time0: 20, index: 0, dt: [], texts: ['settled'] }],
        },
        surfaceOp: 'append' as const,
      },
    }
    const stepEnd = {
      type: 'event' as const,
      event: { type: 'step/end', seq: 2, time: 22, data: { turn: 1, step: 1 } },
    }
    b.mock.stream(FOLLOW, followScript(ok({ cursor: 0, records: [prior] as never[], hasMore: false })))
    await feedList(b, [{ id: 's1' }])
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    const binding = b.svc.binding(sid('s1'))
    if (binding === undefined) throw new Error('expected Session binding')
    await vi.waitFor(() => { expect(binding.session.getSnapshot().openState).toBe('open') })
    b.mock.streams.push(FOLLOW, {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId, revision: 1, startedAfterSeq: 0, turn: 1, step: 1 },
    })
    await b.mock.streams.drained(FOLLOW)
    // The attempt finished while the carrier was down; the reconnect baseline has no active attempt.
    b.mock.stream(FOLLOW, async ([request], stream) => {
      stream.push(followResumed(request as SessionFollowRequest, [settlement, stepEnd] as never[], { revision: 4 }))
    })

    b.mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('lost'))
    await vi.waitFor(() => {
      expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2])
    })

    expect((b.mock.log.requests(FOLLOW)[1] as SessionFollowRequest).resume).toEqual({
      afterSeq: 0,
      link: linkFor(0),
    })
    expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
      .toEqual(['turn/start', 'assistant/message', 'step/end'])
  })

  it('replaces an invalid settlement with the authoritative post-end baseline', async ({ bench }) => {
    const b = bench()
    const attemptId = brandString<LlmAttemptId>('reconnect-end-index-attempt')
    const prior = {
      type: 'event' as const,
      event: { type: 'turn/start', seq: 0, time: 19, data: { turn: 1 } },
    }
    const message = {
      type: 'event' as const,
      event: {
        type: 'assistant/message', seq: 1, time: 21,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'settled' }],
            source: { kind: 'model', provider: 'p', model: 'm' },
            id: 'current-attempt-message',
          },
          stream: [{ type: 'text-chunks', time0: 20, index: 0, dt: [], texts: ['settled'] }],
        },
        surfaceOp: 'append' as const,
      },
    }
    let records: SessionHistoryRecord[] = [prior]
    let assistantStreamBaseline: SessionAssistantStreamBaseline = {
      revision: 2,
      activeAttempt: {
        attemptId,
        startedAfterSeq: SessionSeq(0),
        turn: 1,
        step: 1,
        nextIndex: 1,
        stream: message.event.data.stream,
      },
    }
    b.mock.stream(FOLLOW, followScript(
      () => ok({ cursor: records.at(-1)?.event.seq ?? -1, records, hasMore: false }),
      { assistantStream: () => assistantStreamBaseline },
    ))
    await feedList(b, [{ id: 's1' }])
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    const binding = b.svc.binding(sid('s1'))
    if (binding === undefined) throw new Error('expected Session binding')
    await vi.waitFor(() => {
      expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
        .toEqual(['turn/start', 'assistant/live-chunk'])
    })
    const openingRevision = binding.eventSource.getSnapshot().revision

    b.mock.streams.push(FOLLOW, message)
    await b.mock.streams.drained(FOLLOW)
    await Promise.resolve()
    expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
      .toEqual(['turn/start', 'assistant/live-chunk'])
    records = [prior, message] as never[]
    assistantStreamBaseline = { revision: 3 }
    b.mock.streams.push(FOLLOW, {
      type: 'assistant-stream',
      frame: {
        type: 'end', attemptId, revision: 3, index: 0,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq: 0 },
      },
    })
    await b.mock.streams.drained(FOLLOW)
    await vi.waitFor(() => {
      expect(b.mock.log.requests(FOLLOW)).toHaveLength(2)
      expect(b.mock.log.streams(FOLLOW).filter(stream => stream.state === 'open')).toHaveLength(1)
      expect(binding.eventSource.getSnapshot().revision).toBeGreaterThan(openingRevision)
      expect(binding.eventSource.getSnapshot().entries.map(entry => entry.event.type))
        .toEqual(['turn/start', 'assistant/message'])
    })
  })

  it('holds a Host-addressed Context across an empty catalog baseline', async ({ bench }) => {
    const b = bench()
    using reference = b.svc.retainAgentScope(sid('s-early'))
    const scoped = reference.binding.ctx
    expect(scopeOf(scoped)).toBe('s-early')
    b.svc.handleControlFrame({ type: 'baseline', value: { projections: {} } })
    await feedList(b, [])
    expect(b.svc.scope(sid('s-early'))).toBe(scoped)
    reference.release()
    expect(b.svc.scope(sid('s-early'))).toBeUndefined()
  })

  it('borrows only retained bindings and preserves them while the catalog changes', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1' }])
    expect(b.svc.scope(sid('s1'))).toBeUndefined()
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    const binding = reference.binding
    expect(b.svc.scope(sid('s1'))).toBe(binding.ctx)
    expect(b.svc.sessionOf(binding.ctx)).toBe(binding.session)
    await feedList(b, [])
    expect(b.svc.binding(sid('s1'))).toBe(binding)
    await feedList(b, [{ id: 's1', running: true }])
    expect(b.svc.binding(sid('s1'))).toBe(binding)
    reference.release()
    expect(b.svc.binding(sid('s1'))).toBeUndefined()
  })

  it('closes an opened journal when its removed scope drops', async ({ bench }) => {
    const b = bench()
    const follows = () => b.mock.log.streams(FOLLOW).filter(({ args }) => {
      const request = args[0] as SessionFollowRequest
      return request.address.kind === 'session' && request.address.sessionId === sid('s1')
    })
    await feedList(b, [{ id: 's1' }])
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    const session = b.svc.binding(sid('s1'))?.session
    if (session === undefined) throw new Error('expected the selected Session binding')
    await vi.waitFor(() => { expect(follows().filter(stream => stream.state === 'open')).toHaveLength(1) })
    const notified = vi.fn()
    session.subscribe(notified)

    await feedList(b, [])
    expect(b.svc.binding(sid('s1'))?.session).toBe(session)
    reference.release()

    await vi.waitFor(() => { expect(follows().filter(stream => stream.state === 'open')).toHaveLength(0) })
    notified.mockClear()
    expect(b.mock.streams.push(FOLLOW, {
      type: 'event',
      event: { seq: 0, timestamp: 0, type: 'turn/start', data: { turn: 0 } } as never,
    }, ([request]) => {
      const address = (request as SessionFollowRequest).address
      return address.kind === 'session' && address.sessionId === sid('s1')
    })).toBe(0)
    await b.mock.streams.drained(FOLLOW)
    await Promise.resolve()
    expect(follows()).toHaveLength(1)
    expect(notified).not.toHaveBeenCalled()
  })
})

describe('Agent scope disposal lifecycle', () => {
  it('root disposal runs Agent scope effects', async ({ bench }) => {
    const b = bench()
    const readiness = b.ctx.plugin(() => undefined)
    await readiness
    b.svc.handleSessionAdded({ agentAvailable: true,
      sessionId: sid('live'), updatedAt: 1, running: false, blank: true,
    })
    await Promise.resolve()
    using reference = b.svc.retainAgentScope(sid('live'))
    const scoped = reference.binding.ctx
    if (scoped === undefined) throw new Error('fixture Agent Context was not minted')
    await scoped.fiber.await()
    const scopeDisposed = vi.fn()
    scoped.effect(() => scopeDisposed, 'fixture Agent scope effect')
    await b.ctx.fiber.dispose()

    expect(scopeDisposed).toHaveBeenCalledOnce()
    expect(b.svc.sessionOf(scoped)).toBeUndefined()
  })

  it('root disposal waits for an opened Session source to finish closing', async ({ bench }) => {
    const closeGate = Promise.withResolvers<undefined>()
    const abortObserved = vi.fn()
    let followSignal: AbortSignal | undefined
    const b = bench()
    b.unblock.push(() => { closeGate.resolve(undefined) })
    b.mock.remote.session.follow.mockImplementation((request, signal) => {
      if (signal === undefined) throw new Error('fixture requires a signal')
      followSignal = signal
      let opened = false
      return streamHandle<SessionFollowFrame>({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (!opened) {
              opened = true
              return Promise.resolve({
                done: false,
                value: {
                  type: 'snapshot',
                  header: {
                    version: SESSION_FORMAT_VERSION,
                    id: request.address.kind === 'session'
                      ? request.address.sessionId
                      : request.address.childSessionId,
                    createdAt: 0,
                    isSeeded: false,
                  },
                  cursor: -1,
                  records: [],
                  hasMore: false,
                  projections: { asOfSeq: -1, values: {} },
                  assistantStream: { revision: 0 },
                } as const,
              })
            }
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                abortObserved()
                void closeGate.promise.then(() => {
                  reject(signal.reason instanceof Error
                    ? signal.reason
                    : new Error(String(signal.reason)))
                })
              }, { once: true })
            })
          },
        }),
      })
    })
    const readiness = b.ctx.plugin(() => undefined)
    await readiness
    await feedList(b, [{ id: 's1' }])
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    await vi.waitFor(() => {
      expect(b.svc.binding(sid('s1'))?.session.getSnapshot().openState).toBe('open')
    })

    const disposal = b.ctx.fiber.dispose()
    const settled = vi.fn()
    const observed = disposal.then(settled)

    await vi.waitFor(() => { expect(abortObserved).toHaveBeenCalledOnce() })
    expect(followSignal?.aborted).toBe(true)
    expect(settled).not.toHaveBeenCalled()

    closeGate.resolve(undefined)
    await observed
    expect(settled).toHaveBeenCalledOnce()
  })

  it('root disposal joins every Session drop already started by final release under load', async ({ bench }) => {
    const closeGates = new Map<SessionId, PromiseWithResolvers<undefined>>()
    const aborted = new Set<SessionId>()
    const b = bench()
    b.unblock.push(() => { for (const gate of closeGates.values()) gate.resolve(undefined) })
    b.mock.remote.session.follow.mockImplementation((request, signal) => {
      if (signal === undefined) throw new Error('fixture requires a signal')
      const sessionId = request.address.kind === 'session'
        ? request.address.sessionId
        : request.address.childSessionId
      const closeGate = Promise.withResolvers<undefined>()
      closeGates.set(sessionId, closeGate)
      let opened = false
      return streamHandle<SessionFollowFrame>({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (!opened) {
              opened = true
              return Promise.resolve({
                done: false,
                value: {
                  type: 'snapshot',
                  header: { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false },
                  cursor: -1,
                  records: [],
                  hasMore: false,
                  projections: { asOfSeq: -1, values: {} },
                  assistantStream: { revision: 0 },
                } as const,
              })
            }
            return new Promise<IteratorResult<SessionFollowFrame>>((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                aborted.add(sessionId)
                void closeGate.promise.then(() => {
                  reject(signal.reason instanceof Error
                    ? signal.reason
                    : new Error(String(signal.reason)))
                })
              }, { once: true })
            })
          },
        }),
      })
    })
    const readiness = b.ctx.plugin(() => undefined)
    await readiness
    const sessionIds = Array.from({ length: 24 }, (_, index) => sid(`load-${String(index)}`))
    const retained = sessionIds.at(-1)
    const held = sessionIds[0]
    if (retained === undefined || held === undefined) throw new Error('fixture requires sessions')
    await feedList(b, sessionIds.map(id => ({ id })))
    const references = new Map<SessionId, SessionReference>()
    for (const id of sessionIds) {
      const reference = b.svc.retain(id, { source: 'controllerOperation' })
      await reference.ready
      references.set(id, reference)
    }
    await vi.waitFor(() => {
      for (const id of sessionIds) {
        expect(b.svc.binding(id)?.session.getSnapshot().openState).toBe('open')
      }
    })

    const pruned = sessionIds.slice(0, -1)
    await feedList(b, [{ id: retained }])
    for (const id of pruned) references.get(id)?.release()
    await vi.waitFor(() => { expect(aborted.size).toBe(pruned.length) })
    for (const id of pruned) expect(b.svc.scope(id)).toBeUndefined()

    const disposal = b.ctx.fiber.dispose()
    const settled = vi.fn()
    const observed = disposal.then(settled)
    await vi.waitFor(() => { expect(aborted.size).toBe(sessionIds.length) })

    const otherClosures: Promise<void>[] = []
    for (const [id, gate] of closeGates) {
      if (id === held) continue
      gate.resolve(undefined)
      otherClosures.push(gate.promise)
    }
    await Promise.all(otherClosures)
    expect(settled).not.toHaveBeenCalled()

    closeGates.get(held)?.resolve(undefined)
    await observed
    expect(settled).toHaveBeenCalledOnce()
  })
})

describe('borrow-only bindings', () => {
  it('keeps catalog discovery separate from history opening and ownership', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1' }, { id: 's2' }])
    expect(b.svc.binding(sid('s1'))).toBeUndefined()
    expect(b.svc.scope(sid('s2'))).toBeUndefined()
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(0)
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    using second = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await second.ready
    expect(second.binding).toBe(reference.binding)
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(1)
  })
})

describe('catalog-addressed navigation', () => {
  it('retains a projected child independently of its parent and shares its history generation', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 'root' }])
    b.mock.remote.session.projections.mockResolvedValue(ok({
      kind: 'sequenced', asOfSeq: 0, values: { subagentCatalog: [{ id: sid('child'), createdAt: 1, mode: 'continuable', label: 'Child' }] },
    }))
    await b.svc.refreshProjections(sid('root'))
    const address = b.svc.subagentAddress(sid('child'))!
    using first = b.svc.retain(sid('child'), { source: 'controllerOperation' })
    using second = b.svc.retain(address, { source: 'gateway' })
    await Promise.all([first.ready, second.ready])
    expect(first.binding).toBe(second.binding)
    expect(b.svc.scope(sid('root'))).toBeUndefined()
    expect(b.svc.list.getSnapshot().ids).toEqual([sid('root')])
    expect(b.svc.list.getSnapshot().byId[sid('child')]?.retainedBy)
      .toEqual({ controllerOperation: 1, gateway: 1 })
    const binding = first.binding
    first.release()
    expect(b.svc.binding(sid('child'))).toBe(binding)
    expect(b.svc.list.getSnapshot().byId[sid('child')]?.retainedBy).toEqual({ gateway: 1 })
    second.release()
    expect(b.svc.binding(sid('child'))).toBeUndefined()
    expect(b.svc.list.getSnapshot().byId[sid('child')]?.retainedBy).toEqual({})
    expect(b.svc.subagentAddress(sid('child'))).toEqual(address)
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(1)
    expect(b.mock.remote.session.projections).toHaveBeenCalledOnce()
  })

  for (const title of [undefined, 'Investigate startup']) {
    it(`loads an unretained one-shot child with projected title ${String(title)}`, async ({ bench }) => {
      const b = bench()
      if (title !== undefined) b.svc.handleControlFrame({
        type: 'projection', sessionId: sid('one-shot'), changes: [{ key: 'title', val: title }], seq: 2,
      })
      b.mock.remote.session.projections.mockResolvedValue(ok({
        kind: 'sequenced', asOfSeq: 0, values: { subagentCatalog: [{ id: sid('one-shot'), createdAt: 1, mode: 'one-shot' }] },
      }))
      await b.svc.refreshProjections(sid('root'))
      expect(b.svc.list.getSnapshot().byId[sid('one-shot')]?.displayTitle).toBe(title ?? 'one-shot')
      if (title !== undefined) expect(b.svc.list.getSnapshot().byId[sid('one-shot')]).toMatchObject({
        title, projectionValues: { title },
      })
      expect(b.svc.binding(sid('one-shot'))).toBeUndefined()
      expect(b.svc.retainInfo(sid('one-shot')).getSnapshot().referenceCount).toBe(0)
      expect(b.mock.remote.session.projections).toHaveBeenCalledOnce()
      expect(b.mock.log.requests(FOLLOW)).toHaveLength(0)
    })
  }

  it('keeps projected titles in standard list rows for an addressed route', async ({ bench }) => {
    const b = bench()
    b.mock.remote.session.projections.mockImplementation((payload) => {
      const { sessionId } = payload as { sessionId: SessionId }
      if (sessionId === sid('root')) {
        return Promise.resolve(ok({ kind: 'sequenced', asOfSeq: 0, values: { subagentCatalog: [{ createdAt: 1,
          id: sid('child'), mode: 'continuable', label: 'Child',
        }] } }))
      }
      if (sessionId === sid('child')) {
        return Promise.resolve(ok({ kind: 'sequenced', asOfSeq: 0, values: { title: 'Child session title', subagentCatalog: [{ createdAt: 1,
          id: sid('grandchild'), mode: 'continuable', label: 'Grandchild',
        }] } }))
      }
      return Promise.resolve(ok({ kind: 'sequenced', asOfSeq: 0, values: { subagentCatalog: [] } }))
    })
    await feedList(b, [
      { id: 'root' },
      {
        id: 'child', cwd: '/summary-child', parentId: 'root', origin: 'subagent',
        projections: { title: 'Child session title' },
      },
      { id: 'grandchild', cwd: '/summary-grandchild', parentId: 'child', origin: 'subagent' },
    ])
    await b.svc.refreshProjections(sid('root'))
    await b.svc.refreshProjections(sid('child'))
    using _reference = b.svc.retain({
      parentSessionId: sid('child'), childSessionId: sid('grandchild'), mode: 'continuable',
    }, { source: 'controllerOperation' })
    await _reference.ready

    expect(b.svc.list.getSnapshot().byId[sid('child')]).toMatchObject({
      title: 'Child session title',
      displayTitle: 'Child session title',
      projectionValues: { title: 'Child session title' },
    })
    expect(b.svc.list.getSnapshot().byId[sid('grandchild')]?.displayTitle).toBe('Grandchild')
  })

  it('projects a retained descendant and discovers ancestor addresses without retaining ancestor scopes', async ({ bench }) => {
    const b = bench()
    b.mock.remote.session.projections.mockImplementation((payload) => {
      const { sessionId } = payload as { sessionId: SessionId }
      if (sessionId === sid('root')) {
        return Promise.resolve(ok({ kind: 'sequenced', asOfSeq: 0, values: { subagentCatalog: [{ createdAt: 1,
          id: sid('child'), mode: 'continuable', label: 'Child',
        }] } }))
      }
      if (sessionId === sid('child')) {
        return Promise.resolve(ok({ kind: 'sequenced', asOfSeq: 0, values: { subagentCatalog: [{ createdAt: 1,
          id: sid('grandchild'), mode: 'continuable', label: 'Grandchild',
        }] } }))
      }
      return Promise.resolve(ok({ kind: 'sequenced', asOfSeq: 0, values: { subagentCatalog: [] } }))
    })
    await feedList(b, [{ id: 'root' }])
    await b.svc.refreshProjections(sid('root'))
    await b.svc.refreshProjections(sid('child'))
    using reference = b.svc.retain({
      parentSessionId: sid('child'), childSessionId: sid('grandchild'), mode: 'continuable',
    }, { source: 'controllerOperation' })
    await reference.ready

    const list = b.svc.list.getSnapshot()
    expect(list.ids).toEqual([sid('root')])
    expect(list.byId[sid('child')]).toMatchObject({ parentId: sid('root'), origin: 'subagent' })
    expect(list.byId[sid('grandchild')]).toMatchObject({ parentId: sid('child'), origin: 'subagent' })
    expect(b.svc.binding(sid('child'))).toBeUndefined()
    expect(b.svc.subagentAddress(sid('child'))).toEqual({
      parentSessionId: sid('root'),
      childSessionId: sid('child'),
      mode: 'continuable',
    })
    using child = b.svc.retain(sid('child'), { source: 'controllerOperation' })
    await child.ready
    expect(b.svc.binding(sid('child'))).toBe(child.binding)
    expect(b.svc.binding(sid('grandchild'))).toBe(reference.binding)
  })
})

describe('create', () => {
  it('passes a preallocated id and preserves it on ordinary failure', async ({ bench }) => {
    const b = bench()
    b.mock.remote.session.create.mockResolvedValue(ok({ sessionId: sid('fresh') }))
    await expect(b.svc.create({ cwd: '/w', sessionId: sid('fresh') })).resolves.toBe('fresh')
    expect(b.mock.remote.session.create).toHaveBeenCalledExactlyOnceWith({ cwd: '/w', sessionId: 'fresh' })
    b.mock.remote.session.create.mockResolvedValue(err(new RemoteError('gateway/internal', '爆了', {})))
    const failure = await b.svc.create({ sessionId: sid('candidate') }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionCreateError)
    expect(failure).toMatchObject({
      requestedSessionId: 'candidate',
      rpcError: { code: 'gateway/internal', message: '爆了' },
    })
  })

  it('publishes a created identity without implicitly retaining its binding', async ({ bench }) => {
    const b = bench()
    b.mock.remote.session.create.mockResolvedValue(ok({ sessionId: sid('born') }))
    const born = await b.svc.create({ workspaceId: 'ws' as never })
    // Synchronously after resolution — the draft hand-off contract: the
    // create echo IS the entity entering the client's view (blank row +
    // catalog publication), no notifier flush in between.
    expect(b.svc.list.getSnapshot().byId[born]).toMatchObject({ id: 'born', blank: true })
    expect(b.svc.binding(born)).toBeUndefined()
    expect(b.svc.scope(born)).toBeUndefined()
    using reference = b.svc.retain(born, { source: 'controllerOperation' })
    await reference.ready
    expect(b.svc.binding(born)).toBe(reference.binding)
  })

  it('lists the published id after Workspace attachment fails (publication precedes attachment)', async ({ bench }) => {
    const b = bench()
    b.mock.remote.session.create.mockResolvedValue(err(new RemoteError(
      'session/workspace-attach-failed',
      'ledger unavailable',
      { sessionId: sid('published'), workspaceId: 'ws' },
    )))
    const failure = await b.svc.create({
      workspaceId: 'ws' as never,
      sessionId: sid('published'),
    }).catch((error: unknown) => error)
    await Promise.resolve()
    expect(failure).toBeInstanceOf(SessionCreateError)
    expect(failure).toMatchObject({
      requestedSessionId: 'published',
      rpcError: { code: 'session/workspace-attach-failed' },
    })
    expect(b.svc.list.getSnapshot().byId[sid('published')]).toMatchObject({ id: 'published', blank: true })
  })
})

describe('fork', () => {
  it.for([undefined, false, true])('forwards migration permission %s without opening the source', async (allowMigration, { bench }) => {
    const b = bench()
    b.mock.remote.session.fork.mockResolvedValueOnce(ok({ sessionId: sid('child') }))
    const source = sid('source')
    const permission = allowMigration === undefined ? {} : { allowMigration }

    await expect(b.svc.fork({ sessionId: source, atSeq: 7, ...permission })).resolves.toBe(sid('child'))

    expect(b.mock.remote.session.fork).toHaveBeenCalledExactlyOnceWith({ sessionId: source, atSeq: 7, ...permission })
    expect(b.svc.binding(source)).toBeUndefined()
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(0)
  })

  it('reports a child published before Workspace attachment fails, then rejects', async ({ bench }) => {
    const b = bench()
    b.mock.remote.session.fork.mockResolvedValueOnce(err(new RemoteError(
      'session/workspace-attach-failed', 'ledger unavailable', { sessionId: sid('child'), workspaceId: 'ws' },
    )))
    const onCreated = vi.fn<(childId: SessionId) => void>()

    const failure = await b.svc.fork({ sessionId: sid('source'), origin: 'side', onCreated }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(SessionForkError)
    expect(onCreated).toHaveBeenCalledExactlyOnceWith(sid('child'))
    expect(b.svc.list.getSnapshot().byId[sid('child')]).toMatchObject({ id: 'child', origin: 'side', parentId: 'source' })
  })

  it('forwards a side origin to the Remote request', async ({ bench }) => {
    const b = bench()
    b.mock.remote.session.fork.mockResolvedValueOnce(ok({ sessionId: sid('child') }))

    await expect(b.svc.fork({ sessionId: sid('source'), origin: 'side' })).resolves.toBe(sid('child'))

    expect(b.mock.remote.session.fork).toHaveBeenCalledExactlyOnceWith({ sessionId: sid('source'), origin: 'side' })
  })

  it('preserves the Host migration refusal without creating or opening a Session', async ({ bench }) => {
    const b = bench()
    const source = sid('source')
    const error = new RemoteError('session/migration-required', 'migration required', { sessionId: source })
    const onCreated = vi.fn<(childId: SessionId) => void>()
    b.mock.remote.session.fork.mockResolvedValueOnce(err(error))

    const failure = await b.svc.fork({ sessionId: source, allowMigration: false, onCreated })
      .catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(SessionForkError)
    expect(failure).toMatchObject({ sourceSessionId: source, rpcError: error })
    expect(b.mock.remote.session.fork).toHaveBeenCalledExactlyOnceWith({ sessionId: source, allowMigration: false })
    expect(onCreated).not.toHaveBeenCalled()
    expect(b.mock.remote.session.rename).not.toHaveBeenCalled()
    expect(b.svc.list.getSnapshot().ids).toEqual([])
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(0)
  })

  it('propagates a failed fork without creating or retaining a child', async ({ bench }) => {
    const b = bench()
    const error = new RemoteError('session/not-found', 'source missing', { sessionId: sid('source') })
    b.mock.remote.session.fork.mockResolvedValue(err(error))
    const failure = await b.svc.fork({ sessionId: sid('source') }).catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(SessionForkError)
    expect(failure).toMatchObject({ sourceSessionId: 'source', rpcError: error })
    expect(b.svc.list.getSnapshot().ids).toEqual([])
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(0)
  })

  it.for([
    ['Roadmap', 'Roadmap (1)'],
    ['Roadmap (1)', 'Roadmap (2)'],
    ['计划（1）', '计划（2）'],
    ['计划 （9）', '计划 （10）'],
  ] as const)('increments the durable title %j after the child is published', async ([sourceTitle, childTitle], { bench }) => {
    const b = bench()
    b.svc.handleControlFrame({
      type: 'projection', sessionId: sid('source'), changes: [{ key: 'title', val: sourceTitle }], seq: 2,
    })
    await feedList(b, [{ id: 'source', cwd: '/work' }])
    b.mock.remote.session.fork.mockResolvedValue(ok({ sessionId: sid('child') }))
    b.mock.remote.session.rename.mockImplementation((payload) => {
      const { title } = payload as { title: string }
      return Promise.resolve(ok({ title, seq: 3 }))
    })

    await expect(b.svc.fork({
      sessionId: sid('source'), atSeq: 7, increaseTitle: true,
    })).resolves.toBe('child')

    expect(b.mock.remote.session.fork).toHaveBeenCalledExactlyOnceWith({ sessionId: 'source', atSeq: 7 })
    expect(b.mock.remote.session.rename).toHaveBeenCalledExactlyOnceWith({ sessionId: 'child', title: childTitle })
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(0)
    expect(b.svc.binding(sid('child'))).toBeUndefined()
    expect(b.svc.retainInfo(sid('child')).getSnapshot().referenceCount).toBe(0)
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('child')]).not.toHaveProperty('parentId')
    expect(b.svc.list.getSnapshot().byId[sid('child')]).toMatchObject({
      title: childTitle,
      displayTitle: childTitle,
    })
  })

  it('gives repeated forks distinct titles past numbers listed sessions use', async ({ bench }) => {
    const b = bench()
    for (const [id, value] of [['source', 'Roadmap'], ['sibling', 'Roadmap (2)']] as const) {
      b.svc.handleControlFrame({ type: 'projection', sessionId: sid(id), changes: [{ key: 'title', val: value }], seq: 2 })
    }
    await feedList(b, [{ id: 'source' }, { id: 'sibling' }])
    b.mock.remote.session.rename.mockImplementation((payload) => {
      const { title } = payload as { title: string }
      return Promise.resolve(ok({ title, seq: 3 }))
    })

    for (const child of ['child-1', 'child-2']) {
      b.mock.remote.session.fork.mockResolvedValueOnce(ok({ sessionId: sid(child) }))
      await b.svc.fork({ sessionId: sid('source'), increaseTitle: true })
    }

    expect(b.mock.remote.session.rename.mock.calls).toEqual([
      [{ sessionId: 'child-1', title: 'Roadmap (1)' }],
      [{ sessionId: 'child-2', title: 'Roadmap (3)' }],
    ])
    expect(b.svc.list.getSnapshot().byId[sid('child-2')]?.title).toBe('Roadmap (3)')
  })

  it('sends the exact boundary seq verbatim: callers pass real event seqs', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 'source', cwd: '/work' }])
    b.mock.remote.session.fork.mockResolvedValue(ok({ sessionId: sid('child') }))

    await expect(b.svc.fork({ sessionId: sid('source'), atSeq: 41 })).resolves.toBe('child')

    expect(b.mock.remote.session.fork).toHaveBeenCalledExactlyOnceWith({ sessionId: 'source', atSeq: 41 })
  })

  it('does not rename without the title policy or a durable source title', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 'source', cwd: '/work' }])
    b.mock.remote.session.fork.mockResolvedValue(ok({ sessionId: sid('child') }))
    await expect(b.svc.fork({ sessionId: sid('source'), increaseTitle: true })).resolves.toBe('child')
    expect(b.mock.remote.session.rename).not.toHaveBeenCalled()

    b.mock.remote.session.fork.mockResolvedValue(ok({ sessionId: sid('child-2') }))
    await expect(b.svc.fork({ sessionId: sid('source') })).resolves.toBe('child-2')
    expect(b.mock.remote.session.rename).not.toHaveBeenCalled()
  })

  it('rejects child rename failure while preserving its catalog row without retaining the child', async ({ bench }) => {
    const b = bench()
    b.svc.handleControlFrame({
      type: 'projection', sessionId: sid('source'), changes: [{ key: 'title', val: 'Roadmap' }], seq: 2,
    })
    await feedList(b, [{ id: 'source' }])
    b.mock.remote.session.fork.mockResolvedValue(ok({ sessionId: sid('child') }))
    b.mock.remote.session.rename.mockResolvedValue(err(new RemoteError('session/title-invalid', 'rejected', { sessionId: sid('child') })))

    const onCreated = vi.fn()
    await expect(b.svc.fork({ sessionId: sid('source'), increaseTitle: true, onCreated }))
      .rejects.toThrow('fork child rename failed: session/title-invalid: rejected')
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('child')
    expect(b.svc.list.getSnapshot().byId[sid('child')]).toBeDefined()
    expect(b.svc.binding(sid('child'))).toBeUndefined()
    expect(b.svc.retainInfo(sid('child')).getSnapshot().referenceCount).toBe(0)
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(0)
  })
})

describe('catalog arrival', () => {
  it('keeps a retained binding alive without a catalog row after Host removal', async ({ bench }) => {
    const b = bench()
    b.svc.handleSessionAdded({ agentAvailable: true, sessionId: sid('s-new'), updatedAt: 1, running: false, blank: true })
    await Promise.resolve()
    expect(b.svc.binding(sid('s-new'))).toBeUndefined()
    const reference = b.svc.retain(sid('s-new'), { source: 'controllerOperation' })
    await reference.ready
    const binding = reference.binding
    b.svc.handleSessionRemoved(sid('s-new'))
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().ids).not.toContain(sid('s-new'))
    expect(b.svc.list.getSnapshot().byId[sid('s-new')]).toBeUndefined()
    expect(b.svc.retainInfo(sid('s-new')).getSnapshot().referenceCount).toBe(1)
    expect(b.svc.binding(sid('s-new'))).toBe(binding)
    reference.release()
    expect(b.svc.binding(sid('s-new'))).toBeUndefined()
    expect(b.svc.list.getSnapshot().byId[sid('s-new')]).toBeUndefined()
  })
})

describe('blank mirror', () => {
  it('flips blank=false from the running:true status frame (cross-client conversion)', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1', blank: true }])
    expect(b.svc.list.getSnapshot().byId[sid('s1')]).toMatchObject({ blank: true })
    using _reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await _reference.ready
    b.svc.handleSessionStatus(sid('s1'), true)
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]).toMatchObject({ blank: false, running: true })
    // The instantiated Session mirrors the same flip.
    expect(b.svc.binding(sid('s1'))?.session.getSnapshot().blank).toBe(false)
  })

  it('flips blank=false on prompt ACCEPTANCE, not on the attempt', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1', blank: true, cwd: '/w/a' }])
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    const session = reference.binding.session
    expect(session.getSnapshot().blank).toBe(true)
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof b.mock.remote.session.prompt>>>()
    b.mock.remote.session.prompt.mockReturnValue(gate.promise)
    const send = session.prompt([{ type: 'text', text: 'hi' }], 'queue')
    // In flight: still blank (the flip point is the success response, which
    // proves the user message reached the host log).
    expect(session.getSnapshot().blank).toBe(true)
    gate.resolve(ok({ accepted: true as const }))
    await send
    expect(session.getSnapshot().blank).toBe(false)
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]).toMatchObject({ blank: false })
  })

  it('keeps a rejected first prompt blank: hidden and still reusable', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1', blank: true, cwd: '/w/a' }])
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    const session = reference.binding.session
    b.mock.remote.session.prompt.mockResolvedValue(err(new RemoteError('gateway/internal', 'agent busy', {})))
    const result = await session.prompt([{ type: 'text', text: 'hi' }], 'queue')
    expect(result.ok).toBe(false)
    // No flip on failure: local stays aligned with the host authority
    // (events.length still 0), so the session stays hidden and reusable.
    expect(session.getSnapshot().blank).toBe(true)
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]).toMatchObject({ blank: true })
  })

  it('takes session-added blank=true as the hidden birth and list blank as reconnect authority', async ({ bench }) => {
    const b = bench()
    await feedList(b, [])
    b.svc.handleSessionAdded({ agentAvailable: true,
      sessionId: sid('s-new'), updatedAt: 2, running: false, blank: true, cwd: '/w/a',
    })
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s-new')]).toMatchObject({ blank: true })
    // Reconnect re-pull: the summary's blank=false wins (authoritative alignment).
    await feedList(b, [{ id: 's-new', blank: false, cwd: '/w/a' }])
    expect(b.svc.list.getSnapshot().byId[sid('s-new')]).toMatchObject({ blank: false })
  })

  it('never re-blanks: a stale blank=true summary cannot hide an engaged session', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1', blank: true }])
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    const session = reference.binding.session
    await session.prompt([{ type: 'text', text: 'hi' }], 'queue')
    await Promise.resolve()
    expect(b.svc.list.getSnapshot().byId[sid('s1')]).toMatchObject({ blank: false })
    // The next list pull still claims blank (host hasn't logged the message yet).
    await feedList(b, [{ id: 's1', blank: true }])
    expect(b.svc.binding(sid('s1'))?.session.getSnapshot().blank).toBe(false)
  })
})

describe('coverage tails (branch duals)', () => {
  it('displayTitleOf falls back to the id for empty and separator-only cwd', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 'no-base', cwd: '///' }, { id: 'empty-cwd', cwd: '' }])
    const { byId } = b.svc.list.getSnapshot()
    expect(byId[sid('no-base')]?.displayTitle).toBe('no-base')
    expect(byId[sid('empty-cwd')]?.displayTitle).toBe('empty-cwd')
    expect(byId[sid('no-base')]?.title).toBeUndefined()
  })

  it('reading an unknown binding leaves an existing reference unchanged', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1' }])
    using reference = b.svc.retain(sid('s1'), { source: 'controllerOperation' })
    await reference.ready
    expect(b.svc.binding(sid('ghost'))).toBeUndefined()
    expect(b.svc.binding(sid('s1'))).toBe(reference.binding)
  })
})

/** Registration budgets under which a released follow stays open and nothing is evicted. */
const COPY_OPTIONS = { memoryBudgetBytes: 1_000_000, warmFollowGraceMs: 60_000, readerLoadGraceMs: 30_000, tailEvents: 1_000 }

/** A fake local copy whose reads answer nothing until a case programs one. */
interface FakeCopy extends SessionHistorySource {
  readonly tail: Mock<SessionHistorySource['tail']>
  readonly opened: Mock<SessionHistorySource['opened']>
  readonly diverged: Mock<SessionHistorySource['diverged']>
  readonly advanced: Mock<SessionHistorySource['advanced']>
  /** The listeners `watch` currently holds. */
  readonly watchers: ReadonlySet<(sessionId: SessionId, head: number) => void>
  /** Call every watching listener, as the copy does after it stored events through `head`. */
  stored(sessionId: SessionId, head: number): void
}

function fakeCopy(): FakeCopy {
  const none = async (): Promise<undefined> => undefined
  const watchers = new Set<(sessionId: SessionId, head: number) => void>()
  return {
    opening: vi.fn(none), page: vi.fn(none), interval: vi.fn(none), elided: vi.fn(none),
    tail: vi.fn<SessionHistorySource['tail']>(none),
    append: vi.fn(),
    opened: vi.fn<SessionHistorySource['opened']>(),
    diverged: vi.fn<SessionHistorySource['diverged']>(),
    advanced: vi.fn<SessionHistorySource['advanced']>(),
    watch: (listener) => {
      watchers.add(listener)
      return () => { watchers.delete(listener) }
    },
    watchers,
    stored: (sessionId, head) => { for (const listener of watchers) listener(sessionId, head) },
  }
}

describe('history source registration', () => {
  it('passes a registered local copy only to Sessions retained afterwards', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 'before' }, { id: 'during' }, { id: 'after' }])
    const source = fakeCopy()
    const { opened } = source
    using early = b.svc.retain(sid('before'), { source: 'controllerOperation' })
    await early.ready
    expect(opened).not.toHaveBeenCalled()

    const options = { memoryBudgetBytes: 1, warmFollowGraceMs: 0, readerLoadGraceMs: 0, tailEvents: 1_000 }
    const dispose = b.svc.registerHistorySource(source, options)
    using middle = b.svc.retain(sid('during'), { source: 'controllerOperation' })
    await middle.ready
    expect(opened).toHaveBeenCalledExactlyOnceWith(sid('during'))
    expect(() => b.svc.registerHistorySource(source, options))
      .toThrow('history source already registered')

    dispose()
    dispose() // a stale second disposal finds the slot already empty
    using late = b.svc.retain(sid('after'), { source: 'controllerOperation' })
    await late.ready
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('hands a log-growth announcement to the registered copy alone and leaves the list untouched', async ({ bench }) => {
    const b = bench()
    await feedList(b, [{ id: 's1' }])
    const listed = b.svc.list.getSnapshot()
    const published = vi.fn()
    onTestFinished(b.svc.list.subscribe(published))
    const copy = fakeCopy()

    b.svc.handleSessionHead(sid('s1'), 4)
    const dispose = b.svc.registerHistorySource(copy, COPY_OPTIONS)
    b.svc.handleSessionHead(sid('s1'), 7)
    dispose()
    b.svc.handleSessionHead(sid('s1'), 9)
    await Promise.resolve()

    expect(copy.advanced).toHaveBeenCalledExactlyOnceWith(sid('s1'), 7)
    expect(b.svc.list.getSnapshot()).toBe(listed)
    expect(published).not.toHaveBeenCalled()
  })
})

/** The Client Session behind a reference, for the window accounting the budget reads. */
function clientSession(reference: SessionReference): Session {
  const session = reference.binding.session
  if (!(session instanceof Session)) throw new Error('expected a Client Session')
  return session
}

describe('warm released generations', () => {
  const TURN = plainTurn(SessionSeq(10), 3, '问', '答')

  it('disposes the generation on release without a registered copy', async ({ bench }) => {
    const b = bench()
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'warm1' }])
    using reference = b.svc.retain(sid('warm1'), { source: 'controllerOperation' })
    await reference.ready
    const first = reference.binding
    expect(b.svc.binding(sid('warm1'))).toBe(first)
    reference.release()
    await Promise.resolve()
    expect(b.svc.binding(sid('warm1'))).toBeUndefined()

    b.mock.stream(FOLLOW, followScript(history(TURN)))
    using again = b.svc.retain(sid('warm1'), { source: 'controllerOperation' })
    await again.ready
    expect(again.binding).not.toBe(first)
  })

  it('keeps a released opened Session warm and revives it on retain under a fresh scope', async ({ bench }) => {
    const b = bench()
    b.svc.registerHistorySource(fakeCopy(), COPY_OPTIONS)
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'warm2' }])
    using reference = b.svc.retain(sid('warm2'), { source: 'controllerOperation' })
    await reference.ready
    const warmBinding = reference.binding
    const held = warmBinding.eventSource.getSnapshot()
    let scopeDisposed = false
    warmBinding.ctx.effect(() => () => { scopeDisposed = true }, 'test: binding-owned state')
    reference.release()
    await Promise.resolve()
    // Borrowing stays unchanged: a warm generation is not a retained one.
    expect(b.svc.binding(sid('warm2'))).toBeUndefined()
    expect(b.svc.scope(sid('warm2'))).toBeUndefined()
    // Binding-owned state resets on entering the pool; only the Session stays.
    await vi.waitFor(() => { expect(scopeDisposed).toBe(true) })

    b.mock.stream(FOLLOW, followScript(history(TURN)))
    using revived = b.svc.retain(sid('warm2'), { source: 'controllerOperation' })
    // Revival returns the same Session and window without opening a second follow.
    expect(revived.binding).not.toBe(warmBinding)
    expect(revived.binding.ctx).not.toBe(warmBinding.ctx)
    expect(revived.binding.session).toBe(warmBinding.session)
    expect(b.svc.binding(sid('warm2'))).toBe(revived.binding)
    expect(b.svc.sessionOf(revived.binding.ctx)).toBe(warmBinding.session)
    expect(b.svc.sessionOf(warmBinding.ctx)).toBeUndefined()
    await revived.ready
    expect(revived.binding.eventSource.getSnapshot()).toBe(held)
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('suspends a warm follow after the grace and revives it as one resumed opening', async ({ bench }) => {
    const b = bench()
    b.svc.registerHistorySource(fakeCopy(), { ...COPY_OPTIONS, warmFollowGraceMs: 20 })
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'warm3' }])
    const reference = b.svc.retain(sid('warm3'), { source: 'controllerOperation' })
    await reference.ready
    const binding = reference.binding
    const held = binding.eventSource.getSnapshot().entries
    const revision = binding.eventSource.getSnapshot().revision
    reference.release()

    // The grace releases the remote stream; the held window survives it.
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(binding.eventSource.getSnapshot().entries).toEqual(held)

    // Revival after the grace resumes after the newest held record: the
    // window never republished, and the held entries stay exactly as they were.
    let resumedAfter: number | undefined
    b.mock.stream(FOLLOW, async ([request], stream) => {
      const follow = request as SessionFollowRequest
      resumedAfter = follow.resume?.afterSeq
      stream.push(followResumed(follow, []))
    })
    using revived = b.svc.retain(sid('warm3'), { source: 'controllerOperation' })
    await revived.ready
    await vi.waitFor(() => { expect(b.mock.log.requests(FOLLOW)).toHaveLength(2) })
    expect(resumedAfter).toBe(TURN.at(-1)?.seq)
    expect(revived.binding.session).toBe(binding.session)
    expect(binding.eventSource.getSnapshot().revision).toBe(revision)
    expect(binding.eventSource.getSnapshot().entries).toEqual(held)
    reference.release()
  })

  it('disposes a warm Session once the budget evicts its last page', async ({ bench }) => {
    const b = bench()
    b.svc.registerHistorySource(fakeCopy(), { ...COPY_OPTIONS, memoryBudgetBytes: 1 })
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'warm5' }, { id: 'kept5' }])
    using kept = b.svc.retain(sid('kept5'), { source: 'controllerOperation' })
    await kept.ready
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    using reference = b.svc.retain(sid('warm5'), { source: 'controllerOperation' })
    await reference.ready
    const held = clientSession(reference)
    await vi.waitFor(() => { expect(held.bytes()).toBeGreaterThan(0) })
    expect(held.pages()).toHaveLength(1)
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    reference.release()

    await vi.waitFor(() => { expect(held.pages()).toHaveLength(0) }, { timeout: 3_000 })
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('after evicting 1 pages'))
    // A referenced Session that reported no viewport keeps every page.
    expect(clientSession(kept).pages()).toHaveLength(1)
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    using again = b.svc.retain(sid('warm5'), { source: 'controllerOperation' })
    await again.ready
    expect(again.binding.session).not.toBe(held)
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(3)
  })

  it('keeps a warm Session that a retain takes back while the budget trims it', async ({ bench }) => {
    const b = bench()
    b.svc.registerHistorySource(fakeCopy(), { ...COPY_OPTIONS, memoryBudgetBytes: 1 })
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'warm6' }])
    const reference = b.svc.retain(sid('warm6'), { source: 'controllerOperation' })
    await reference.ready
    const held = clientSession(reference)
    await vi.waitFor(() => { expect(held.bytes()).toBeGreaterThan(0) })
    vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    let revived: SessionReference | undefined
    const stop = held.eventSource.subscribe(() => {
      if (revived === undefined && held.pages().length === 0) {
        revived = b.svc.retain(sid('warm6'), { source: 'controllerOperation' })
      }
    })
    reference.release()

    await vi.waitFor(() => { expect(revived).toBeDefined() }, { timeout: 3_000 })
    stop()
    expect(revived?.binding.session).toBe(held)
    expect(b.svc.binding(sid('warm6'))?.session).toBe(held)
    revived?.release()
  })

  it('disposes a Session whose scope ends from outside instead of keeping it warm', async ({ bench }) => {
    const b = bench()
    b.svc.registerHistorySource(fakeCopy(), COPY_OPTIONS)
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'warm7' }])
    using reference = b.svc.retain(sid('warm7'), { source: 'controllerOperation' })
    await reference.ready
    const held = reference.binding.session
    await reference.binding.ctx.fiber.dispose()
    expect(b.svc.binding(sid('warm7'))).toBeUndefined()

    b.mock.stream(FOLLOW, followScript(history(TURN)))
    using again = b.svc.retain(sid('warm7'), { source: 'controllerOperation' })
    await again.ready
    expect(again.binding.session).not.toBe(held)
  })

  it('retires warm generations when the copy unregisters instead of keeping them', async ({ bench }) => {
    const b = bench()
    const dispose = b.svc.registerHistorySource(fakeCopy(), COPY_OPTIONS)
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'warm4' }])
    using reference = b.svc.retain(sid('warm4'), { source: 'controllerOperation' })
    await reference.ready
    const first = reference.binding
    reference.release()
    dispose()

    b.mock.stream(FOLLOW, followScript(history(TURN)))
    using again = b.svc.retain(sid('warm4'), { source: 'controllerOperation' })
    await again.ready
    expect(again.binding).not.toBe(first)
  })
})

describe('a suspended warm window and the local copy', () => {
  const TURN = plainTurn(SessionSeq(10), 3, '问', '答')
  const MISSED = plainTurn(SessionSeq(16), 4, '新问', '新答')
  /** A grace of one millisecond suspends a released follow at once. */
  const SUSPENDING = { ...COPY_OPTIONS, warmFollowGraceMs: 1 }

  /** Records as the copy serves them: each event with its Host chain link and its stored size. */
  function copied(events: readonly SessionEvent[]): LocalHistoryRecord[] {
    return linkRecords(entries(events)).map(record => ({ ...record, bytes: 20 }))
  }

  /** Release the last reference and wait until the warm pool has suspended the follow. */
  async function leave(session: Session, reference: SessionReference): Promise<void> {
    const suspended = vi.spyOn(session, 'suspendFollow')
    reference.release()
    await vi.waitFor(() => { expect(suspended).toHaveBeenCalledOnce() })
    await suspended.mock.results[0]?.value
    suspended.mockRestore()
  }

  /** Open one Session from the Host with `events`, then leave it. */
  async function opened(b: Bench, id: string, events: readonly SessionEvent[] = TURN): Promise<Session> {
    b.mock.stream(FOLLOW, followScript(history(events)))
    await feedList(b, [{ id }])
    const reference = b.svc.retain(sid(id), { source: 'controllerOperation' })
    await reference.ready
    const session = clientSession(reference)
    await leave(session, reference)
    return session
  }

  /** Script a follow whose Host answers nothing until the case pushes a frame. */
  function silentHost(b: Bench): void {
    b.mock.stream(FOLLOW, async () => { /* The opening stays pending. */ })
  }

  function seqs(session: Session): number[] {
    return session.eventSource.getSnapshot().entries.map(entry => entry.event.seq)
  }

  function resumeOf(b: Bench, index: number): SessionFollowRequest['resume'] {
    return (b.mock.log.requests(FOLLOW)[index] as SessionFollowRequest).resume
  }

  it('appends what the copy stores to a suspended Session, whose return then follows from the copy\'s head', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    const session = await opened(b, 'watch1')
    copy.tail.mockResolvedValueOnce({ records: copied(MISSED), cursor: 21 })

    copy.stored(sid('watch1'), 21)
    await vi.waitFor(() => { expect(seqs(session)).toEqual([...TURN, ...MISSED].map(event => event.seq)) })

    expect(copy.tail).toHaveBeenCalledExactlyOnceWith(sid('watch1'), {
      afterSeq: 15, afterLink: linkFor(15), full: false, maxEvents: 1_000,
    })
    expect(session.eventSource.getSnapshot().change).toMatchObject({ kind: 'append' })
    expect(session.pages()).toEqual([expect.objectContaining({ from: 10, to: 21 })])
    expect(session.bytes()).toBeGreaterThanOrEqual(20 * MISSED.length)
    expect(session.getSnapshot().unconfirmed).toBe(true)
    // The Session stays warm and suspended: no generation, no follow.
    expect(b.svc.binding(sid('watch1'))).toBeUndefined()
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(1)

    const level = session.eventSource.getSnapshot()
    silentHost(b)
    using returned = b.svc.retain(sid('watch1'), { source: 'controllerOperation' })

    // The return follows at once and reads nothing from the copy.
    expect(returned.binding.session).toBe(session)
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(2)
    expect(resumeOf(b, 1)).toEqual({ afterSeq: 21, link: linkFor(21) })
    expect(copy.tail).toHaveBeenCalledOnce()
    expect(session.eventSource.getSnapshot()).toBe(level)

    b.mock.streams.push(FOLLOW, followResumed(b.mock.log.requests(FOLLOW)[1] as SessionFollowRequest, []))
    await vi.waitFor(() => { expect(session.getSnapshot().unconfirmed).toBe(false) })
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(2)
    expect(copy.diverged).not.toHaveBeenCalled()
  })

  it('follows at once from the held window on a return the copy did not precede, without reading the copy', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    const session = await opened(b, 'watch2')
    const held = session.eventSource.getSnapshot()
    silentHost(b)

    using _returned = b.svc.retain(sid('watch2'), { source: 'controllerOperation' })

    expect(b.mock.log.requests(FOLLOW)).toHaveLength(2)
    expect(resumeOf(b, 1)).toEqual({ afterSeq: 15, link: linkFor(15) })
    expect(copy.tail).not.toHaveBeenCalled()
    expect(session.eventSource.getSnapshot()).toBe(held)
    expect(session.getSnapshot().unconfirmed).toBe(false)
  })

  it('follows at once from the held window on a return during a copy read, whose result is dropped', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    const session = await opened(b, 'watch3')
    const read = Promise.withResolvers<LocalHistoryTail | undefined>()
    copy.tail.mockReturnValueOnce(read.promise)
    copy.stored(sid('watch3'), 21)
    silentHost(b)

    using _returned = b.svc.retain(sid('watch3'), { source: 'controllerOperation' })
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(2)
    expect(resumeOf(b, 1)).toEqual({ afterSeq: 15, link: linkFor(15) })
    read.resolve({ records: copied(MISSED), cursor: 21 })
    await read.promise
    expect(seqs(session)).toEqual(TURN.map(event => event.seq))

    // The Host sends the same events; each one is in the window once.
    b.mock.streams.push(FOLLOW, followResumed(b.mock.log.requests(FOLLOW)[1] as SessionFollowRequest, entries(MISSED)))
    await vi.waitFor(() => { expect(seqs(session)).toEqual([...TURN, ...MISSED].map(event => event.seq)) })
    expect(session.getSnapshot().unconfirmed).toBe(false)
    expect(copy.tail).toHaveBeenCalledOnce()
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(2)
  })

  it('reads the copy again when it advanced past a read that was in flight', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    const session = await opened(b, 'watch4')
    const later = plainTurn(SessionSeq(22), 5, '再问', '再答')
    const first = Promise.withResolvers<LocalHistoryTail | undefined>()
    copy.tail.mockReturnValueOnce(first.promise)

    // A second report at the head the read returns starts nothing more.
    copy.stored(sid('watch4'), 21)
    copy.stored(sid('watch4'), 21)
    first.resolve({ records: copied(MISSED), cursor: 21 })
    await vi.waitFor(() => { expect(seqs(session)).toEqual([...TURN, ...MISSED].map(event => event.seq)) })
    expect(copy.tail).toHaveBeenCalledOnce()

    // A report past the head the read returns makes it read once more.
    const second = Promise.withResolvers<LocalHistoryTail | undefined>()
    copy.tail.mockReturnValueOnce(second.promise)
    copy.stored(sid('watch4'), 24)
    copy.stored(sid('watch4'), 27)
    expect(copy.tail).toHaveBeenCalledTimes(2)
    second.resolve({ records: copied(later.slice(0, 3)), cursor: 24 })
    await vi.waitFor(() => { expect(copy.tail).toHaveBeenCalledTimes(3) })

    expect(copy.tail).toHaveBeenLastCalledWith(sid('watch4'), {
      afterSeq: 24, afterLink: linkFor(24), full: false, maxEvents: 1_000,
    })
    expect(seqs(session)).toEqual([...TURN, ...MISSED, ...later.slice(0, 3)].map(event => event.seq))
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('leaves a retained Session, and a warm one that still follows, to the follow', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, COPY_OPTIONS)
    b.mock.stream(FOLLOW, followScript(history(TURN)))
    await feedList(b, [{ id: 'watch5' }])
    const reference = b.svc.retain(sid('watch5'), { source: 'controllerOperation' })
    await reference.ready
    const session = clientSession(reference)
    const held = session.eventSource.getSnapshot()

    copy.stored(sid('watch5'), 21)
    reference.release()
    copy.stored(sid('watch5'), 21)
    copy.stored(sid('unknown'), 21)
    await Promise.resolve()

    expect(copy.tail).not.toHaveBeenCalled()
    expect(session.eventSource.getSnapshot()).toBe(held)
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('reads nothing for a head the held window already reaches, or for a window that holds no event', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    await opened(b, 'watch6')
    await opened(b, 'watch7', [])

    copy.stored(sid('watch6'), 15)
    copy.stored(sid('watch6'), 9)
    copy.stored(sid('watch7'), 3)
    await Promise.resolve()

    expect(copy.tail).not.toHaveBeenCalled()
  })

  it('logs a rejected copy read and keeps the suspended window and its resume point', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    const session = await opened(b, 'watch8')
    const held = session.eventSource.getSnapshot()
    const failure = new Error('copy unavailable')
    copy.tail.mockRejectedValueOnce(failure)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    onTestFinished(() => { logged.mockRestore() })

    copy.stored(sid('watch8'), 21)
    await vi.waitFor(() => {
      expect(logged).toHaveBeenCalledExactlyOnceWith('[session-controller] local tail failed:', failure)
    })
    silentHost(b)
    using _returned = b.svc.retain(sid('watch8'), { source: 'controllerOperation' })

    expect(resumeOf(b, 1)).toEqual({ afterSeq: 15, link: linkFor(15) })
    expect(session.eventSource.getSnapshot()).toBe(held)
    expect(session.getSnapshot().unconfirmed).toBe(false)
  })

  it('drops a copy read that settles after its warm Session was disposed', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    const unregister = b.svc.registerHistorySource(copy, SUSPENDING)
    const session = await opened(b, 'watch9')
    const held = session.eventSource.getSnapshot()
    const read = Promise.withResolvers<LocalHistoryTail | undefined>()
    copy.tail.mockReturnValueOnce(read.promise)
    copy.stored(sid('watch9'), 21)
    expect(copy.tail).toHaveBeenCalledOnce()

    // Unregistering stops the watch and disposes every warm Session.
    unregister()
    expect(copy.watchers.size).toBe(0)
    read.resolve({ records: copied(MISSED), cursor: 21 })
    await read.promise
    copy.stored(sid('watch9'), 27)

    expect(session.eventSource.getSnapshot()).toBe(held)
    expect(copy.tail).toHaveBeenCalledOnce()
    expect(b.mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('rebuilds a suspended window that holds a transient Assistant row from what the copy stores', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    b.mock.stream(FOLLOW, followScript(history(TURN.slice(0, 3))))
    await feedList(b, [{ id: 'watch10' }])
    const reference = b.svc.retain(sid('watch10'), { source: 'controllerOperation' })
    await reference.ready
    const session = clientSession(reference)
    const attemptId = brandString<LlmAttemptId>('left-mid-reply')
    await pushAssistantStream(b.mock, {
      type: 'start', attemptId, revision: 1, startedAfterSeq: SessionSeq(12), turn: 3, step: 0,
    })
    await pushAssistantStream(b.mock, {
      type: 'chunk', attemptId, revision: 2, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '答' },
    })
    await vi.waitFor(() => {
      expect(session.eventSource.getSnapshot().entries.at(-1)?.type).toBe('transient')
    })
    await leave(session, reference)
    copy.tail.mockResolvedValueOnce({ records: copied(TURN.slice(3)), cursor: 15 })

    copy.stored(sid('watch10'), 15)
    await vi.waitFor(() => { expect(seqs(session)).toEqual(TURN.map(event => event.seq)) })

    expect(copy.tail).toHaveBeenCalledExactlyOnceWith(sid('watch10'), expect.objectContaining({
      afterSeq: 12, afterLink: linkFor(12),
    }))
    // The settled reply replaces its live row; every held and copied event is there once.
    expect(session.eventSource.getSnapshot().entries.map(entry => entry.type)).toEqual(TURN.map(() => 'event'))
    expect(session.eventSource.getSnapshot().change).toMatchObject({ kind: 'replace' })
    expect(session.pages()).toEqual([expect.objectContaining({ from: 10, to: 15 })])
    expect(session.getSnapshot().unconfirmed).toBe(true)
    silentHost(b)
    using _returned = b.svc.retain(sid('watch10'), { source: 'controllerOperation' })
    expect(resumeOf(b, 1)).toEqual({ afterSeq: 15, link: linkFor(15) })
  })

  it('reports the copy divergent when a Host snapshot replaces a window that took the copy\'s events', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    b.svc.registerHistorySource(copy, SUSPENDING)
    const session = await opened(b, 'watch11')
    copy.tail.mockResolvedValueOnce({ records: copied(MISSED), cursor: 21 })
    copy.stored(sid('watch11'), 21)
    await vi.waitFor(() => { expect(session.getSnapshot().unconfirmed).toBe(true) })
    const rewritten = plainTurn(SessionSeq(10), 3, '改问', '改答')
    b.mock.stream(FOLLOW, followScript(history(rewritten)))

    using _returned = b.svc.retain(sid('watch11'), { source: 'controllerOperation' })
    await vi.waitFor(() => { expect(copy.diverged).toHaveBeenCalledExactlyOnceWith(sid('watch11')) })

    expect(resumeOf(b, 1)).toEqual({ afterSeq: 21, link: linkFor(21) })
    expect(seqs(session)).toEqual(rewritten.map(event => event.seq))
    expect(session.eventSource.getSnapshot().change).toMatchObject({ kind: 'replace' })
    expect(session.getSnapshot().unconfirmed).toBe(false)
  })

  it('watches the copy only while its registration lasts', async ({ bench }) => {
    const b = bench()
    const copy = fakeCopy()
    const unregister = b.svc.registerHistorySource(copy, SUSPENDING)
    expect(copy.watchers.size).toBe(1)

    unregister()
    unregister()

    expect(copy.watchers.size).toBe(0)
  })
})
