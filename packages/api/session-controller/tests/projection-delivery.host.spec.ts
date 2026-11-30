/**
 * Versioned projection delivery on the Host: splice and whole-value control
 * frames, the Session log chain link on the last frame of each event, and
 * control blocks, follow openings and projections reads stated relative to
 * the version a requester holds.
 */

import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { SESSION_LOG_CHAIN_TAG, SessionLogLink, type SessionLogChain } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { SessionControlController } from '../src/control.ts'
import { HistoryController } from '../src/history/controller.ts'
import { ProjectionChanges } from '../src/projection-changes.ts'
import { WebController } from '../src/web/controller.ts'
import type {
  SessionChainLink,
  SessionControlBaseline,
  SessionControlFrame,
  SessionControlRequest,
  SessionFollowFrame,
  SessionProjectionBaseline,
  SessionProjectionValues,
  SessionProjectionsHeld,
} from '../src/types.ts'
import { installSessionReadTestServices, testSessionPersistence } from './test-remote.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Texts of every user message, oldest first; a text starting with `!` replaces the first. */
    'test/delivery-texts': readonly string[]
    /** Number of user messages. */
    'test/delivery-count': number
    /** Text of the newest user message starting with `#`, or null before one. */
    'test/delivery-mark': string | null
  }
}

type ChangeFrame = Exclude<SessionControlFrame, { readonly type: 'baseline' }>
type Opening = Extract<SessionFollowFrame, { readonly type: 'snapshot' | 'resumed' }>

const textOf = (event: SessionEvent<'user/message'>): string =>
  (event.data.content[0] as { readonly text: string }).text

/** An array value: one event appends to it or, for a `!` text, replaces its first element. */
const textsUnit = () => ({
  key: 'test/delivery-texts',
  stateSchema: z.array(z.string()).readonly(),
  init: () => [],
  apply: (state, event) => {
    if (event.type !== 'user/message') return state
    const text = textOf(event)
    return text.startsWith('!') ? [text, ...state.slice(1)] : [...state, text]
  },
  wire: { viewSchema: z.array(z.string()).readonly(), view: state => state },
  stateVersion: 1,
}) satisfies ProjectionDefinition<'test/delivery-texts', readonly string[]>

/** A scalar value that changes with every user message. */
const countUnit = () => ({
  key: 'test/delivery-count',
  stateSchema: z.number(),
  init: () => 0,
  apply: (state, event) => (event.type === 'user/message' ? state + 1 : state),
  wire: { viewSchema: z.number(), view: state => state },
  stateVersion: 1,
}) satisfies ProjectionDefinition<'test/delivery-count', number>

/** A value that changes only on a `#` text, so most events leave it unchanged. */
const markUnit = () => ({
  key: 'test/delivery-mark',
  stateSchema: z.string().nullable(),
  init: () => null,
  apply: (state, event) => (event.type === 'user/message' && textOf(event).startsWith('#') ? textOf(event) : state),
  wire: { viewSchema: z.string().nullable(), view: state => state },
  stateVersion: 1,
}) satisfies ProjectionDefinition<'test/delivery-mark', string | null>

/** The chain double's link at one seq: a hash of the seq, so expectations never read the code under test. */
function testLink(seq: number): SessionChainLink {
  return createHash('sha256').update(String(seq)).digest('hex') as SessionChainLink
}

/** The link at one seq of a log whose stored bytes differ from the chain double's. */
function rewrittenLink(seq: number): SessionChainLink {
  return createHash('sha256').update(`rewritten ${String(seq)}`).digest('hex') as SessionChainLink
}

