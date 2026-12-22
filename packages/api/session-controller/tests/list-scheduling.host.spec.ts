/** Event-loop fairness and cancellation of synchronous Session-list summaries. */

import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { type SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionRecord } from '@deepseek-ai/dsh-session-query'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import SessionController from '../src/index.ts'
import { createSessionTestController, TEST_IMAGE_LIMITS } from './test-remote.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiSessionList } from '../src/list.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

type Phase = 'live' | 'cold'
interface Row {
  id: string
  phase: Phase
  cwd?: false
}

const contexts = new Set<Context>()
const immediates = new Set<ReturnType<typeof setImmediate>>()

afterEach(async () => {
  for (const handle of immediates) clearImmediate(handle)
  immediates.clear()
  vi.restoreAllMocks()
  try {
    await Promise.all([...contexts].map(ctx => ctx.fiber.dispose()))
  } finally {
    contexts.clear()
  }
})

function betweenRows(action: () => void): void {
  const handle = setImmediate(() => {
    immediates.delete(handle)
    action()
  })
  immediates.add(handle)
}

async function harness(rows: readonly Row[], summaryMs = 8, workSliceMs = 8) {
  const ctx = new Context()
  contexts.add(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  ctx.provide('attachments', { imageLimits: TEST_IMAGE_LIMITS } as never)
  const list = new ApiSessionList(ctx, workSliceMs)
  await list.initialize()
  const clock = { now: 0 }
  const prepared = new Map<string, Session>()
  const agents = new Map<string, { status: Agent['status'] }>()
  const detach = new Map<string, () => void>()
  const trace: string[] = []
  const observer: { summary: (phase: Phase, id: string) => void } = { summary: () => {} }
  const recordSummary = (phase: Phase, id: string): void => {
    clock.now += summaryMs
    trace.push(`${phase}:${id}`)
    observer.summary(phase, id)
  }
  const attach = (id: string): void => {
    const session = prepared.get(id)
    if (session === undefined) throw new Error(`missing prepared Session ${id}`)
    const detachSession = ctx.sessions.enter(session)
    ctx.effect(() => detachSession, 'list-scheduling.session')
    ctx.sessions.announce(session)
    const agent = { id: session.id, session, ctx, status: 'idle' as Agent['status'] }
    // Only registry lookup and status are consumed; no Agent execution occurs in this fixture.
    const detachAgent = ctx.agents.enter(agent as Agent)
    ctx.effect(() => detachAgent, 'list-scheduling.agent')
    agents.set(id, agent)
    detach.set(id, () => { detachAgent(); detachSession() })
  }
  const records: SessionRecord[] = rows.map((row) => {
    const session = ctx.sessions.prepare(brandString<SessionId>(row.id), {
      meta: { createdAt: 100, ...(row.cwd === false ? {} : { cwd: resolve('list-scheduling-fixture') }) },
    })
    prepared.set(row.id, session)
    if (row.phase === 'live') attach(row.id)
    return { header: session.header, live: row.phase === 'live', persisted: true }
  })
  const listSessions = vi.fn(async (_signal?: AbortSignal) => records)
  const getListMetadata = () => ({ blank: true, lastPromptAt: null })
  ctx.provide('sessionQuery', { listSessions, getListMetadata } as never)
  ctx.provide('sessionProjectionCache', {
    cachedSnapshot: (header: SessionRecord['header']) => {
      recordSummary('cold', header.id)
      return { asOfSeq: -1, values: { sessionListMetadata: { blank: false, lastPromptAt: null } } }
    },
    cachedPredecessorTitle: () => undefined,
  } as never)
  const summaryFor = list.summaryFor.bind(list)
  vi.spyOn(list, 'summaryFor').mockImplementation((session) => {
    const summary = summaryFor(session)
    recordSummary('live', session.id)
    return summary
  })
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now)
  return { ctx, list, listSessions, trace, observer, attach, agents, detach, clock }
}

