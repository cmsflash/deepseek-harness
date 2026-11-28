/**
 * Session object lifecycle, event-window transport, commands, and resync
 * behavior, driven through the assembled client: every Remote call a Session
 * makes crosses the roster's own Connection through the tier's `remote.<ns>`
 * proxies and is answered by endpoint name.
 */

import { describe, expect, onTestFinished, vi, type Mock } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { LlmAttemptId } from '@deepseek-ai/dsh-llm/types'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, type TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { Session } from '../src/client/sessions/session.ts'
import { historyRecordLastSeq } from '../src/client/sessions/history-records.ts'
import { SessionEventStream } from '../src/client/transport.ts'
import type {
  LocalHistoryPage, LocalHistoryRecord, LocalHistoryTail, SessionHistorySource,
} from '../src/client/contract/history-source.ts'
import type {
  SessionChainLink, SessionExpandStepsValue, SessionFollowRequest, SessionEventsPage, SessionHistoryRecord,
  SessionPageRequest, StepDigest,
} from '../src/types.ts'
import { collapsedRecords, entries, ev, historyValue, plainTurn } from './event-script.client.ts'
import { sessionBench } from './remote/bench.client.ts'
import {
  FOLLOW, PAGE, err, followResumed, followScript, followSnapshot, frame, history, linkFor, linkRecords, pageRule,
  pushAssistantStream, pushEvent,
} from './remote/session.client.ts'

/** A Session talks through the Gateway client; its dependency cone is the Typert registry and the Connection. */
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
const it = createClientTest({ roster: API_ROSTER })
const SID = 'fk-s1' as SessionId
const PARENT = 'fk-parent' as SessionId
const ADDRESS = { kind: 'session', sessionId: SID } as const
const TIME_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone
/** The first client boot pays the cold module transform of the api cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

function windowEntries(session: Session) {
  return session.eventSource.getSnapshot().entries
}

function eventSeqs(session: Session): number[] {
  return windowEntries(session).map(entry => entry.event.seq)
}

/**
 * A two-step turn at `startSeq`: step 1 is a tool round, step 2 carries the
 * closing text.
 */
function twoStepTurn(startSeq: number, turn: number): SessionEvent[] {
  const s = (offset: number) => SessionSeq(startSeq + offset)
  return [
    ev.turnStart(s(0), turn),
    ev.user(s(1), '问'),
    ev.stepStart(s(2), turn, 1),
    ev.toolCall(s(3), turn, `c${String(turn)}`, 'read', '{}', 1),
    ev.toolResult(s(4), turn, `c${String(turn)}`, 'ok', 1),
    ev.assistant(s(5), turn, '', 1),
    ev.stepEnd(s(6), turn, 1),
    ev.stepStart(s(7), turn, 2),
    ev.assistant(s(8), turn, '答', 2),
    ev.stepEnd(s(9), turn, 2),
    ev.turnEnd(s(10), turn),
  ]
}

describe('Session open', () => {
  it('rejects a second scope binding until the owned scope is unbound', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const client = await start()
    session.bindScope(client.ctx)
    expect(() => { session.bindScope(client.ctx.extend()) }).toThrow('already has a bound scope')
    session.unbindScope()
    expect(() => { session.bindScope(client.ctx.extend()) }).not.toThrow()
  })

  it('keeps a bare Session blank until an authoritative lifecycle signal arrives', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    expect(session.getSnapshot()).toMatchObject({ blank: true, promptAttempted: false, running: false })

    session.handleRunning(true)
    expect(session.getSnapshot()).toMatchObject({ blank: false, running: true })
  }, COLD_BOOT_TIMEOUT_MS)

  it('rejects a blank list hint when current metadata records a started conversation', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.projections.apply('sessionListMetadata', { blank: false, lastPromptAt: 1200 }, SessionSeq(8))

    session.handleBlank(true)

    expect(session.getSnapshot()).toMatchObject({ blank: false, promptAttempted: false, running: false })
  })

  it('installs the tail page: cold → loading → open with window and nodes in place', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const page = plainTurn(SessionSeq(10), 3, '问', '答')
    mock.stream(FOLLOW, followScript(history(page, true)))
    expect(session.getSnapshot().openState).toBe('cold')
    const opening = session.open()
    expect(session.getSnapshot().openState).toBe('loading')
    await opening
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('open')
    expect(snapshot.hasMore).toBe(true)
    expect(eventSeqs(session)).toEqual([10, 11, 12, 13, 14, 15])
    expect(session.eventSource.getSnapshot().change).toMatchObject({ kind: 'replace' })
  })

  it('is idempotent: concurrent opens share one follow, reopening when open is a no-op', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    await Promise.all([session.open(), session.open()])
    await session.open()
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
    expect(mock.log.requests(PAGE)).toEqual([])
  })

  it('lands an error result in openState=error with the Remote failure kept', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(err(new RemoteError('session/not-found', 'gone', { sessionId: SID }))))
    await session.open()
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('error')
    expect(snapshot.openError?.code).toBe('session/not-found')
  })

  it('lands exhausted carrier retries in openState=error as gateway/internal', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    // Two consecutive carrier losses before any opening is accepted exhaust the
    // Gateway's retry budget; the escaping failure crosses the stream boundary marked.
    mock.stream(FOLLOW, followScript(() => Promise.reject(new RemoteStreamCarrierError('history carrier down'))))
    await session.open()
    expect(session.getSnapshot().openState).toBe('error')
    expect(session.getSnapshot().openError).toMatchObject({
      code: 'gateway/internal', message: 'history carrier down',
    })
    expect(mock.log.requests(FOLLOW)).toHaveLength(2)
  })

  it('lands a Gateway-marked stream failure in openState=error', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(() => Promise.reject(new Error('socket died'))))
    await session.open()
    expect(session.getSnapshot().openState).toBe('error')
    expect(session.getSnapshot().openError).toMatchObject({ code: 'gateway/internal', message: 'socket died' })
  })

  it('stitches live frames landing right behind the opening snapshot, dropping the page overlap', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const gate = Promise.withResolvers<SessionEventsPage>()
    const page = plainTurn(SessionSeq(10), 0, '早', '安')
    mock.stream(FOLLOW, async ([request], stream) => {
      stream.push(followSnapshot(await gate.promise, request as SessionFollowRequest))
      // Two live frames follow the snapshot before the opening settles; seq 15 overlaps its tail.
      stream.push(frame(ev.turnStart(SessionSeq(15), 1)))
      stream.push(frame(ev.user(SessionSeq(16), '插进来的')))
    })
    const opening = session.open()
    gate.resolve(historyValue(page))
    await opening
    await mock.streams.drained(FOLLOW)
    // Overlapping seq-15 frame (== page tail turn/end) was dropped; 16 appended once.
    expect(eventSeqs(session)).toEqual([10, 11, 12, 13, 14, 15, 16])
  })
})

describe('live event path', () => {
  async function opened(mock: RemoteMock, start: () => Promise<TestClient>, events: SessionEvent[] = plainTurn(SessionSeq(0), 0, 'a', 'b')) {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(events)))
    await session.open()
    return session
  }

  it('drops replayed frames at or below the window tail', async ({ mock, start }) => {
    const session = await opened(mock, start)
    const before = session.eventSource.getSnapshot()
    await pushEvent(mock, ev.user(SessionSeq(3), '重放'))
    expect(session.eventSource.getSnapshot()).toBe(before)
  })

  it('keeps the authoritative host blank bit across unrelated log events', async ({ mock, start }) => {
    const session = await opened(mock, start, [])
    session.handleBlank(true)
    await pushEvent(mock, ev.commandRun(SessionSeq(0), 'cmd-perm', 'permission', ' danger-full-access'))
    await pushEvent(mock, ev.commandDone(SessionSeq(1), 'cmd-perm', 'success', 'preset danger-full-access'))
    const snapshot = session.getSnapshot()
    expect(eventSeqs(session)).toEqual([0, 1])
    expect(snapshot.blank).toBe(true)
  })

  it('repairs a seq gap by repulling the tail page instead of appending a hole', async ({ mock, start }) => {
    const session = await opened(mock, start, plainTurn(SessionSeq(0), 0, 'a', 'b')) // tail seq = 5
    const repaired = [...plainTurn(SessionSeq(0), 0, 'a', 'b'), ...plainTurn(SessionSeq(6), 1, 'c', 'd')]
    mock.remote.session.page.mockImplementation(pageRule(history(repaired)))
    // seq 9 with tail 5 → gap; the event detours to the buffer and one page refetch fires.
    await pushEvent(mock, ev.assistant(SessionSeq(9), 1, 'd'))
    await vi.waitFor(() => {
      expect(mock.log.requests(PAGE)).toHaveLength(1)
    })
    await vi.waitFor(() => {
      expect(eventSeqs(session)).toEqual(
        repaired.filter(event => event.seq <= 9).map(event => event.seq),
      )
    })
  })
})

/** `count` consecutive plain Turns of six events each, starting at seq 0. */
function turns(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, turn) => plainTurn(SessionSeq(turn * 6), turn, `ask ${turn}`, `answer ${turn}`)).flat()
}

describe('buffered older pages', () => {
  // 60 Turns hold 120 messages: the 50-message, two-Turn page rule cuts them into three pages.
  const all = turns(60)

  it('keeps only the last page visible and pages the buffered entries back without a request', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    await session.open()
    session.bufferOlder()
    const tail = eventSeqs(session)
    expect(tail.length).toBeLessThan(all.length)
    expect(tail.at(-1)).toBe(all.at(-1)!.seq)
    expect(session.getSnapshot().hasMore).toBe(true)
    while (session.getSnapshot().hasMore) {
      await session.loadOlder({ deferConsumption: true })
      expect(session.getSnapshot().historyLoadStatus).toBe('pendingConsumption')
      expect(session.consumeOlder()).toBe(true)
    }
    expect(eventSeqs(session)).toEqual(all.map(event => event.seq))
    expect(mock.log.requests(PAGE)).toHaveLength(0)
  })

  it('continues paging from the Host after the buffered entries run out', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'oldest', 'answer')
    const window = turns(61).slice(6)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(window, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    session.bufferOlder()
    await session.loadThrough(SessionSeq(6))
    expect(eventSeqs(session)[0]).toBe(6)
    expect(mock.log.requests(PAGE)).toHaveLength(0)
    await session.loadOlder()
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(eventSeqs(session)[0]).toBe(0)
    expect(session.getSnapshot().hasMore).toBe(false)
  })

  it('serves a turn jump from buffered entries in jump-sized pages without a request', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    await session.open()
    session.bufferOlder()
    const tailStart = eventSeqs(session)[0]!
    await session.loadThrough(SessionSeq(tailStart - 1))
    // A jump page asks for 200 messages, more than the buffered entries carry, so one page returns all of them.
    expect(eventSeqs(session)).toEqual(all.map(event => event.seq))
    expect(session.getSnapshot().hasMore).toBe(false)
    expect(mock.log.requests(PAGE)).toHaveLength(0)
  })

  it('drops buffered entries with the stream on resync', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'oldest', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    mock.remote.session.page.mockImplementation(pageRule(history(older, true)))
    await session.open()
    session.bufferOlder()
    await session.resync()
    await session.loadOlder()
    expect(mock.log.requests(PAGE)).toHaveLength(0)
    expect(eventSeqs(session)).toEqual(all.map(event => event.seq))
  })

  it('buffers again after live events grow the window and keeps the Host boundary of the first buffer', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'oldest', 'answer')
    const window = turns(61).slice(6)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(window, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    session.bufferOlder()
    const firstTail = eventSeqs(session)[0]!
    for (const event of plainTurn(SessionSeq(366), 61, 'more', 'answer')) await pushEvent(mock, event)
    for (const event of turns(80).slice(372)) await pushEvent(mock, event)
    session.bufferOlder()
    expect(eventSeqs(session)[0]).toBeGreaterThan(firstTail)
    while (session.getSnapshot().hasMore) await session.loadOlder()
    expect(eventSeqs(session)[0]).toBe(0)
    expect(mock.log.requests(PAGE)).toHaveLength(1)
  })

  it('repairs a live seq gap from the Host while older entries are buffered', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    mock.remote.session.page.mockImplementation(pageRule(history(turns(61))))
    await session.open()
    session.bufferOlder()
    await pushEvent(mock, ev.assistant(SessionSeq(363), 60, 'late'))
    await vi.waitFor(() => { expect(eventSeqs(session).at(-1)).toBe(363) })
    expect(session.getSnapshot().openError).toBeNull()
    expect(mock.log.requests(PAGE)).toHaveLength(1)
  })

  it('stays cold when a disconnect lands while a resync tears down its stream', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(turns(2))))
    await session.open()
    const resynced = session.resync()
    await session.disconnect()
    await resynced
    expect(session.getSnapshot().openState).toBe('cold')
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('keeps the start-of-history marker after a short window grows live and its buffer runs out', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(turns(2))))
    await session.open()
    // 30 Turns exceed one page by a few Turns, so the buffer holds a single page.
    for (const event of turns(30).slice(12)) await pushEvent(mock, event)
    session.bufferOlder()
    expect(session.getSnapshot().hasMore).toBe(true)
    await session.loadOlder()
    expect(session.getSnapshot()).toMatchObject({ hasMore: false, historyWasPartial: true })
    expect(mock.log.requests(PAGE)).toHaveLength(0)
  })

  it('consumes an arrived older page before buffering', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'oldest', 'answer')
    const window = turns(61).slice(6)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(window, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    expect(session.getSnapshot().historyLoadStatus).toBe('pendingConsumption')
    session.bufferOlder()
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', hasMore: true })
    while (session.getSnapshot().hasMore) await session.loadOlder()
    expect(eventSeqs(session)).toEqual(turns(61).map(event => event.seq))
    expect(mock.log.requests(PAGE)).toHaveLength(1)
  })

  it('buffers nothing for a short, closed, or paging window', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.bufferOlder()
    mock.stream(FOLLOW, followScript(history(turns(2))))
    await session.open()
    session.bufferOlder()
    expect(eventSeqs(session)).toEqual(turns(2).map(event => event.seq))
    expect(session.getSnapshot().hasMore).toBe(false)
  })

  it('disconnects to a cold Session that keeps nothing of its window and reconnects as a first open', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    await session.open()
    session.bufferOlder()
    await session.disconnect()
    expect(session.getSnapshot()).toMatchObject({ openState: 'cold', hasMore: false })
    expect(eventSeqs(session)).toEqual([])
    await session.disconnect()
    mock.stream(FOLLOW, followScript(history(all)))
    await session.open()
    expect(eventSeqs(session)).toEqual(all.map(event => event.seq))
    expect(mock.log.requests(FOLLOW)).toHaveLength(2)
  })
})

