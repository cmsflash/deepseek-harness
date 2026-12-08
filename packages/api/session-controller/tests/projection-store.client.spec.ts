/**
 * Projection value store (push model; session-projection subsystem page:
 * docs/subsystems/session-projection.md): the higher-seq-wins rule among
 * sequenced writes (a stale baseline cannot overwrite a newer push frame; a
 * replayed frame cannot regress), cached list values yielding to every
 * sequenced write regardless of seq, capability absence as undefined,
 * generation invalidation, and the Session/manager wiring (tail-page seeding,
 * control-stream projection routing pre- and post-instantiation, the list
 * rows' title projection).
 */
import { describe, expect, onTestFinished, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import {
  createClientTest, type ClientTestFixtures, webApp,
} from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { ProjectionValueStore } from '../src/client/sessions/projection-store.ts'
import { SessionManager } from '../src/client/sessions/manager.ts'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import type { SessionChainLink, SessionProjectionsValue } from '../src/types.ts'
import { entries, plainTurn } from './event-script.client.ts'
import { sessionBench } from './remote/bench.client.ts'
import { FOLLOW, err, followScript, sessionWorld } from './remote/session.client.ts'

// Test-domain keys merged into the projection map (the Service Definition package's
// pure-type outlet), the same way domain host plugins merge theirs.
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    'test/marks': { marks: string[] }
    'test/list': string[]
  }
}

/** A distinct Session log chain link per seq; the Client never interprets one. */
function link(seq: number): SessionChainLink {
  return brandString<SessionChainLink>(seq.toString(16).padStart(64, '0'))
}