const contexts: Context[] = []
const scratchRoots: string[] = []
afterEach(async () => {
  try {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  } finally {
    await Promise.all(scratchRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  }
})

interface Harness {
  readonly ctx: Context
  readonly control: SessionControlController
  readonly web: WebController
  readonly history: HistoryController
  readonly session: Session
  /** Append one user message and return its seq. */
  readonly say: (text: string, target?: Session) => number
  /**
   * Decide which seqs the chain double links. The default links every seq of
   * the live log; a number caps the linked length, as a backend that has not
   * routed the newest event does.
   */
  readonly setLinked: (linked: number | undefined | 'none') => void
  /** Replace the chain double's links, as a log with different stored bytes has. */
  readonly relink: (linkAt: (seq: number) => string) => void
  /** Declare one stored Session that is not live, with the chain of its stored lines. */
  readonly store: (header: SessionHeader, events: readonly SessionEvent[], chain: SessionLogChain) => void
  /** Open a control stream and read its baseline. */
  readonly open: (request?: SessionControlRequest) => Promise<{
    readonly baseline: SessionControlBaseline
    /** Read the next `count` change frames. */
    readonly frames: (count: number) => Promise<ChangeFrame[]>
  }>
  /** Read the opening of one follow of `sessionId` and close it. */
  readonly opening: (sessionId: SessionId, held?: SessionProjectionsHeld, resume?: boolean) => Promise<Opening>
}

async function harness(): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await installSessionReadTestServices(ctx)
  await ctx.sessionProjections.register(textsUnit())
  await ctx.sessionProjections.register(countUnit())
  await ctx.sessionProjections.register(markUnit())
  let linked: number | undefined | 'none'
  let linkAt = (seq: number): string => testLink(seq)
  const chainOf = (session: Session): SessionLogChain | undefined => {
    if (linked === 'none') return undefined
    const length = linked ?? session.seq
    return { length, linkAt: (seq: number) => (0 <= seq && seq < length ? SessionLogLink(linkAt(seq)) : undefined) }
  }
  let stored: { header: SessionHeader; events: readonly SessionEvent[]; chain: SessionLogChain } | undefined
  ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
    liveChain: (id: SessionId) => {
      const live = ctx.sessions.get(id)
      return live === undefined ? undefined : chainOf(live)
    },
    list: () => Promise.resolve(stored === undefined ? [] : [stored.header]),
    inspect: id => Promise.resolve(stored?.header.id === id
      ? { meta: stored.header, events: stored.events, chain: stored.chain }
      : undefined),
  }) as never)
  const changes = new ProjectionChanges()
  const control = new SessionControlController(ctx, changes)
  const history = new HistoryController(ctx)
  const web = new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() }, 1000, changes)
  const session = ctx.sessions.create(SessionId('delivery-session'), { meta: { cwd: '/workspace' } })
  const aborts: AbortController[] = []
  ctx.effect(() => () => { for (const abort of aborts) abort.abort() }, 'projection-delivery spec streams')
  return {
    ctx,
    control,
    web,
    history,
    session,
    say: (text, target = session) => target.append('user/message', createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq,
    setLinked: (next) => { linked = next },
    relink: (next) => { linkAt = next },
    store: (header, events, chain) => { stored = { header, events, chain } },
    open: async (request = {}) => {
      const abort = new AbortController()
      aborts.push(abort)
      const iterator = control.control(request, abort.signal)[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done === true || first.value.type !== 'baseline') throw new Error('the control stream opened without a baseline')
      return {
        baseline: first.value.value,
        frames: async (count) => {
          const frames: ChangeFrame[] = []
          while (frames.length < count) {
            const next = await iterator.next()
            if (next.done === true || next.value.type === 'baseline') throw new Error('the control stream ended early')
            frames.push(next.value)
          }
          return frames
        },
      }
    },
    opening: async (sessionId, held, resume = false) => {
      const abort = new AbortController()
      const iterator = web.follow({
        address: { kind: 'session', sessionId },
        ...(held === undefined ? {} : { projections: held }),
        ...(resume && held !== undefined ? { resume: { afterSeq: held.asOfSeq, link: held.link } } : {}),
      }, abort.signal)[Symbol.asyncIterator]()
      try {
        const first = await iterator.next()
        if (first.done === true || (first.value.type !== 'snapshot' && first.value.type !== 'resumed')) {
          throw new Error('the follow did not start with an opening')
        }
        return first.value
      } finally {
        abort.abort()
        await iterator.return?.()
      }
    },
  }
}

