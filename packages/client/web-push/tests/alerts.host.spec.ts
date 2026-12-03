/** Thread alert policy: which live thread events reach which devices, and answers that come back from notification buttons. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { JobView } from '@deepseek-ai/dsh-jobs'
import { createAssistantMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session, type TurnEndReason } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadAlerts, type AlertDelivery, type AlertDevice, type AlertPolicy } from '../src/alerts.ts'
import { copyFor } from '../src/copy.ts'
import type { WebPushDeviceId, WebPushEventPreferences, WebPushInteractionId, WebPushMessage, WebPushShowMessage } from '../src/types.ts'

const START = Date.parse('2026-12-01T20:00:00Z')

const policy: AlertPolicy = {
  quietMs: 60_000,
  interactionDelayMs: 3_000,
  progressDelayMs: 60_000,
  progressIntervalMs: 30_000,
  scope: 'waiting',
  alertTtlSeconds: 86_400,
}

const alertDelivery: AlertDelivery = { ttlSeconds: 86_400, urgency: 'high' }
const closeDelivery: AlertDelivery = { ttlSeconds: 86_400, urgency: 'normal' }
const allEvents: WebPushEventPreferences = {
  decision: true, answer: true, finished: true, failed: true, question: true, approval: true, progress: true,
}

interface Sent {
  readonly deviceId: WebPushDeviceId
  readonly message: WebPushMessage
  readonly delivery: AlertDelivery
}

interface DeviceOptions {
  readonly maxActions?: number
  readonly events?: Partial<WebPushEventPreferences>
  readonly locale?: string
}

function deviceId(name: string): WebPushDeviceId {
  return brandString<WebPushDeviceId>(name)
}

function device(name: string, options: DeviceOptions = {}): AlertDevice {
  return {
    deviceId: deviceId(name),
    maxActions: options.maxActions ?? 2,
    events: { ...allEvents, ...options.events },
    copy: copyFor(options.locale ?? 'en'),
  }
}

interface SetupOptions {
  readonly policy?: Partial<AlertPolicy>
  readonly devices?: readonly AlertDevice[]
  /** Runs before the alerts listen, so the Session events it appends are history to them. */
  readonly before?: (ctx: Context) => void
}

const roots: Context[] = []

beforeEach(() => {
  vi.useFakeTimers({ now: START })
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.useRealTimers()
})

async function setup(options: SetupOptions = {}) {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  options.before?.(ctx)
  const devices = options.devices ?? [device('phone')]
  const sent: Sent[] = []
  const alerts = new ThreadAlerts(ctx, { ...policy, ...options.policy }, {
    devices: () => devices,
    enqueue: (deviceId, message, delivery) => { sent.push({ deviceId, message, delivery }) },
  })
  alerts.install()
  return { ctx, alerts, sent }
}

function existing(ctx: Context, id: string): Session {
  const session = ctx.sessions.get(SessionId(id))
  if (session === undefined) throw new Error(`no Session ${id}`)
  return session
}

function agentOf(session: Session): Agent {
  return { id: session.id, session } as Agent
}

function reply(session: Session, turn: number, step: number, text: string): void {
  session.append('assistant/message', {
    turn, step, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'test', model: 'test' } }),
  }, { surfaceOp: 'append' })
}

function call(session: Session, turn: number, step: number, callId: string, name: string, args: object): void {
  session.append('tool/call', { turn, step, callId: ToolCallId(callId), name, arguments: JSON.stringify(args) })
}

function runTurn(session: Session, turn: number, reason: TurnEndReason = { kind: 'completed' }): void {
  session.append('turn/start', { turn })
  session.append('turn/end', { turn, reason })
}

function shown(sent: readonly Sent[]): WebPushShowMessage[] {
  return sent.flatMap(({ message }) => message.type === 'show' ? [message] : [])
}

function interactionOf(sent: Sent | undefined): WebPushInteractionId {
  if (sent?.message.type !== 'show' || sent.message.interaction === undefined) throw new Error('no notification with buttons was sent')
  return sent.message.interaction
}

function thrown(action: () => unknown): unknown {
  try {
    action()
  } catch (error: unknown) {
    return error
  }
  throw new Error('nothing was thrown')
}

/** A page answerer that never answers. */
function unanswered<T>(): Promise<T> {
  return new Promise<T>(() => undefined)
}

/** A page answerer that settles only when the test settles it. */
function pageAnswer<T>() {
  const answer = Promise.withResolvers<T>()
  return { ...answer, next: vi.fn(() => answer.promise) }
}

/** A page answerer that records the signal it was forwarded and fails once that signal aborts. */
function withdrawnPage<T>(request: { readonly signal?: AbortSignal }) {
  const forwarded: (AbortSignal | undefined)[] = []
  const next = () => {
    const signal = request.signal
    forwarded.push(signal)
    return new Promise<T>((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('the request was withdrawn', { cause: signal.reason })) }, { once: true })
    })
  }
  return { forwarded, next }
}