describe('paging', () => {
  it('prepends an older page and keeps seq continuity', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder()
    const snapshot = session.getSnapshot()
    expect(mock.log.requests(FOLLOW)).toMatchObject([{ maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }])
    expect(mock.log.requests(PAGE)).toEqual([
      {
        address: ADDRESS, throughSeq: 11, beforeSeq: 6,
        maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 }, stepDetail: 'full',
      },
    ])
    expect(snapshot.hasMore).toBe(false)
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
  })

  it('stages one page without hiding live events and consumes it once', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const newer = plainTurn(SessionSeq(6), 1, 'new', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'pendingConsumption', loadingOlder: false, hasMore: true })
    expect(eventSeqs(session)).toEqual(newer.map(event => event.seq))
    await session.loadOlder({ deferConsumption: true })
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    await pushEvent(mock, ev.turnStart(SessionSeq(12), 2))
    const consumeStates: { status: string; loading: boolean }[] = []
    const stop = session.eventSource.subscribe(() => {
      session.handleRunning(true)
      const snapshot = session.getSnapshot()
      consumeStates.push({ status: snapshot.historyLoadStatus, loading: snapshot.loadingOlder })
      expect(session.consumeOlder()).toBe(false)
      void session.loadOlder({ deferConsumption: true })
    })
    try {
      expect(session.consumeOlder()).toBe(true)
    } finally {
      stop()
    }
    expect(consumeStates).toEqual([{ status: 'pendingConsumption', loading: false }])
    expect(session.consumeOlder()).toBe(false)
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq).concat(SessionSeq(12)))
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', hasMore: false })
  })

  it('joins a deferred request for default consumption without requesting another page', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const newer = plainTurn(SessionSeq(6), 1, 'new', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    await session.open()
    const preparing = session.loadOlder({ deferConsumption: true })
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'loading', loadingOlder: true })
    const consuming = session.loadOlder()
    gate.resolve(history(older))
    await Promise.all([preparing, consuming])
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', loadingOlder: false })
  })

  it('default loading consumes an already prepared page without another request', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const newer = plainTurn(SessionSeq(6), 1, 'new', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    await session.loadOlder()
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', loadingOlder: false })
  })

  it('does not consume a newer prepared page when an obsolete default request completes', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const newer = plainTurn(SessionSeq(6), 1, 'new', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    const obsolete = Promise.withResolvers<undefined>()
    const prepend = vi.spyOn(SessionEventStream.prototype, 'prepend').mockImplementationOnce(() => obsolete.promise)
    const loading = session.loadOlder()
    try {
      await session.resync()
      await session.loadOlder({ deferConsumption: true })
      obsolete.resolve(undefined)
      await loading
      expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'pendingConsumption', loadingOlder: false })
      expect(eventSeqs(session)).toEqual(newer.map(event => event.seq))
      expect(session.consumeOlder()).toBe(true)
    } finally {
      obsolete.resolve(undefined)
      await loading
      prepend.mockRestore()
    }
  })

  it('retains partial-history knowledge across exhaustion and replacement only for the same Session instance', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const newer = plainTurn(SessionSeq(6), 1, 'new', 'answer')
    const complete = [...older, ...newer]
    const session = await sessionBench(mock, start, SID)
    expect(session.getSnapshot().historyWasPartial).toBe(false)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    expect(session.getSnapshot().historyWasPartial).toBe(true)
    await session.loadOlder()
    expect(session.getSnapshot()).toMatchObject({ hasMore: false, historyWasPartial: true })
    mock.stream(FOLLOW, followScript(history(complete, false)))
    await session.resync()
    expect(session.getSnapshot()).toMatchObject({ hasMore: false, historyWasPartial: true })
    mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('replace complete window'))
    await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(3) })
    await mock.streams.drained(FOLLOW)
    expect(session.getSnapshot()).toMatchObject({ hasMore: false, historyWasPartial: true })
    const client = await start()
    const fresh = new Session(SID, client.ctx.remote)
    onTestFinished(() => fresh.dispose())
    expect(fresh.getSnapshot().historyWasPartial).toBe(false)
    await fresh.open()
    expect(fresh.getSnapshot()).toMatchObject({ hasMore: false, historyWasPartial: false })
  })

  it('reports no progress and allows an explicit retry to confirm exhaustion', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(6), 1, 'new', 'answer'), true)))
    mock.remote.session.page.mockImplementation(pageRule(history([], true)))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'error', loadingOlder: false, hasMore: true })
    expect(session.consumeOlder()).toBe(false)
    mock.remote.session.page.mockImplementation(pageRule(history([], false)))
    await session.loadOlder({ deferConsumption: true })
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', loadingOlder: false, hasMore: false })
    expect(mock.log.requests(PAGE)).toHaveLength(2)
  })

  it('consumes a staged page before a turn jump fetches the remaining history', async ({ mock, start }) => {
    const oldest = plainTurn(SessionSeq(0), 0, 'oldest', 'answer')
    const middle = plainTurn(SessionSeq(6), 1, 'middle', 'answer')
    const newest = plainTurn(SessionSeq(12), 2, 'newest', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newest, true)))
    mock.remote.session.page.mockImplementation(pageRule(request => history(
      request.beforeSeq === 12 ? middle : oldest, request.beforeSeq === 12,
    )))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    await session.loadThrough(SessionSeq(0))
    expect(eventSeqs(session)).toEqual([...oldest, ...middle, ...newest].map(event => event.seq))
    expect((mock.log.requests(PAGE) as SessionPageRequest[]).map(request => request.beforeSeq)).toEqual([12, 6])
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', loadingOlder: false, hasMore: false })
  })

  it('invalidates a staged page when the event window is replaced', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const older = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const newer = plainTurn(SessionSeq(6), 1, 'new', 'answer')
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    await session.resync()
    expect(session.consumeOlder()).toBe(false)
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', loadingOlder: false, hasMore: true })
    expect(eventSeqs(session)).toEqual(newer.map(event => event.seq))
  })

  it('repairs the transport cursor when follow replaces a window during an older request', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const older = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const newer = plainTurn(SessionSeq(6), 1, 'new', 'answer')
    mock.stream(FOLLOW, followScript(history(newer, true)))
    const page = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockReturnValueOnce(page.promise)
    await session.open()
    const loading = session.loadOlder({ deferConsumption: true })
    await vi.waitFor(() => { expect(mock.log.requests(PAGE)).toHaveLength(1) })
    const replaced = [...newer, ...plainTurn(SessionSeq(6 + newer.length), 2, 'newest', 'answer')]
    mock.stream(FOLLOW, followScript(history(replaced, true)))
    mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('replace while paging'))
    await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(2) })
    await mock.streams.drained(FOLLOW)
    page.resolve(history(older))
    await loading
    await vi.waitFor(() => {
      expect(mock.log.requests(FOLLOW)).toHaveLength(3)
      expect(session.getSnapshot().historyLoadStatus).toBe('idle')
    })
    expect(session.consumeOlder()).toBe(false)
    expect(eventSeqs(session)).toEqual(replaced.map(event => event.seq))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.loadOlder()
    expect(eventSeqs(session)).toEqual([...older, ...replaced].map(event => event.seq))
  })

  it('installs a page without interpreting business replacement metadata', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history([
      ev.compactSummary(SessionSeq(80), '窗外范围的摘要', SessionSeq(3), SessionSeq(40)),
      ev.compactCheckpoint(SessionSeq(81), SessionSeq(80), SessionSeq(3), SessionSeq(40)),
      ev.user(SessionSeq(82), '压缩后的新问题'),
    ], true)))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await session.open()
      const snapshot = session.getSnapshot()
      expect(snapshot.openState).toBe('open')
      expect(eventSeqs(session)).toEqual([80, 81, 82])
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('reports a discontinuous older page without claiming history exhaustion', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(10), 1, '新', '页'), true)))
    mock.remote.session.page.mockImplementation(pageRule(history(plainTurn(SessionSeq(0), 0, '断', '层'), true))) // tail seq 5, but baseSeq is 10 → hole
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await session.open()
      const windowBefore = session.eventSource.getSnapshot()
      await session.loadOlder()
      const snapshot = session.getSnapshot()
      expect(session.eventSource.getSnapshot().entries).toEqual(windowBefore.entries)
      expect(snapshot).toMatchObject({ hasMore: true, historyLoadStatus: 'error' })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('loadThrough pages repeatedly until the window covers the target seq', async ({ mock, start }) => {
    const oldest = plainTurn(SessionSeq(0), 0, '最旧问', '最旧答')
    const middle = plainTurn(SessionSeq(6), 1, '中问', '中答')
    const newest = plainTurn(SessionSeq(12), 2, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newest, true)))
    await session.open()

    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule(request => (request.beforeSeq === 12 ? history(middle, true) : history(oldest))))
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    const jump = session.loadThrough(SessionSeq(0))
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'loading', loadingOlder: true })
    gate.resolve(history(middle, true))
    await jump
    const snapshot = session.getSnapshot()
    expect(snapshot).toMatchObject({ historyLoadStatus: 'idle', loadingOlder: false })
    expect(eventSeqs(session)).toEqual([...oldest, ...middle, ...newest].map(event => event.seq))
    expect(mock.log.requests(PAGE)).toMatchObject([
      { beforeSeq: 12, maxMessages: 500, turnWindow: { minMessages: 200, minTurns: 2 } },
      { beforeSeq: 6, maxMessages: 500, turnWindow: { minMessages: 200, minTurns: 2 } },
    ])
  })

  it('loadThrough is a no-op when the window already covers the target or the session is not open', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    await session.loadThrough(SessionSeq(0)) // cold: no-op
    expect(mock.log.requests()).toEqual([])
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(6), 1, 'x', 'y'), true)))
    await session.open()
    const sent = mock.log.requests().length
    await session.loadThrough(SessionSeq(6)) // baseSeq is already 6
    await session.loadThrough(SessionSeq(9)) // inside the window
    expect(mock.log.requests()).toHaveLength(sent)
  })

  it('publishes jump pages together while live events remain visible', async ({ mock, start }) => {
    const oldest = plainTurn(SessionSeq(0), 0, 'old', 'answer')
    const middle = plainTurn(SessionSeq(6), 1, 'middle', 'answer')
    const newest = plainTurn(SessionSeq(12), 2, 'new', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newest, true)))
    await session.open()
    const secondRequested = Promise.withResolvers<undefined>()
    const lastPage = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule((request) => {
      if (request.beforeSeq === 12) return history(middle, true)
      secondRequested.resolve(undefined)
      return lastPage.promise
    }))
    const changes: string[] = []
    onTestFinished(session.eventSource.subscribe(() => { changes.push(session.eventSource.getSnapshot().change.kind) }))
    const jump = session.loadThrough(SessionSeq(0))
    await secondRequested.promise
    expect(changes).toEqual([])
    expect(eventSeqs(session)).toEqual(newest.map(event => event.seq))
    expect(session.getSnapshot().loadingOlder).toBe(true)

    await pushEvent(mock, ev.turnStart(SessionSeq(18), 3))
    expect(changes).toEqual(['append'])
    expect(eventSeqs(session)).toEqual([...newest.map(event => event.seq), 18])
    const nearerJump = session.loadThrough(SessionSeq(6))
    expect(nearerJump).toBe(jump)

    lastPage.resolve(history(oldest))
    await jump
    expect(changes).toEqual(['append', 'prepend'])
    expect(eventSeqs(session)).toEqual(Array.from({ length: 19 }, (_, index) => index))
    expect(session.eventSource.getSnapshot().change).toMatchObject({
      kind: 'prepend', entries: entries([...oldest, ...middle]),
    })
    expect(session.getSnapshot()).toMatchObject({ loadingOlder: false, hasMore: false })
  })

  it('publishes the successful jump prefix once when a later page fails', async ({ mock, start }) => {
    const middle = plainTurn(SessionSeq(6), 1, 'middle', 'answer')
    const newest = plainTurn(SessionSeq(12), 2, 'new', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newest, true)))
    await session.open()
    const changed = vi.fn()
    onTestFinished(session.eventSource.subscribe(changed))
    mock.remote.session.page.mockImplementation(pageRule(request => request.beforeSeq === 12
      ? history(middle, true)
      : err(new RemoteError('gateway/internal', 'page unavailable', {}))))

    await session.loadThrough(SessionSeq(0))

    expect(changed).toHaveBeenCalledOnce()
    expect(eventSeqs(session)).toEqual([...middle, ...newest].map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'error', loadingOlder: false, hasMore: true })
  })

  it('discards buffered jump pages when the Session replaces its stream', async ({ mock, start }) => {
    const newest = plainTurn(SessionSeq(12), 2, 'new', 'answer')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newest, true)))
    await session.open()
    const secondRequested = Promise.withResolvers<undefined>()
    const lastPage = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule((request) => {
      if (request.beforeSeq === 12) return history(plainTurn(SessionSeq(6), 1, 'middle', 'answer'), true)
      secondRequested.resolve(undefined)
      return lastPage.promise
    }))
    const changes: string[] = []
    onTestFinished(session.eventSource.subscribe(() => { changes.push(session.eventSource.getSnapshot().change.kind) }))
    const jump = session.loadThrough(SessionSeq(0))
    await secondRequested.promise
    const replacement = session.resync()
    lastPage.resolve(history(plainTurn(SessionSeq(0), 0, 'old', 'answer')))
    await Promise.all([jump, replacement])

    expect(changes).toEqual(['replace'])
    expect(eventSeqs(session)).toEqual(newest.map(event => event.seq))
    expect(session.getSnapshot().loadingOlder).toBe(false)
  })

  it('loadThrough retargets a running jump to the lowest requested seq and shares its completion', async ({ mock, start }) => {
    const oldest = plainTurn(SessionSeq(0), 0, 'a', 'b')
    const middle = plainTurn(SessionSeq(6), 1, 'c', 'd')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(12), 2, 'e', 'f'), true)))
    await session.open()

    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule(history(oldest)))
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    const first = session.loadThrough(SessionSeq(6))
    const second = session.loadThrough(SessionSeq(0))
    gate.resolve(history(middle, true))
    await Promise.all([first, second])
    expect(eventSeqs(session)).toEqual([
      ...[...oldest, ...middle].map(event => event.seq),
      12, 13, 14, 15, 16, 17,
    ])
    expect(mock.log.requests(PAGE)).toHaveLength(2)
  })

  it('loadThrough refused by a busy pager leaves no target behind for later jumps', async ({ mock, start }) => {
    const middle = plainTurn(SessionSeq(6), 1, 'c', 'd')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(12), 2, 'e', 'f'), true)))
    await session.open()

    // A plain single-page pull holds the busy flag while the jump is refused.
    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    const older = session.loadOlder()
    await session.loadThrough(SessionSeq(0)) // refused: must not park seq 0 anywhere
    gate.resolve(history(middle, true))
    await older

    // A later jump to a nearer seq pages exactly to it — a leaked 0 target
    // would keep pulling three-event pages all the way to the head.
    mock.remote.session.page.mockImplementation(pageRule((request) => {
      const start = (request.beforeSeq ?? 0) - 3
      return history(
        [ev.user(SessionSeq(start), `u${String(start)}`), ev.user(SessionSeq(start + 1), `u${String(start + 1)}`), ev.user(SessionSeq(start + 2), `u${String(start + 2)}`)],
        start > 0,
      )
    }))
    await session.loadThrough(SessionSeq(4))
    // Covered at seq 3 (≤ 4) after one page; a leaked 0 target would add a
    // third call at beforeSeq 3 and pull the head to 0.
    expect((mock.log.requests(PAGE) as SessionPageRequest[]).map(request => request.beforeSeq)).toEqual([12, 6])
    expect(eventSeqs(session)[0]).toBe(3)
  })

  it('loadThrough stops paging when the event stream generation moves mid-loop', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(12), 2, 'x', 'y'), true)))
    await session.open()

    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    const jump = session.loadThrough(SessionSeq(0))
    // The address is rebuilt while the first page is in flight; the same follow script serves the new generation.
    const rebuilt = session.resync()
    gate.resolve(history(plainTurn(SessionSeq(6), 1, 'c', 'd'), true))
    await jump
    await rebuilt
    // The stale loop must not page the new generation toward its old target:
    // the gated page is the only page call, and the resync opened a second follow.
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(mock.log.requests(FOLLOW)).toHaveLength(2)
    expect(session.getSnapshot().loadingOlder).toBe(false)
  })

  it('loadThrough stops on a page that makes no progress instead of looping', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(12), 2, 'x', 'y'), true)))
    mock.remote.session.page.mockImplementation(pageRule(history([], true))) // empty page still claiming more history
    await session.open()
    await session.loadThrough(SessionSeq(0))
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'error', loadingOlder: false })
    expect(mock.log.requests(PAGE)).toHaveLength(1)
  })

  it('loadThrough treats a terminal empty page as exhaustion rather than an error', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const newest = plainTurn(SessionSeq(12), 2, 'x', 'y')
    mock.stream(FOLLOW, followScript(history(newest, true)))
    mock.remote.session.page.mockImplementation(pageRule(history([], false)))
    await session.open()
    await session.loadThrough(SessionSeq(0))
    expect(session.getSnapshot()).toMatchObject({ historyLoadStatus: 'idle', loadingOlder: false, hasMore: false })
    expect(eventSeqs(session)).toEqual(newest.map(event => event.seq))
    expect(mock.log.requests(PAGE)).toHaveLength(1)
  })

  it('loadThrough fails soft on a page failure and clears its busy state: a folded carrier throw quietly, a local throw with console.error', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(12), 2, 'x', 'y'), true)))
    await session.open()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const prepend = vi.spyOn(SessionEventStream.prototype, 'prepend')
    try {
      mock.remote.session.page.mockImplementation(() => Promise.reject(new Error('page wire down')))
      await session.loadThrough(SessionSeq(0))
      expect(errorSpy).not.toHaveBeenCalled() // the proxy folds the throw into a Remote failure, as the generated client would
      expect(session.getSnapshot().loadingOlder).toBe(false)
      prepend.mockRejectedValueOnce(new Error('local fault'))
      await session.loadThrough(SessionSeq(0))
      expect(errorSpy).toHaveBeenCalledWith('[session-controller] loadThrough failed:', expect.any(Error))
      expect(session.getSnapshot().loadingOlder).toBe(false)
    } finally {
      prepend.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('ignores loadOlder while one is in flight (single request)', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(6), 1, 'x', 'y'), true)))
    await session.open()
    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule(gate.promise))
    const first = session.loadOlder()
    const second = session.loadOlder()
    gate.resolve(history(plainTurn(SessionSeq(0), 0, 'a', 'b')))
    await Promise.all([first, second])
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
    expect(mock.log.requests(PAGE)).toHaveLength(1)
  })
})