/** The version a requester holds after applying `block`. */
function versionOf(block: SessionProjectionBaseline | undefined): SessionProjectionsHeld {
  if (block?.link === undefined) throw new Error('the block carries no link')
  return { asOfSeq: block.asOfSeq, link: block.link }
}

/** The context's session-list annotation projection, whose timestamp value this spec does not pin. */
const LIST_METADATA_KEY = 'sessionListMetadata'

/** One block without the keys other registered projections contribute. */
function withoutListProjection(block: SessionProjectionBaseline | undefined): SessionProjectionBaseline | undefined {
  if (block === undefined) return undefined
  return {
    ...block,
    values: Object.fromEntries(
      Object.entries(block.values).filter(([key]) => key !== LIST_METADATA_KEY),
    ) as SessionProjectionValues,
    ...(block.retained === undefined ? {} : { retained: block.retained.filter(key => key !== LIST_METADATA_KEY) }),
  }
}

/** One change frame without the entries other registered projections contribute. */
function testChangeFrame(frame: ChangeFrame): ChangeFrame {
  return {
    type: 'projection',
    sessionId: frame.sessionId,
    seq: frame.seq,
    ...(Object.hasOwn(frame, 'link') ? { link: frame.link } : {}),
    changes: frame.changes.filter(change => change.key !== LIST_METADATA_KEY),
  }
}

/** One projections read without the keys other registered projections contribute. */
function testRead(result: Awaited<ReturnType<HistoryController['projections']>>): unknown {
  return result?.kind === 'sequenced'
    ? { ...result, values: Object.fromEntries(Object.entries(result.values).filter(([key]) => key !== LIST_METADATA_KEY)) }
    : result
}