const SID = 'fk-s1' as SessionId
/** A Session talks through the Gateway client; its dependency cone is the Typert registry and the Connection. */
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
const it = createClientTest({ roster: API_ROSTER })
/** The first client boot pays the cold module transform of the api cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

function makeManager(mock: RemoteMock, remote: ClientTestFixtures['remote']): SessionManager {
  mock.load(sessionWorld)
  // Manager-routing cases never open a Session, so they do not need the broader Client Remote's $stream member.
  return new SessionManager(remote as unknown as SessionRemotes)
}

describe('Session projection value semantics', () => {
  it('exposes a watermark only for current Host-sequenced values', () => {
    const store = new ProjectionValueStore()
    expect(store.seqOf('inbox')).toBeUndefined()
    store.applyCached({ inbox: { 'next-turn': [], 'next-step': [] } })
    expect(store.seqOf('inbox')).toBeUndefined()
    store.apply('inbox', { 'next-turn': [], 'next-step': [] }, SessionSeq(4))
    store.apply('inbox', { 'next-turn': [], 'next-step': [] }, SessionSeq(2))
    expect(store.seqOf('inbox')).toBe(4)
    store.seed({ asOfSeq: SessionSeq(6), values: {} })
    expect(store.seqOf('inbox')).toBeUndefined()
  })

  it('reads undefined until a value lands (capability absence)', () => {
    const store = new ProjectionValueStore()
    expect(store.get('test/marks')).toBeUndefined()
    expect(store.faceOf('test/marks').getSnapshot()).toBeUndefined()
  })

  it('applies frames last-wins by seq: replayed and stale frames drop', () => {
    const store = new ProjectionValueStore()
    store.apply('test/marks', { marks: ['a'] }, SessionSeq(5))
    store.apply('test/marks', { marks: ['a', 'b'] }, SessionSeq(9))
    expect(store.get('test/marks')).toEqual({ marks: ['a', 'b'] })
    store.apply('test/marks', { marks: ['stale'] }, SessionSeq(5))
    store.apply('test/marks', { marks: ['equal'] }, SessionSeq(9))
    expect(store.get('test/marks')).toEqual({ marks: ['a', 'b'] })
  })

  it('a stale baseline can neither overwrite nor clear a newer frame; a fresh one reseeds and clears', () => {
    const store = new ProjectionValueStore()
    store.apply('test/marks', { marks: ['frame-20'] }, SessionSeq(20))
    // Stale cut: carried key loses to the newer frame; omitted key survives.
    store.seed({ asOfSeq: SessionSeq(10), values: { 'test/marks': { marks: ['baseline-10'] } } })
    expect(store.get('test/marks')).toEqual({ marks: ['frame-20'] })
    store.seed({ asOfSeq: SessionSeq(15), values: {} })
    expect(store.get('test/marks')).toEqual({ marks: ['frame-20'] })
    // Fresh cut: carried key reseeds…
    store.seed({ asOfSeq: SessionSeq(30), values: { 'test/marks': { marks: ['baseline-30'] } } })
    expect(store.get('test/marks')).toEqual({ marks: ['baseline-30'] })
    // …and an omitting fresh cut clears (capability absent as of the cut).
    store.seed({ asOfSeq: SessionSeq(40), values: {} })
    expect(store.get('test/marks')).toBeUndefined()
  })

  it('cached values fill empty keys only and never displace a sequenced row', () => {
    const store = new ProjectionValueStore()
    store.applyCached({ 'test/marks': { marks: ['cached'] }, title: 'Cached title' })
    expect(store.values()).toEqual({ 'test/marks': { marks: ['cached'] }, title: 'Cached title' })
    // A later cached view replaces an earlier one: neither carries a seq.
    store.applyCached({ title: 'Cached again' })
    expect(store.get('title')).toBe('Cached again')
    // Once a sequenced row exists, cached values for that key are ignored.
    store.apply('title', 'Pushed', SessionSeq(0))
    store.applyCached({ title: 'Cached late', 'test/marks': { marks: ['cached late'] } })
    expect(store.get('title')).toBe('Pushed')
    expect(store.get('test/marks')).toEqual({ marks: ['cached late'] })
  })

  it('lets a persisted-checkpoint view of a new generation replace the values an earlier one sequenced', () => {
    const store = new ProjectionValueStore()
    store.apply('title', 'Frame title', SessionSeq(4))
    store.applyCached({ title: 'First view', 'test/marks': { marks: ['first'] } })
    expect(store.get('title')).toBe('Frame title')

    store.beginGeneration()
    store.applyCached({ title: 'Checkpoint title' })
    expect(store.get('title')).toBe('Checkpoint title')
    // The view is the complete statement about the Session: a key it omits no
    // longer survives from the earlier view.
    expect(store.get('test/marks')).toBeUndefined()

    store.beginGeneration()
    store.apply('title', 'Fresh frame', SessionSeq(9))
    store.applyCached({ title: 'Older view' })
    expect(store.get('title')).toBe('Fresh frame')
  })

  it('every sequenced write outranks a cached row regardless of seq', () => {
    const store = new ProjectionValueStore()
    store.applyCached({ 'test/marks': { marks: ['cached'] }, title: 'Cached title', schedule: [] })
    // A frame at the lowest cursor still replaces the cached value.
    store.apply('title', 'Frame at -1', -1)
    expect(store.get('title')).toBe('Frame at -1')
    // A baseline discards every cached row first: the carried key lands at its
    // cut, the omitted keys clear even though a cached row has no seq to compare.
    store.seed({ asOfSeq: SessionSeq(2), values: { 'test/marks': { marks: ['baseline-2'] } } })
    expect(store.values()).toEqual({ 'test/marks': { marks: ['baseline-2'] } })
    // The same baseline rule keeps protecting newer sequenced rows.
    store.apply('title', 'Frame at 9', SessionSeq(9))
    store.applyCached({ title: 'Cached late' })
    store.seed({ asOfSeq: SessionSeq(5), values: { 'test/marks': { marks: ['baseline-5'] } } })
    expect(store.values()).toEqual({ 'test/marks': { marks: ['baseline-5'] }, title: 'Frame at 9' })
  })

  it('notifies faces for cached fills and for their discard by a baseline', async () => {
    const store = new ProjectionValueStore()
    const observed: unknown[] = []
    store.faceOf('title').subscribe(() => { observed.push(store.get('title')) })
    store.applyCached({ title: 'Cached title' })
    await Promise.resolve()
    store.seed({ asOfSeq: SessionSeq(3), values: {} })
    await Promise.resolve()
    expect(observed).toEqual(['Cached title', undefined])
  })

  it('clears all generation watermarks without replacing subscribed faces', async () => {
    const store = new ProjectionValueStore()
    const face = store.faceOf('test/marks')
    const observed: unknown[] = []
    const unsubscribe = face.subscribe(() => { observed.push(face.getSnapshot()) })
    try {
      store.apply('test/marks', { marks: ['lost-tail'] }, SessionSeq(20))
      store.apply('empty-session', 'old generation', -1)
      const previous = store.values()
      await Promise.resolve()
      store.clear()
      await Promise.resolve()

      expect(face.getSnapshot()).toBeUndefined()
      expect(store.get('empty-session')).toBeUndefined()
      expect(store.faceOf('test/marks')).toBe(face)
      expect(store.values()).toEqual({})
      expect(store.values()).not.toBe(previous)
      store.seed({ asOfSeq: SessionSeq(1), values: { 'test/marks': { marks: ['durable'] } } })
      await Promise.resolve()
      expect(observed).toEqual([{ marks: ['lost-tail'] }, undefined, { marks: ['durable'] }])
    } finally {
      unsubscribe()
    }
  })

  it('notifies the key face on change (batched) and not on dropped applications', async () => {
    const store = new ProjectionValueStore()
    let keyTicks = 0
    let anyTicks = 0
    store.faceOf('test/marks').subscribe(() => { keyTicks += 1 })
    store.subscribeAny(() => { anyTicks += 1 })
    store.apply('test/marks', { marks: ['a'] }, SessionSeq(5))
    await Promise.resolve()
    expect(keyTicks).toBe(1)
    expect(anyTicks).toBe(1)
    store.apply('test/marks', { marks: ['replay'] }, SessionSeq(3))
    await Promise.resolve()
    expect(keyTicks).toBe(1)
    expect(anyTicks).toBe(1)
  })

  it('faces are identity-stable per key (the React binding cache premise)', () => {
    const store = new ProjectionValueStore()
    expect(store.faceOf('test/marks')).toBe(store.faceOf('test/marks'))
  })

  it('publishes one reference-stable whole-value snapshot until a row changes', () => {
    const store = new ProjectionValueStore()
    const empty = store.values()
    expect(store.values()).toBe(empty)
    store.apply('test/marks', { marks: ['a'] }, SessionSeq(1))
    const populated = store.values()
    expect(populated).toEqual({ 'test/marks': { marks: ['a'] } })
    expect(populated).not.toBe(empty)
    expect(store.values()).toBe(populated)
  })
})

describe('projection store version', () => {
  it('takes the cut of a linked block and drops it for an unlinked one', () => {
    const store = new ProjectionValueStore()
    expect(store.version()).toBeUndefined()

    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Linked' }, link: link(4) })
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })

    store.seed({ asOfSeq: SessionSeq(6), values: { title: 'Unlinked' } })
    expect(store.version()).toBeUndefined()
  })

  it('moves an existing version with a linked frame above it and never creates one from a frame', () => {
    const store = new ProjectionValueStore()
    store.apply('title', 'No version yet', SessionSeq(3), link(3))
    expect(store.version()).toBeUndefined()

    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Seeded' }, link: link(4) })
    // A frame at or below the version's cut says nothing newer.
    store.apply('title', 'Replayed', SessionSeq(4), link(4))
    store.apply('title', 'Stale', SessionSeq(2), link(2))
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })

    store.apply('title', 'Newer', SessionSeq(7), link(7))
    expect(store.version()).toEqual({ asOfSeq: 7, link: link(7) })
    expect(store.get('title')).toBe('Newer')
  })

  it('moves the version with the linked last frame of an event, not with the frames before it', () => {
    const store = new ProjectionValueStore()
    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Seeded', 'test/list': ['a'] }, link: link(4) })

    // One event at seq 9 changed two keys: only its last frame carries the link.
    store.apply('title', 'Changed', SessionSeq(9))
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })
    expect(store.get('title')).toBe('Changed')

    store.applySplice('test/list', { seq: SessionSeq(9), link: link(9), base: 4, length: 1, start: 1, items: ['b'] })
    expect(store.version()).toEqual({ asOfSeq: 9, link: link(9) })
    expect(store.get('test/list')).toEqual(['a', 'b'])
  })

  it('moves the version with a linked frame whose value the row did not take', () => {
    const store = new ProjectionValueStore()
    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Seeded' }, link: link(4) })
    // A list block already put a newer value in the row.
    store.apply('title', 'From the list', SessionSeq(8))
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })

    store.apply('title', 'Older frame', SessionSeq(6), link(6))
    expect(store.get('title')).toBe('From the list')
    expect(store.version()).toEqual({ asOfSeq: 6, link: link(6) })
  })

  it('keeps the version across a new Host generation and drops it on clear', () => {
    const store = new ProjectionValueStore()
    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Seeded' }, link: link(4) })
    store.beginGeneration()
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })
    store.confirmGeneration()
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })

    store.clear()
    expect(store.version()).toBeUndefined()
  })

  it('drops the version when a persisted-checkpoint view replaces an unconfirmed generation, and keeps it otherwise', () => {
    const store = new ProjectionValueStore()
    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Seeded' }, link: link(4) })
    store.applyCached({ title: 'Hint under a confirmed value' })
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })

    store.beginGeneration()
    store.applyCached({ title: 'Checkpoint view' })
    expect(store.get('title')).toBe('Checkpoint view')
    expect(store.version()).toBeUndefined()
  })
})

describe('projection splices', () => {
  function seeded(onIncomplete?: () => void): ProjectionValueStore {
    const store = new ProjectionValueStore(onIncomplete)
    store.seed({ asOfSeq: SessionSeq(4), values: { 'test/list': ['a', 'b', 'c'], title: 'Seeded' }, link: link(4) })
    return store
  }

  it('keeps the elements before start, replaces the rest, and notifies the key face', async () => {
    const incomplete = vi.fn()
    const store = seeded(incomplete)
    const held = store.get('test/list')
    let notified = 0
    onTestFinished(store.faceOf('test/list').subscribe(() => { notified++ }))
    const values = store.values()

    store.applySplice('test/list', { seq: SessionSeq(7), link: link(7), base: 2, length: 3, start: 2, items: ['C', 'd'] })

    expect(store.get('test/list')).toEqual(['a', 'b', 'C', 'd'])
    expect(store.get('test/list')).not.toBe(held)
    expect(held).toEqual(['a', 'b', 'c'])
    expect(store.seqOf('test/list')).toBe(7)
    expect(store.values()).not.toBe(values)
    expect(store.version()).toEqual({ asOfSeq: 7, link: link(7) })
    await Promise.resolve()
    expect(notified).toBe(1)
    expect(incomplete).not.toHaveBeenCalled()
  })

  it('applies to a row whose seq equals the base and confirms an unconfirmed generation', () => {
    const store = seeded()
    store.beginGeneration()

    store.applySplice('test/list', { seq: SessionSeq(5), base: 4, length: 3, start: 3, items: ['d'] })

    expect(store.get('test/list')).toEqual(['a', 'b', 'c', 'd'])
    // An unlinked splice changes the value and leaves the version where it was.
    expect(store.version()).toEqual({ asOfSeq: 4, link: link(4) })
    // The generation is confirmed: a persisted-checkpoint view now only leaves a hint.
    store.applyCached({ 'test/list': ['cached'] })
    expect(store.get('test/list')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('shortens the array when the splice carries no element after start', () => {
    const store = seeded()
    store.applySplice('test/list', { seq: SessionSeq(6), base: 4, length: 3, start: 1, items: [] })
    expect(store.get('test/list')).toEqual(['a'])
    expect(store.seqOf('test/list')).toBe(6)
  })

  it('ignores a stale splice, which still moves the version when it carries a newer link', async () => {
    const incomplete = vi.fn()
    const store = seeded(incomplete)
    store.apply('test/list', ['x'], SessionSeq(9))
    let notified = 0
    onTestFinished(store.faceOf('test/list').subscribe(() => { notified++ }))
    await Promise.resolve()
    notified = 0

    store.applySplice('test/list', { seq: SessionSeq(9), base: 4, length: 3, start: 1, items: ['replayed'] })
    store.applySplice('test/list', { seq: SessionSeq(6), link: link(6), base: 4, length: 3, start: 1, items: ['older'] })

    expect(store.get('test/list')).toEqual(['x'])
    expect(store.seqOf('test/list')).toBe(9)
    expect(store.version()).toEqual({ asOfSeq: 6, link: link(6) })
    await Promise.resolve()
    expect(notified).toBe(0)
    expect(incomplete).not.toHaveBeenCalled()
  })

  it.for([
    ['the row holds another number of elements', { seq: 7, base: 4, length: 2, start: 1, items: ['x'] }, 'test/list'],
    ['the row is older than the base', { seq: 7, base: 5, length: 3, start: 1, items: ['x'] }, 'test/list'],
    ['the row holds no array', { seq: 7, base: 4, length: 3, start: 1, items: ['x'] }, 'title'],
    ['the key has no row', { seq: 7, base: 4, length: 3, start: 1, items: ['x'] }, 'test/marks'],
  ] as const)('refuses a splice when %s: the row stays, the version drops, and the owner is told', ([, splice, key]) => {
    const incomplete = vi.fn()
    const store = seeded(incomplete)
    const before = store.values()

    store.applySplice(key, { ...splice, seq: SessionSeq(splice.seq), link: link(splice.seq) })

    expect(store.values()).toBe(before)
    expect(store.seqOf('test/list')).toBe(4)
    expect(store.version()).toBeUndefined()
    expect(incomplete).toHaveBeenCalledOnce()
  })

  it('refuses a splice of a cached row, and of any row when no owner listens', () => {
    const incomplete = vi.fn()
    const cached = new ProjectionValueStore(incomplete)
    cached.applyCached({ 'test/list': ['a', 'b', 'c'] })
    cached.applySplice('test/list', { seq: SessionSeq(7), base: 4, length: 3, start: 1, items: ['x'] })
    expect(cached.get('test/list')).toEqual(['a', 'b', 'c'])
    expect(incomplete).toHaveBeenCalledOnce()

    // A store a Session owns by itself has no owner to tell: it only loses its version.
    const bare = seeded()
    bare.applySplice('test/list', { seq: SessionSeq(7), base: 4, length: 9, start: 1, items: ['x'] })
    expect(bare.get('test/list')).toEqual(['a', 'b', 'c'])
    expect(bare.version()).toBeUndefined()
  })
})

describe('blocks that leave held values out', () => {
  it('keeps a retained key, raises its seq to the cut, and clears a key in neither list', async () => {
    const incomplete = vi.fn()
    const store = new ProjectionValueStore(incomplete)
    store.seed({
      asOfSeq: SessionSeq(4),
      values: { 'test/list': ['a'], title: 'Old title', 'test/marks': { marks: ['gone at 9'] } },
      link: link(4),
    })
    const held = store.get('test/list')
    let notified = 0
    onTestFinished(store.faceOf('test/list').subscribe(() => { notified++ }))

    store.seed({ asOfSeq: SessionSeq(9), values: { title: 'New title' }, retained: ['test/list'], link: link(9) })

    expect(store.get('test/list')).toBe(held)
    expect(store.seqOf('test/list')).toBe(9)
    expect(store.get('title')).toBe('New title')
    expect(store.get('test/marks')).toBeUndefined()
    expect(store.version()).toEqual({ asOfSeq: 9, link: link(9) })
    await Promise.resolve()
    expect(notified).toBe(0)
    expect(incomplete).not.toHaveBeenCalled()
    // The raised seq lets a splice based at the cut apply.
    store.applySplice('test/list', { seq: SessionSeq(10), base: 9, length: 1, start: 1, items: ['b'] })
    expect(store.get('test/list')).toEqual(['a', 'b'])
  })

  it('leaves a retained row that a newer frame already moved past the cut', () => {
    const store = new ProjectionValueStore()
    store.seed({ asOfSeq: SessionSeq(4), values: { 'test/list': ['a'] }, link: link(4) })
    store.apply('test/list', ['a', 'b'], SessionSeq(12))

    store.seed({ asOfSeq: SessionSeq(9), values: {}, retained: ['test/list'], link: link(9) })

    expect(store.get('test/list')).toEqual(['a', 'b'])
    expect(store.seqOf('test/list')).toBe(12)
    expect(store.version()).toEqual({ asOfSeq: 9, link: link(9) })
  })

  it.for([
    ['has no row', undefined],
    ['holds only a persisted-checkpoint view', ['cached']],
  ] as const)('reports itself incomplete when a retained key %s, and applies the rest of the block', ([, cached]) => {
    const incomplete = vi.fn()
    const store = new ProjectionValueStore(incomplete)
    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Old title' }, link: link(4) })
    if (cached !== undefined) store.applyCached({ 'test/list': [...cached] })

    store.seed({ asOfSeq: SessionSeq(9), values: { title: 'New title' }, retained: ['test/list'], link: link(9) })

    expect(store.get('title')).toBe('New title')
    expect(store.get('test/list')).toBeUndefined()
    expect(store.version()).toBeUndefined()
    expect(incomplete).toHaveBeenCalledOnce()
  })
})

describe('Session tail-page seeding', () => {
  it('seeds the store from a history response carrying a projections block', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(ok({
      records: entries(plainTurn(SessionSeq(0), 0, '问', '答')) as never[], hasMore: false,
      projections: { asOfSeq: 5, values: { 'test/marks': { marks: ['from-baseline'] } } },
    } as never)))
    await session.open()
    expect(session.projections.get('test/marks')).toEqual({ marks: ['from-baseline'] })
  }, COLD_BOOT_TIMEOUT_MS)

  it('a resync serving a stale block keeps the newer pushed value (seq rule end to end)', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(ok({
      records: entries(plainTurn(SessionSeq(0), 0, 'a', 'b')) as never[], hasMore: false,
      projections: { asOfSeq: 5, values: { 'test/marks': { marks: ['baseline'] } } },
    } as never)))
    await session.open()
    session.projections.apply('test/marks', { marks: ['pushed-9'] }, SessionSeq(9))
    await session.resync()
    expect(session.projections.get('test/marks')).toEqual({ marks: ['pushed-9'] })
  })

  it('treats a blockless response as no reset: pushed values survive', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(ok({ cursor: 5, records: entries(plainTurn(SessionSeq(0), 0, 'a', 'b')) as never[], hasMore: false })))
    await session.open()
    session.projections.apply('test/marks', { marks: ['pushed'] }, SessionSeq(9))
    await session.resync()
    expect(session.projections.get('test/marks')).toEqual({ marks: ['pushed'] })
  })
})

describe('versioned delivery through the manager', () => {
  type ProjectionsRead = Awaited<ReturnType<ClientTestFixtures['remote']['session']['projections']>>
  const sequenced = (asOfSeq: number, values: Record<string, unknown>, linked = true): ProjectionsRead => ok({
    kind: 'sequenced', asOfSeq, values, ...(linked ? { link: link(asOfSeq) } : {}),
  } as SessionProjectionsValue)

  function seededManager(mock: RemoteMock, remote: ClientTestFixtures['remote']): SessionManager {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    manager.handleControlFrame({
      type: 'baseline',
      value: { projections: { [SID]: { asOfSeq: 4, values: { 'test/list': ['a', 'b'], title: 'Seeded' }, link: link(4) } } },
    })
    return manager
  }

  it('applies a splice frame to the held value and reports the moved version as known', ({ mock, remote }) => {
    const manager = seededManager(mock, remote)
    expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 4, link: link(4) }])

    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 7, link: link(7),
      changes: [{ key: 'test/list', base: 4, length: 2, start: 2, items: ['c'] }],
    })

    expect(manager.projectionValues(SID)?.['test/list']).toEqual(['a', 'b', 'c'])
    expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 7, link: link(7) }])

    // A whole-value frame carrying its event's link moves the version the same way.
    manager.handleControlFrame({ type: 'projection', sessionId: SID, seq: 8, changes: [{ key: 'title', val: 'Renamed' }], link: link(8) })
    expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 8, link: link(8) }])
    expect(remote.session.projections).not.toHaveBeenCalled()
  })

  it('moves the known version with the linked last frame of an event that changed two keys', ({ mock, remote }) => {
    const manager = seededManager(mock, remote)

    manager.handleControlFrame({ type: 'projection', sessionId: SID, seq: 9, changes: [{ key: 'title', val: 'Changed' }] })
    expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 4, link: link(4) }])

    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 9, link: link(9),
      changes: [{ key: 'test/list', base: 4, length: 2, start: 2, items: ['c'] }],
    })
    expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 9, link: link(9) }])
    expect(manager.projectionValues(SID)).toMatchObject({ title: 'Changed', 'test/list': ['a', 'b', 'c'] })
  })

  it('applies every entry of one linked frame and moves the version to its seq', ({ mock, remote }) => {
    const manager = seededManager(mock, remote)

    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 9, link: link(9),
      changes: [{ key: 'title', val: 'Changed' }, { key: 'test/list', base: 4, length: 2, start: 2, items: ['c'] }],
    })

    expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 9, link: link(9) }])
    expect(manager.projectionValues(SID)).toMatchObject({ title: 'Changed', 'test/list': ['a', 'b', 'c'] })
    expect(remote.session.projections).not.toHaveBeenCalled()
  })

  for (const order of ['whole entry first', 'splice entry first'] as const) {
    it(`names no version after a linked frame holding a splice it cannot apply, ${order}`, async ({ mock, remote }) => {
      const manager = seededManager(mock, remote)
      const answer = Promise.withResolvers<ProjectionsRead>()
      remote.session.projections.mockReturnValueOnce(answer.promise)
      const whole = { key: 'title', val: 'Changed' }
      const refused = { key: 'test/list', base: 6, length: 3, start: 3, items: ['d'] }

      manager.handleControlFrame({
        type: 'projection', sessionId: SID, seq: 9, link: link(9),
        changes: order === 'whole entry first' ? [whole, refused] : [refused, whole],
      })

      // The whole entry landed, the frame's link moved nothing, and one read is in flight.
      expect(manager.projectionValues(SID)).toMatchObject({ title: 'Changed', 'test/list': ['a', 'b'] })
      expect(manager.controlKnown()).toEqual([])
      expect(remote.session.projections).toHaveBeenCalledOnce()

      // A later linked frame creates no version while the store has none.
      manager.handleControlFrame({ type: 'projection', sessionId: SID, seq: 10, link: link(10), changes: [{ key: 'title', val: 'Again' }] })
      expect(manager.controlKnown()).toEqual([])

      answer.resolve(sequenced(10, { 'test/list': ['a', 'b', 'c', 'd'], title: 'Again' }))
      await vi.waitFor(() => { expect(manager.getListSnapshot().projectionsBySession[SID]?.state).toBe('ready') })
      expect(manager.projectionValues(SID)).toMatchObject({ title: 'Again', 'test/list': ['a', 'b', 'c', 'd'] })
      expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 10, link: link(10) }])
      expect(remote.session.projections).toHaveBeenCalledOnce()
    })
  }

  it('reports the version a follow opening or a projections read seeded, not only a control baseline', async ({ mock, remote, start }) => {
    mock.load(sessionWorld)
    const client = await start()
    const manager = new SessionManager(client.ctx.remote)
    onTestFinished(() => manager.dispose())
    const other = 'fk-s2' as SessionId
    remote.session.projections.mockResolvedValueOnce(sequenced(3, { title: 'Read' }))
    await manager.refreshProjections(other)
    mock.stream(FOLLOW, followScript(ok({
      cursor: 6, records: [], hasMore: false, projections: { asOfSeq: 6, values: { title: 'Opened' }, link: link(6) },
    })))
    await manager.get(SID).open()

    expect(manager.controlKnown()).toEqual([
      { sessionId: other, asOfSeq: 3, link: link(3) },
      { sessionId: SID, asOfSeq: 6, link: link(6) },
    ])
  })

  it('reads the projections again when a splice cannot apply, and seeds the store whole from the answer', async ({ mock, remote }) => {
    const manager = seededManager(mock, remote)
    const answer = Promise.withResolvers<ProjectionsRead>()
    remote.session.projections.mockReturnValueOnce(answer.promise)

    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 7, link: link(7),
      changes: [{ key: 'test/list', base: 6, length: 3, start: 3, items: ['d'] }],
    })

    // The row stays, the store names no version, and the read is in flight.
    expect(manager.projectionValues(SID)?.['test/list']).toEqual(['a', 'b'])
    expect(manager.controlKnown()).toEqual([])
    expect(remote.session.projections).toHaveBeenCalledExactlyOnceWith({ sessionId: SID }, expect.anything())
    expect(manager.getListSnapshot().projectionsBySession[SID]?.state).toBe('loading')

    answer.resolve(sequenced(7, { 'test/list': ['a', 'b', 'c', 'd'], title: 'Seeded' }))
    await vi.waitFor(() => { expect(manager.getListSnapshot().projectionsBySession[SID]?.state).toBe('ready') })

    expect(manager.projectionValues(SID)?.['test/list']).toEqual(['a', 'b', 'c', 'd'])
    expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 7, link: link(7) }])
    expect(remote.session.projections).toHaveBeenCalledOnce()
  })

  it('reads the projections again when a block retains a key the store lacks', async ({ mock, remote }) => {
    const manager = seededManager(mock, remote)
    remote.session.projections.mockResolvedValueOnce(sequenced(9, { 'test/marks': { marks: ['m'] }, title: 'Changed' }))

    manager.handleControlFrame({
      type: 'baseline',
      value: { projections: { [SID]: { asOfSeq: 9, values: { title: 'Changed' }, retained: ['test/marks'], link: link(9) } } },
    })
    expect(manager.controlKnown()).toEqual([])
    expect(manager.projectionValues(SID)).toEqual({ title: 'Changed' })

    await vi.waitFor(() => { expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 9, link: link(9) }]) })
    expect(manager.projectionValues(SID)).toEqual({ 'test/marks': { marks: ['m'] }, title: 'Changed' })
    expect(remote.session.projections).toHaveBeenCalledOnce()
  })

  it('abandons a read already in flight, whose answer may predate the missed change', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    const early = Promise.withResolvers<ProjectionsRead>()
    remote.session.projections.mockReturnValueOnce(early.promise)
    const first = manager.refreshProjections(SID)
    manager.handleControlFrame({ type: 'projection', sessionId: SID, seq: 2, changes: [{ key: 'test/list', val: ['a'] }] })
    remote.session.projections.mockResolvedValueOnce(sequenced(7, { 'test/list': ['a', 'b', 'c'] }))

    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 7,
      changes: [{ key: 'test/list', base: 5, length: 2, start: 2, items: ['c'] }],
    })
    await vi.waitFor(() => { expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 7, link: link(7) }]) })
    early.resolve(sequenced(9, { 'test/list': ['abandoned'] }))
    await first

    expect(remote.session.projections).toHaveBeenCalledTimes(2)
    expect(manager.projectionValues(SID)?.['test/list']).toEqual(['a', 'b', 'c'])
    expect(manager.getListSnapshot().projectionsBySession[SID]?.state).toBe('ready')
  })

  it('reads again after a completed read when a later splice cannot apply', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.projections.mockResolvedValueOnce(sequenced(4, { 'test/list': ['a'] }))
    await manager.refreshProjections(SID)
    remote.session.projections.mockResolvedValueOnce(sequenced(8, { 'test/list': ['a', 'b', 'c'] }))

    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 8,
      changes: [{ key: 'test/list', base: 6, length: 2, start: 2, items: ['c'] }],
    })

    await vi.waitFor(() => { expect(manager.projectionValues(SID)?.['test/list']).toEqual(['a', 'b', 'c']) })
    expect(remote.session.projections).toHaveBeenCalledTimes(2)
  })

  it.for([
    ['fails', err<SessionProjectionsValue>(new RemoteError('gateway/internal', 'offline', {})), 'error'],
    ['answers without a link', sequenced(7, { 'test/list': ['a', 'b', 'c'] }, false), 'ready'],
  ] as const)('reads once and stays without a version when the reload %s', async ([, answer, state], { mock, remote }) => {
    const manager = seededManager(mock, remote)
    remote.session.projections.mockResolvedValueOnce(answer)

    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 7,
      changes: [{ key: 'test/list', base: 6, length: 3, start: 3, items: ['d'] }],
    })
    await vi.waitFor(() => { expect(manager.getListSnapshot().projectionsBySession[SID]?.state).toBe(state) })
    await Promise.resolve()

    expect(remote.session.projections).toHaveBeenCalledOnce()
    // Without a version the next control opening and follow name nothing, so the Host sends whole values.
    expect(manager.controlKnown()).toEqual([])
    // The next splice the store cannot apply asks once more.
    remote.session.projections.mockResolvedValueOnce(sequenced(8, { 'test/list': ['a', 'b', 'c', 'd', 'e'] }))
    manager.handleControlFrame({
      type: 'projection', sessionId: SID, seq: 8,
      changes: [{ key: 'test/list', base: 7, length: 4, start: 4, items: ['e'] }],
    })
    await vi.waitFor(() => { expect(manager.controlKnown()).toEqual([{ sessionId: SID, asOfSeq: 8, link: link(8) }]) })
    expect(remote.session.projections).toHaveBeenCalledTimes(2)
    expect(manager.projectionValues(SID)?.['test/list']).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('reads nothing for a store the manager no longer holds, or after disposal', async ({ mock, remote }) => {
    const manager = seededManager(mock, remote)
    const session = manager.get(SID)
    const store = session.projections
    manager.handleSessionRemoved(SID)
    store.applySplice('test/list', { seq: SessionSeq(7), base: 6, length: 3, start: 3, items: ['d'] })
    expect(remote.session.projections).not.toHaveBeenCalled()

    const disposed = seededManager(mock, remote)
    const held = disposed.get(SID).projections
    await disposed.dispose()
    held.applySplice('test/list', { seq: SessionSeq(7), base: 6, length: 3, start: 3, items: ['d'] })
    expect(remote.session.projections).not.toHaveBeenCalled()
  })
})

describe('follow openings and the held version', () => {
  it('offers the store version on every follow it opens, read when that follow opens', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    const turn = plainTurn(SessionSeq(0), 0, '问', '答')
    mock.stream(FOLLOW, followScript(ok({
      cursor: 5, records: entries(turn), hasMore: false,
      projections: { asOfSeq: 5, values: { 'test/list': ['a'] }, link: link(5) },
    })))
    await session.open()
    expect(mock.log.requests(FOLLOW)[0]).not.toHaveProperty('projections')

    // A control frame moves the version between the two openings.
    session.projections.apply('test/list', ['a', 'b'], SessionSeq(8), link(8))
    mock.stream(FOLLOW, followScript(ok({
      cursor: 5, records: entries(turn), hasMore: false,
      projections: { asOfSeq: 8, values: {}, retained: ['test/list'], link: link(8) },
    })))
    await session.resync()

    expect(mock.log.requests(FOLLOW)[1]).toMatchObject({ projections: { asOfSeq: 8, link: link(8) } })
    expect(session.projections.get('test/list')).toEqual(['a', 'b'])
    expect(session.projections.version()).toEqual({ asOfSeq: 8, link: link(8) })
  })

  it('keeps the values an opening lists as retained and takes the ones it carries', async ({ mock, start }) => {
    const session = await sessionBench(mock, start, SID)
    session.projections.seed({
      asOfSeq: SessionSeq(3), values: { 'test/list': ['a'], title: 'Held', 'test/marks': { marks: ['dropped'] } }, link: link(3),
    })
    const held = session.projections.get('test/list')
    mock.stream(FOLLOW, followScript(ok({
      cursor: 5, records: entries(plainTurn(SessionSeq(0), 0, '问', '答')), hasMore: false,
      projections: { asOfSeq: 5, values: { title: 'Changed' }, retained: ['test/list'], link: link(5) },
    })))

    await session.open()

    expect(mock.log.requests(FOLLOW)[0]).toMatchObject({ projections: { asOfSeq: 3, link: link(3) } })
    expect(session.projections.get('test/list')).toBe(held)
    expect(session.projections.seqOf('test/list')).toBe(5)
    expect(session.projections.values()).toEqual({ 'test/list': ['a'], title: 'Changed' })
    expect(session.projections.version()).toEqual({ asOfSeq: 5, link: link(5) })
  })
})

describe('manager frame routing', () => {
  const sid = (s: string): SessionId => s as SessionId

  it('lands projection frames before instantiation and the Session adopts the same store', ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    manager.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'test/marks', val: { marks: ['early'] } }], seq: 7,
    })
    const session = manager.get(sid('s1'))
    expect(session.projections.get('test/marks')).toEqual({ marks: ['early'] })
    // Frames after instantiation land in the same store.
    manager.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'test/marks', val: { marks: ['later'] } }], seq: 9,
    })
    expect(session.projections.get('test/marks')).toEqual({ marks: ['later'] })
  })

  it('preserves a newer title when the control baseline omits it', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    remote.session.list.mockResolvedValue(ok({
      items: [{ agentAvailable: true, sessionId: sid('s1'), updatedAt: 1, running: false, blank: false }],
    }))
    await manager.refreshList()
    manager.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'title', val: 'Projected title' }], seq: 4,
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Projected title')
    manager.handleControlFrame({
      type: 'baseline',
      value: {
        projections: { [sid('s1')]: { asOfSeq: 2, values: {} } },
      },
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Projected title')
  })

  it('routes a cached list block below every sequenced write: a Session baseline at any cut replaces it and a list refresh cannot restore it', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    remote.session.list.mockResolvedValue(ok({
      items: [{ agentAvailable: false,
        sessionId: sid('s1'), updatedAt: 1, running: false, blank: false,
        // A cold row viewed from a stale record whose own watermark outruns
        // the connected Session's cut.
        projections: { kind: 'cached', asOfSeq: 40, values: { title: 'Cached title', 'test/marks': { marks: ['cached'] } } },
      }],
    }))
    await manager.refreshList()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Cached title')

    // The connected Session answers at a lower cut: it still wins outright,
    // and the key it omits clears rather than surviving on its stale seq.
    manager.handleControlFrame({
      type: 'baseline',
      value: {
        projections: { [sid('s1')]: { asOfSeq: 2, values: { title: 'Connected title' } } },
      },
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Connected title')
    expect(manager.getListSnapshot().items[0]?.projectionValues).toEqual({ title: 'Connected title' })

    // A later list refresh serving the stale block again cannot displace the
    // sequenced value, whatever watermark the block claims.
    await manager.refreshList()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Connected title')
    expect(manager.get(sid('s1')).projections.get('test/marks')).toEqual({ marks: ['cached'] })
  })

  it('merges a sequenced list block under higher-seq-wins: a lower-cut baseline neither overwrites nor clears it', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    remote.session.list.mockResolvedValue(ok({
      items: [{ agentAvailable: true,
        sessionId: sid('s1'), updatedAt: 1, running: false, blank: false,
        // The Host's live registry served the block: its watermark shares the connection's seq space.
        projections: { kind: 'sequenced', asOfSeq: 40, values: { title: 'Live title', 'test/marks': { marks: ['live'] } } },
      }],
    }))
    await manager.refreshList()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Live title')

    // A delayed baseline at a lower cut is stale against the block: it can
    // neither overwrite the carried key nor clear the omitted one.
    manager.handleControlFrame({
      type: 'baseline',
      value: {
        projections: { [sid('s1')]: { asOfSeq: 2, values: { title: 'Delayed baseline' } } },
      },
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Live title')
    expect(manager.get(sid('s1')).projections.get('test/marks')).toEqual({ marks: ['live'] })

    // A frame past the block's watermark still advances it.
    manager.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'title', val: 'Frame title' }], seq: 41,
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.title).toBe('Frame title')
  })

  it('projects every retained value into list rows with stable snapshot identity', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    remote.session.list.mockResolvedValue(ok({
      items: [{ agentAvailable: true,
        sessionId: sid('s1'), updatedAt: 1, running: false, blank: false,
        projections: {
          kind: 'sequenced',
          asOfSeq: 2,
          values: { 'test/marks': { marks: ['baseline'] } },
        },
      }],
    }))
    await manager.refreshList()
    const baseline = manager.getListSnapshot().items[0]?.projectionValues
    expect(baseline).toEqual({ 'test/marks': { marks: ['baseline'] } })
    expect(manager.getListSnapshot().items[0]?.projectionValues).toBe(baseline)

    manager.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'test/marks', val: { marks: ['live'] } }],
      seq: 3,
    })
    await Promise.resolve()
    expect(manager.getListSnapshot().items[0]?.projectionValues)
      .toEqual({ 'test/marks': { marks: ['live'] } })
    expect(manager.getListSnapshot().items[0]?.projectionValues).not.toBe(baseline)
  })

  it.for([undefined, []])('drops the removed ordinary Session store with catalog %s', async (catalog, { mock, remote }) => {
    const manager = makeManager(mock, remote)
    remote.session.list.mockResolvedValue(ok({
      items: [{ agentAvailable: true, sessionId: sid('s1'), updatedAt: 1, running: false, blank: false }],
    }))
    await manager.refreshList()
    manager.handleControlFrame({
      type: 'projection', sessionId: sid('s1'), changes: [{ key: 'title', val: 'Doomed' }], seq: 4,
    })
    if (catalog !== undefined) {
      manager.handleControlFrame({
        type: 'projection', sessionId: sid('s1'), changes: [{ key: 'subagentCatalog', val: catalog }], seq: 4,
      })
    }
    manager.handleSessionRemoved(sid('s1'))
    expect(manager.getListSnapshot().projectionsBySession[sid('s1')]).toBeUndefined()
    expect(manager.get(sid('s1')).projections.get('title')).toBeUndefined()
    await manager.dispose()
  })

  it('applies summary-only control baselines without setting a version, clearing full keys, or reloading on omitted-key splices', () => {
    const onIncomplete = vi.fn()
    const store = new ProjectionValueStore(onIncomplete)
    store.seed({ asOfSeq: SessionSeq(4), values: { title: 'Summary' }, summary: true })
    expect(store.get('title')).toBe('Summary')
    expect(store.version()).toBeUndefined()

    // A splice for an omitted non-summary key is ignored while summaryOnly.
    store.applySplice('test/list', { seq: SessionSeq(5), base: 4, length: 1, start: 1, items: ['b'] })
    expect(onIncomplete).not.toHaveBeenCalled()

    // A full baseline (e.g. from session/follow) clears summaryOnly and sets the version.
    store.seed({ asOfSeq: SessionSeq(5), values: { title: 'Full', 'test/list': ['a', 'b'] }, link: link(5) })
    expect(store.version()).toEqual({ asOfSeq: SessionSeq(5), link: link(5) })

    // A later summary-only block neither removes already-seeded full keys nor drops the version.
    store.seed({ asOfSeq: SessionSeq(6), values: { title: 'Newer' }, summary: true })
    expect(store.get('title')).toBe('Newer')
    expect(store.get('test/list')).toEqual(['a', 'b'])
    expect(store.version()).toEqual({ asOfSeq: SessionSeq(5), link: link(5) })
  })
})