describe('prompt and cancel errors', () => {
  const CHILD = { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' } as const

  it('routes an addressed child through non-activating history, continuation prompt, and interrupt only', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { address: CHILD })
    await session.open()
    const prompted = await session.prompt([{ type: 'text', text: '继续' }], 'queue')
    const steered = await session.prompt([{ type: 'text', text: '现在处理' }], 'steer')
    const cancelled = await session.cancel()

    expect(prompted).toEqual({ ok: true, value: { accepted: true } })
    expect(steered).toEqual({ ok: true, value: { accepted: true } })
    expect(cancelled).toEqual({ ok: true, value: { accepted: true } })
    expect(mock.log.requests(FOLLOW)).toEqual([
      {
        address: { kind: 'subagent', ...CHILD }, activate: true, assistantStream: true,
        maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 }, stepDetail: 'full',
      },
    ])
    expect(mock.log.requests(PAGE)).toEqual([])
    // The prompt mode crosses the wire as the request's delivery.
    expect(mock.log.requests('subagents/prompt')).toEqual([
      {
        requestId: expect.any(String) as unknown as string,
        childSessionId: SID,
        delivery: 'queue',
        content: [{ type: 'text', text: '继续' }],
        clientTimeZone: TIME_ZONE,
      },
      {
        requestId: expect.any(String) as unknown as string,
        childSessionId: SID,
        delivery: 'steer',
        content: [{ type: 'text', text: '现在处理' }],
        clientTimeZone: TIME_ZONE,
      },
    ])
    // Positional parameters cross the wire as positional args.
    expect(mock.log.calls('subagents/interruptByUser').map(call => call.args)).toEqual([[SID]])
    expect(mock.log.requests('session/prompt')).toEqual([])
    expect(mock.log.requests('session/cancel')).toEqual([])
    // A successful interrupt leaves no stop error behind.
    expect(session.getSnapshot().promptError).toBeNull()
    expect(session.getSnapshot().subagent).toEqual({ address: CHILD })
  })

  it('sends an addressed child continuation under its echo request id and retires a refused echo', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { address: CHILD })
    await session.open()
    const accepted = session.beginSubmission({ mode: 'queue', text: '继续', attachments: [] })
    await session.prompt([{ type: 'text', text: '继续' }], 'queue', undefined, accepted.requestId)
    expect(mock.log.requests('subagents/prompt')).toMatchObject([{ requestId: accepted.requestId, childSessionId: SID }])
    expect(session.getSnapshot().pendingSubmissions.map(echo => echo.requestId)).toEqual([accepted.requestId])

    const refused = session.beginSubmission({ mode: 'queue', text: '附件', attachments: [] })
    await session.prompt([{ type: 'file', receiptId: 'receipt' as never }], 'queue', undefined, refused.requestId)
    expect(session.getSnapshot().pendingSubmissions.map(echo => echo.requestId)).toEqual([accepted.requestId])
  })

  it('forwards continuation image parts to the subagent prompt Remote unstripped', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { address: CHILD })
    await session.open()
    const content = [
      { type: 'text' as const, text: '看这张图' },
      { type: 'image' as const, mediaType: 'image/png' as const, data: 'aGk=', name: 'shot.png' },
    ]
    const prompted = await session.prompt(content, 'queue')

    expect(prompted).toEqual({ ok: true, value: { accepted: true } })
    expect(mock.log.requests('subagents/prompt')).toEqual([
      {
        requestId: expect.any(String) as unknown as string,
        childSessionId: SID,
        delivery: 'queue',
        content,
        clientTimeZone: TIME_ZONE,
      },
    ])
    expect(session.getSnapshot().promptError).toBeNull()
  })

  it('lands an interrupt business failure in promptError with op=stop', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { address: CHILD })
    mock.remote.subagents.interruptByUser.mockResolvedValue(err(new RemoteError('remote-access/denied', 'nope', { action: 'subagents/interruptByUser', reason: 'no-allow' })))
    await session.open()
    const cancelled = await session.cancel()
    expect(cancelled).toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
    expect(session.getSnapshot().promptError).toMatchObject({
      op: 'stop', error: { code: 'remote-access/denied' },
    })
  })

  it('rejects staged files instead of dropping them from subagent continuations', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { address: CHILD })
    await session.open()

    const prompted = await session.prompt([
      { type: 'file', receiptId: 'receipt' as never },
      { type: 'text', text: '继续' },
    ], 'queue')

    expect(prompted).toMatchObject({
      ok: false,
      error: {
        code: 'subagent/attachment-invalid',
        details: { reason: 'SUBAGENT_FILE_UNSUPPORTED' },
      },
    })
    expect(mock.log.requests('subagents/prompt')).toEqual([])
  })

  it('lets the Host validate the target continuation state', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { address: { ...CHILD, mode: 'one-shot' } })
    mock.remote.subagents.prompt.mockResolvedValue(err(new RemoteError(
      'subagent/not-resumable', 'subagent cannot be resumed', { childSessionId: SID },
    )))
    await session.open()
    const prompted = await session.prompt([{ type: 'text', text: '继续' }], 'queue')
    const cancelled = await session.cancel()

    expect(prompted).toMatchObject({ ok: false, error: { code: 'subagent/not-resumable' } })
    expect(cancelled).toEqual({ ok: true, value: { accepted: true } })
    expect(mock.log.requests('subagents/prompt')).toMatchObject([{ childSessionId: SID }])
    expect(mock.log.calls('subagents/interruptByUser').map(call => call.args)).toEqual([[SID]])
    expect(mock.log.requests(FOLLOW)).toEqual([
      {
        address: { kind: 'subagent', ...CHILD, mode: 'one-shot' }, activate: true, assistantStream: true,
        maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 }, stepDetail: 'full',
      },
    ])
    expect(mock.log.requests(PAGE)).toEqual([])
    expect(mock.log.requests('session/cancel')).toEqual([])
  })

  it('delivers an image continuation to the Host without narrowing its upload parts', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { address: CHILD })
    await session.open()
    const prompted = await session.prompt(
      [{ type: 'text', text: '看图' }, { type: 'image', mediaType: 'image/png', data: 'AA==' }],
      'queue',
    )

    expect(prompted).toEqual({ ok: true, value: { accepted: true } })
    expect(mock.log.requests('subagents/prompt')).toMatchObject([
      { content: [{ type: 'text' }, { type: 'image', mediaType: 'image/png', data: 'AA==' }] },
    ])
  })

  it('publishes the first-prompt lifecycle once the Host accepts the prompt', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.handleBlank(true)
    expect(session.getSnapshot()).toMatchObject({
      blank: true, promptAttempted: false, awaitingFirstTurn: false,
    })
    const inFlight = session.prompt([{ type: 'text', text: '要发的' }], 'queue')
    // An unrelated update rebuilds the snapshot while the Host has not answered yet.
    session.handleAgentError('unrelated live failure')
    expect(session.getSnapshot()).toMatchObject({
      blank: true, promptAttempted: false, awaitingFirstTurn: false, lastAgentError: 'unrelated live failure',
    })
    const result = await inFlight
    expect(result.ok).toBe(true)
    expect(session.getSnapshot()).toMatchObject({
      blank: false, promptAttempted: true, awaitingFirstTurn: true,
    })
    expect(mock.log.requests('session/prompt')).toMatchObject([{
      sessionId: SID,
      mode: 'queue',
      content: [{ type: 'text', text: '要发的' }],
      clientTimeZone: TIME_ZONE,
    }])
    session.handleRunning(true)
    expect(session.getSnapshot()).toMatchObject({ running: true, awaitingFirstTurn: false })
  })

  it('does not await a first turn when the history already contains one', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.handleBlank(false)
    const inFlight = session.prompt([{ type: 'text', text: '继续' }], 'queue')
    expect(session.getSnapshot()).toMatchObject({ blank: false, promptAttempted: false, awaitingFirstTurn: false })
    expect((await inFlight).ok).toBe(true)
    expect(session.getSnapshot()).toMatchObject({ blank: false, promptAttempted: true, awaitingFirstTurn: false })
  })

  it('does not await a first turn that started before the Host receipt arrived', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.handleBlank(true)
    const receipt = Promise.withResolvers<{ ok: true; value: { accepted: true } }>()
    mock.remote.session.prompt.mockImplementationOnce(() => receipt.promise)
    const inFlight = session.prompt([{ type: 'text', text: '很快' }], 'queue')
    session.handleRunning(true)
    session.handleRunning(false)
    receipt.resolve({ ok: true, value: { accepted: true } })
    expect((await inFlight).ok).toBe(true)
    expect(session.getSnapshot()).toMatchObject({ blank: false, promptAttempted: true, awaitingFirstTurn: false })
  })

  it('keeps an accepted first prompt converted when a later prompt is rejected', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.handleBlank(true)
    expect((await session.prompt([{ type: 'text', text: '第一次' }], 'queue')).ok).toBe(true)
    session.handleRunning(true)
    session.handleRunning(false)
    mock.remote.session.prompt.mockResolvedValue(err(new RemoteError('session/agent-busy', 'busy', { reason: 'x' })))

    expect((await session.prompt([{ type: 'text', text: '第二次' }], 'queue')).ok).toBe(false)
    expect(session.getSnapshot()).toMatchObject({
      blank: false, running: false, awaitingFirstTurn: false,
      promptError: { op: 'send', error: { code: 'session/agent-busy' } },
    })
  })

  it('keeps a first prompt the Host rejects blank and unattempted', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.handleBlank(true)
    mock.remote.session.prompt.mockResolvedValue(err(new RemoteError('session/agent-busy', 'busy', { reason: 'x' })))
    const result = await session.prompt([{ type: 'text', text: '失败的' }], 'queue')
    expect(result.ok).toBe(false)
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'send', error: { code: 'session/agent-busy' } })
    expect(session.getSnapshot()).toMatchObject({
      blank: true, promptAttempted: false, awaitingFirstTurn: false,
    })
  })

  it('receives a carrier throw while cancelling as the client\'s gateway/internal fold, landing op=stop', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.remote.session.cancel.mockImplementation(() => Promise.reject(new Error('cancel transport down')))
    const cancelled = await session.cancel()
    expect(cancelled).toMatchObject({
      ok: false, error: { code: 'gateway/internal', message: 'client api: session/cancel failed: cancel transport down' },
    })
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'stop', error: { code: 'gateway/internal' } })
  })

  it('sends the complete image reference and decodes the gateway response', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const attachment = { attachmentId: brandString<AttachmentId>('attachment-1'), mediaType: 'image/png' as const,
      bytes: 1, width: 1, height: 1, name: 'picture.png', originalDimensions: { width: 2, height: 2 } }
    const result = await session.readAttachment(attachment)
    expect(result).toEqual({
      ok: true,
      value: {
        attachment: { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
        data: Uint8Array.of(0),
      },
    })
    expect(mock.log.requests('session/attachment')).toEqual([{
      sessionId: SID, attachment,
    }])
  })

  it('forwards attachment rejection without trying to decode absent bytes', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const failure = new RemoteError('gateway/internal', 'attachment unavailable', {})
    mock.remote.session.attachment.mockResolvedValueOnce(err(failure))
    await expect(session.readAttachment({
      attachmentId: brandString<AttachmentId>('missing'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    })).resolves.toMatchObject({ ok: false, error: failure })
  })

  it('reports an unmatched command and forwards execution failures without opening history', async ({ mock, start }) => {
    const client = await start()
    // The Gateway-only assembly has no commands contribution; this facade test supplies its unary dependency.
    const session = new Session(SID, {
      session: client.ctx.remote.session,
      subagents: client.ctx.remote.subagents,
      commands: mock.remote.commands,
      $stream: client.ctx.remote.$stream.bind(client.ctx.remote),
    })
    onTestFinished(() => session.dispose())
    mock.remote.commands.execute.mockResolvedValueOnce(ok(undefined))
    await expect(session.command('/unknown')).resolves.toEqual({ ok: true, value: { matched: false } })
    const failure = new RemoteError('gateway/internal', 'command unavailable', {})
    mock.remote.commands.execute.mockResolvedValueOnce(err(failure))
    await expect(session.command('/failed')).resolves.toMatchObject({ ok: false, error: failure })
    expect(mock.log.requests(FOLLOW)).toHaveLength(0)
  })
})