describe('turn alerts', () => {
  it('alerts a finished turn with its last reply once the thread stayed quiet', async () => {
    const { ctx, sent } = await setup()
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    reply(session, 1, 1, 'Looking.')
    session.append('step/end', { turn: 1, step: 1 })
    session.append('step/start', { turn: 1, step: 2 })
    reply(session, 1, 2, '## Summary\n\nAll **tests** pass.')
    session.append('assistant/message', {
      turn: 1, step: 2, stream: [],
      message: createAssistantMessage({ content: [{ type: 'reasoning', text: 'Done.' }], source: { provider: 'test', model: 'test' } }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toEqual([{
      deviceId: 'phone',
      message: {
        v: 1, type: 'show', tag: 'dsh:thread', sessionId: 'thread', title: 'Finished · Untitled thread',
        body: 'Summary\nAll tests pass.', timestamp: START + 60_000, silent: false, renotify: true,
      },
      delivery: alertDelivery,
    }])
  })

  it('reports failures with the error text, the generic text, or the output limit', async () => {
    const { ctx, sent } = await setup()
    runTurn(ctx.sessions.create(SessionId('error')), 1, { kind: 'error', error: { message: 'Rate limit\n   exceeded ', code: 'UNKNOWN' } })
    runTurn(ctx.sessions.create(SessionId('blank')), 1, { kind: 'error', error: { message: '  ', code: 'UNKNOWN' } })
    runTurn(ctx.sessions.create(SessionId('capped')), 1, { kind: 'max-tokens' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent)).toEqual([
      expect.objectContaining({ sessionId: 'error', title: 'Failed · Untitled thread', body: 'Rate limit exceeded' }),
      expect.objectContaining({ sessionId: 'blank', title: 'Failed · Untitled thread', body: 'The turn failed.' }),
      expect.objectContaining({ sessionId: 'capped', title: 'Failed · Untitled thread', body: 'Stopped at the output limit.' }),
    ])
  })

  it('reports a finished turn without visible reply text with the generic text', async () => {
    const { ctx, sent } = await setup()
    runTurn(ctx.sessions.create(SessionId('silent')), 1)
    const code = ctx.sessions.create(SessionId('code'))
    code.append('turn/start', { turn: 1 })
    code.append('step/start', { turn: 1, step: 1 })
    reply(code, 1, 1, '```\nnpm test\n```')
    code.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent)).toEqual([
      expect.objectContaining({ sessionId: 'silent', body: 'The turn ended.' }),
      expect.objectContaining({ sessionId: 'code', body: 'The turn ended.' }),
    ])
  })

  it.each<[string, TurnEndReason]>([
    ['the user stopped', { kind: 'aborted', reason: { kind: 'user' } }],
    ['a plugin blocked', { kind: 'blocked' }],
    ['crash repair closed', { kind: 'interrupted' }],
  ])('stays silent about a turn %s', async (_case, reason) => {
    const { ctx, sent } = await setup()
    runTurn(ctx.sessions.create(SessionId('thread')), 1, reason)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sent).toEqual([])
  })

  it('drops the alert of a turn that another turn followed within the quiet window', async () => {
    const { ctx, sent } = await setup()
    const session = ctx.sessions.create(SessionId('thread'))
    runTurn(session, 1)
    await vi.advanceTimersByTimeAsync(30_000)
    session.append('turn/start', { turn: 2 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent).toEqual([])
    session.append('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent)).toEqual([expect.objectContaining({ title: 'Failed · Untitled thread', body: 'boom' })])
  })

  it('drops the alert of a turn a page acknowledged reading', async () => {
    const { ctx, sent } = await setup()
    const reads = new Map([[SessionId('read'), { readTurn: 2 }], [SessionId('behind'), { readTurn: 1 }]])
    ctx.provide('sessionStatus', { readState: (id: SessionId) => reads.get(id) } as never)
    for (const id of ['read', 'behind', 'unknown']) {
      const session = ctx.sessions.create(SessionId(id))
      runTurn(session, 1)
      runTurn(session, 2)
    }
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent).map(message => message.sessionId)).toEqual(['behind', 'unknown'])
  })

  it('names the thread by its title in each device language', async () => {
    const { ctx, sent } = await setup({ devices: [device('phone'), device('tablet', { locale: 'zh-CN' })] })
    const titles = new Map([[SessionId('titled'), '  Fix the flaky test  '], [SessionId('blank'), '   '], [SessionId('long'), 'x'.repeat(130)]])
    ctx.provide('sessionTitle', { get: (session: Session) => titles.has(session.id) ? { title: titles.get(session.id) } : undefined } as never)
    for (const id of ['titled', 'blank', 'long', 'none']) runTurn(ctx.sessions.create(SessionId(id)), 1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent.map(({ deviceId, message }) => message.type === 'show' ? [deviceId, message.title, message.body] : [])).toEqual([
      ['phone', 'Finished · Fix the flaky test', 'The turn ended.'],
      ['tablet', '已完成 · Fix the flaky test', '本轮已结束。'],
      ['phone', 'Finished · Untitled thread', 'The turn ended.'],
      ['tablet', '已完成 · 未命名会话', '本轮已结束。'],
      ['phone', `Finished · ${'x'.repeat(119)}…`, 'The turn ended.'],
      ['tablet', `已完成 · ${'x'.repeat(119)}…`, '本轮已结束。'],
      ['phone', 'Finished · Untitled thread', 'The turn ended.'],
      ['tablet', '已完成 · 未命名会话', '本轮已结束。'],
    ])
  })

  it('sends each device only the alert kinds it selected', async () => {
    const { ctx, sent } = await setup({
      devices: [device('all'), device('failures', { events: { finished: false } }), device('none', { events: { finished: false, failed: false } })],
    })
    runTurn(ctx.sessions.create(SessionId('finished')), 1)
    runTurn(ctx.sessions.create(SessionId('failed')), 1, { kind: 'max-tokens' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent.map(({ deviceId, message }) => message.type === 'show' ? [deviceId, message.sessionId] : [])).toEqual([
      ['all', 'finished'],
      ['all', 'failed'],
      ['failures', 'failed'],
    ])
  })

  it('ignores subagent and side threads', async () => {
    const { ctx, sent } = await setup()
    const parent = ctx.sessions.create(SessionId('parent'))
    for (const origin of ['subagent', 'side'] as const) {
      const child = ctx.sessions.create(SessionId(origin), { meta: { origin, parentSession: parent.id } })
      child.append('turn/start', { turn: 1 })
      child.append('step/start', { turn: 1, step: 1 })
      await vi.advanceTimersByTimeAsync(120_000)
      child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sent).toEqual([])
  })

  it('alerts the generic end of a turn that started before the alerts listened', async () => {
    const { ctx, sent } = await setup({
      before: (context) => { context.sessions.create(SessionId('history')).append('turn/start', { turn: 4 }) },
    })
    const session = existing(ctx, 'history')
    session.append('step/start', { turn: 4, step: 1 })
    reply(session, 4, 1, 'Written before the alerts tracked the turn.')
    call(session, 4, 1, 'call-1', 'bash', { command: 'ls' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sent).toEqual([])
    session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent)).toEqual([expect.objectContaining({ sessionId: 'history', body: 'The turn ended.' })])
  })
})