describe('control change frames', () => {
  it('sends an array change as a splice to a delta stream and whole to every other stream', async () => {
    const h = await harness()
    const delta = await h.open({ delta: true })
    const plain = await h.open()

    const first = h.say('a')
    const second = h.say('b')

    // The first change this process observes has no earlier value to change.
    expect((await delta.frames(1)).map(testChangeFrame)).toEqual([
      {
        type: 'projection', sessionId: h.session.id, seq: first,
        changes: [{ key: 'test/delivery-texts', val: ['a'] }, { key: 'test/delivery-count', val: 1 }],
        link: testLink(first),
      },
    ])
    expect((await delta.frames(1)).map(testChangeFrame)).toEqual([
      {
        type: 'projection', sessionId: h.session.id, seq: second,
        changes: [
          { key: 'test/delivery-texts', base: first, length: 1, start: 1, items: ['b'] },
          { key: 'test/delivery-count', val: 2 },
        ],
        link: testLink(second),
      },
    ])
    expect((await plain.frames(1)).map(testChangeFrame)).toEqual([
      {
        type: 'projection', sessionId: h.session.id, seq: first,
        changes: [{ key: 'test/delivery-texts', val: ['a'] }, { key: 'test/delivery-count', val: 1 }],
        link: testLink(first),
      },
    ])
    expect((await plain.frames(1)).map(testChangeFrame)).toEqual([
      {
        type: 'projection', sessionId: h.session.id, seq: second,
        changes: [{ key: 'test/delivery-texts', val: ['a', 'b'] }, { key: 'test/delivery-count', val: 2 }],
        link: testLink(second),
      },
    ])
  })

  it('sends a whole value when the new array keeps no leading element', async () => {
    const h = await harness()
    h.say('a')
    h.say('b')
    const delta = await h.open({ delta: true })

    const seq = h.say('!replaced')

    expect(testChangeFrame((await delta.frames(1))[0] as ChangeFrame)).toEqual({
      type: 'projection', sessionId: h.session.id, seq,
      changes: [{ key: 'test/delivery-texts', val: ['!replaced', 'b'] }, { key: 'test/delivery-count', val: 3 }],
      link: testLink(seq),
    })
  })

  it('links each event\'s one frame, whichever entry kinds it carries', async () => {
    const h = await harness()
    await h.ctx.sessionProjections.register({ ...textsUnit(), key: 'test/texts-late' } as never)
    h.say('a')
    const delta = await h.open({ delta: true })
    const plain = await h.open()

    const first = h.session.seq - 1
    const seq = h.say('b')

    // Registration order is the entry order: texts, count, then the array registered last.
    expect((await delta.frames(1)).map(testChangeFrame)).toEqual([
      {
        type: 'projection', sessionId: h.session.id, seq, link: testLink(seq),
        changes: [
          { key: 'test/delivery-texts', base: first, length: 1, start: 1, items: ['b'] },
          { key: 'test/delivery-count', val: 2 },
          { key: 'test/texts-late', base: first, length: 1, start: 1, items: ['b'] },
        ],
      },
    ])
    expect((await plain.frames(1)).map(testChangeFrame)).toEqual([
      {
        type: 'projection', sessionId: h.session.id, seq, link: testLink(seq),
        changes: [
          { key: 'test/delivery-texts', val: ['a', 'b'] },
          { key: 'test/delivery-count', val: 2 },
          { key: 'test/texts-late', val: ['a', 'b'] },
        ],
      },
    ])
  })

  it('links each event\'s one frame when several events queue before the stream is read', async () => {
    const h = await harness()
    const other = h.ctx.sessions.create(SessionId('other-session'), { meta: { cwd: '/workspace' } })
    const stream = await h.open({ delta: true })

    const first = h.say('a')
    const elsewhere = h.say('x', other)
    const second = h.say('b')

    // One frame per event, in event order; each is its event's last frame and carries its link.
    expect((await stream.frames(3)).map(frame => [frame.sessionId, frame.seq, frame.link])).toEqual([
      [h.session.id, first, testLink(first)],
      [other.id, elsewhere, testLink(elsewhere)],
      [h.session.id, second, testLink(second)],
    ])
  })

  it('links the last frame of an event when another Session appends during its dispatch', async () => {
    const h = await harness()
    const other = h.ctx.sessions.create(SessionId('other-session'), { meta: { cwd: '/workspace' } })
    const stream = await h.open({ delta: true })
    // Registered after the control stream's listener: its append commits between the event's
    // unit drives and the event-level listener that frames the change, so the nested event's
    // frame is queued first and the appended-in-dispatch event's frame still carries its link.
    let nested: number | undefined
    h.ctx.sessionProjections.onChanged((session, key) => {
      if (session === h.session && key === 'test/delivery-texts') nested = h.say('x', other)
    })

    const seq = h.say('a')

    expect((await stream.frames(2)).map(frame => [frame.sessionId, frame.seq, frame.link])).toEqual([
      [other.id, nested, testLink(nested as number)],
      [h.session.id, seq, testLink(seq)],
    ])
  })

  it('reads a frame link when the frame leaves the queue, and omits it when the chain does not cover the seq', async () => {
    const h = await harness()
    const stream = await h.open({ delta: true })

    // The backend has not linked the event yet when its frame is queued.
    h.setLinked(0)
    const first = h.say('a')
    h.setLinked(undefined)
    expect((await stream.frames(1)).map(frame => [frame.seq, frame.link])).toEqual([[first, testLink(first)]])

    // Still unlinked when the frame leaves: no frame claims a link.
    h.setLinked(first + 1)
    h.say('b')
    expect((await stream.frames(1)).map(frame => Object.hasOwn(frame, 'link'))).toEqual([false])

    h.setLinked('none')
    h.say('c')
    expect((await stream.frames(1)).map(frame => Object.hasOwn(frame, 'link'))).toEqual([false])
  })

  it('links the frame announcing the values of a Session that becomes live', async () => {
    const h = await harness()
    h.say('a')
    const stream = await h.open({ delta: true })

    const later = h.ctx.sessions.create(SessionId('later-session'), {
      meta: { cwd: '/workspace' }, seed: [...h.session.ownEvents()],
    })

    const cut = later.seq - 1
    expect((await stream.frames(1)).map(testChangeFrame)).toEqual([
      {
        type: 'projection', sessionId: later.id, seq: cut, link: testLink(cut),
        changes: [
          { key: 'test/delivery-texts', val: ['a'] },
          { key: 'test/delivery-count', val: 1 },
          { key: 'test/delivery-mark', val: null },
        ],
      },
    ])
    // Announced values are not observed changes: the Session's first array change is whole.
    const seq = h.say('b', later)
    expect(testChangeFrame((await stream.frames(1))[0] as ChangeFrame)).toEqual({
      type: 'projection', sessionId: later.id, seq, link: testLink(seq),
      changes: [{ key: 'test/delivery-texts', val: ['a', 'b'] }, { key: 'test/delivery-count', val: 2 }],
    })
  })

  it('sends no link for a frame whose Session was replaced under the same id before the frame left the queue', async () => {
    const h = await harness()
    h.say('a')
    h.say('b')
    h.say('c')
    const scope = h.ctx.plugin({
      name: 'replaced-session',
      inject: ['sessions'],
      apply: (inner: Context) => { inner.sessions.create(SessionId('replaced'), { meta: { cwd: '/workspace' } }) },
    })
    await scope
    const stream = await h.open({ delta: true })
    const replaced = h.ctx.sessions.get(SessionId('replaced')) as Session
    h.say('x', replaced)
    h.say('y', replaced)

    // The two events' frames are still queued when another log becomes live under
    // the id; its chain covers their seqs but the queued frames carry no link of it.
    await scope.dispose()
    const again = h.ctx.sessions.create(SessionId('replaced'), {
      meta: { cwd: '/workspace' }, seed: [...h.session.ownEvents()],
    })

    const cut = again.seq - 1
    expect((await stream.frames(3)).map(frame => [frame.seq, frame.link])).toEqual([
      [0, undefined], [1, undefined],
      // The new Session's announced values carry the link of its own log.
      [cut, testLink(cut)],
    ])
  })

  it('drops a disposed Session from the record, so a same-id Session starts with a whole value', async () => {
    const h = await harness()
    const scope = h.ctx.plugin({
      name: 'short-lived-session',
      inject: ['sessions'],
      apply: (inner: Context) => { inner.sessions.create(SessionId('short-lived'), { meta: { cwd: '/workspace' } }) },
    })
    await scope
    const stream = await h.open({ delta: true })
    const live = (): Session => {
      const session = h.ctx.sessions.get(SessionId('short-lived'))
      if (session === undefined) throw new Error('the short-lived Session is not live')
      return session
    }
    h.say('a', live())
    h.say('b', live())
    expect((await stream.frames(2)).map(frame => frame.changes.some(change => 'base' in change))).toEqual([false, true])

    await scope.dispose()
    expect(h.ctx.sessions.get(SessionId('short-lived'))).toBeUndefined()
    const again = h.ctx.sessions.create(SessionId('short-lived'), { meta: { cwd: '/workspace' } })
    const first = h.say('a', again)
    const second = h.say('b', again)

    // Without the drop, the first frame would carry a splice of the earlier Session's value.
    const sent = await stream.frames(2)
    expect(testChangeFrame(sent[0] as ChangeFrame)).toEqual({
      type: 'projection', sessionId: again.id, seq: first,
      changes: [{ key: 'test/delivery-texts', val: ['a'] }, { key: 'test/delivery-count', val: 1 }],
      link: testLink(first),
    })
    const next = testChangeFrame(sent[1] as ChangeFrame)
    expect({ type: next.type, seq: next.seq }).toEqual({ type: 'projection', seq: second })
    expect(next.changes.find(change => change.key === 'test/delivery-texts')).toMatchObject({
      base: first, length: 1, start: 1, items: ['b'],
    })
  })
})