describe('rename', () => {
  it('settles the title projection cell from the unary response (higher-seq-wins vs the push frame)', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.remote.session.rename.mockResolvedValue(ok({ title: '正名', seq: 7 }))
    const result = await session.rename('  正名  ')
    expect(result).toMatchObject({ ok: true, value: { title: '正名', seq: 7 } })
    expect(mock.log.requests('session/rename')).toMatchObject([{ sessionId: SID, title: '  正名  ' }])
    expect(session.projections.faceOf('title').getSnapshot()).toBe('正名')
    // A stale lower-seq apply (the push-frame path routes into this same
    // store) must not roll the settled value back.
    session.projections.apply('title', '旧名', SessionSeq(3))
    expect(session.projections.faceOf('title').getSnapshot()).toBe('正名')
  })

  it('returns the business error untouched and a carrier throw as the client\'s gateway/internal fold', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.remote.session.rename.mockResolvedValue(err(new RemoteError('session/title-invalid', 'empty', { sessionId: SID })))
    const rejected = await session.rename('   ')
    expect(rejected).toMatchObject({ ok: false, error: { code: 'session/title-invalid' } })
    expect(session.projections.faceOf('title').getSnapshot()).toBeUndefined()
    mock.remote.session.rename.mockImplementation(() => Promise.reject(new Error('rename transport down')))
    const folded = await session.rename('x')
    expect(folded).toMatchObject({ ok: false, error: { code: 'gateway/internal', message: 'client api: session/rename failed: rename transport down' } })
    expect(session.projections.faceOf('title').getSnapshot()).toBeUndefined()
  })
})

describe('remaining branches', () => {
  it('receives a carrier throw while prompting as the client\'s gateway/internal fold, landing op=send', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.remote.session.prompt.mockImplementation(() => Promise.reject(new Error('prompt wire down')))
    const prompted = await session.prompt([{ type: 'text', text: 'x' }], 'queue')
    expect(prompted).toMatchObject({
      ok: false, error: { code: 'gateway/internal', message: 'client api: session/prompt failed: prompt wire down' },
    })
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'send', error: { code: 'gateway/internal' } })
  })

  it('cancel business error also lands op=stop promptError', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.remote.session.cancel.mockResolvedValue(err(new RemoteError('session/agent-busy', 'nope', { reason: 'r' })))
    await session.cancel()
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'stop', error: { code: 'session/agent-busy' } })
  })

  it('loadOlder guards: not-open/no-hasMore no-op, err result kept window, empty page updates hasMore, throw fail-soft', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    await session.loadOlder() // cold: no-op, zero traffic
    expect(mock.log.requests()).toEqual([])
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(6), 1, 'x', 'y'), true)))
    await session.open()
    // err result: window unchanged
    mock.remote.session.page.mockResolvedValue(err(new RemoteError('gateway/internal', 'x', {})))
    await session.loadOlder()
    expect(eventSeqs(session)).toHaveLength(6)
    expect(session.getSnapshot().hasMore).toBe(true)
    // empty page: hasMore adopts the response
    mock.remote.session.page.mockImplementation(pageRule(history([])))
    await session.loadOlder()
    expect(session.getSnapshot().hasMore).toBe(false)
    // hasMore false now: further loadOlder is a guard no-op
    const sent = mock.log.requests().length
    await session.loadOlder()
    expect(mock.log.requests()).toHaveLength(sent)
    // failure paths, after a resync reopens hasMore from the follow snapshot: a carrier throw arrives folded as a
    // Remote failure and stays quiet; a local throw fails soft with console.error
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const prepend = vi.spyOn(SessionEventStream.prototype, 'prepend')
    try {
      await session.resync()
      mock.remote.session.page.mockImplementation(() => Promise.reject(new Error('page wire down')))
      await session.loadOlder()
      expect(errorSpy).not.toHaveBeenCalled()
      expect(session.getSnapshot().loadingOlder).toBe(false)
      prepend.mockRejectedValueOnce(new Error('local fault'))
      await session.loadOlder()
      expect(errorSpy).toHaveBeenCalledWith('[session-controller] loadOlder failed:', expect.any(Error))
      expect(session.getSnapshot().loadingOlder).toBe(false)
    } finally {
      prepend.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('subscribe delivers snapshot-change notifications and unsubscribes', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b'))))
    let notified = 0
    const unsubscribe = session.subscribe(() => { notified++ })
    await session.open()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(notified).toBeGreaterThan(0)
    const seen = notified
    unsubscribe()
    session.handleRunning(true) // any snapshot mutation; the listener must stay silent
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(notified).toBe(seen)
  })

  it('records an opening page that does not end at the opening cursor', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b')), { cursor: 11 }))
    await session.open()
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('error')
    expect(snapshot.openError).toMatchObject({
      code: 'gateway/internal', message: 'session event stream page did not end at its requested cursor',
    })
    expect(eventSeqs(session)).toEqual([])
  })

  it('deduplicates repeated running flips and records removal', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const before = session.getSnapshot()
    session.handleRunning(false) // already false: dedup branch
    expect(session.getSnapshot()).toBe(before)
    session.handleRemoved()
    expect(session.getSnapshot().removed).toBe(true)
  })

  it('drops live events while cold/error (no window upkeep)', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    await pushEvent(mock, ev.user(SessionSeq(0), '冷态帧')) // no follow is open: nothing receives it
    expect(eventSeqs(session)).toEqual([])
    mock.stream(FOLLOW, followScript(err(new RemoteError('gateway/internal', 'x', {}))))
    await session.open()
    await pushEvent(mock, ev.user(SessionSeq(0), '错态帧'))
    expect(eventSeqs(session)).toEqual([])
  })

  it('preserves a Host-reported failure that terminates the live source', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b'))))
    await session.open()
    const failure = new RemoteError('session/not-found', 'session disappeared', { sessionId: SID })

    mock.streams.fail(FOLLOW, failure)
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('error') })

    expect(session.getSnapshot().openError).toMatchObject({
      code: failure.code, message: failure.message, details: failure.details,
    })
  })

  it('coalesces queued gap frames behind one repair and exposes a failed repair', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b'))))
    await session.open()
    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule(gate.promise))
    await pushEvent(mock, ev.user(SessionSeq(9), '洞一'))
    await pushEvent(mock, ev.user(SessionSeq(10), '洞二'))
    await vi.waitFor(() => { expect(mock.log.requests(PAGE)).toHaveLength(1) })
    gate.resolve(err(new RemoteError('gateway/internal', 'repair wire down', {})))
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('error') })
    expect(session.getSnapshot().openError).toMatchObject({ code: 'gateway/internal', message: 'repair wire down' })
    expect(eventSeqs(session)).toHaveLength(6)
  })

  it('drops a stale opening without replacing the new generation error state', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const stale = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => stale.promise))
    const opening = session.open()
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b'))))
    const resynced = session.resync()
    stale.reject(new Error('stale wire'))
    await Promise.all([opening, resynced])
    expect(session.getSnapshot().openState).toBe('open') // stale catch did not write error
  })

  it('drops a stale doOpen whose history resolved successfully after resync superseded it', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const stale = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => stale.promise))
    const opening = session.open()
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(6), 1, '新', '代'))))
    const resynced = session.resync()
    stale.resolve(history(plainTurn(SessionSeq(0), 0, '旧', '代'))) // success, but its generation is gone
    await Promise.all([opening, resynced])
    expect(eventSeqs(session)).toEqual(plainTurn(SessionSeq(6), 1, '新', '代').map(event => event.seq))
  })

  it('drops a gap repair superseded by a full resync while its pull was in flight', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b'))))
    await session.open()
    const repairPull = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule(repairPull.promise))
    await pushEvent(mock, ev.user(SessionSeq(9), '洞'))
    await vi.waitFor(() => { expect(mock.log.requests(PAGE)).toHaveLength(1) })
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(6), 1, 'c', 'd'))))
    const resynced = session.resync() // bumps the generation
    repairPull.resolve(history(plainTurn(SessionSeq(0), 0, '旧', '页'))) // repair result: stale, dropped
    await resynced
    expect(eventSeqs(session)).toEqual(plainTurn(SessionSeq(6), 1, 'c', 'd').map(event => event.seq))
  })

  it('successful cancel leaves no promptError', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b'))))
    await session.open()
    const result = await session.cancel()
    expect(result.ok).toBe(true)
    expect(session.getSnapshot().promptError).toBeNull()
  })

  it('carries raw history and follow events through the event feed', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const historyCall = ev.toolCall(SessionSeq(6), 1, 'h1', 'bash', '{"cmd":"pwd"}')
    const historyResult = ev.toolResult(SessionSeq(7), 1, 'h1', 'done')
    mock.stream(FOLLOW, followScript(history([...plainTurn(SessionSeq(0), 0, 'a', 'b'), historyCall, historyResult])))
    await session.open()
    expect(windowEntries(session).slice(-2)).toEqual(linkRecords(entries([historyCall, historyResult])))
    const liveCall = ev.toolCall(SessionSeq(8), 2, 'l1', 'write', '{"file_path":"a.ts"}')
    await pushEvent(mock, liveCall)
    expect(windowEntries(session).at(-1)).toEqual(frame(liveCall))
    const liveResult = ev.toolResult(SessionSeq(9), 2, 'l1', 'ok')
    await pushEvent(mock, liveResult)
    expect(windowEntries(session).at(-1)).toEqual(frame(liveResult))
  })
})