interface World {
  readonly parents: Record<SessionId, SessionId>
  readonly detached: SessionId[]
  readonly archived: SessionId[]
  readonly agents: Pick<Agent, 'status' | 'session'>[]
  readonly jobs: Pick<JobView, 'owner' | 'status'>[]
}

function provideWorld(ctx: Context): World {
  const world: World = { parents: {}, detached: [], archived: [], agents: [], jobs: [] }
  ctx.provide('workspaceRegistry', {
    get sessionParents() { return world.parents },
    get detachedSessionIds() { return world.detached },
    get archivedSessionIds() { return world.archived },
  } as never)
  ctx.provide('agents', { list: () => world.agents } as never)
  ctx.provide('jobs', { list: () => world.jobs } as never)
  return world
}

async function delegation(options: SetupOptions = {}) {
  const harness = await setup(options)
  const { ctx } = harness
  const world = provideWorld(ctx)
  const thread = ctx.sessions.create(SessionId('thread'))
  const report = ctx.sessions.create(SessionId('report'))
  const nestedReport = ctx.sessions.create(SessionId('nested-report'))
  const subagent = ctx.sessions.create(SessionId('subagent'), { meta: { origin: 'subagent', parentSession: thread.id } })
  const nestedSubagent = ctx.sessions.create(SessionId('nested-subagent'), { meta: { origin: 'subagent', parentSession: subagent.id } })
  const reportSubagent = ctx.sessions.create(SessionId('report-subagent'), { meta: { origin: 'subagent', parentSession: report.id } })
  const side = ctx.sessions.create(SessionId('side'), { meta: { origin: 'side', parentSession: thread.id } })
  return { ...harness, world, threads: { thread, report, nestedReport, subagent, nestedSubagent, reportSubagent, side } }
}

type Threads = Awaited<ReturnType<typeof delegation>>['threads']