describe('control frames over a real JSONL log', () => {
  /** Links of a stored log's event lines, computed from the file bytes: the header, then every event line. */
  async function storedLinks(root: string): Promise<string[]> {
    const logs: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) await walk(join(dir, entry.name))
        else if (entry.name.endsWith('.jsonl')) logs.push(join(dir, entry.name))
      }
    }
    await walk(root)
    expect(logs).toHaveLength(1)
    const [headerLine, ...eventLines] = (await readFile(logs[0] as string, 'utf8')).split('\n').slice(0, -1)
    if (headerLine === undefined) throw new Error('the stored log lacks a header line')
    let previous = createHash('sha256').update(SESSION_LOG_CHAIN_TAG, 'utf8').update(headerLine, 'utf8').digest()
    return eventLines.map((line) => {
      previous = createHash('sha256').update(previous).update(line, 'utf8').digest()
      return previous.toString('hex')
    })
  }

  it('carries the link of the stored line the backend writes after the frames were queued', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-projection-delivery-'))
    scratchRoots.push(scratch)
    const root = join(scratch, 'logs')
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    // Mounted after the projection registry, so the backend links each event after its frames are queued.
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await installSessionReadTestServices(ctx)
    await ctx.sessionProjections.register(textsUnit())
    await ctx.sessionProjections.register(countUnit())
    const control = new SessionControlController(ctx, new ProjectionChanges())
    const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
    await ctx.sessionPersistence.create(session.header)
    const abort = new AbortController()
    const iterator = control.control({ delta: true }, abort.signal)[Symbol.asyncIterator]()
    try {
      await iterator.next()
      const say = (text: string): number => session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user' },
      }), { surfaceOp: 'append' }).seq
      const first = say('héllo')
      const second = say('wörld')
      const frames: ChangeFrame[] = []
      while (frames.length < 2) {
        const next = await iterator.next()
        if (next.done === true || next.value.type === 'baseline') throw new Error('the control stream ended early')
        frames.push(next.value)
      }
      await ctx.sessions.flush(session)

      const links = await storedLinks(root)
      expect(frames.map(frame => [frame.seq, frame.link])).toEqual([
        [first, links[first]],
        [second, links[second]],
      ])
      expect((frames[1]?.changes ?? []).filter(change => change.key !== LIST_METADATA_KEY)).toEqual([
        { key: 'test/delivery-texts', base: first, length: 1, start: 1, items: ['wörld'] },
        { key: 'test/delivery-count', val: 2 },
      ])
      expect(links[second]).toMatch(/^[0-9a-f]{64}$/)
    } finally {
      abort.abort()
      await iterator.return?.()
    }
  })
})