describe('resync', () => {
  it('keeps the old feed until the reconnect snapshot, then repairs queued live gaps', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, '旧', '窗'))))
    await session.open()
    const oldWindow = session.eventSource.getSnapshot()
    const replacement = Promise.withResolvers<SessionEventsPage>()
    // The reconnect generation: its snapshot is gated, then two live frames land out of order right behind it.
    mock.stream(FOLLOW, async ([request], stream) => {
      stream.push(followSnapshot(await replacement.promise, request as SessionFollowRequest))
      stream.push(frame(ev.user(SessionSeq(17), '后到高位')))
      stream.push(frame(ev.user(SessionSeq(16), '后到低位')))
    })
    mock.remote.session.page.mockImplementation(pageRule(history([
      ...plainTurn(SessionSeq(10), 2, '终', '页'),
      ev.user(SessionSeq(16), '后到低位'),
      ev.user(SessionSeq(17), '后到高位'),
    ])))
    const publications: ReturnType<Session['eventSource']['getSnapshot']>[] = []
    const off = session.eventSource.subscribe(() => {
      publications.push(session.eventSource.getSnapshot())
    })

    const syncing = session.resync()
    await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(2) })
    expect(session.eventSource.getSnapshot()).toBe(oldWindow)
    expect(publications).toEqual([])

    replacement.resolve(historyValue(plainTurn(SessionSeq(10), 2, '终', '页')))
    await syncing
    await vi.waitFor(() => {
      expect(eventSeqs(session)).toEqual([10, 11, 12, 13, 14, 15, 16, 17])
    })

    expect(publications).toHaveLength(2)
    expect(publications.map(snapshot => snapshot.change.kind)).toEqual(['replace', 'replace'])
    expect(publications[0]?.entries.map(entry => entry.event.seq)).toEqual([10, 11, 12, 13, 14, 15])
    expect(publications[1]?.entries.map(entry => entry.event.seq)).toEqual([10, 11, 12, 13, 14, 15, 16, 17])
    off()
  })

  it('rebuilds the window without clearing control state', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, 'a', 'b'))))
    await session.open()
    session.handleRunning(true)
    session.handleAgentError('still visible')
    mock.stream(FOLLOW, followScript(history([...plainTurn(SessionSeq(0), 0, 'a', 'b'), ...plainTurn(SessionSeq(6), 1, 'c', 'd')])))
    await session.resync()
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('open')
    expect(snapshot.running).toBe(true)
    expect(snapshot.lastAgentError).toBe('still visible')
    expect(eventSeqs(session)).toHaveLength(12)

  })

  it('does not resync a cold Session', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    await session.resync()
    expect(mock.log.requests()).toEqual([])
  })

  it('drops a stale in-flight open superseded by resync (generation guard)', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const stale = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => stale.promise))
    const firstOpen = session.open()
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(6), 1, '新', '代'))))
    const resynced = session.resync()
    stale.reject(new Error('dead connection')) // the doomed pre-disconnect request fails late
    await firstOpen
    await resynced
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('open') // stale failure did not settle the fresh generation into error
    expect(eventSeqs(session)).toEqual(plainTurn(SessionSeq(6), 1, '新', '代').map(event => event.seq))
  })
})

describe('reconnect', () => {
  it('continues the held window, keeping pages loaded by scrolling up', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const missed = plainTurn(SessionSeq(12), 2, '断线时问', '断线时答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder()
    mock.stream(FOLLOW, async ([request], stream) => {
      stream.push(followResumed(request as SessionFollowRequest, entries(missed)))
    })

    mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('lost'))
    await vi.waitFor(() => { expect(eventSeqs(session)).toEqual([...older, ...newer, ...missed].map(event => event.seq)) })

    const reconnect = mock.log.requests(FOLLOW)[1] as SessionFollowRequest
    expect(reconnect.resume).toEqual({ afterSeq: 11, link: linkFor(11) })
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', hasMore: false })
  })

  it('keeps the loaded pages when the reconnect opening is the snapshot it already holds', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder()
    // Offline reading replays the recorded opening, which ends at the held window's newest record.
    mock.stream(FOLLOW, followScript(history(newer, true)))

    mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('lost'))
    await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(2) })
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })

    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(session.getSnapshot()).toMatchObject({ hasMore: false })
  })

  it('replaces the window when the Host answers a reconnect with a snapshot behind it', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.open()
    await pushEvent(mock, ev.turnStart(SessionSeq(6), 1))
    // The Host crashed before writing seq 6, so its log ends at seq 5 again.
    mock.stream(FOLLOW, followScript(history(turn, true)))

    mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('lost'))
    await vi.waitFor(() => { expect(eventSeqs(session)).toEqual([0, 1, 2, 3, 4, 5]) })

    expect((mock.log.requests(FOLLOW)[1] as SessionFollowRequest).resume).toEqual({ afterSeq: 6, link: linkFor(6) })
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', openError: null, hasMore: true })
  })
})

describe('snapshot ownership', () => {
  it('publishes event-window appends without changing an unrelated Session snapshot', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(plainTurn(SessionSeq(0), 0, '稳', '定'))))
    await session.open()
    const sessionBefore = session.getSnapshot()
    const windowBefore = session.eventSource.getSnapshot()
    const firstEntry = windowBefore.entries[0]
    await pushEvent(mock, ev.user(SessionSeq(6), '追加'))
    const windowAfter = session.eventSource.getSnapshot()
    expect(session.getSnapshot()).toBe(sessionBefore)
    expect(windowAfter).not.toBe(windowBefore)
    expect(windowAfter.entries[0]).toBe(firstEntry)
    expect(windowAfter.change).toMatchObject({ kind: 'append' })
  })
})