describe('alert scope', () => {
  it.each<[string, (world: World, threads: Threads) => void]>([
    ['an attached Report runs', (world, { thread, report }) => {
      world.parents[report.id] = thread.id
      world.agents.push({ status: 'running', session: report })
    }],
    ['a Report of an attached Report runs', (world, { thread, report, nestedReport }) => {
      world.parents[nestedReport.id] = report.id
      world.parents[report.id] = thread.id
      world.agents.push({ status: 'running', session: nestedReport })
    }],
    ['a subagent runs', (world, { subagent }) => {
      world.agents.push({ status: 'running', session: subagent })
    }],
    ['a subagent of a subagent runs', (world, { subagent, nestedSubagent }) => {
      world.agents.push({ status: 'running', session: nestedSubagent }, { status: 'idle', session: subagent })
    }],
    ['a subagent of an attached Report runs', (world, { thread, report, reportSubagent }) => {
      world.parents[report.id] = thread.id
      world.agents.push({ status: 'running', session: reportSubagent })
    }],
    ['a job of the thread runs', (world, { thread }) => {
      world.jobs.push({ owner: thread.id, status: 'running' })
    }],
    ['a job of the thread is stopping', (world, { thread }) => {
      world.jobs.push({ owner: thread.id, status: 'stopping' })
    }],
    ['a job of an attached Report runs', (world, { thread, report }) => {
      world.parents[report.id] = thread.id
      world.jobs.push({ owner: report.id, status: 'running' })
    }],
  ])('holds a waiting thread alert while %s', async (_case, arrange) => {
    const { sent, world, threads } = await delegation()
    arrange(world, threads)
    runTurn(threads.thread, 1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent).toEqual([])
  })

  it.each<[string, (world: World, threads: Threads) => void]>([
    ['its own agent still reports running', (world, { thread }) => {
      world.agents.push({ status: 'running', session: thread })
    }],
    ['a detached Report runs', (world, { thread, report }) => {
      world.parents[report.id] = thread.id
      world.detached.push(report.id)
      world.agents.push({ status: 'running', session: report })
    }],
    ['its Reports and subagents are idle', (world, { thread, report, subagent }) => {
      world.parents[report.id] = thread.id
      world.agents.push({ status: 'idle', session: report }, { status: 'idle', session: subagent })
    }],
    ['a side conversation from it runs', (world, { side }) => {
      world.agents.push({ status: 'running', session: side })
    }],
    ['only settled or unowned jobs remain', (world, { thread }) => {
      world.jobs.push({ owner: thread.id, status: 'completed' }, { status: 'running' })
    }],
  ])('alerts a waiting thread when %s', async (_case, arrange) => {
    const { sent, world, threads } = await delegation()
    arrange(world, threads)
    runTurn(threads.thread, 1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent).map(message => message.sessionId)).toEqual(['thread'])
  })

  it('alerts a top-level thread at every turn end while its Reports run', async () => {
    const { sent, world, threads: { thread, report } } = await delegation({ policy: { scope: 'top-level' } })
    world.parents[report.id] = thread.id
    world.agents.push({ status: 'running', session: report })
    world.jobs.push({ owner: thread.id, status: 'running' })
    runTurn(thread, 1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent).map(message => message.sessionId)).toEqual(['thread'])
  })

  it.each<['waiting' | 'top-level' | 'all', string[]]>([
    ['waiting', ['detached']],
    ['top-level', ['detached']],
    ['all', ['report', 'detached']],
  ])('alerts nested threads that report to the user directly, and every nested thread in the %s scope', async (scope, expected) => {
    const { ctx, sent, world, threads: { thread, report } } = await delegation({ policy: { scope } })
    const detached = ctx.sessions.create(SessionId('detached'))
    world.parents[report.id] = thread.id
    world.parents[detached.id] = thread.id
    world.detached.push(detached.id)
    runTurn(report, 1)
    runTurn(detached, 1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent).map(message => message.sessionId)).toEqual(expected)
  })

  it.each(['waiting', 'top-level', 'all'] as const)('never alerts turn ends of archived threads in the %s scope', async (scope) => {
    const { sent, world, threads: { thread } } = await delegation({ policy: { scope } })
    world.archived.push(thread.id)
    thread.append('turn/start', { turn: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    thread.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent).toEqual([])
  })

  it('treats every thread as top-level and idle while the workspace registry is loading', async () => {
    const { ctx, sent } = await setup()
    ctx.provide('workspaceRegistry', {
      get sessionParents(): never { throw new Error('the workspace registry has not loaded') },
      detachedSessionIds: [],
      archivedSessionIds: [],
    } as never)
    runTurn(ctx.sessions.create(SessionId('report')), 1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shown(sent).map(message => message.sessionId)).toEqual(['report'])
  })
})

describe('progress', () => {
  const devices = [device('phone'), device('watch', { maxActions: 0 }), device('muted', { events: { progress: false } })]

  it('shows a silent progress notification on devices with buttons once a turn ran for the progress delay', async () => {
    const { ctx, sent } = await setup({ devices })
    ctx.sessions.create(SessionId('thread')).append('turn/start', { turn: 1 })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toEqual([{
      deviceId: 'phone',
      message: {
        v: 1, type: 'show', tag: 'dsh:thread', sessionId: 'thread', title: 'Working · Untitled thread',
        body: 'Step 1', timestamp: START, silent: true, renotify: false,
      },
      delivery: { ttlSeconds: 60, urgency: 'normal' },
    }])
  })

  it('replaces the progress notification only when the step or the activity changed', async () => {
    const { ctx, sent } = await setup({ devices })
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    call(session, 1, 1, 'call-1', 'bash', { command: 'npm test' })
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    session.append('step/start', { turn: 1, step: 2 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(shown(sent).map(message => message.body)).toEqual(['Step 1', 'Step 1 · bash: npm test', 'Step 2 · bash: npm test'])
  })

  it('closes shown progress on devices that get no alert about the turn end', async () => {
    const { ctx, sent } = await setup({
      devices: [device('phone'), device('tablet', { events: { finished: false } }), device('watch', { maxActions: 0 })],
    })
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent.slice(2)).toMatchObject([
      { deviceId: 'phone', message: { type: 'show', title: 'Finished · Untitled thread', silent: false }, delivery: alertDelivery },
      { deviceId: 'tablet', message: { v: 1, type: 'close', tag: 'dsh:thread' }, delivery: closeDelivery },
      { deviceId: 'watch', message: { type: 'show', title: 'Finished · Untitled thread', silent: false }, delivery: alertDelivery },
    ])
    expect(sent[3]?.message).toStrictEqual({
      v: 1, type: 'close', tag: 'dsh:thread', sessionId: 'thread', fallback: { title: 'Untitled thread', body: 'The turn ended.' },
    })
  })

  it('closes shown progress when the turn ends without an alert, with a fallback in the device language', async () => {
    const { ctx, sent } = await setup({ devices: [device('phone', { locale: 'zh-CN' }), ...devices.slice(1)] })
    ctx.provide('sessionTitle', { get: () => ({ title: ' Fix CI ' }) } as never)
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent.slice(1)).toStrictEqual([{
      deviceId: 'phone',
      message: { v: 1, type: 'close', tag: 'dsh:thread', sessionId: 'thread', fallback: { title: 'Fix CI', body: '本轮已结束。' } },
      delivery: closeDelivery,
    }])
  })

  it('shows and closes no progress where no device shows buttons with progress on', async () => {
    const { ctx, sent } = await setup({ devices: [device('watch', { maxActions: 0 }), device('muted', { events: { progress: false } })] })
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    await vi.advanceTimersByTimeAsync(120_000)
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent).toEqual([])
  })

  it('shows no progress for threads outside the scope', async () => {
    const { sent, world, threads: { thread, report } } = await delegation({ devices })
    world.parents[report.id] = thread.id
    world.archived.push(thread.id)
    thread.append('turn/start', { turn: 1 })
    report.append('turn/start', { turn: 1 })
    await vi.advanceTimersByTimeAsync(120_000)
    thread.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    report.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent).toEqual([])
  })
})

