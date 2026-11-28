import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeadAnnouncer } from '../src/head-announcer.ts'
import SessionController from '../src/index.ts'
import { createSessionTestController } from './test-remote.ts'

const roots: Context[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.useRealTimers()
})

/** Append one durable event and return its seq. */
function grow(session: Session): number {
  return session.append('step/start', { turn: 1, step: 1 }).seq
}

interface Harness {
  readonly ctx: Context
  /** The announcer's own fiber, so a case can dispose it while the Session store stays live. */
  readonly announcer: Fiber
  readonly heads: ReturnType<typeof vi.fn>
}

async function harness(announceMs: number): Promise<Harness> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  const heads = vi.fn()
  ctx.on('api-session/head', heads)
  const announcer = ctx.plugin({
    name: 'head-announcer-fixture',
    apply: (scoped: Context) => { new HeadAnnouncer(scoped, announceMs) },
  })
  await announcer
  vi.useFakeTimers()
  return { ctx, announcer, heads }
}

describe('HeadAnnouncer', () => {
  it('announces one burst once, carrying the newest seq', async () => {
    const { ctx, heads } = await harness(250)
    const session = ctx.sessions.create(SessionId('head-burst'))
    grow(session)
    vi.advanceTimersByTime(100)
    grow(session)
    const newest = grow(session)
    vi.advanceTimersByTime(149)
    expect(heads).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(heads.mock.calls).toEqual([[session.id, newest]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('announces again for a burst that follows an announcement', async () => {
    const { ctx, heads } = await harness(250)
    const session = ctx.sessions.create(SessionId('head-second-burst'))
    const first = grow(session)
    vi.advanceTimersByTime(250)
    const second = grow(session)
    vi.advanceTimersByTime(249)
    expect(heads.mock.calls).toEqual([[session.id, first]])

    vi.advanceTimersByTime(1)
    expect(heads.mock.calls).toEqual([[session.id, first], [session.id, second]])
  })

  it('times each Session from its own first unannounced event', async () => {
    const { ctx, heads } = await harness(250)
    const early = ctx.sessions.create(SessionId('head-early'))
    const late = ctx.sessions.create(SessionId('head-late'))
    const earlySeq = grow(early)
    vi.advanceTimersByTime(100)
    const lateSeq = grow(late)
    vi.advanceTimersByTime(150)
    expect(heads.mock.calls).toEqual([[early.id, earlySeq]])

    vi.advanceTimersByTime(100)
    expect(heads.mock.calls).toEqual([[early.id, earlySeq], [late.id, lateSeq]])
  })

  it('stays silent for a subagent Session', async () => {
    const { ctx, heads } = await harness(250)
    const parent = ctx.sessions.create(SessionId('head-parent'))
    const child = ctx.sessions.create(SessionId('head-child'), {
      meta: { parentSession: parent.id, origin: 'subagent' },
    })
    grow(child)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(250)
    expect(heads).not.toHaveBeenCalled()
  })

  it('honors the configured interval', async () => {
    const { ctx, heads } = await harness(40)
    const session = ctx.sessions.create(SessionId('head-interval'))
    const seq = grow(session)
    vi.advanceTimersByTime(39)
    expect(heads).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(heads.mock.calls).toEqual([[session.id, seq]])
  })

  it('cancels pending announcements and stops listening when its context is disposed', async () => {
    const { ctx, announcer, heads } = await harness(250)
    const session = ctx.sessions.create(SessionId('head-disposed'))
    const other = ctx.sessions.create(SessionId('head-disposed-other'))
    grow(session)
    grow(other)
    expect(vi.getTimerCount()).toBe(2)

    await announcer.dispose()
    expect(vi.getTimerCount()).toBe(0)
    grow(session)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(250)
    expect(heads).not.toHaveBeenCalled()
  })
})

describe('SessionController head announcements', () => {
  const defaults = {
    defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    cwd: '/tmp',
  }

  async function controllerHarness(headAnnounceMs?: number): Promise<Pick<Harness, 'ctx' | 'heads'>> {
    const ctx = new Context()
    roots.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)
    await createSessionTestController(ctx, { ...defaults, ...headAnnounceMs === undefined ? {} : { headAnnounceMs } })
    const heads = vi.fn()
    ctx.on('api-session/head', heads)
    vi.useFakeTimers()
    return { ctx, heads }
  }

  it('announces an ordinary Session after the default 250 ms', async () => {
    const { ctx, heads } = await controllerHarness()
    const session = ctx.sessions.create(SessionId('head-default'), { meta: { cwd: '/workspace' } })
    grow(session)
    const newest = grow(session)
    vi.advanceTimersByTime(249)
    expect(heads).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(heads.mock.calls).toEqual([[session.id, newest]])
  })

  it('announces after the configured headAnnounceMs', async () => {
    const { ctx, heads } = await controllerHarness(40)
    const session = ctx.sessions.create(SessionId('head-configured'), { meta: { cwd: '/workspace' } })
    const seq = grow(session)
    vi.advanceTimersByTime(39)
    expect(heads).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(heads.mock.calls).toEqual([[session.id, seq]])
  })

  it('rejects a headAnnounceMs that is not a positive integer', () => {
    expect(SessionController.Config({}).headAnnounceMs).toBe(250)
    expect(SessionController.Config({ headAnnounceMs: 1 }).headAnnounceMs).toBe(1)
    expect(() => SessionController.Config({ headAnnounceMs: 0 })).toThrow()
    expect(() => SessionController.Config({ headAnnounceMs: 1.5 })).toThrow()
  })
})