describe('collapsed step detail', () => {
  /** The collapsed form of {@link twoStepTurn}: step 1's interior withheld behind one digest. */
  function collapsed(events: SessionEvent[], turn: number) {
    const interior = new Set([3, 4, 5].map(offset => (events[0] as SessionEvent).seq + offset))
    const startSeq = (events[0] as SessionEvent).seq
    const served = events.filter(event => !interior.has(event.seq))
    return {
      served,
      page: (hasMore: boolean) => ({
        cursor: (events.at(-1) as SessionEvent).seq, records: collapsedRecords(events, served), hasMore,
      }),
      withheld: events.filter(event => interior.has(event.seq)),
      digest: {
        turn, step: 1, startSeq: startSeq + 2, endSeq: startSeq + 6, elided: 3, steps: 1, calls: 1,
        filePaths: [], added: 0, removed: 0, elapsedMs: 0, inputTokens: 0, outputTokens: 0,
      },
    }
  }

  it('requests collapsed pages, keeps their digests, and splices the withheld interior on expansion', async ({ mock, start }) => {
    const turn = twoStepTurn(20, 1)
    const { served, page, withheld, digest } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    mock.remote.session.expandSteps.mockResolvedValue(ok({ records: entries(withheld) }))
    await session.open()

    expect(mock.log.requests(FOLLOW)).toMatchObject([
      { stepDetail: 'collapsed', maxMessages: 500, turnWindow: { minMessages: 300, minTurns: 2 } },
    ])
    expect(eventSeqs(session)).toEqual(served.map(event => event.seq))
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([digest])
    expect(session.getSnapshot().stepAccounts.get(1)).toEqual([digest])

    await session.expandTurn(1)
    expect(mock.log.requests('session/expandSteps')).toMatchObject([{ turn: 1, fromSeq: 20, throughSeq: 30 }])
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.eventSource.getSnapshot().change.kind).toBe('splice')
    expect(session.getSnapshot().stepDigests.has(1)).toBe(false)
    expect(session.getSnapshot().stepAccounts.get(1)).toEqual([digest])
    expect(session.getSnapshot().expandingTurns.size).toBe(0)
  })

  it('merges an older collapsed page ahead of held digests and bounds expansion to the window head', async ({ mock, start }) => {
    const older = twoStepTurn(0, 1)
    const newer = twoStepTurn(11, 2)
    const olderPage = collapsed(older, 1)
    const newerPage = collapsed(newer, 2)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...newerPage.page(true), digests: [newerPage.digest] })))
    mock.remote.session.page.mockImplementation(pageRule(ok({ ...olderPage.page(false), digests: [olderPage.digest] })))
    await session.open()
    expect([...session.getSnapshot().stepDigests.keys()]).toEqual([2])

    await session.loadOlder()
    expect(mock.log.requests(PAGE)).toMatchObject([
      { beforeSeq: 11, stepDetail: 'collapsed', maxMessages: 500, turnWindow: { minMessages: 300, minTurns: 2 } },
    ])
    expect([...session.getSnapshot().stepDigests.keys()].sort()).toEqual([1, 2])
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([olderPage.digest])

    await session.expandTurn(7)
    expect(mock.log.requests('session/expandSteps')).toHaveLength(0)
  })

  it('keeps one whole-step account when adjacent pages split that step', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { digest, withheld } = collapsed(turn, 1)
    const earlier = turn.slice(0, 5)
    const later = turn.slice(5)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({
      cursor: 10, records: collapsedRecords(later, later.filter(event => event.seq !== 5)),
      hasMore: true, digests: [{ ...digest, elided: 1 }],
    })))
    mock.remote.session.page.mockImplementation(pageRule(ok({
      cursor: 4, records: collapsedRecords(earlier, earlier.filter(event => event.seq < 3)),
      hasMore: false, digests: [{ ...digest, elided: 2 }],
    })))
    mock.remote.session.expandSteps.mockResolvedValue(ok({ records: entries(withheld) }))
    await session.open()
    await session.loadOlder()
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([digest])
    expect(session.getSnapshot().stepAccounts.get(1)).toEqual([digest])
    await session.expandTurn(1)
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.getSnapshot().stepAccounts.get(1)).toEqual([digest])
  })

  it('joins a repeated expansion onto the in-flight request and reports it as busy', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { page, withheld, digest } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    const pending = Promise.withResolvers<RemoteResult<SessionExpandStepsValue>>()
    mock.remote.session.expandSteps.mockReturnValue(pending.promise)
    await session.open()

    const first = session.expandTurn(1)
    const second = session.expandTurn(1)
    expect(second).toBe(first)
    expect(session.getSnapshot().expandingTurns.has(1)).toBe(true)
    await vi.waitFor(() => { expect(mock.log.requests('session/expandSteps')).toHaveLength(1) })
    pending.resolve(ok({ records: entries(withheld) }))
    await Promise.all([first, second])
    expect(session.getSnapshot().expandingTurns.has(1)).toBe(false)
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
  })

  it('leaves the window and digests unchanged when expansion fails', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { served, page, digest } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    mock.remote.session.expandSteps.mockResolvedValue(err(new RemoteError('gateway/internal', 'boom', {})))
    await session.open()

    await session.expandTurn(1)
    expect(eventSeqs(session)).toEqual(served.map(event => event.seq))
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([digest])
    expect(session.getSnapshot().expandingTurns.size).toBe(0)
  })

  it('promotes detail in place and retains materialized events when the preference is lowered', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { served, page, digest } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(request => ok(request.stepDetail === 'collapsed'
      ? { ...page(false), digests: [digest] }
      : historyValue(turn, false))))
    mock.remote.session.page.mockImplementation(pageRule(history(turn)))
    await session.setStepDetail('collapsed')
    expect(mock.log.requests(FOLLOW)).toHaveLength(0)
    await session.open()
    expect(eventSeqs(session)).toEqual(served.map(event => event.seq))

    await session.setStepDetail('collapsed')
    expect(mock.log.requests(PAGE)).toHaveLength(0)
    await session.setStepDetail('full')
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
    expect(mock.log.requests(PAGE)).toEqual([
      { address: ADDRESS, fromSeq: 0, throughSeq: 10, stepDetail: 'full' },
    ])
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.getSnapshot().stepDigests.size).toBe(0)
    expect(session.getSnapshot().stepAccounts.get(1)).toEqual([digest])

    await session.setStepDetail('collapsed')
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('restores all previously paged turns rather than reopening only the tail', async ({ mock, start }) => {
    const older = twoStepTurn(0, 1)
    const newer = twoStepTurn(11, 2)
    const before = collapsed(older, 1)
    const tail = collapsed(newer, 2)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...tail.page(true), digests: [tail.digest] })))
    mock.remote.session.page.mockImplementation(pageRule(request => request.fromSeq === undefined
      ? ok({ ...before.page(false), digests: [before.digest] })
      : history([...older, ...newer], false)))
    await session.open()
    await session.loadOlder()
    const head = session.eventSource.getSnapshot().entries[0]

    await session.requireFullHistory()
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(session.eventSource.getSnapshot().entries[0]).toBe(head)
    expect(session.getSnapshot()).toMatchObject({
      hasMore: false, loadingStepDetail: false, stepDetailError: null,
    })
    expect(session.getSnapshot().stepDigests.size).toBe(0)
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
    expect(mock.log.requests(PAGE).at(-1)).toEqual({
      address: ADDRESS, fromSeq: 0, throughSeq: 21, stepDetail: 'full',
    })
  })

  it('joins full-detail recovery and keeps its errors retryable without losing history', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { page, digest, served } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    const pending = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule(() => pending.promise))
    await session.open()
    const first = session.requireFullHistory()
    expect(session.requireFullHistory()).toBe(first)
    expect(session.getSnapshot().loadingStepDetail).toBe(true)
    pending.resolve(err(new RemoteError('gateway/internal', 'retry this read', {})))
    await first
    expect(eventSeqs(session)).toEqual(served.map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({
      openState: 'open', loadingStepDetail: false,
      stepDetailError: { message: 'retry this read' },
    })
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([digest])

    mock.remote.session.page.mockImplementation(pageRule(history(turn)))
    await session.requireFullHistory()
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({ loadingStepDetail: false, stepDetailError: null })
    expect(session.getSnapshot().stepDigests.size).toBe(0)
  })

  it.for(['missing-record', 'unexpected-digest'] as const)('refuses a %s full-range response without clearing withheld markers', async (invalid, { mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { page, digest, served } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    const invalidPage = invalid === 'missing-record'
      ? historyValue(turn.slice(1), false)
      : { ...historyValue(turn, false), digests: [digest] }
    mock.remote.session.page.mockImplementation(pageRule(ok(invalidPage)))
    await session.open()
    await session.requireFullHistory()
    expect(eventSeqs(session)).toEqual(served.map(event => event.seq))
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([digest])
    expect(session.getSnapshot().stepDetailError?.message).toBe('session full-detail interval is incomplete')
  })

  it('repeats recovery for older omissions that arrived during the read', async ({ mock, start }) => {
    const older = twoStepTurn(0, 1)
    const newer = twoStepTurn(11, 2)
    const before = collapsed(older, 1)
    const tail = collapsed(newer, 2)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    const olderRead = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    const fullRead = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(ok({ ...tail.page(true), digests: [tail.digest] })))
    mock.remote.session.page.mockImplementation(pageRule((request) => {
      if (request.fromSeq === 11) return fullRead.promise
      if (request.fromSeq === 0) return history([...older, ...newer])
      return olderRead.promise
    }))
    await session.open()
    const paging = session.loadOlder()
    const filling = session.requireFullHistory()
    olderRead.resolve(ok({ ...before.page(false), digests: [before.digest] }))
    await paging
    fullRead.resolve(history(newer, true))
    await filling
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(session.getSnapshot().stepDigests.size).toBe(0)
    expect(mock.log.requests(PAGE)).toContainEqual({
      address: ADDRESS, fromSeq: 0, throughSeq: 21, stepDetail: 'full',
    })
  })

  it('pins full detail for future pages after a consumer requires it', async ({ mock, start }) => {
    const older = twoStepTurn(0, 1)
    const newer = twoStepTurn(11, 2)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    await session.requireFullHistory()
    await session.setStepDetail('collapsed')
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder()
    expect(mock.log.requests(FOLLOW)).toMatchObject([
      { stepDetail: 'full', maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } },
    ])
    expect(mock.log.requests(PAGE)).toEqual([
      {
        address: ADDRESS, beforeSeq: 11, throughSeq: 21,
        maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 }, stepDetail: 'full',
      },
    ])
  })

  it.for(['success', 'failure'] as const)('ignores stale recovery %s after a Session resync', async (outcome, { mock, start }) => {
    const old = twoStepTurn(0, 1)
    const replacement = twoStepTurn(11, 2)
    const { page, digest } = collapsed(old, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    const late = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(ok({ ...page(true), digests: [digest] })))
    mock.remote.session.page.mockImplementation(pageRule(late.promise))
    await session.open()
    const filling = session.requireFullHistory()
    await vi.waitFor(() => { expect(mock.log.requests(PAGE)).toHaveLength(1) })
    mock.stream(FOLLOW, followScript(history(replacement, true)))
    await session.resync()
    late.resolve(outcome === 'success'
      ? history(old)
      : err(new RemoteError('gateway/internal', 'stale failure', {})))
    await filling
    expect(eventSeqs(session)).toEqual(replacement.map(event => event.seq))
    expect(session.getSnapshot().stepDetailError).toBeNull()
    expect(session.getSnapshot().loadingStepDetail).toBe(false)
  })

  it('recovers an opening snapshot when full detail is requested while its read is pending', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { page, digest } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    const openingPage = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => openingPage.promise))
    mock.remote.session.page.mockImplementation(pageRule(history(turn)))
    const opening = session.open()
    await vi.waitFor(() => { expect(mock.log.requests(FOLLOW)).toHaveLength(1) })
    const filling = session.requireFullHistory()
    openingPage.resolve(ok({ ...page(false), digests: [digest] }))
    await opening
    await filling
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.getSnapshot().stepDigests.size).toBe(0)
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('retries an errored journal when a full-detail consumer requests recovery', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(err(new RemoteError('gateway/internal', 'offline', {}))))
    await session.open()
    expect(session.getSnapshot().openState).toBe('error')
    const turn = twoStepTurn(0, 1)
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.requireFullHistory()
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', openError: null })
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(mock.log.requests(FOLLOW).at(-1)).toMatchObject({ stepDetail: 'full' })
  })

  it.for(['success', 'failure'] as const)('ignores a late recovery %s after physical follow replacement', async (outcome, { mock, start }) => {
    const old = twoStepTurn(0, 1)
    const newer = twoStepTurn(11, 2)
    const { page, digest } = collapsed(old, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    const pending = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(ok({ ...page(true), digests: [digest] })))
    mock.remote.session.page.mockImplementation(pageRule(pending.promise))
    await session.open()
    const filling = session.requireFullHistory()
    await vi.waitFor(() => { expect(mock.log.requests(PAGE)).toHaveLength(1) })
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.streams.end(FOLLOW)
    await vi.waitFor(() => { expect(eventSeqs(session)).toEqual(newer.map(event => event.seq)) })
    pending.resolve(outcome === 'success'
      ? history(old)
      : err(new RemoteError('gateway/internal', 'obsolete response', {})))
    await filling
    expect(eventSeqs(session)).toEqual(newer.map(event => event.seq))
    expect(session.getSnapshot().stepDetailError).toBeNull()
    expect(mock.log.requests(FOLLOW).at(-1)).toMatchObject({ stepDetail: 'full' })
  })

  it('preserves the active Assistant prefix and its terminal commit barrier during recovery', async ({ mock, start }) => {
    const historical = twoStepTurn(0, 1)
    const { page, digest } = collapsed(historical, 1)
    const live = [
      ev.turnStart(SessionSeq(11), 2), ev.user(SessionSeq(12), 'live'),
      ev.stepStart(SessionSeq(13), 2, 1), ev.assistant(SessionSeq(14), 2, 'settled', 1),
    ]
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    mock.remote.session.page.mockImplementation(pageRule(history([...historical, ...live])))
    await session.open()
    for (const event of live.slice(0, 3)) await pushEvent(mock, event)
    const attemptId = brandString<LlmAttemptId>('qa-full-history:1')
    await pushAssistantStream(mock, {
      type: 'start', attemptId, revision: 1, startedAfterSeq: SessionSeq(13), turn: 2, step: 1,
    })
    await pushAssistantStream(mock, {
      type: 'chunk', attemptId, revision: 2, index: 0, time: 99,
      chunk: { type: 'text-delta', index: 0, text: 'still streaming' },
    })
    await pushEvent(mock, live[3] as SessionEvent)
    expect(eventSeqs(session)).not.toContain(14)
    const transient = windowEntries(session).find(entry => entry.type === 'transient')
    expect(transient).toBeDefined()

    await session.requireFullHistory()
    expect(windowEntries(session)).toContain(transient)
    expect(eventSeqs(session)).not.toContain(14)
    expect(session.getSnapshot().stepDigests.size).toBe(0)
    await pushAssistantStream(mock, {
      type: 'end', attemptId, revision: 3, index: 1,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: 14 },
    })
    expect(eventSeqs(session).filter(Number.isInteger)).toEqual([...historical, ...live].map(event => event.seq))
    // A successful message keeps its transient rows until its Step ends.
    expect(windowEntries(session).some(entry => entry.type === 'transient')).toBe(true)
    await pushEvent(mock, ev.stepEnd(SessionSeq(15), 2, 1))
    expect(eventSeqs(session)).toEqual([...historical, ...live, ev.stepEnd(SessionSeq(15), 2, 1)].map(event => event.seq))
    expect(windowEntries(session).some(entry => entry.type === 'transient')).toBe(false)
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('blocks trimming while a step expansion runs, so it never splices records below the head', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { page, withheld, digest } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    const pending = Promise.withResolvers<RemoteResult<SessionExpandStepsValue>>()
    mock.remote.session.expandSteps.mockReturnValue(pending.promise)
    await session.open()

    const expanding = session.expandTurn(1)
    expect(session.trimHead(1)).toBe(false)
    pending.resolve(ok({ records: entries(withheld) }))
    await expanding
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.trimHead(1)).toBe(true)
  })

  it('blocks trimming while a full-history reload runs', async ({ mock, start }) => {
    const turn = twoStepTurn(0, 1)
    const { page, digest } = collapsed(turn, 1)
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript(ok({ ...page(false), digests: [digest] })))
    const pending = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockImplementation(pageRule(() => pending.promise))
    await session.open()

    const filling = session.requireFullHistory()
    expect(session.trimHead(1)).toBe(false)
    pending.resolve(history(turn, false))
    await filling
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.trimHead(1)).toBe(true)
  })
})