describe('approvals', () => {
  const devices = [
    device('phone'),
    device('watch', { maxActions: 1 }),
    device('laptop', { maxActions: 0 }),
    device('muted', { events: { approval: false } }),
  ]

  it('notifies after the interaction delay with the Allow and Reject buttons each device shows', async () => {
    const { ctx, sent } = await setup({ devices })
    const session = ctx.sessions.create(SessionId('thread'))
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'bash', reason: `  ${'r'.repeat(170)}  ` }, page.next)
    expect(page.next).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2_999)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    const message = {
      v: 1, type: 'show', tag: 'dsh:thread', sessionId: 'thread', title: 'Approval needed · Untitled thread',
      body: `Allow bash?\n${'r'.repeat(159)}…`, timestamp: START + 3_000, silent: false, renotify: true,
    }
    const buttons = {
      interaction: interactionOf(sent[0]),
      answerFailure: { title: 'Your answer was not sent', body: 'Open the thread to answer.' },
    }
    expect(sent).toStrictEqual([
      { deviceId: 'phone', message: { ...message, ...buttons, actions: [{ action: 'allow', title: 'Allow' }, { action: 'reject', title: 'Reject' }] }, delivery: alertDelivery },
      { deviceId: 'watch', message: { ...message, ...buttons, actions: [{ action: 'allow', title: 'Allow' }] }, delivery: alertDelivery },
      { deviceId: 'laptop', message, delivery: alertDelivery },
    ])
    page.resolve('rejected')
    await expect(outcome).resolves.toBe('rejected')
  })

  it.each<[string, ApprovalOutcome]>([['allow', 'allowed-once'], ['reject', 'rejected']])(
    'answers %j from a notification button and withdraws the request from pages',
    async (action, expected) => {
      const { ctx, alerts, sent } = await setup({ devices })
      const session = ctx.sessions.create(SessionId('thread'))
      const request: ApprovalRequestEvent = { agent: agentOf(session), toolName: 'bash' }
      const page = withdrawnPage<ApprovalOutcome>(request)
      const outcome = ctx.waterfall('approval/request', request, page.next)
      await vi.advanceTimersByTimeAsync(3_000)
      const interaction = interactionOf(sent[0])
      expect(alerts.answer(interaction, action, deviceId('phone'))).toEqual({ outcome: 'answered' })
      await expect(outcome).resolves.toBe(expected)
      expect(page.forwarded[0]?.aborted).toBe(true)
      expect(page.forwarded[0]?.reason).toMatchObject({ name: 'AnsweredFromNotification', message: 'answered from a notification' })
      expect(sent.slice(3)).toEqual([{ deviceId: 'watch', message: { v: 1, type: 'close', tag: 'dsh:thread', interaction }, delivery: closeDelivery }])
      expect(alerts.answer(interaction, action, deviceId('watch'))).toEqual({ outcome: 'gone' })
    },
  )

  it('refuses an action the notification never offered and stays answerable', async () => {
    const { ctx, alerts, sent } = await setup({ devices })
    const session = ctx.sessions.create(SessionId('thread'))
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'bash' }, page.next)
    await vi.advanceTimersByTimeAsync(3_000)
    const interaction = interactionOf(sent[0])
    const refused = thrown(() => alerts.answer(interaction, 'always', deviceId('phone')))
    expect(refused).toBeInstanceOf(RemoteError)
    expect(refused).toMatchObject({
      code: 'web-push/invalid-request', message: `web-push: interaction ${interaction} offers no action "always"`, details: { field: 'action' },
    })
    expect(alerts.answer(interaction, 'reject', undefined)).toEqual({ outcome: 'answered' })
    await expect(outcome).resolves.toBe('rejected')
    expect(sent.slice(3).map(({ deviceId, message }) => [deviceId, message.type])).toEqual([['phone', 'close'], ['watch', 'close']])
  })

  it('takes the first of two answers pressed at once and reports the second as gone', async () => {
    const { ctx, alerts, sent } = await setup({ devices })
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }, page.next)
    await vi.advanceTimersByTimeAsync(3_000)
    const interaction = interactionOf(sent[0])
    expect(alerts.answer(interaction, 'allow', deviceId('phone'))).toEqual({ outcome: 'answered' })
    expect(alerts.answer(interaction, 'reject', deviceId('watch'))).toEqual({ outcome: 'gone' })
    await expect(outcome).resolves.toBe('allowed-once')
    expect(sent.slice(3).map(({ deviceId, message }) => [deviceId, message.type])).toEqual([['watch', 'close']])
  })

  it('sends nothing for a request whose page answerer fails at once', async () => {
    const { ctx, sent } = await setup({ devices })
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }, () => {
      throw new Error('no page answerer')
    })
    await expect(outcome).rejects.toThrow('no page answerer')
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sent).toEqual([])
  })

  it('reports an unknown interaction as gone', async () => {
    const { alerts } = await setup()
    expect(alerts.answer(brandString<WebPushInteractionId>('unknown'), 'allow', deviceId('phone'))).toEqual({ outcome: 'gone' })
  })

  it('sends nothing when a page answers within the interaction delay', async () => {
    const { ctx, sent } = await setup({ devices })
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }, page.next)
    await vi.advanceTimersByTimeAsync(2_000)
    page.resolve('allowed-once')
    await expect(outcome).resolves.toBe('allowed-once')
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sent).toEqual([])
  })

  it('closes the notifications with buttons when a page answers after they were sent', async () => {
    const { ctx, alerts, sent } = await setup({ devices })
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }, page.next)
    await vi.advanceTimersByTimeAsync(3_000)
    const interaction = interactionOf(sent[0])
    page.resolve('allowed-once')
    await expect(outcome).resolves.toBe('allowed-once')
    expect(sent.slice(3)).toEqual([
      { deviceId: 'phone', message: { v: 1, type: 'close', tag: 'dsh:thread', interaction }, delivery: closeDelivery },
      { deviceId: 'watch', message: { v: 1, type: 'close', tag: 'dsh:thread', interaction }, delivery: closeDelivery },
    ])
    expect(alerts.answer(interaction, 'allow', deviceId('phone'))).toEqual({ outcome: 'gone' })
  })

  it('closes the notifications and fails when the page answerer fails', async () => {
    const { ctx, sent } = await setup({ devices })
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }, page.next)
    await vi.advanceTimersByTimeAsync(3_000)
    page.reject(new Error('the page went away'))
    await expect(outcome).rejects.toThrow('the page went away')
    expect(sent.slice(3).map(({ deviceId, message }) => [deviceId, message.type])).toEqual([['phone', 'close'], ['watch', 'close']])
  })

  it('offers no buttons for a request that refuses the withdrawal signal', async () => {
    const { ctx, alerts, sent } = await setup({ devices })
    const request: ApprovalRequestEvent = Object.freeze({ agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' })
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', request, page.next)
    expect(request.signal).toBeUndefined()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shown(sent).map(message => message.actions)).toEqual([undefined, undefined, undefined])
    page.resolve('allowed-once')
    await expect(outcome).resolves.toBe('allowed-once')
    const closed = sent.slice(3).map(({ message }) => message)
    expect(closed).toEqual([expect.objectContaining({ type: 'close' }), expect.objectContaining({ type: 'close' })])
    const interaction = closed[0]?.interaction ?? brandString<WebPushInteractionId>('missing')
    expect(alerts.answer(interaction, 'allow', deviceId('phone'))).toEqual({ outcome: 'gone' })
  })

  it('forwards a signal that also follows the cancellation of the original request', async () => {
    const { ctx, alerts, sent } = await setup({ devices })
    const original = new AbortController()
    const request: ApprovalRequestEvent = { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash', signal: original.signal }
    const page = withdrawnPage<ApprovalOutcome>(request)
    const first = ctx.waterfall('approval/request', request, page.next)
    expect(page.forwarded[0]).not.toBe(original.signal)
    original.abort(new Error('the turn was cancelled'))
    await expect(first).rejects.toThrow('the request was withdrawn')
    expect(page.forwarded[0]?.reason).toEqual(new Error('the turn was cancelled'))
    expect(sent).toEqual([])

    const next: ApprovalRequestEvent = { agent: request.agent, toolName: 'bash', signal: new AbortController().signal }
    const nextPage = withdrawnPage<ApprovalOutcome>(next)
    const second = ctx.waterfall('approval/request', next, nextPage.next)
    await vi.advanceTimersByTimeAsync(3_000)
    alerts.answer(interactionOf(sent[0]), 'allow', deviceId('phone'))
    await expect(second).resolves.toBe('allowed-once')
    expect(nextPage.forwarded[0]?.aborted).toBe(true)
  })

  it.each<[string, (ctx: Context) => Session, readonly AlertDevice[]]>([
    ['no device wants approvals', ctx => ctx.sessions.create(SessionId('thread')), [device('phone', { events: { approval: false } })]],
    ['the asking thread is a subagent', ctx => ctx.sessions.create(SessionId('child'), { meta: { origin: 'subagent', parentSession: SessionId('thread') } }), [device('phone')]],
  ])('passes the request on untouched when %s', async (_case, sessionOf, devices) => {
    const { ctx, sent } = await setup({ devices })
    const request: ApprovalRequestEvent = { agent: agentOf(sessionOf(ctx)), toolName: 'bash' }
    const page = pageAnswer<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', request, page.next)
    expect(request.signal).toBeUndefined()
    page.resolve('unavailable')
    await expect(outcome).resolves.toBe('unavailable')
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sent).toEqual([])
  })

  it('describes a tool call made in the current turn', async () => {
    const { ctx, sent } = await setup()
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    call(session, 1, 1, 'earlier', 'bash', { command: 'git status' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
    call(session, 2, 1, 'call-1', 'bash', { command: 'rm -rf build', description: 'Clean' })
    call(session, 2, 1, 'call-2', 'bash', {})
    for (const callId of ['call-1', 'call-2', 'earlier', 'unknown']) {
      void ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'bash', callId: ToolCallId(callId) }, unanswered)
    }
    void ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'bash', reason: '   ' }, unanswered)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shown(sent).map(message => message.body)).toEqual(['Allow bash?\nrm -rf build', 'Allow bash?', 'Allow bash?', 'Allow bash?', 'Allow bash?'])
  })

  it('describes no call of a turn that started before the alerts listened', async () => {
    const { ctx, sent } = await setup({
      before: (context) => { context.sessions.create(SessionId('history')).append('turn/start', { turn: 1 }) },
    })
    const session = existing(ctx, 'history')
    session.append('step/start', { turn: 1, step: 1 })
    call(session, 1, 1, 'call-1', 'bash', { command: 'make deploy' })
    void ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'bash', callId: ToolCallId('call-1') }, unanswered)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shown(sent).map(message => message.body)).toEqual(['Allow bash?'])
  })
})