describe('control baselines relative to held versions', () => {
  it('lists the keys a delta requester holds and sends the values that changed since', async () => {
    const h = await harness()
    h.say('#one')
    const held = versionOf((await h.open({ delta: true })).baseline.projections[h.session.id])
    const cut = h.say('b')

    const { baseline } = await h.open({ delta: true, known: [{ sessionId: h.session.id, ...held }] })

    // `test/delivery-mark` last changed at the held seq; the other two changed after it.
    expect(baseline.retained).toBeUndefined()
    expect(withoutListProjection(baseline.projections[h.session.id])).toEqual({
      asOfSeq: cut, link: testLink(cut), values: { 'test/delivery-texts': ['#one', 'b'], 'test/delivery-count': 2 }, retained: ['test/delivery-mark'],
    })
  })

  it('sends a whole block for a key the Host has not observed changing', async () => {
    const h = await harness()
    h.say('a')
    // A value computed before this record began, as after a Host restart.
    const fresh = new SessionControlController(h.ctx, new ProjectionChanges())
    const read = async (request: SessionControlRequest): Promise<SessionControlBaseline> => {
      const abort = new AbortController()
      const iterator = fresh.control(request, abort.signal)[Symbol.asyncIterator]()
      try {
        const first = await iterator.next()
        if (first.done === true || first.value.type !== 'baseline') throw new Error('no baseline')
        return first.value.value
      } finally {
        abort.abort()
        await iterator.return?.()
      }
    }
    const held = versionOf((await read({ delta: true })).projections[h.session.id])
    const cut = h.say('b')

    const baseline = await read({ delta: true, known: [{ sessionId: h.session.id, ...held }] })

    // `test/delivery-mark` never changed in this process, so nothing shows the requester's value is current.
    expect(withoutListProjection(baseline.projections[h.session.id])).toEqual({
      asOfSeq: cut, link: testLink(cut), values: { 'test/delivery-texts': ['a', 'b'], 'test/delivery-count': 2, 'test/delivery-mark': null },
    })
  })

  it('keeps the Session identity form at the same cut, with or without delta', async () => {
    const h = await harness()
    h.say('a')
    const held = versionOf((await h.open()).baseline.projections[h.session.id])
    const known = [{ sessionId: h.session.id, ...held }]

    for (const request of [{ known }, { known, delta: true as const }]) {
      const { baseline } = await h.open(request)
      expect(baseline.projections[h.session.id]).toBeUndefined()
      expect(baseline.retained).toEqual([h.session.id])
    }
  })

  it('sends whole blocks without delta, for a broken link, and for a cut past the log', async () => {
    const h = await harness()
    h.say('#one')
    const held = versionOf((await h.open()).baseline.projections[h.session.id])
    const cut = h.say('b')
    const whole = { asOfSeq: cut, link: testLink(cut), values: { 'test/delivery-texts': ['#one', 'b'], 'test/delivery-count': 2, 'test/delivery-mark': '#one' } }

    const withoutDelta = await h.open({ known: [{ sessionId: h.session.id, ...held }] })
    expect(withoutListProjection(withoutDelta.baseline.projections[h.session.id])).toEqual(whole)

    const brokenLink = await h.open({
      delta: true, known: [{ sessionId: h.session.id, asOfSeq: held.asOfSeq, link: testLink(99) }],
    })
    expect(withoutListProjection(brokenLink.baseline.projections[h.session.id])).toEqual(whole)

    const pastTheLog = await h.open({
      delta: true, known: [{ sessionId: h.session.id, asOfSeq: cut + 5, link: testLink(cut + 5) }],
    })
    expect(withoutListProjection(pastTheLog.baseline.projections[h.session.id])).toEqual(whole)

    const unknownSession = await h.open({ delta: true, known: [{ sessionId: SessionId('gone'), ...held }] })
    expect(withoutListProjection(unknownSession.baseline.projections[h.session.id])).toEqual(whole)
  })

  it('sends a whole block when the log has different stored bytes at the held seq', async () => {
    const h = await harness()
    h.say('#one')
    const held = versionOf((await h.open({ delta: true })).baseline.projections[h.session.id])
    const cut = h.say('b')
    h.relink(rewrittenLink)

    const { baseline } = await h.open({ delta: true, known: [{ sessionId: h.session.id, ...held }] })

    expect(withoutListProjection(baseline.projections[h.session.id])).toEqual({
      asOfSeq: cut, link: rewrittenLink(cut),
      values: { 'test/delivery-texts': ['#one', 'b'], 'test/delivery-count': 2, 'test/delivery-mark': '#one' },
    })
  })
})