describe('local copy opening', () => {
  /** One request/header event recording a given tool, as the durable log stores it. */
  const headerEvent = (seq: SessionSeq, tool: string, reason: 'initial' | 'change'): SessionEvent => ({
    seq,
    time: 1_700_000_000_000 + seq,
    type: 'request/header',
    data: {
      header: {
        config: { provider: 'fake', model: 'fk-1' },
        tools: [{ name: tool, description: `${tool} tool`, parameters: { type: 'object' } }],
      },
      reason,
    },
  })

  /** The fake copy's own chain links, deliberately not the Host's scripted `linkFor` values. */
  const localLink = (seq: number): SessionChainLink => brandString<SessionChainLink>(`local-${String(seq)}`.padStart(64, '0'))

  interface FakeSource extends SessionHistorySource {
    readonly opening: Mock<SessionHistorySource['opening']>
    readonly page: Mock<SessionHistorySource['page']>
    readonly interval: Mock<SessionHistorySource['interval']>
    readonly elided: Mock<SessionHistorySource['elided']>
    readonly tail: Mock<SessionHistorySource['tail']>
    readonly append: Mock<SessionHistorySource['append']>
    readonly opened: Mock<SessionHistorySource['opened']>
    readonly diverged: Mock<SessionHistorySource['diverged']>
    readonly advanced: Mock<SessionHistorySource['advanced']>
    readonly watch: Mock<SessionHistorySource['watch']>
  }

  /** A fake local copy answering nothing until a case programs one of its reads. */
  function fakeSource(): FakeSource {
    return {
      opening: vi.fn<SessionHistorySource['opening']>(),
      page: vi.fn<SessionHistorySource['page']>(),
      interval: vi.fn<SessionHistorySource['interval']>(),
      elided: vi.fn<SessionHistorySource['elided']>(),
      tail: vi.fn<SessionHistorySource['tail']>(),
      append: vi.fn<SessionHistorySource['append']>(),
      opened: vi.fn<SessionHistorySource['opened']>(),
      diverged: vi.fn<SessionHistorySource['diverged']>(),
      advanced: vi.fn<SessionHistorySource['advanced']>(),
      watch: vi.fn<SessionHistorySource['watch']>(),
    }
  }

  /** Records the fake copy serves: linked, sized, and optionally stripped or header-keyed. */
  function localRecords(
    records: readonly SessionHistoryRecord[],
    options: { readonly stripped?: ReadonlySet<number>; readonly headerKeys?: ReadonlyMap<number, string> } = {},
  ): LocalHistoryRecord[] {
    return records.map((record) => {
      const headerKey = options.headerKeys?.get(record.event.seq)
      return {
        ...record,
        link: localLink(record.event.seq),
        bytes: 20,
        ...(options.stripped?.has(record.event.seq) ? { stripped: true as const } : {}),
        ...(headerKey === undefined ? {} : { headerKey }),
      }
    })
  }

  /** A local read shaped like a Host page, covering exactly its records. */
  function localPage(
    records: readonly LocalHistoryRecord[],
    hasMore = false,
    digests?: readonly StepDigest[],
  ): LocalHistoryPage {
    return {
      records,
      hasMore,
      ...(digests === undefined ? {} : { digests }),
      cursor: records.length === 0 ? -1 : historyRecordLastSeq(records.at(-1)!),
    }
  }

  it('opens from the copy before the follow opening lands and reports the window unconfirmed', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    const source = fakeSource()
    source.opening.mockResolvedValue(localPage(localRecords(entries(turn))))
    const session = await sessionBench(mock, start, SID, { historySource: source })
    const held = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => held.promise))

    await session.open()

    expect(session.getSnapshot()).toMatchObject({ openState: 'open', unconfirmed: true, incompleteCopy: false })
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(source.opened).toHaveBeenCalledWith(SID)
    expect(source.opening).toHaveBeenCalledWith(SID, {
      beforeSeq: undefined,
      maxMessages: 500,
      turnWindow: { minMessages: 50, minTurns: 2 },
      stepDetail: 'full',
      full: false,
    })
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
    expect(mock.log.requests(PAGE)).toEqual([])
  })

  it('clears unconfirmed and appends when the follow opening resumes the copy', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    const missed = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const source = fakeSource()
    source.opening.mockResolvedValue(localPage(localRecords(entries(turn))))
    const session = await sessionBench(mock, start, SID, { historySource: source })
    mock.stream(FOLLOW, async ([request], stream) => {
      stream.push(followResumed(request as SessionFollowRequest, entries(missed)))
    })

    await session.open()

    await vi.waitFor(() => { expect(session.getSnapshot().unconfirmed).toBe(false) })
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', unconfirmed: false })
    expect(eventSeqs(session)).toEqual([...turn, ...missed].map(event => event.seq))
    expect(session.eventSource.getSnapshot().change).toMatchObject({ kind: 'append' })
    expect(source.diverged).not.toHaveBeenCalled()
    expect(mock.log.requests(FOLLOW)).toMatchObject([{ resume: { afterSeq: 5, link: localLink(5) } }])
    expect(mock.log.requests(PAGE)).toEqual([])
  })

  it('reports an incomplete copy while a partial opening is unconfirmed and clears it when the follow resumes', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    const missed = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const source = fakeSource()
    source.opening.mockResolvedValue({ ...localPage(localRecords(entries(turn))), partial: true })
    const session = await sessionBench(mock, start, SID, { historySource: source })
    const held = Promise.withResolvers<undefined>()
    mock.stream(FOLLOW, async ([request], stream) => {
      await held.promise
      stream.push(followResumed(request as SessionFollowRequest, entries(missed)))
    })

    await session.open()

    expect(session.getSnapshot()).toMatchObject({ openState: 'open', unconfirmed: true, incompleteCopy: true })
    held.resolve(undefined)
    await vi.waitFor(() => { expect(session.getSnapshot().unconfirmed).toBe(false) })
    expect(session.getSnapshot().incompleteCopy).toBe(false)
    expect(eventSeqs(session)).toEqual([...turn, ...missed].map(event => event.seq))
  })

  it('marks the copy divergent when the follow opening replaces the local window', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    const rewritten = plainTurn(SessionSeq(0), 0, '改问', '改答')
    const source = fakeSource()
    source.opening.mockResolvedValue({ ...localPage(localRecords(entries(turn))), partial: true })
    const session = await sessionBench(mock, start, SID, { historySource: source })
    mock.stream(FOLLOW, followScript(history(rewritten)))

    await session.open()

    await vi.waitFor(() => { expect(source.diverged).toHaveBeenCalledWith(SID) })
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', unconfirmed: false, incompleteCopy: false })
    expect(eventSeqs(session)).toEqual(rewritten.map(event => event.seq))
    expect(session.eventSource.getSnapshot().change).toMatchObject({ kind: 'replace' })
  })

  it('falls back to the Host opening when the copy answers nothing', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    const source = fakeSource()
    const session = await sessionBench(mock, start, SID, { historySource: source })
    mock.stream(FOLLOW, followScript(history(turn)))

    await session.open()

    expect(session.getSnapshot()).toMatchObject({ openState: 'open', unconfirmed: false })
    expect(source.opened).toHaveBeenCalledWith(SID)
    expect(source.opening).toHaveBeenCalledExactlyOnceWith(SID, expect.anything())
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('serves loadOlder and loadThrough from the copy without Host history calls', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '问', '答')
    const source = fakeSource()
    source.opening.mockResolvedValue(localPage(localRecords(entries(newer)), true))
    source.page.mockResolvedValue(localPage(localRecords(entries(older))))
    const session = await sessionBench(mock, start, SID, { historySource: source })
    const held = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => held.promise))

    await session.open()
    await session.loadOlder()

    expect(source.page).toHaveBeenCalledWith(SID, {
      beforeSeq: 6,
      maxMessages: 500,
      turnWindow: { minMessages: 50, minTurns: 2 },
      stepDetail: 'full',
      throughSeq: 11,
      full: false,
    })
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(mock.log.requests(PAGE)).toEqual([])

    // A jump the copy covers pages backwards through it, still without a Host call.
    await session.loadThrough(SessionSeq(2))
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(mock.log.requests(PAGE)).toEqual([])
    expect(source.page).toHaveBeenCalledTimes(1)
  })

  it('serves a collapsed page\'s expansion from the copy without a Host call', async ({ mock, start }) => {
    const turn = twoStepTurn(20, 1)
    const interior = new Set([3, 4, 5].map(offset => 20 + offset))
    const served = turn.filter(event => !interior.has(event.seq))
    const withheld = turn.filter(event => interior.has(event.seq))
    const digest = {
      turn: 1, step: 1, startSeq: 22, endSeq: 26, elided: 3, steps: 1, calls: 1,
      filePaths: [], added: 0, removed: 0, elapsedMs: 0, inputTokens: 0, outputTokens: 0,
    }
    const source = fakeSource()
    source.opening.mockResolvedValue(localPage(localRecords(collapsedRecords(turn, served)), false, [digest]))
    source.elided.mockResolvedValue(localRecords(entries(withheld)))
    const session = await sessionBench(mock, start, SID, { historySource: source, stepDetail: 'collapsed' })
    const held = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => held.promise))

    await session.open()
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([digest])

    await session.expandTurn(1)

    expect(source.elided).toHaveBeenCalledWith(SID, { turn: 1, fromSeq: 20, throughSeq: 30, full: false })
    expect(mock.log.requests('session/expandSteps')).toEqual([])
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.getSnapshot().stepDigests.has(1)).toBe(false)
  })

  it('reloads a window of stripped records from the copy when full history is required', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    const source = fakeSource()
    source.opening.mockResolvedValue(localPage(localRecords(entries(turn), {
      stripped: new Set([(turn[3] as SessionEvent).seq]),
    })))
    source.interval.mockResolvedValue(localRecords(entries(turn)))
    const session = await sessionBench(mock, start, SID, { historySource: source })
    const held = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => held.promise))

    await session.open()
    expect(windowEntries(session).some(entry => entry.type === 'event' && entry.stripped === true)).toBe(true)

    await session.requireFullHistory()

    expect(source.interval).toHaveBeenCalledWith(SID, { fromSeq: 0, throughSeq: 5, full: true })
    expect(mock.log.requests(PAGE)).toEqual([])
    expect(windowEntries(session).some(entry => entry.type === 'event' && entry.stripped === true)).toBe(false)
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
    expect(session.eventSource.getSnapshot().change).toMatchObject({ kind: 'replace' })
  })

  it('shares one header object among identical local request headers across reads', async ({ mock, start }) => {
    const olderEvents = [
      ev.turnStart(SessionSeq(0), 0),
      headerEvent(SessionSeq(1), 'a', 'initial'),
      ev.user(SessionSeq(2), '问'),
      ev.turnEnd(SessionSeq(3), 0),
    ]
    const newerEvents = [
      ev.turnStart(SessionSeq(4), 1),
      headerEvent(SessionSeq(5), 'a', 'change'),
      ev.user(SessionSeq(6), '再问'),
      headerEvent(SessionSeq(7), 'b', 'change'),
      ev.turnEnd(SessionSeq(8), 1),
    ]
    const keys = new Map([[1, 'ka'], [5, 'ka'], [7, 'kb']])
    const source = fakeSource()
    source.opening.mockResolvedValue(localPage(localRecords(entries(newerEvents), { headerKeys: keys }), true))
    source.page.mockResolvedValue(localPage(localRecords(entries(olderEvents), { headerKeys: keys })))
    const session = await sessionBench(mock, start, SID, { historySource: source })
    const held = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.stream(FOLLOW, followScript(() => held.promise))

    await session.open()
    await session.loadOlder()

    const headerOf = (seq: number): unknown => {
      const event = windowEntries(session).find(entry => entry.event.seq === seq)?.event
      return event !== undefined && event.type === 'request/header' ? event.data.header : undefined
    }
    expect(headerOf(1)).toBe(headerOf(5))
    expect(headerOf(1)).not.toBe(headerOf(7))
  })

  /** Records a verified copy serves after a held window: the Host's own links and stored sizes. */
  function copiedRecords(events: readonly SessionEvent[]): LocalHistoryRecord[] {
    return linkRecords(entries(events)).map(record => ({ ...record, bytes: 20 }))
  }

  for (const [reason, copy, options, linked] of [
    ['has no copy', false, { tailEvents: 1_000 }, true],
    ['has no tail bound', true, {}, true],
    ['holds no linked newest record', true, { tailEvents: 1_000 }, false],
    ['is addressed as a subagent', true, {
      tailEvents: 1_000, address: { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' },
    }, true],
  ] as const) {
    it(`never reads the copy for a suspended window when the Session ${reason}`, async ({ mock, start }) => {
      const turn = plainTurn(SessionSeq(10), 3, '问', '答')
      const source = fakeSource()
      const session = await sessionBench(mock, start, SID, { ...(copy ? { historySource: source } : {}), ...options })
      mock.stream(FOLLOW, async ([request], stream) => {
        const snapshot = followSnapshot(okPage(history(turn)), request as SessionFollowRequest)
        stream.push(linked ? snapshot : {
          ...snapshot,
          records: snapshot.records.map(({ type, event }) => ({ type, event })),
        })
      })
      await session.open()
      await session.suspendFollow()
      mock.stream(FOLLOW, async () => { /* A generation kept waiting publishes nothing yet. */ })

      session.catchUpFromCopy(99)
      expect(mock.log.requests(FOLLOW)).toHaveLength(1)
      session.reviveFollow()

      expect(source.tail).not.toHaveBeenCalled()
      expect(mock.log.requests(FOLLOW)).toHaveLength(2)
      expect((mock.log.requests(FOLLOW)[1] as SessionFollowRequest).resume)
        .toEqual(linked ? { afterSeq: 15, link: linkFor(15) } : undefined)
    })
  }

  it('catches up from the copy only while the Session is open and holds no follow', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const source = fakeSource()
    const session = await sessionBench(mock, start, SID, { historySource: source, tailEvents: 1_000 })
    mock.stream(FOLLOW, followScript(history(turn)))

    session.catchUpFromCopy(99)
    await session.open()
    session.catchUpFromCopy(99)

    expect(source.tail).not.toHaveBeenCalled()
    expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
  })

  for (const [outcome, interrupt] of [
    ['the window is rebuilt', (session: Session) => session.resync()],
    ['the Session is disposed', (session: Session) => session.dispose()],
  ] as const) {
    it(`drops what the copy returns for a suspended window when ${outcome} during the read`, async ({ mock, start }) => {
      const turn = plainTurn(SessionSeq(10), 3, '问', '答')
      const source = fakeSource()
      const session = await sessionBench(mock, start, SID, { historySource: source, tailEvents: 1_000 })
      mock.stream(FOLLOW, followScript(history(turn)))
      await session.open()
      await session.suspendFollow()
      const read = Promise.withResolvers<LocalHistoryTail | undefined>()
      source.tail.mockReturnValueOnce(read.promise)
      session.catchUpFromCopy(21)

      await interrupt(session)
      read.resolve({ records: copiedRecords(plainTurn(SessionSeq(16), 4, '新问', '新答')), cursor: 21 })
      await read.promise

      expect(eventSeqs(session)).toEqual(turn.map(event => event.seq))
      expect(session.getSnapshot().unconfirmed).toBe(false)
      expect(mock.log.requests(FOLLOW).filter(request => 'resume' in (request as SessionFollowRequest))).toEqual([])
    })
  }

  it('lets a copy read finish when suspension is requested again without a follow', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const missed = plainTurn(SessionSeq(16), 4, '新问', '新答')
    const source = fakeSource()
    const session = await sessionBench(mock, start, SID, { historySource: source, tailEvents: 1_000 })
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.open()
    await session.suspendFollow()
    const read = Promise.withResolvers<LocalHistoryTail | undefined>()
    source.tail.mockReturnValueOnce(read.promise)
    session.catchUpFromCopy(21)

    await session.suspendFollow()
    read.resolve({ records: copiedRecords(missed), cursor: 21 })
    await read.promise

    expect(eventSeqs(session)).toEqual([...turn, ...missed].map(event => event.seq))
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  })

  it('shows a settlement the copy stores for an attempt that started before the follow was suspended', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const source = fakeSource()
    const session = await sessionBench(mock, start, SID, { historySource: source, tailEvents: 1_000 })
    mock.stream(FOLLOW, followScript(history(turn.slice(0, 3))))
    await session.open()
    await pushAssistantStream(mock, {
      type: 'start', attemptId: brandString<LlmAttemptId>('left-before-first-chunk'), revision: 1,
      startedAfterSeq: SessionSeq(12), turn: 3, step: 0,
    })
    await session.suspendFollow()
    source.tail.mockResolvedValueOnce({ records: copiedRecords(turn.slice(3)), cursor: 15 })

    session.catchUpFromCopy(15)
    await vi.waitFor(() => { expect(eventSeqs(session)).toEqual(turn.map(event => event.seq)) })
    mock.stream(FOLLOW, async () => { /* A generation kept waiting publishes nothing yet. */ })
    session.reviveFollow()

    expect(mock.log.requests(FOLLOW)[1]).toMatchObject({ resume: { afterSeq: 15, link: linkFor(15) } })
  })

  it('restores full history for records the copy added stripped to a suspended window', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const missed = plainTurn(SessionSeq(16), 4, '新问', '新答')
    const source = fakeSource()
    const session = await sessionBench(mock, start, SID, { historySource: source, tailEvents: 1_000 })
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.open()
    await session.suspendFollow()
    source.tail.mockResolvedValueOnce({
      records: copiedRecords(missed).map(record => record.event.seq === 19 ? { ...record, stripped: true as const } : record),
      cursor: 21,
    })
    source.interval.mockResolvedValue(copiedRecords([...turn, ...missed]))
    session.catchUpFromCopy(21)
    await vi.waitFor(() => {
      expect(windowEntries(session).some(entry => entry.type === 'event' && entry.stripped === true)).toBe(true)
    })
    mock.stream(FOLLOW, async () => { /* A generation kept waiting publishes nothing yet. */ })
    session.reviveFollow()

    await session.requireFullHistory()

    expect(source.interval).toHaveBeenCalledWith(SID, { fromSeq: 10, throughSeq: 21, full: true })
    expect(windowEntries(session).some(entry => entry.type === 'event' && entry.stripped === true)).toBe(false)
    expect(eventSeqs(session)).toEqual([...turn, ...missed].map(event => event.seq))
  })
})