describe('questions', () => {
  const devices = [device('phone'), device('watch', { maxActions: 1 }), device('laptop', { maxActions: 0 })]
  const target: AskUserQuestionItem = {
    id: 'target', question: '  Deploy to which environment?  ', options: [{ label: 'staging' }, { label: 'production' }],
  }

  it('offers one button per option of a single-choice question and lists the options a device shows no button for', async () => {
    const { ctx, alerts, sent } = await setup({ devices })
    const page = pageAnswer<AskUserQuestionAnswer>()
    const request: AskUserQuestionRequestEvent = { questions: [target], agent: agentOf(ctx.sessions.create(SessionId('thread'))) }
    const outcome = ctx.waterfall('user-questions/request', request, page.next)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(sent[0]).toEqual({
      deviceId: 'phone',
      message: {
        v: 1, type: 'show', tag: 'dsh:thread', sessionId: 'thread', title: 'Question · Untitled thread',
        body: 'Deploy to which environment?', timestamp: START + 3_000, silent: false, renotify: true,
        interaction: interactionOf(sent[0]),
        actions: [{ action: 'o0', title: 'staging' }, { action: 'o1', title: 'production' }],
        answerFailure: { title: 'Your answer was not sent', body: 'Open the thread to answer.' },
      },
      delivery: alertDelivery,
    })
    expect(shown(sent).map(message => [message.body, message.actions])).toEqual([
      ['Deploy to which environment?', [{ action: 'o0', title: 'staging' }, { action: 'o1', title: 'production' }]],
      ['Deploy to which environment?\nOptions: staging · production', [{ action: 'o0', title: 'staging' }]],
      ['Deploy to which environment?\nOptions: staging · production', undefined],
    ])
    expect(alerts.answer(interactionOf(sent[0]), 'o1', deviceId('phone'))).toEqual({ outcome: 'answered' })
    await expect(outcome).resolves.toEqual({ answers: [{ id: 'target', selected: ['production'] }] })
    expect(sent.slice(3).map(({ deviceId, message }) => [deviceId, message.type])).toEqual([['watch', 'close']])
  })

  it.each(['o2', 'o-1', 'allow'])('refuses the action %j the question never offered', async (action) => {
    const { ctx, alerts, sent } = await setup({ devices })
    const page = pageAnswer<AskUserQuestionAnswer>()
    const outcome = ctx.waterfall('user-questions/request', { questions: [target], agent: agentOf(ctx.sessions.create(SessionId('thread'))) }, page.next)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(thrown(() => alerts.answer(interactionOf(sent[0]), action, deviceId('phone')))).toMatchObject({
      code: 'web-push/invalid-request', details: { field: 'action' },
    })
    page.resolve({ answers: [] })
    await expect(outcome).resolves.toEqual({ answers: [] })
  })

  it.each<[string, AskUserQuestionItem[], string]>([
    ['a multiple-choice question', [{
      id: 'labels', question: 'Which labels apply?', multiSelect: true, options: [{ label: 'bug' }, { label: 'docs' }, { label: 'ci' }],
    }], 'Which labels apply?\nOptions: bug · docs · ci'],
    ['several questions', [
      { id: 'first', question: 'Ship it?', options: [{ label: 'yes' }, { label: 'no' }] },
      { id: 'second', question: 'Who reviews?' },
    ], 'Ship it?\nOptions: yes · no'],
    ['a question without options', [{ id: 'name', question: 'What should the branch be called?' }], 'What should the branch be called?'],
    ['long text', [{
      id: 'long', question: 'q'.repeat(310), multiSelect: true, options: [{ label: 'o'.repeat(100) }, { label: 'p'.repeat(100) }],
    }], `${'q'.repeat(299)}…\nOptions: ${'o'.repeat(100)} · ${'p'.repeat(47)}…`],
  ])('lists the options without buttons for %s', async (_case, questions, body) => {
    const { ctx, sent } = await setup({ devices: [device('phone')] })
    void ctx.waterfall('user-questions/request', { questions, agent: agentOf(ctx.sessions.create(SessionId('thread'))) }, unanswered)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shown(sent)).toEqual([expect.objectContaining({ title: 'Question · Untitled thread', body })])
    expect(shown(sent)[0]).not.toHaveProperty('actions')
  })

  it('lists the options of a question whose request refuses the withdrawal signal', async () => {
    const { ctx, sent } = await setup({ devices: [device('phone')] })
    const request: AskUserQuestionRequestEvent = Object.freeze({ questions: [target], agent: agentOf(ctx.sessions.create(SessionId('thread'))) })
    void ctx.waterfall('user-questions/request', request, unanswered)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shown(sent)).toEqual([expect.objectContaining({ body: 'Deploy to which environment?\nOptions: staging · production' })])
    expect(shown(sent)[0]).not.toHaveProperty('actions')
  })

  const access: AskUserQuestionItem = {
    id: 'camera',
    question: 'Allow access to the camera?',
    detail: '  Zoom asks for the camera.  ',
    options: [{ label: 'Allow once' }, { label: 'Deny' }, { label: 'Always allow' }],
    intent: { kind: 'approval', approve: 'Allow once', reject: 'Deny', always: 'Always allow' },
  }

  it('presents an approval question with Allow and Reject buttons', async () => {
    const { ctx, alerts, sent } = await setup({ devices: [device('phone')] })
    const page = pageAnswer<AskUserQuestionAnswer>()
    const outcome = ctx.waterfall('user-questions/request', { questions: [access], agent: agentOf(ctx.sessions.create(SessionId('thread'))) }, page.next)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shown(sent)).toEqual([expect.objectContaining({
      title: 'Approval needed · Untitled thread',
      body: 'Allow access to the camera?\nZoom asks for the camera.',
      actions: [{ action: 'o0', title: 'Allow' }, { action: 'o1', title: 'Reject' }],
    })])
    alerts.answer(interactionOf(sent[0]), 'o1', deviceId('phone'))
    await expect(outcome).resolves.toEqual({ answers: [{ id: 'camera', selected: ['Deny'] }] })
  })

  it('offers only the approval buttons whose labels the question has', async () => {
    const { ctx, sent } = await setup({ devices: [device('phone')] })
    const question: AskUserQuestionItem = { ...access, detail: ' ', intent: { kind: 'approval', approve: 'Grant', reject: 'Deny' } }
    void ctx.waterfall('user-questions/request', { questions: [question], agent: agentOf(ctx.sessions.create(SessionId('thread'))) }, unanswered)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shown(sent)).toEqual([expect.objectContaining({ body: 'Allow access to the camera?', actions: [{ action: 'o1', title: 'Reject' }] })])
  })

  it.each<[string, (ctx: Context) => AskUserQuestionRequestEvent, readonly AlertDevice[]]>([
    ['carries no agent', () => ({ questions: [target] }), [device('phone')]],
    ['carries no question', ctx => ({ questions: [], agent: agentOf(ctx.sessions.create(SessionId('thread'))) }), [device('phone')]],
    ['comes from a subagent', ctx => ({
      questions: [target],
      agent: agentOf(ctx.sessions.create(SessionId('child'), { meta: { origin: 'subagent', parentSession: SessionId('thread') } })),
    }), [device('phone')]],
    ['finds no device that wants questions', ctx => ({
      questions: [target], agent: agentOf(ctx.sessions.create(SessionId('thread'))),
    }), [device('phone', { events: { question: false } })]],
    ['asks for an approval no device wants', ctx => ({
      questions: [access], agent: agentOf(ctx.sessions.create(SessionId('thread'))),
    }), [device('phone', { events: { approval: false } })]],
  ])('passes a request on untouched when it %s', async (_case, requestOf, devices) => {
    const { ctx, sent } = await setup({ devices })
    const request = requestOf(ctx)
    const page = pageAnswer<AskUserQuestionAnswer>()
    const outcome = ctx.waterfall('user-questions/request', request, page.next)
    expect(request.signal).toBeUndefined()
    page.resolve({ answers: [] })
    await expect(outcome).resolves.toEqual({ answers: [] })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sent).toEqual([])
  })
})

describe('disposal', () => {
  it('sends nothing pending once its context is disposed', async () => {
    const { ctx, sent } = await setup()
    runTurn(ctx.sessions.create(SessionId('ended')), 1)
    const running = ctx.sessions.create(SessionId('running'))
    running.append('turn/start', { turn: 1 })
    void ctx.waterfall('approval/request', { agent: agentOf(running), toolName: 'bash' }, unanswered)
    await ctx.fiber.dispose()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(sent).toEqual([])
  })
})