describe('follow openings relative to a held version', () => {
  it('carries the chain link at the cut of a whole block', async () => {
    const h = await harness()
    const cut = h.say('a')

    const opened = await h.opening(h.session.id)

    expect(opened.type).toBe('snapshot')
    expect(withoutListProjection(opened.projections)).toEqual({
      asOfSeq: cut, link: testLink(cut), values: { 'test/delivery-texts': ['a'], 'test/delivery-count': 1, 'test/delivery-mark': null },
    })
  })

  it('retains every key at the same cut, on a snapshot and on a resumed opening', async () => {
    const h = await harness()
    const cut = h.say('a')
    const held = { asOfSeq: cut, link: testLink(cut) }
    const empty = { asOfSeq: cut, link: testLink(cut), values: {}, retained: ['test/delivery-texts', 'test/delivery-count', 'test/delivery-mark'] }

    const snapshot = await h.opening(h.session.id, held)
    expect(snapshot.type).toBe('snapshot')
    expect(withoutListProjection(snapshot.projections)).toEqual(empty)

    const resumed = await h.opening(h.session.id, held, true)
    expect(resumed.type).toBe('resumed')
    expect(withoutListProjection(resumed.projections)).toEqual(empty)
  })

  it('retains below the cut only the keys whose observed last change the version holds', async () => {
    const h = await harness()
    // The record is fed by the control controller's change listener, which needs no open stream.
    const first = h.say('#one')
    const cut = h.say('b')

    const opened = await h.opening(h.session.id, { asOfSeq: first, link: testLink(first) }, true)

    expect(opened.type).toBe('resumed')
    expect(withoutListProjection(opened.projections)).toEqual({
      asOfSeq: cut, link: testLink(cut), values: { 'test/delivery-texts': ['#one', 'b'], 'test/delivery-count': 2 }, retained: ['test/delivery-mark'],
    })
  })

  it('sends whole values for a version the log does not confirm', async () => {
    const h = await harness()
    const first = h.say('#one')
    const cut = h.say('b')
    const whole = { asOfSeq: cut, link: testLink(cut), values: { 'test/delivery-texts': ['#one', 'b'], 'test/delivery-count': 2, 'test/delivery-mark': '#one' } }

    expect(withoutListProjection((await h.opening(h.session.id, { asOfSeq: first, link: testLink(99) })).projections)).toEqual(whole)
    expect(withoutListProjection((await h.opening(h.session.id, { asOfSeq: cut + 3, link: testLink(cut + 3) })).projections)).toEqual(whole)
    h.setLinked('none')
    expect(withoutListProjection((await h.opening(h.session.id, { asOfSeq: first, link: testLink(first) })).projections))
      .toEqual({ asOfSeq: cut, values: whole.values })
  })

  it('retains only at the same cut for a Session that is not live', async () => {
    const h = await harness()
    const id = SessionId('stored-session')
    const header: SessionHeader = { version: SESSION_FORMAT_VERSION, id, createdAt: 1, cwd: '/workspace', isSeeded: false }
    // The stored log's events come from a live Session with another id; the stored Session itself is never live.
    const template = h.ctx.sessions.create(SessionId('stored-template'), { meta: { cwd: '/workspace' } })
    h.say('#one', template)
    h.say('b', template)
    const events = [...template.ownEvents()]
    h.store(header, events, {
      length: events.length,
      linkAt: (seq: number) => (0 <= seq && seq < events.length ? SessionLogLink(testLink(seq)) : undefined),
    })
    const cut = events.length - 1
    const values = { 'test/delivery-texts': ['#one', 'b'], 'test/delivery-count': 2, 'test/delivery-mark': '#one' }

    expect(withoutListProjection((await h.opening(id)).projections)).toEqual({ asOfSeq: cut, link: testLink(cut), values })
    // The Host observed no change of a Session it only read, so an older version retains nothing.
    expect(withoutListProjection((await h.opening(id, { asOfSeq: 0, link: testLink(0) })).projections))
      .toEqual({ asOfSeq: cut, link: testLink(cut), values })
    expect(withoutListProjection((await h.opening(id, { asOfSeq: cut, link: testLink(cut) })).projections))
      .toEqual({ asOfSeq: cut, link: testLink(cut), values: {}, retained: Object.keys(values) })
    // A projections read of the stored Session carries the link of its stored log.
    expect(testRead(await h.history.projections({ sessionId: id }, new AbortController().signal)))
      .toEqual({ kind: 'sequenced', asOfSeq: cut, link: testLink(cut), values })
  })
})

describe('projections reads', () => {
  it('carries the chain link at the cut of a live Session', async () => {
    const h = await harness()
    const cut = h.say('a')
    const signal = new AbortController().signal

    const values = { 'test/delivery-texts': ['a'], 'test/delivery-count': 1, 'test/delivery-mark': null }
    expect(testRead(await h.history.projections({ sessionId: h.session.id }, signal))).toEqual({
      kind: 'sequenced', asOfSeq: cut, link: testLink(cut), values,
    })

    h.setLinked('none')
    expect(testRead(await h.history.projections({ sessionId: h.session.id }, signal))).toEqual({
      kind: 'sequenced', asOfSeq: cut, values,
    })
  })
})