/** Narrow a history result to its success branch (history returns the result union). */
function okPage(result: RemoteResult<SessionEventsPage>): SessionEventsPage {
  if (!result.ok) throw new Error(`fixture history failed: ${result.error.code}`)
  return result.value
}

describe('window pages and warm suspension', () => {
  it('tracks one opening page whose byte cache measures at idle time', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.open()

    expect(session.pages()).toEqual([expect.objectContaining({ from: 10, to: 15, viewedAt: null })])
    const expected = windowEntries(session)
      .map(entry => JSON.stringify(entry.event).length)
      .reduce((sum, size) => sum + size, 0)
    await vi.waitFor(() => { expect(session.bytes()).toBe(expected) })
    expect(session.pages()[0]).toMatchObject({ bytes: expected })
  })

  it('stamps pages the reader reports as viewed and keeps the viewport', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.open()

    expect(session.viewedRange()).toBeUndefined()
    session.markViewed(SessionSeq(12), SessionSeq(15))
    const stamped = session.pages()[0]
    expect(stamped).toMatchObject({ from: 10, to: 15 })
    expect(typeof stamped?.viewedAt).toBe('number')
    expect(session.viewedRange()).toEqual({ from: 12, to: 15 })
  })

  it('prepends an older page and trims it from the head without the evicted events', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder()
    expect(session.pages()).toHaveLength(2)

    session.markViewed(SessionSeq(0), SessionSeq(5))
    expect(session.trimHead(1)).toBe(true)
    expect(session.getSnapshot()).toMatchObject({ hasMore: true })
    expect(eventSeqs(session)).toEqual(newer.map(event => event.seq))
    expect(session.pages()).toEqual([expect.objectContaining({ from: 6, to: 11, viewedAt: null })])
  })

  it('pages back from the new head after a trim and stamps the pages the reader loaded', async ({ mock, start }) => {
    const oldest = plainTurn(SessionSeq(0), 0, '最早问', '最早答')
    const older = plainTurn(SessionSeq(6), 1, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(12), 2, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(request =>
      request.beforeSeq === 12 ? history(older, true) : history(oldest)))
    await session.open()
    expect(session.pages()).toEqual([expect.objectContaining({ from: 12, loadedAt: null })])
    await session.loadOlder()
    expect(session.pages()[0]).toMatchObject({ from: 6, to: 11 })
    expect(typeof session.pages()[0]?.loadedAt).toBe('number')

    expect(session.trimHead(1)).toBe(true)
    expect(eventSeqs(session)).toEqual(newer.map(event => event.seq))
    await session.loadOlder()
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    await session.loadOlder()
    expect(eventSeqs(session)).toEqual([...oldest, ...older, ...newer].map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({ hasMore: false })
  })

  it('blocks trimming while an older page is loading', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    await session.open()

    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    const loading = session.loadOlder()
    expect(session.trimHead(1)).toBe(false)
    gate.resolve(history(older))
    await loading
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
  })

  it('blocks trimming while an arrived older page awaits consumption', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    expect(session.trimHead(1)).toBe(false)
    expect(session.consumeOlder()).toBe(true)
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
  })

  it('accounts one page from the new head after buffering older entries, and trimming releases the buffer', async ({ mock, start }) => {
    const all = turns(60)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    await session.open()
    session.bufferOlder()
    const head = eventSeqs(session)[0]
    expect(session.pages()).toEqual([expect.objectContaining({ from: head, to: all.at(-1)!.seq, loadedAt: null })])

    expect(session.trimHead(1)).toBe(true)
    expect(eventSeqs(session)).toEqual([])
    const tail = all.slice(-6)
    mock.remote.session.page.mockImplementation(pageRule(history(tail, true)))
    await session.loadOlder()
    // The buffer ended where the trimmed window began, so the page comes from the Host.
    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(eventSeqs(session)).toEqual(tail.map(event => event.seq))
  })

  it('joins an arrived older page to the window and drops a running load before suspending', async ({ mock, start }) => {
    const oldest = plainTurn(SessionSeq(0), 0, '最旧', '答')
    const older = plainTurn(SessionSeq(6), 1, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(12), 2, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementationOnce(pageRule(history(older, true)))
    await session.open()
    await session.loadOlder({ deferConsumption: true })
    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    await session.suspendFollow()
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
    expect(session.getSnapshot().historyLoadStatus).toBe('idle')

    mock.stream(FOLLOW, async () => { /* A generation kept waiting publishes nothing yet. */ })
    session.reviveFollow()
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    const loading = session.loadOlder()
    await session.suspendFollow()
    expect(session.getSnapshot().historyLoadStatus).toBe('idle')
    gate.resolve(history(oldest))
    await loading
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
  })

  it('drops the digests of turns fully below a trim and keeps the rest', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const olderDigest: StepDigest = {
      turn: 0, step: 1, startSeq: 2, endSeq: 5, elided: 3, steps: 1, calls: 0,
      filePaths: [], added: 0, removed: 0, elapsedMs: 0, inputTokens: 0, outputTokens: 0,
    }
    const keepDigest: StepDigest = {
      turn: 1, step: 1, startSeq: 8, endSeq: 10, elided: 1, steps: 1, calls: 0,
      filePaths: [], added: 0, removed: 0, elapsedMs: 0, inputTokens: 0, outputTokens: 0,
    }
    const session = await sessionBench(mock, start, SID, { stepDetail: 'collapsed' })
    mock.stream(FOLLOW, followScript({ ok: true, value: { ...okPage(history(newer, true)), digests: [keepDigest] } }))
    mock.remote.session.page.mockImplementation(pageRule({ ok: true, value: { ...okPage(history(older)), digests: [olderDigest] } }))
    await session.open()
    await session.loadOlder()
    expect(session.getSnapshot().stepDigests.has(0)).toBe(true)

    expect(session.trimHead(1)).toBe(true)
    expect(session.getSnapshot().stepDigests.has(0)).toBe(false)
    expect(session.getSnapshot().stepDigests.get(1)).toEqual([keepDigest])
    expect(session.getSnapshot().stepAccounts.get(1)).toEqual([keepDigest])
  })

  it('blocks trimming while a jump loop pages backwards', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()

    const gate = Promise.withResolvers<RemoteResult<SessionEventsPage>>()
    mock.remote.session.page.mockReturnValueOnce(gate.promise)
    const jump = session.loadThrough(SessionSeq(0))
    expect(session.trimHead(1)).toBe(false)
    gate.resolve(history(older))
    await jump
    expect(session.trimHead(0)).toBe(false)
  })

  it('suspends the follow with the window intact and revives it as one resumed opening', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.open()
    const held = windowEntries(session)
    const revision = session.eventSource.getSnapshot().revision

    await session.suspendFollow()
    // The held window is untouched, and a repeated suspension is idempotent.
    await session.suspendFollow()
    expect(windowEntries(session)).toEqual(held)
    expect(session.getSnapshot()).toMatchObject({ openState: 'open' })

    mock.stream(FOLLOW, async () => { /* A generation kept waiting publishes nothing yet. */ })
    session.reviveFollow()
    expect(mock.log.requests(FOLLOW)).toHaveLength(2)
    const [first, second] = mock.log.requests(FOLLOW)
    expect(first).not.toHaveProperty('resume')
    expect(second).toMatchObject({
      address: ADDRESS,
      resume: { afterSeq: 15, link: linkFor(15) },
    })
    expect(session.eventSource.getSnapshot().revision).toBe(revision)
    expect(windowEntries(session)).toEqual(held)
  })

  it('revives a window trimmed while suspended and pages back from its new head', async ({ mock, start }) => {
    const older = plainTurn(SessionSeq(0), 0, '旧问', '旧答')
    const newer = plainTurn(SessionSeq(6), 1, '新问', '新答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(newer, true)))
    mock.remote.session.page.mockImplementation(pageRule(history(older)))
    await session.open()
    await session.loadOlder()

    await session.suspendFollow()
    expect(session.trimHead(1)).toBe(true)
    mock.stream(FOLLOW, async () => { /* A generation kept waiting publishes nothing yet. */ })
    session.reviveFollow()
    await session.loadOlder()
    expect(eventSeqs(session)).toEqual([...older, ...newer].map(event => event.seq))
  })

  it('reviveFollow is a no-op while the follow is live', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(turn)))
    await session.open()

    const revision = session.eventSource.getSnapshot().revision
    session.reviveFollow()
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
    expect(session.eventSource.getSnapshot().revision).toBe(revision)
  })

  it('offers no resume without a linked held record, so revival takes a snapshot', async ({ mock, start }) => {
    const turn = plainTurn(SessionSeq(10), 3, '问', '答')
    const unlinked = (result: RemoteResult<SessionEventsPage>): RemoteResult<SessionEventsPage> =>
      !result.ok ? result : {
        ok: true,
        value: {
          ...result.value,
          records: result.value.records.map(({ type, event, turnUsage }) =>
            ({ type, event, ...(turnUsage === undefined ? {} : { turnUsage }) })),
        },
      }
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(unlinked(history(turn))))
    await session.open()

    mock.stream(FOLLOW, async ([request], stream) => {
      const follow = request as SessionFollowRequest
      expect(follow.resume).toBeUndefined()
      stream.push(followSnapshot(okPage(history(turn)), follow))
    })
    await session.suspendFollow()
    session.reviveFollow()
    await vi.waitFor(() => {
      expect(mock.log.requests(FOLLOW)).toHaveLength(2)
    })
    expect(session.eventSource.getSnapshot().entries).toHaveLength(turn.length)
  })
})