describe('Session-list work slices', () => {
  it.each<Phase>(['live', 'cold'])('keeps cheap %s summaries in one synchronous slice', async (phase) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }], 2)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      queueMicrotask(() => { h.trace.push('microtask') })
      betweenRows(() => { h.trace.push('immediate') })
    }

    await h.list.list()
    expect(yieldWork).not.toHaveBeenCalled()
    expect(h.trace).toEqual([`${phase}:first`, `${phase}:middle`, `${phase}:last`, 'microtask'])
    await new Promise<void>((resolve) => { betweenRows(resolve) })
    expect(h.trace.at(-1)).toBe('immediate')
  })

  it('accumulates work across both phases and resets the deadline after waiting', async () => {
    const h = await harness([{ id: 'first', phase: 'live' }, { id: 'second', phase: 'cold' }, { id: 'last', phase: 'cold' }], 4)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      betweenRows(() => {
        h.clock.now += 1_000
        h.trace.push('other-work')
      })
    }

    await h.list.list()
    expect(h.trace).toEqual(['live:first', 'cold:second', 'other-work', 'cold:last'])
    expect(yieldWork).toHaveBeenCalledTimes(1)
  })

  it('honors an overridden budget without yielding early', async () => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'last', phase: 'cold' }], 10, 16)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id === 'first') betweenRows(() => { h.trace.push('other-work') })
    }
    await h.list.list()
    expect(h.trace).toEqual(['cold:first', 'cold:last', 'other-work'])
    expect(yieldWork).toHaveBeenCalledTimes(1)
  })

  it('includes skipped-record classification in the work budget', async () => {
    const h = await harness([
      { id: 'first', phase: 'cold', cwd: false },
      { id: 'second', phase: 'cold', cwd: false },
      { id: 'last', phase: 'cold', cwd: false },
    ], 0)
    const controller = new AbortController()
    const reason = new Error('stop classification')
    const get = h.ctx.sessions.get.bind(h.ctx.sessions)
    const lookup = vi.spyOn(h.ctx.sessions, 'get').mockImplementation((id) => {
      h.clock.now += 4
      if (id === brandString<SessionId>('first')) betweenRows(() => { controller.abort(reason) })
      return get(id)
    })
    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(h.trace).toEqual([])
  })

  it.each(['first', 'last'])('honors synchronous cancellation in the %s cheap row without yielding', async (abortAt) => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'last', phase: 'cold' }], 0)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    const controller = new AbortController()
    const reason = new Error('stop without waiting')
    h.observer.summary = (_phase, id) => { if (id === abortAt) controller.abort(reason) }
    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(yieldWork).not.toHaveBeenCalled()
    expect(h.trace).toEqual(abortAt === 'first' ? ['cold:first'] : ['cold:first', 'cold:last'])
  })

  it('resolves default and overridden budgets without changing native-opening input', () => {
    expect(SessionController.Config({}).listWorkSliceMs).toBe(16)
    expect(SessionController.Config({ nativeOpen: false, listWorkSliceMs: 32 })).toMatchObject({ nativeOpen: false, listWorkSliceMs: 32 })
  })

  it('routes an overridden budget through the public Session Controller', async () => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'middle', phase: 'cold' }, { id: 'last', phase: 'cold' }], 4)
    const dispose = (): void => {}
    h.ctx.provide('typert', {
      lookups: { configure: () => dispose },
      contexts: { configureHost: () => dispose },
      resources: { register: () => dispose },
    } as never)
    h.ctx.provide('fileUploads', { registerAgentResolver: () => dispose } as never)
    h.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
    h.ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
    const controller = await createSessionTestController(h.ctx, {
      nativeOpen: false, listWorkSliceMs: 4, canOpenPath: () => false,
      defaultModelSelection: () => ({ provider: 'test', model: 'test' }), cwd: '/tmp',
    })
    const yieldWork = vi.spyOn(scheduler, 'yield')
    const result = await controller.list({}, new AbortController().signal)
    expect(result.items).toHaveLength(3)
    expect(yieldWork).toHaveBeenCalledTimes(3)
  })

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid work-slice budget %s', (listWorkSliceMs) => {
    expect(() => SessionController.Config({ listWorkSliceMs })).toThrow()
  })

  it.each<Phase>(['live', 'cold'])('yields between %s summaries that each exhaust the work slice', async (phase) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }])
    h.observer.summary = (_phase, id) => { betweenRows(() => { h.trace.push(`immediate:${id}`) }) }

    const items = await h.list.list()
    h.trace.push('resolved')

    expect(h.trace).toEqual([
      `${phase}:first`, 'immediate:first', `${phase}:middle`, 'immediate:middle',
      `${phase}:last`, 'immediate:last', 'resolved',
    ])
    expect(items.map(item => item.sessionId)).toEqual(['first', 'middle', 'last'])
  })

  it.each([
    { phase: 'live', abortAt: 'first' },
    { phase: 'live', abortAt: 'last' },
    { phase: 'cold', abortAt: 'first' },
    { phase: 'cold', abortAt: 'last' },
  ] as const)('preserves cancellation after the $abortAt $phase row', async ({ phase, abortAt }) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }])
    const lookup = vi.spyOn(h.ctx.sessions, 'get')
    const controller = new AbortController()
    const reason = { cancellation: `${phase}-${abortAt}` }
    h.observer.summary = (_phase, id) => {
      if (id === abortAt) betweenRows(() => { controller.abort(reason) })
    }

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual(abortAt === 'first'
      ? [`${phase}:first`]
      : [`${phase}:first`, `${phase}:middle`, `${phase}:last`])
    expect(h.listSessions).toHaveBeenCalledOnce()
    const forwardedSignal = h.listSessions.mock.calls[0]?.[0]
    expect(forwardedSignal).toBeInstanceOf(AbortSignal)
    expect(forwardedSignal?.aborted).toBe(true)
    expect(forwardedSignal?.reason).toBe(reason)
    if (phase === 'live' && abortAt === 'first') {
      expect(lookup).toHaveBeenCalledExactlyOnceWith(brandString<SessionId>('first'))
    }
  })

  it('does not start cold summaries after cancellation during the last live row', async () => {
    const h = await harness([{ id: 'cold', phase: 'cold' }, { id: 'live', phase: 'live' }])
    const controller = new AbortController()
    const reason = new Error('cancel before cold phase')
    h.observer.summary = (phase) => {
      if (phase === 'live') betweenRows(() => { controller.abort(reason) })
    }

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual(['live:live'])
  })

  it('rejects a pre-aborted request before querying headers', async () => {
    const h = await harness([{ id: 'live', phase: 'live' }])
    const controller = new AbortController()
    const reason = new Error('already cancelled')
    controller.abort(reason)

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.listSessions).not.toHaveBeenCalled()
    expect(h.trace).toEqual([])
  })

  it('checks cancellation after the header query before summarizing any row', async () => {
    const h = await harness([{ id: 'cold', phase: 'cold' }])
    const controller = new AbortController()
    const reason = new Error('query cancelled')
    h.listSessions.mockImplementation(async () => {
      controller.abort(reason)
      return []
    })

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual([])
  })

  it('returns an empty list without invoking a summary', async () => {
    const h = await harness([])
    await expect(h.list.list()).resolves.toEqual([])
    expect(h.trace).toEqual([])
  })

  it('omits cwd-less cold rows but retains cwd-less attached Sessions', async () => {
    const h = await harness([
      { id: 'omitted-first', phase: 'cold', cwd: false },
      { id: 'visible-cold', phase: 'cold' },
      { id: 'visible-live', phase: 'live', cwd: false },
      { id: 'omitted-last', phase: 'cold', cwd: false },
    ])

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:visible-live', 'cold:visible-cold'])
    expect(items.map(item => item.sessionId)).toEqual(['visible-live', 'visible-cold'])
    expect(items[0]).not.toHaveProperty('cwd')
  })

  it('keeps live-before-cold stable ties despite interleaved query order', async () => {
    const h = await harness([
      { id: 'cold-a', phase: 'cold' }, { id: 'live-a', phase: 'live' },
      { id: 'cold-b', phase: 'cold' }, { id: 'live-b', phase: 'live' },
    ])

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:live-a', 'live:live-b', 'cold:cold-a', 'cold:cold-b'])
    expect(items.map(item => item.sessionId)).toEqual(['live-a', 'live-b', 'cold-a', 'cold-b'])
    expect(items.map(item => item.updatedAt)).toEqual([100, 100, 100, 100])
  })

  it('observes later attachment and status changes without reclassifying queued cold rows', async () => {
    const h = await harness([
      { id: 'queued', phase: 'cold' }, { id: 'first', phase: 'live' },
      { id: 'removed', phase: 'live' }, { id: 'promoted', phase: 'cold' },
      { id: 'status', phase: 'live' },
    ])
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      betweenRows(() => {
        h.detach.get('removed')!()
        h.attach('queued')
        h.attach('promoted')
        h.agents.get('first')!.status = 'running'
        h.agents.get('promoted')!.status = 'running'
        h.agents.get('status')!.status = 'running'
      })
    }

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:first', 'live:promoted', 'live:status', 'cold:queued', 'cold:removed'])
    expect(items.map(({ sessionId, agentAvailable, running }) => ({ sessionId, agentAvailable, running }))).toEqual([
      { sessionId: 'first', agentAvailable: true, running: false },
      { sessionId: 'promoted', agentAvailable: true, running: true },
      { sessionId: 'status', agentAvailable: true, running: true },
      { sessionId: 'queued', agentAvailable: false, running: false },
      { sessionId: 'removed', agentAvailable: false, running: false },
    ])
    expect(h.ctx.agents.get(brandString<SessionId>('queued'))).toBeDefined()
    expect(h.ctx.sessions.get(brandString<SessionId>('removed'))).toBeUndefined()
  })

  it('coalesces concurrent list calls into one query and summary pass with independent cancellation', async () => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'second', phase: 'cold' }])
    const gate = Promise.withResolvers<undefined>()
    const baseImpl = h.listSessions.getMockImplementation()!
    h.listSessions.mockImplementation(async (signal) => {
      await gate.promise
      return baseImpl(signal)
    })

    const firstAc = new AbortController()
    const secondAc = new AbortController()
    const firstReason = new Error('first caller cancelled')
    const first = h.list.list(firstAc.signal)
    const second = h.list.list(secondAc.signal)
    const third = h.list.list()

    firstAc.abort(firstReason)
    await expect(first).rejects.toBe(firstReason)
    expect(h.listSessions).toHaveBeenCalledOnce()
    expect(h.listSessions.mock.calls[0]?.[0]?.aborted).toBe(false)

    gate.resolve(undefined)
    const [secondItems, thirdItems] = await Promise.all([second, third])
    expect(h.listSessions).toHaveBeenCalledOnce()
    expect(h.trace).toEqual(['cold:first', 'cold:second'])
    expect(secondItems).toEqual(thirdItems)
    expect(secondItems).not.toBe(thirdItems)
  })

  it('invalidates an in-flight list on structural lifecycle events and propagates rejections to signalled waiters', async () => {
    const h = await harness([{ id: 'live', phase: 'live' }])
    const gate1 = Promise.withResolvers<undefined>()
    const baseImpl = h.listSessions.getMockImplementation()!
    let call = 0
    h.listSessions.mockImplementation(async (signal) => {
      call += 1
      if (call === 1) await gate1.promise
      if (call === 3) throw new Error('query failed')
      return baseImpl(signal)
    })

    const staleAc = new AbortController()
    const first = h.list.list(staleAc.signal)
    // A non-invalidating event does not mark the in-flight list stale.
    const liveSession = h.ctx.sessions.get(brandString<SessionId>('live'))!
    liveSession.append('permission/preset', { preset: 'default' } as never)
    const joined = h.list.list()
    expect(h.listSessions).toHaveBeenCalledTimes(1)

    // A structural event (turn/start) marks the in-flight list stale so a new caller starts fresh.
    liveSession.append('turn/start', { turn: 1 })
    const fresh = h.list.list()
    expect(h.listSessions).toHaveBeenCalledTimes(2)

    gate1.resolve(undefined)
    await Promise.all([first, joined, fresh])

    // Aborting the last waiter on a superseded stale build leaves the replacement build active.
    const gate2 = Promise.withResolvers<undefined>()
    const gate3 = Promise.withResolvers<undefined>()
    h.listSessions.mockImplementationOnce(async (signal) => {
      await gate2.promise
      return baseImpl(signal)
    }).mockImplementationOnce(async (signal) => {
      await gate3.promise
      return baseImpl(signal)
    })
    const supersededAc = new AbortController()
    const superseded = h.list.list(supersededAc.signal)
    liveSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } } as never)
    const replacement = h.list.list()
    const supersededReason = new Error('superseded waiter cancelled')
    supersededAc.abort(supersededReason)
    await expect(superseded).rejects.toBe(supersededReason)
    gate2.resolve(undefined)
    gate3.resolve(undefined)
    await expect(replacement).resolves.toHaveLength(1)

    const errAc = new AbortController()
    h.listSessions.mockRejectedValueOnce(new Error('query failed'))
    await expect(h.list.list(errAc.signal)).rejects.toThrow('query failed')
  })
})
