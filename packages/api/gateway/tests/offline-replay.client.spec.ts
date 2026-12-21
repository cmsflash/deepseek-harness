import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { ConnectionGeneration, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection/client'
import {
  browserReplayEnvironment,
  OfflineReplay,
  openIndexedDbReplayStore,
  type OfflineReplayConnection,
  type OfflineReplayEnvironment,
  type OfflineReplayStore,
} from '../src/client/offline-replay.ts'
import { RemoteStream } from '../src/client/remote-stream.ts'
import { RemoteStreamCarrierError } from '../src/client/stream-client.ts'

function memoryStore(): OfflineReplayStore & { readonly data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get: key => Promise.resolve(structuredClone(data.get(key))),
    put: (key, value) => {
      data.set(key, structuredClone(value))
      return Promise.resolve()
    },
  }
}

function fakeConnection(): OfflineReplayConnection & { readonly held: boolean[]; reconnects: number } {
  const held: boolean[] = []
  const connection: OfflineReplayConnection & { readonly held: boolean[]; reconnects: number } = {
    held,
    reconnects: 0,
    state: { getSnapshot: () => 'connected' as const, subscribe: () => () => {} },
    generation: { getSnapshot: () => ({ id: 1, host: { home: '/home/me' } }), subscribe: () => () => {} },
    holdNetworkAvailable: (value: boolean) => { held.push(value) },
    reconnect: () => { connection.reconnects++ },
  }
  return connection
}

function fakeEnvironment(online = true): OfflineReplayEnvironment & {
  reachable: boolean
  emit(online: boolean): void
} {
  let listener: ((online: boolean) => void) | undefined
  const environment = {
    reachable: true,
    probe: () => Promise.resolve(environment.reachable),
    online: () => online,
    watch: (next: (online: boolean) => void) => {
      listener = next
      return () => { listener = undefined }
    },
    emit: (value: boolean) => { listener?.(value) },
  }
  return environment
}

const ok = (value: unknown): ConnectionRpcResult<unknown> => ({ ok: true, value })

async function collect(source: AsyncIterable<unknown>, count: number): Promise<unknown[]> {
  const items: unknown[] = []
  for await (const item of source) {
    items.push(item)
    if (items.length === count) break
  }
  return items
}

async function* items(...values: unknown[]): AsyncIterable<unknown> {
  for (const value of values) yield value
}

async function* failing(error: Error): AsyncIterable<unknown> {
  yield* []
  throw error
}

describe('OfflineReplay', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('answers recorded reads and refuses everything else while the Host is unreachable', async () => {
    const store = memoryStore()
    const connection = fakeConnection()
    const environment = fakeEnvironment()
    const replay = new OfflineReplay(store, connection, environment)
    const signal = new AbortController().signal

    await replay.call('session/list', { request: { b: 1, a: 2 } }, () => Promise.resolve(ok(['row'])), signal)
    await replay.call('session/prompt', { text: 'hi' }, () => Promise.resolve(ok({ accepted: true })), signal)
    await vi.advanceTimersByTimeAsync(0)
    expect([...store.data.keys()]).toEqual(['call session/list {"request":{"a":2,"b":1}}'])

    environment.emit(false)
    expect(replay.active).toBe(true)
    expect(connection.held).toEqual([true])
    expect(connection.reconnects).toBe(1)

    const live = vi.fn(() => Promise.resolve(ok('live')))
    await expect(replay.call('session/list', { request: { a: 2, b: 1 } }, live, signal)).resolves.toEqual(ok(['row']))
    await expect(replay.call('session/prompt', { text: 'hi' }, live, signal)).rejects.toThrow('the Host is unreachable')
    expect(live).not.toHaveBeenCalled()
    replay.dispose()
  })

  it('falls back to the record when a live read never reaches the Host, then probes into replay', async () => {
    const store = memoryStore()
    const connection = fakeConnection()
    const environment = fakeEnvironment()
    const replay = new OfflineReplay(store, connection, environment)
    const signal = new AbortController().signal
    await replay.call('settings/describe', {}, () => Promise.resolve(ok('settings')), signal)
    environment.reachable = false

    await expect(replay.call('settings/describe', {}, () => Promise.reject(new TypeError('Failed to fetch')), signal))
      .resolves.toEqual(ok('settings'))
    await vi.advanceTimersByTimeAsync(0)
    expect(replay.active).toBe(true)
    await expect(replay.call('session/cancel', {}, () => Promise.resolve(ok(true)), signal))
      .rejects.toThrow('the Host is unreachable')

    environment.reachable = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(replay.active).toBe(false)
    expect(connection.held).toEqual([true, false])
    expect(connection.reconnects).toBe(2)
    replay.dispose()
  })

  it('sends a failed read once more while the Host answers, and takes the record only once it does not', async () => {
    const store = memoryStore()
    const environment = fakeEnvironment()
    const replay = new OfflineReplay(store, fakeConnection(), environment)
    const signal = new AbortController().signal
    const lost = new TypeError('Failed to fetch')
    await replay.call('session/list', {}, () => Promise.resolve(ok(['recorded'])), signal)

    const flaky = vi.fn<() => Promise<ConnectionRpcResult<unknown>>>()
      .mockRejectedValueOnce(lost).mockResolvedValueOnce(ok(['live']))
    await expect(replay.call('session/list', {}, flaky, signal)).resolves.toEqual(ok(['live']))
    expect(flaky).toHaveBeenCalledTimes(2)
    await expect(replay.call('session/list', {}, () => Promise.reject(lost), signal)).rejects.toBe(lost)
    expect(replay.active).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.data.get('call session/list {}')).toEqual(ok(['live']))

    environment.reachable = false
    await expect(replay.call('session/list', {}, () => Promise.reject(lost), signal)).resolves.toEqual(ok(['live']))
    expect(replay.active).toBe(true)
    replay.dispose()
  })

  it('replays a stream log after its latest opening and stays open until cancelled', async () => {
    const store = memoryStore()
    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const signal = new AbortController().signal
    await collect(replay.stream('session/control', { args: { id: 1 } }, signal, () => items('old')), 1)
    await collect(replay.stream('session/control', { args: { id: 1 } }, signal, () => items('snapshot', 'event')), 2)
    await collect(replay.stream('$events', { args: {} }, signal, () => items('ready', 'emit')), 2)
    await vi.advanceTimersByTimeAsync(1_000)

    const offline = fakeEnvironment(false)
    const restored = new OfflineReplay(store, fakeConnection(), offline)
    const cancel = new AbortController()
    const iterator = restored.stream('session/control', { args: { id: 1 } }, cancel.signal, () => items())[Symbol.asyncIterator]()
    expect(await iterator.next()).toEqual({ done: false, value: 'snapshot' })
    expect(await iterator.next()).toEqual({ done: false, value: 'event' })
    const pending = iterator.next()
    cancel.abort()
    expect(await pending).toEqual({ done: true, value: undefined })
    expect(await collect(restored.stream('$events', { args: {} }, signal, () => items()), 1)).toEqual(['ready'])
    await expect(collect(restored.stream('session/control', { args: { id: 2 } }, signal, () => items()), 1))
      .rejects.toThrow('no offline copy exists')
    replay.dispose()
    restored.dispose()
  })

  it('neither records nor replays Session follow', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const follow = { args: { request: { address: { kind: 'session', sessionId: 's' } } } }
    await expect(collect(replay.stream('session/follow', follow, signal, () => items('snapshot', 'event')), 2))
      .resolves.toEqual(['snapshot', 'event'])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(store.data.size).toBe(0)
    replay.dispose()

    store.data.set(`stream session/follow ${JSON.stringify(follow)}`, ['stale'])
    const restored = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    await expect(collect(restored.stream('session/follow', follow, signal, () => items('live')), 1))
      .rejects.toBeInstanceOf(RemoteStreamCarrierError)
    restored.dispose()
  })

  it('holds a Session follow that resumes a held window open until the Host is reachable again', async () => {
    const connection = fakeConnection()
    const environment = fakeEnvironment(false)
    environment.reachable = false
    const replay = new OfflineReplay(memoryStore(), connection, environment)
    const request = { address: { kind: 'session', sessionId: 's' }, resume: { afterSeq: 4, link: 'l' } }
    const live = vi.fn(() => items('live'))
    const iterator = replay.stream('session/follow', { args: { request } }, new AbortController().signal, live)[Symbol.asyncIterator]()
    let settled = false
    const ended = expect(iterator.next().finally(() => { settled = true })).rejects.toThrow('the Host is reachable again')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(settled).toBe(false)
    expect(live).not.toHaveBeenCalled()

    environment.reachable = true
    environment.emit(true)
    await vi.advanceTimersByTimeAsync(0)
    await ended

    const other = replay.stream('session/control', { args: { request } }, new AbortController().signal, live)[Symbol.asyncIterator]()
    await expect(other.next()).resolves.toBeDefined()
    replay.dispose()
  })

  it('holds the plugin event stream open until the Host is reachable again, so its consumer reopens it', async () => {
    const environment = fakeEnvironment(false)
    environment.reachable = false
    const replay = new OfflineReplay(memoryStore(), fakeConnection(), environment)
    const live = vi.fn(() => items('live'))
    const iterator = replay.stream('pluginEvents/follow', { args: {} }, new AbortController().signal, live)[Symbol.asyncIterator]()
    let settled = false
    const ended = expect(iterator.next().finally(() => { settled = true })).rejects.toBeInstanceOf(RemoteStreamCarrierError)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(settled).toBe(false)
    expect(live).not.toHaveBeenCalled()

    environment.reachable = true
    environment.emit(true)
    await vi.advanceTimersByTimeAsync(0)
    await ended
    await expect(collect(replay.stream('pluginEvents/follow', { args: {} }, new AbortController().signal, live), 1))
      .resolves.toEqual(['live'])
    replay.dispose()
  })

  it('publishes the replay state to subscribers when it enters and leaves', async () => {
    const connection = fakeConnection()
    const environment = fakeEnvironment()
    const replay = new OfflineReplay(memoryStore(), connection, environment)
    const seen: boolean[] = []
    const unsubscribe = replay.offline.subscribe(() => { seen.push(replay.offline.getSnapshot()) })
    expect(replay.offline.getSnapshot()).toBe(false)

    environment.emit(false)
    environment.emit(false)
    expect(replay.offline.getSnapshot()).toBe(true)
    environment.reachable = true
    environment.emit(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(replay.offline.getSnapshot()).toBe(false)
    expect(seen).toEqual([true, false])

    unsubscribe()
    environment.emit(false)
    expect(seen).toEqual([true, false])
    replay.dispose()
  })

  it('probes when a live stream fails before its opening item', async () => {
    const environment = fakeEnvironment()
    environment.reachable = false
    const replay = new OfflineReplay(memoryStore(), fakeConnection(), environment)
    await expect(collect(replay.stream('session/control', { args: {} }, new AbortController().signal,
      () => failing(new Error('socket closed'))), 1)).rejects.toThrow('socket closed')
    await vi.advanceTimersByTimeAsync(0)
    expect(replay.active).toBe(true)
    replay.dispose()
  })

  it('serves the recorded control baseline to every later opening, whatever checkpoints it names', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const baseline = {
      type: 'baseline',
      value: { projections: { held: { asOfSeq: 3, values: { title: 'Daily' }, link: 'a'.repeat(64) } } },
    }
    await collect(recorder.stream('session/control', { args: { request: { known: [] } } }, signal, () => items(baseline)), 1)
    await vi.advanceTimersByTimeAsync(1_000)
    recorder.dispose()

    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    const known = [{ sessionId: 'held', asOfSeq: 3, link: 'a'.repeat(64) }]
    const replayed = await collect(
      replay.stream('session/control', { args: { request: { known } } }, signal, () => items()),
      1,
    )
    expect(replayed).toEqual([baseline])
    replay.dispose()
  })

  it('completes a reconnect baseline from the earlier record, so a fresh offline page receives every Session', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const idle = { asOfSeq: 7, values: { sessionStats: { turns: 4 }, todos: ['a'] }, link: 'b'.repeat(64) }
    const busy = { asOfSeq: 2, values: { title: 'Busy', turnOutline: [1] }, link: 'c'.repeat(64) }
    const quiet = { asOfSeq: 1, values: { title: 'Quiet', todos: [] }, link: 'f'.repeat(64) }
    await collect(recorder.stream('session/control', { args: { request: { known: [] } } }, signal, () => items(
      { type: 'baseline', value: { projections: { idle, busy, quiet } } },
      { type: 'projection', sessionId: 'quiet', seq: 2, changes: [{ key: 'title', val: 'Quieter' }] },
      { type: 'projection', sessionId: 'busy', seq: 5, changes: [{ key: 'turnOutline', val: [1, 2] }] },
      { type: 'projection', sessionId: 'busy', seq: 2, changes: [{ key: 'title', val: 'Stale' }] },
      { type: 'projection', sessionId: 'later', seq: 1, changes: [{ key: 'todos', val: ['b'] }] },
      { type: 'projection', sessionId: 'idle', seq: 6, changes: [{ key: 'todos', val: ['stale'] }] },
      { type: 'projection', sessionId: 'later', seq: 0, changes: [{ key: 'todos', val: ['older'] }] },
    )), 7)
    await vi.advanceTimersByTimeAsync(1_000)

    const changed = { asOfSeq: 9, values: { title: 'Busy', turnOutline: [1, 2, 3] }, link: 'd'.repeat(64) }
    const known = [{ sessionId: 'idle', asOfSeq: 7, link: 'b'.repeat(64) }, { sessionId: 'busy', asOfSeq: 2, link: 'c'.repeat(64) }]
    const partial = { type: 'baseline', value: { projections: { busy: changed }, retained: ['idle'] } }
    const frame = { type: 'projection', sessionId: 'idle', seq: 8, changes: [{ key: 'todos', val: ['a', 'c'] }] }
    expect(await collect(recorder.stream('session/control', { args: { request: { known } } }, signal, () => items(partial, frame)), 2))
      .toEqual([partial, frame])
    await vi.advanceTimersByTimeAsync(1_000)
    recorder.dispose()

    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    const replayed = await collect(
      replay.stream('session/control', { args: { request: { known: [] } } }, signal, () => items()),
      2,
    )
    expect(replayed).toEqual([
      {
        type: 'baseline',
        value: {
          projections: {
            idle: { asOfSeq: 8, values: { sessionStats: { turns: 4 }, todos: ['a', 'c'] } },
            busy: changed,
            quiet: { asOfSeq: 2, values: { title: 'Quieter', todos: [] } },
          },
        },
      },
      { type: 'projection', sessionId: 'later', seq: 1, changes: [{ key: 'todos', val: ['b'] }] },
    ])
    replay.dispose()
  })

  it('keeps a Session known only from frames as frames, so a reconnect to a restarted Host does not seed it', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const old = { asOfSeq: 3, values: { title: 'Old thread' }, link: 'a'.repeat(64) }
    const later = { type: 'projection', sessionId: 'later', seq: 4, changes: [{ key: 'todos', val: ['x'] }] }
    await collect(recorder.stream('session/control', { args: { request: { known: [] } } }, signal, () => items(
      { type: 'baseline', value: { projections: { old } } },
      later,
    )), 2)
    await vi.advanceTimersByTimeAsync(1_000)
    // A restarted Host has activated nothing, so its relative baseline lists no Session.
    const known = [{ sessionId: 'old', asOfSeq: 3, link: 'a'.repeat(64) }]
    await collect(recorder.stream('session/control', { args: { request: { known } } }, signal,
      () => items({ type: 'baseline', value: { projections: {} } })), 1)
    await vi.advanceTimersByTimeAsync(1_000)
    recorder.dispose()

    // A seeded block would replace every value the page holds for `later`, its list-cached title
    // included; a frame changes only `todos`.
    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    expect(await collect(replay.stream('session/control', { args: { request: { known: [] } } }, signal, () => items()), 2))
      .toEqual([{ type: 'baseline', value: { projections: { old } } }, later])
    replay.dispose()
  })

  it('folds a reconnect baseline into the stored record when this page recorded no earlier opening', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const key = 'stream session/control {"args":{"request":{}}}'
    const kept = { asOfSeq: 4, values: { title: 'Kept' }, link: 'e'.repeat(64) }
    store.data.set(key, [{ type: 'baseline', value: { projections: { kept, broken: 'block' } } }])
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const known = [{ sessionId: 'kept', asOfSeq: 4, link: 'e'.repeat(64) }]
    const first = { type: 'baseline', value: { projections: {}, retained: ['kept'] } }
    const second = { type: 'baseline', value: { projections: { fresh: { asOfSeq: 1, values: {} } }, retained: ['kept'] } }
    await collect(recorder.stream('session/control', { args: { request: { known } } }, signal, () => items(first)), 1)
    await collect(recorder.stream('session/control', { args: { request: { known } } }, signal, () => items(second)), 1)
    recorder.dispose()
    await vi.advanceTimersByTimeAsync(0)

    expect(store.data.get(key)).toEqual([
      { type: 'baseline', value: { projections: { kept, fresh: { asOfSeq: 1, values: {} } } } },
    ])
  })

  it('keeps a reconnect opening as received when nothing earlier can complete it', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const key = 'stream session/control {"args":{"request":{}}}'
    const known = [{ sessionId: 'kept', asOfSeq: 4, link: 'e'.repeat(64) }]
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const partial = { type: 'baseline', value: { projections: {}, retained: ['kept'] } }
    await collect(recorder.stream('session/control', { args: { request: { known } } }, signal, () => items(partial)), 1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(store.data.get(key)).toEqual([partial])

    store.data.set(key, [
      { type: 'baseline', value: { projections: { kept: { asOfSeq: 'x', values: 'y' } } } },
      { type: 'projection', sessionId: 'kept', seq: 0, changes: [{ key: 'title', val: 'T' }] },
      { type: 'projection', sessionId: 'kept', seq: 1, changes: [{ key: 7, val: 'ignored' }] },
    ])
    const later = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const open = async (opening: unknown): Promise<unknown> => {
      await collect(later.stream('session/control', { args: { request: { known } } }, signal, () => items(opening)), 1)
      await vi.advanceTimersByTimeAsync(1_000)
      return store.data.get(key)
    }
    expect(await open(partial)).toEqual([
      { type: 'baseline', value: { projections: { kept: { asOfSeq: 0, values: { title: 'T' } } } } },
    ])
    expect(await open('opening')).toEqual(['opening'])
    const listed = { type: 'baseline', value: { projections: [] } }
    expect(await open(listed)).toEqual([listed])
    later.dispose()
  })

  /** The record key of a control stream opened with `delta`. */
  const DELTA_KEY = 'stream session/control {"args":{"request":{"delta":true}}}'
  const link = (seq: number): string => seq.toString(16).padStart(64, '0')
  const splice = (sessionId: string, key: string, seq: number, base: number, length: number, start: number, tail: readonly unknown[]) =>
    ({ type: 'projection', sessionId, seq, changes: [{ key, base, length, start, items: tail }] })

  /**
   * Record one control opening with its later frames, then a reconnect opening
   * that names `known`, and read the record the reconnect left.
   */
  async function refolded(earlier: readonly unknown[], known: readonly unknown[], reopened: readonly unknown[]): Promise<unknown> {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const open = async (request: Record<string, unknown>, frames: readonly unknown[]): Promise<void> => {
      await collect(recorder.stream('session/control', { args: { request } }, signal, () => items(...frames)), frames.length)
      await vi.advanceTimersByTimeAsync(1_000)
    }
    if (earlier.length > 0) await open({ delta: true }, earlier)
    await open({ known, delta: true }, reopened)
    recorder.dispose()
    return store.data.get(DELTA_KEY)
  }

  /** A version no recorded Session holds: it only makes a reconnect opening relative. */
  const elsewhere = [{ sessionId: 'elsewhere', asOfSeq: 1, link: link(1) }]
  const restarted = { type: 'baseline', value: { projections: {} } }

  it('applies recorded splices to an earlier block as the Client does, and drops a value it cannot rebuild', async () => {
    const stale = { asOfSeq: 9, values: { turnOutline: ['a'] }, link: link(9) }
    expect(await refolded([
      {
        type: 'baseline',
        value: {
          projections: {
            grown: { asOfSeq: 4, values: { title: 'Grown', turnOutline: ['a', 'b'] }, link: link(4) },
            stale,
            short: { asOfSeq: 2, values: { title: 'Short', turnOutline: ['a'] }, link: link(2) },
            early: { asOfSeq: 2, values: { turnOutline: ['a'] } },
            scalar: { asOfSeq: 2, values: { turnOutline: 'none' } },
            absent: { asOfSeq: 2, values: {}, link: link(2) },
          },
        },
      },
      splice('grown', 'turnOutline', 6, 4, 2, 1, ['B', 'c']),
      splice('grown', 'turnOutline', 8, 6, 3, 3, ['d']),
      // At or below the value's own seq: already stated.
      splice('grown', 'turnOutline', 7, 6, 3, 1, ['x']),
      splice('stale', 'turnOutline', 9, 4, 1, 1, ['x']),
      // The recorded value is not the one each of these changes.
      splice('short', 'turnOutline', 5, 2, 2, 1, ['b']),
      splice('early', 'turnOutline', 5, 3, 1, 1, ['b']),
      splice('scalar', 'turnOutline', 5, 2, 1, 1, ['b']),
      splice('absent', 'turnOutline', 5, 2, 1, 1, ['b']),
      // An entry without its elements is no change.
      { type: 'projection', sessionId: 'grown', seq: 20, changes: [{ key: 'turnOutline', base: 8, length: 4, start: 1 }] },
    ], elsewhere, [restarted])).toEqual([{
      type: 'baseline',
      value: {
        projections: {
          grown: { asOfSeq: 8, values: { title: 'Grown', turnOutline: ['a', 'B', 'c', 'd'] } },
          stale,
          short: { asOfSeq: 2, values: { title: 'Short' } },
          early: { asOfSeq: 2, values: {} },
          scalar: { asOfSeq: 2, values: {} },
          absent: { asOfSeq: 2, values: {} },
        },
      },
    }])
  })

  it('states the splices of a Session known only from frames as one whole frame per key', async () => {
    expect(await refolded([
      restarted,
      { type: 'projection', sessionId: 'later', seq: 3, changes: [{ key: 'turnOutline', val: ['a'] }], link: link(3) },
      { ...splice('later', 'turnOutline', 5, 3, 1, 1, ['b']), link: link(5) },
      splice('later', 'turnOutline', 4, 3, 1, 1, ['x']),
      // No whole value was recorded for this key.
      splice('later', 'todos', 5, 1, 1, 1, ['x']),
      { type: 'projection', sessionId: 'lost', seq: 3, changes: [{ key: 'turnOutline', val: ['a'] }] },
      splice('lost', 'turnOutline', 6, 3, 2, 1, ['b']),
      { type: 'projection', sessionId: 'unlinked', seq: 2, changes: [{ key: 'steps', val: ['a'] }] },
      splice('unlinked', 'steps', 3, 2, 1, 1, ['b']),
    ], elsewhere, [restarted])).toEqual([
      restarted,
      { type: 'projection', sessionId: 'later', seq: 5, changes: [{ key: 'turnOutline', val: ['a', 'b'] }], link: link(5) },
      { type: 'projection', sessionId: 'unlinked', seq: 3, changes: [{ key: 'steps', val: ['a', 'b'] }] },
    ])
  })

  it('fills the retained keys of a reconnect block from the record, keeping its link at the version the request named', async () => {
    const later = { ...splice('run', 'turnOutline', 11, 6, 2, 2, ['c']), link: link(11) }
    expect(await refolded([
      {
        type: 'baseline',
        value: {
          projections: {
            run: { asOfSeq: 4, values: { title: 'Run', turnOutline: ['a'], todos: ['t'], gone: 1 }, link: link(4) },
            steady: { asOfSeq: 4, values: { title: 'Steady' }, link: link(4) },
          },
        },
      },
      // One event's frames: only its last one carries the link.
      splice('run', 'turnOutline', 6, 4, 1, 1, ['b']),
      { type: 'projection', sessionId: 'run', seq: 6, changes: [{ key: 'sessionStats', val: { turns: 2 } }], link: link(6) },
      // A linked frame at or below the held version leaves the version where it is.
      { type: 'projection', sessionId: 'steady', seq: 3, changes: [{ key: 'title', val: 'Older' }], link: link(3) },
    ], [
      { sessionId: 'run', asOfSeq: 6, link: link(6) },
      { sessionId: 'steady', asOfSeq: 4, link: link(4) },
    ], [
      {
        type: 'baseline',
        value: {
          projections: {
            run: { asOfSeq: 9, values: { todos: ['t', 'u'] }, link: link(9), retained: ['title', 'turnOutline', 'sessionStats'] },
            steady: { asOfSeq: 7, values: {}, retained: ['title'] },
          },
        },
      },
      later,
    ])).toEqual([
      {
        type: 'baseline',
        value: {
          projections: {
            run: {
              asOfSeq: 11,
              values: { title: 'Run', turnOutline: ['a', 'b', 'c'], sessionStats: { turns: 2 }, todos: ['t', 'u'] },
              link: link(11),
            },
            steady: { asOfSeq: 7, values: { title: 'Steady' } },
          },
        },
      },
    ])
  })

  it('keeps the link of the newest frame on a block that frames changed, across two reconnects', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const open = async (known: readonly unknown[], frames: readonly unknown[]): Promise<unknown> => {
      await collect(recorder.stream('session/control', { args: { request: { known, delta: true } } }, signal, () => items(...frames)), frames.length)
      await vi.advanceTimersByTimeAsync(1_000)
      return store.data.get(DELTA_KEY)
    }
    await open([], [
      {
        type: 'baseline',
        value: {
          projections: {
            run: { asOfSeq: 4, values: { turnOutline: ['a'], todos: [] }, link: link(4) },
            open: { asOfSeq: 4, values: { turnOutline: ['a'], todos: [] }, link: link(4) },
          },
        },
      },
      { ...splice('run', 'turnOutline', 6, 4, 1, 1, ['b']), link: link(6) },
      // The record ends inside this event: its last frame, the one with the link, never arrived.
      { ...splice('open', 'turnOutline', 6, 4, 1, 1, ['b']), link: link(6) },
      { type: 'projection', sessionId: 'open', seq: 8, changes: [{ key: 'todos', val: ['t'] }] },
    ])
    // The Host holds both Sessions where the page does, so it restates neither.
    const held = [{ sessionId: 'run', asOfSeq: 6, link: link(6) }, { sessionId: 'open', asOfSeq: 6, link: link(6) }]
    expect(await open(held, [
      { type: 'baseline', value: { projections: {}, retained: ['run', 'open'] } },
      { type: 'projection', sessionId: 'run', seq: 8, changes: [{ key: 'todos', val: ['t'] }], link: link(8) },
    ])).toEqual([
      {
        type: 'baseline',
        value: {
          projections: {
            run: { asOfSeq: 8, values: { turnOutline: ['a', 'b'], todos: ['t'] }, link: link(8) },
            open: { asOfSeq: 8, values: { turnOutline: ['a', 'b'], todos: ['t'] } },
          },
        },
      },
    ])
    // The second reconnect's block keeps its link: the record still holds the version the page names.
    expect(await open([{ sessionId: 'run', asOfSeq: 8, link: link(8) }], [{
      type: 'baseline',
      value: { projections: { run: { asOfSeq: 10, values: { todos: ['t', 'u'] }, link: link(10), retained: ['turnOutline'] } } },
    }])).toEqual([{
      type: 'baseline',
      value: {
        projections: {
          run: { asOfSeq: 10, values: { turnOutline: ['a', 'b'], todos: ['t', 'u'] }, link: link(10) },
          open: { asOfSeq: 8, values: { turnOutline: ['a', 'b'], todos: ['t'] } },
        },
      },
    }])
    recorder.dispose()
  })

  it('drops the link of a reconnect block the record cannot vouch for, and leaves the keys it does not hold retained', async () => {
    const partial = (retained: readonly unknown[]) => ({ asOfSeq: 9, values: { todos: [] }, link: link(9), retained })
    expect(await refolded([
      {
        type: 'baseline',
        value: {
          projections: {
            moved: { asOfSeq: 4, values: { title: 'Moved' }, link: link(4) },
            unlinked: { asOfSeq: 4, values: { title: 'Unlinked' } },
            missing: { asOfSeq: 4, values: { title: 'Missing' }, link: link(4) },
            refused: { asOfSeq: 4, values: { turnOutline: ['a'] }, link: link(4) },
            odd: { asOfSeq: 4, values: { title: 'Odd' }, link: link(4) },
          },
        },
      },
      // A frame's link moves a version the record holds; it never gives it one.
      { type: 'projection', sessionId: 'unlinked', seq: 6, changes: [{ key: 'todos', val: [] }], link: link(6) },
      splice('refused', 'turnOutline', 6, 4, 2, 1, ['b']),
      { type: 'projection', sessionId: 'framed', seq: 3, changes: [{ key: 'title', val: 'Framed' }], link: link(3) },
      { type: 'projection', sessionId: 'framed', seq: 3, changes: [{ key: 'gone', val: 1 }] },
    ], [
      'junk',
      // The page took this version from a source the control record never saw.
      { sessionId: 'moved', asOfSeq: 5, link: link(5) },
      { sessionId: 'unlinked', asOfSeq: 6, link: link(6) },
      { sessionId: 'missing', asOfSeq: 4, link: link(4) },
      { sessionId: 'refused', asOfSeq: 4, link: link(4) },
      { sessionId: 'odd', asOfSeq: 4, link: link(4) },
      { sessionId: 'framed', asOfSeq: 3, link: link(3) },
    ], [{
      type: 'baseline',
      value: {
        projections: {
          moved: partial(['title']),
          unlinked: partial(['title']),
          missing: partial(['title', 'turnOutline']),
          refused: partial(['turnOutline']),
          odd: { asOfSeq: 9, link: link(9), retained: ['title', 7] },
          framed: partial(['title']),
          fresh: partial(['title']),
        },
      },
    }])).toEqual([{
      type: 'baseline',
      value: {
        projections: {
          moved: { asOfSeq: 9, values: { title: 'Moved', todos: [] } },
          unlinked: { asOfSeq: 9, values: { title: 'Unlinked', todos: [] } },
          // A page that still holds these keys keeps them; one that does not reads the projections again.
          missing: { asOfSeq: 9, values: { title: 'Missing', todos: [] }, retained: ['turnOutline'] },
          refused: { asOfSeq: 9, values: { todos: [] }, retained: ['turnOutline'] },
          odd: { asOfSeq: 9, values: { title: 'Odd' }, retained: [7] },
          framed: { asOfSeq: 9, values: { title: 'Framed', todos: [] } },
          fresh: { asOfSeq: 9, values: { todos: [] }, retained: ['title'] },
        },
      },
    }])
  })

  it('leaves a reconnect block its retained keys, without its link, when no record holds them', async () => {
    const known = [{ sessionId: 'run', asOfSeq: 6, link: link(6) }]
    const opening = {
      type: 'baseline',
      value: { projections: { run: { asOfSeq: 9, values: { todos: ['t'] }, link: link(9), retained: ['turnOutline'] } }, retained: ['idle'] },
    }
    expect(await refolded([], known, [opening])).toEqual([
      { type: 'baseline', value: { projections: { run: { asOfSeq: 9, values: { todos: ['t'] }, retained: ['turnOutline'] } } } },
    ])
  })

  it('reads a record an earlier build wrote in this build\'s forms, so an offline copy survives the cut-over', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const block = { asOfSeq: 2, values: { title: 'Fork', turnOutline: ['a'] }, link: link(2) }
    const partial = { asOfSeq: 3, values: {}, retained: ['title'] }
    store.data.set(DELTA_KEY, [
      { type: 'baseline', value: { projections: { fork: block, partial } } },
      { type: 'projection', sessionId: 'fork', key: 'title', value: 'Renamed', seq: 3, link: link(3) },
      { type: 'projection-splice', sessionId: 'fork', key: 'turnOutline', seq: 4, base: 2, length: 1, start: 1, items: ['b'], link: link(4) },
      { type: 'other' },
    ])

    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    const replayed = await collect(
      replay.stream('session/control', { args: { request: { known: [], delta: true } } }, signal, () => items()),
      2,
    )
    expect(replayed).toEqual([
      {
        type: 'baseline',
        value: {
          projections: {
            fork: { asOfSeq: 4, values: { title: 'Renamed', turnOutline: ['a', 'b'] }, link: link(4) },
            partial,
          },
        },
      },
      { type: 'other' },
    ])
    replay.dispose()
  })

  it('reads the record of another stream as it was written', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    // Items that have the fields of an earlier build's control frames, in records that are not control records.
    const keyed = { type: 'projection', sessionId: 'fork', key: 'title', value: 'Renamed', seq: 3 }
    const spliced = { type: 'projection-splice', sessionId: 'fork', key: 'turnOutline', seq: 4, base: 2, length: 1, start: 1, items: ['b'] }
    store.data.set('stream job/list {"args":{}}', [keyed, spliced])

    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    expect(await collect(replay.stream('job/list', { args: {} }, signal, () => items()), 2)).toEqual([keyed, spliced])
    replay.dispose()
  })

  it('folds a reconnect opening over an earlier build\'s record, completing it in this build\'s forms', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    store.data.set(DELTA_KEY, [
      { type: 'baseline', value: { projections: { fork: { asOfSeq: 4, values: { title: 'Fork', turnOutline: ['a'] }, link: link(4) } } } },
      { type: 'projection-splice', sessionId: 'fork', key: 'turnOutline', seq: 6, base: 4, length: 1, start: 1, items: ['b'], link: link(6) },
    ])
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const known = [{ sessionId: 'fork', asOfSeq: 6, link: link(6) }]
    const partial = {
      type: 'baseline',
      value: { projections: { fork: { asOfSeq: 9, values: { todos: [] }, link: link(9), retained: ['title', 'turnOutline'] } } },
    }
    await collect(recorder.stream('session/control', { args: { request: { known, delta: true } } }, signal, () => items(partial)), 1)
    await vi.advanceTimersByTimeAsync(1_000)
    recorder.dispose()

    expect(store.data.get(DELTA_KEY)).toEqual([{
      type: 'baseline',
      value: { projections: { fork: { asOfSeq: 9, values: { title: 'Fork', turnOutline: ['a', 'b'], todos: [] }, link: link(9) } } },
    }])
  })

  it('ends every replayed stream as a carrier failure once the Host is reachable again', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    await collect(recorder.stream('workspace/follow', { args: {} }, signal, () => items('baseline', 'upsert')), 2)
    await vi.advanceTimersByTimeAsync(1_000)
    recorder.dispose()

    const connection = fakeConnection()
    const environment = fakeEnvironment(false)
    const replay = new OfflineReplay(store, connection, environment)
    const open = (): AsyncIterator<unknown> =>
      replay.stream('workspace/follow', { args: {} }, signal, () => items())[Symbol.asyncIterator]()
    const [waiting, drained, unread] = [open(), open(), open()]
    for (const iterator of [waiting, drained]) {
      expect(await iterator.next()).toEqual({ done: false, value: 'baseline' })
      expect(await iterator.next()).toEqual({ done: false, value: 'upsert' })
    }
    const pending = waiting.next()
    let settled = false
    const ended = expect(pending.finally(() => { settled = true })).rejects.toBeInstanceOf(RemoteStreamCarrierError)
    environment.reachable = false
    await vi.advanceTimersByTimeAsync(5_000)
    expect(replay.active).toBe(true)
    expect(settled).toBe(false)

    environment.reachable = true
    environment.emit(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(replay.active).toBe(false)
    expect(connection.held).toEqual([true, false])
    expect(connection.reconnects).toBe(2)
    await ended
    await expect(pending).rejects.toThrow('the Host is reachable again')
    await expect(drained.next()).rejects.toBeInstanceOf(RemoteStreamCarrierError)
    await expect(unread.next()).rejects.toBeInstanceOf(RemoteStreamCarrierError)
    replay.dispose()
  })

  it('returns a consumer that reopens only on carrier failure to the live Host after replay', async () => {
    let generation: ConnectionGeneration | undefined = { id: 1, host: { home: '/home/me' } }
    const listeners = new Set<() => void>()
    const publish = (next: ConnectionGeneration | undefined): void => {
      generation = next
      for (const listener of [...listeners]) listener()
    }
    const host = { baseline: 'v1', opens: 0, carriers: new Set<(error: Error) => void>() }
    const connection: OfflineReplayConnection = {
      state: { getSnapshot: () => 'connected' as const, subscribe: () => () => {} },
      generation: {
        getSnapshot: () => generation,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
      holdNetworkAvailable: () => {},
      reconnect: () => {
        const id = (generation?.id ?? 0) + 1
        publish(undefined)
        for (const fail of [...host.carriers]) fail(new RemoteStreamCarrierError('carrier replaced'))
        queueMicrotask(() => { publish({ id, host: { home: '/home/me' } }) })
      },
    }
    const follow = (signal: AbortSignal): AsyncIterable<unknown> => (async function* () {
      host.opens++
      yield host.baseline
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error): void => {
          host.carriers.delete(fail)
          reject(error)
        }
        host.carriers.add(fail)
        signal.addEventListener('abort', () => {
          host.carriers.delete(fail)
          resolve()
        }, { once: true })
      })
    })()
    const environment = fakeEnvironment()
    const replay = new OfflineReplay(memoryStore(), connection, environment)
    const stream = new RemoteStream<unknown>(connection, {
      name: 'test follow',
      open: signal => replay.stream('workspace/follow', { args: {} }, signal, () => follow(signal)),
      ended: () => new Error('test follow ended'),
    })
    const seen: unknown[] = []
    const consuming = (async () => {
      for await (const item of stream) {
        item.accept()
        seen.push(item.value)
      }
    })()
    await vi.waitFor(() => { expect(seen).toEqual(['v1']) })
    await vi.advanceTimersByTimeAsync(1_000)

    environment.emit(false)
    await vi.waitFor(() => { expect(seen).toEqual(['v1', 'v1']) })
    host.baseline = 'v2'
    environment.emit(true)
    await vi.waitFor(() => { expect(seen).toEqual(['v1', 'v1', 'v2']) })
    expect(host.opens).toBe(2)
    expect(host.carriers.size).toBe(1)

    await stream.dispose()
    await consuming
    replay.dispose()
  })
})

describe('browserReplayEnvironment', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('counts a proxy gateway failure as an unreachable Host and any other answer as reachable', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} })
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('fetch', fetch)
    const environment = browserReplayEnvironment('http://127.0.0.1/api/offline-probe')!
    for (const [status, reachable] of [[502, false], [503, false], [504, false], [404, true], [401, true]] as const) {
      fetch.mockResolvedValueOnce(new Response(null, { status }))
      await expect(environment.probe(new AbortController().signal)).resolves.toBe(reachable)
    }
  })
})

describe('OfflineReplay failure paths', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('probes after a slow first connection, and not once a generation exists', async () => {
    let state: 'connecting' | 'connected' = 'connecting'
    let generation: ConnectionGeneration | undefined
    let notify: (() => void) | undefined
    const connection: OfflineReplayConnection = {
      ...fakeConnection(),
      state: { getSnapshot: () => state, subscribe: (listener) => { notify = listener; return () => { notify = undefined } } },
      generation: { getSnapshot: () => generation, subscribe: () => () => {} },
    }
    const environment = fakeEnvironment()
    environment.reachable = false
    const replay = new OfflineReplay(memoryStore(), connection, environment)
    generation = { id: 1, host: { home: '/home/me' } }
    await vi.advanceTimersByTimeAsync(3_000)
    expect(replay.active).toBe(false)

    generation = undefined
    notify?.()
    await vi.advanceTimersByTimeAsync(2_999)
    expect(replay.active).toBe(false)
    state = 'connected'
    notify?.()
    state = 'connecting'
    notify?.()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(replay.active).toBe(true)
    replay.dispose()
    expect(notify).toBeUndefined()
  })

  it('rethrows live failures it cannot answer from the record', async () => {
    const replay = new OfflineReplay(memoryStore(), fakeConnection(), fakeEnvironment())
    const cancelled = new AbortController()
    cancelled.abort()
    const offline = new TypeError('fetch failed')
    await expect(replay.call('session/list', {}, () => Promise.reject(offline), cancelled.signal)).rejects.toBe(offline)
    const live = new AbortController().signal
    await expect(replay.call('session/list', {}, () => Promise.reject(offline), live)).rejects.toBe(offline)
    await expect(replay.call('session/send', {}, () => Promise.reject(offline), live)).rejects.toBe(offline)
    const remote = new Error('remote failed')
    await expect(replay.call('session/list', {}, () => Promise.reject(remote), live)).rejects.toBe(remote)
    replay.dispose()
    await expect(replay.call('session/list', {}, () => Promise.reject(remote), live)).rejects.toBe(remote)
  })

  it('keeps only the latest frame for job/list and compacts legacy job/list logs on read', async () => {
    const store = memoryStore()
    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const values = Array.from({ length: 200 }, (_, index) => ({ type: 'rows', jobs: [{ id: `j-${String(index)}` }] }))
    await collect(replay.stream('job/list', { args: {} }, new AbortController().signal, () => items(...values)), values.length)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(store.data.get('stream job/list {"args":{}}')).toEqual([values.at(-1)])
    replay.dispose()

    store.data.set('stream job/list {"args":{}}', [values[0], values[1], values.at(-1)])
    const restored = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    expect(await collect(restored.stream('job/list', { args: {} }, new AbortController().signal, () => items()), 1))
      .toEqual([values.at(-1)])
    restored.dispose()
  })

  it('compacts high-volume session/control logs in memory, preserves summary/retained flags, and compacts legacy logs on read', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const opening = {
      type: 'baseline',
      value: {
        projections: {
          busy: { asOfSeq: 0, values: { title: 'Init' }, summary: true },
          partial: { asOfSeq: 0, values: {}, retained: ['title', 'todos'] },
          invalid: 'kept-as-is',
        },
      },
    }
    const burst = [
      opening,
      ...Array.from({ length: 100 }, (_, index) => ({
        type: 'projection', sessionId: 'busy', seq: index + 1, changes: [{ key: 'title', val: `Turn ${String(index + 1)}` }],
      })),
      { type: 'projection', sessionId: 'partial', seq: 1, changes: [{ key: 'title', val: 'Filled' }] },
      ...Array.from({ length: 10 }, (_, index) => ({
        type: 'projection', sessionId: 'unbaselined', seq: index + 1, changes: [{ key: 'todos', val: [index] }],
      })),
    ]
    await collect(recorder.stream('session/control', { args: { request: { known: [] } } }, signal, () => items(...burst)), burst.length)
    await vi.advanceTimersByTimeAsync(1_000)
    recorder.dispose()

    const stored = store.data.get('stream session/control {"args":{"request":{}}}')
    expect(stored).toEqual([
      {
        type: 'baseline',
        value: {
          projections: {
            invalid: 'kept-as-is',
            busy: { asOfSeq: 100, values: { title: 'Turn 100' }, summary: true },
            partial: { asOfSeq: 1, values: { title: 'Filled' }, retained: ['todos'] },
          },
        },
      },
      { type: 'projection', sessionId: 'unbaselined', seq: 10, changes: [{ key: 'todos', val: [9] }] },
    ])
  })

  it('folds workspace/follow increments into one baseline frame and compacts legacy logs on read', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    const w1 = { workspaceId: 'w1', path: '/a', title: 'A', sessionIds: ['s1'], createdAt: '1', updatedAt: '1' }
    const w2 = { workspaceId: 'w2', path: '/b', title: 'B', sessionIds: [], createdAt: '2', updatedAt: '2' }
    const w1Renamed = { ...w1, title: 'A2', updatedAt: '3' }
    const frames = [
      { type: 'baseline', value: { items: [w1], archivedSessionIds: [], pinnedSessionIds: [], sessionParents: {}, detachedSessionIds: [] } },
      { type: 'upsert', workspace: w2 },
      { type: 'upsert', workspace: w1Renamed },
      { type: 'order', workspaceIds: ['w1', 'w2'] },
      { type: 'archived', archivedSessionIds: ['s1'] },
      { type: 'pinned', pinnedSessionIds: ['s2'] },
      { type: 'parents', sessionParents: { s2: 's1' } },
      {
        type: 'registry',
        value: {
          workspaceIds: ['w2', 'w1'],
          archivedSessionIds: ['s3'],
          pinnedSessionIds: ['s4'],
          sessionParents: { s4: 's3' },
          detachedSessionIds: ['s4'],
        },
      },
      { type: 'remove', workspaceId: 'w2' },
      { type: 'replace', value: { items: [w1Renamed], archivedSessionIds: ['s9'], pinnedSessionIds: [], sessionParents: {}, detachedSessionIds: [] } },
    ]
    await collect(recorder.stream('workspace/follow', { args: {} }, signal, () => items(...frames)), frames.length)
    await vi.advanceTimersByTimeAsync(1_000)
    recorder.dispose()

    const key = 'stream workspace/follow {"args":{}}'
    expect(store.data.get(key)).toEqual([
      { type: 'baseline', value: { items: [w1Renamed], archivedSessionIds: ['s9'], pinnedSessionIds: [], sessionParents: {}, detachedSessionIds: [] } },
    ])

    // Legacy uncompacted log in IndexedDB folds on read, preserving unrecognized trailing frames.
    store.data.set(key, [
      frames[0],
      frames[1],
      { type: 'unknown' },
      { type: 'replace', value: null },
      { type: 'registry', value: null },
      { type: 'upsert', workspace: null },
      { type: 'remove', workspaceId: 7 },
      { type: 'order', workspaceIds: 'bad' },
      { type: 'archived', archivedSessionIds: 'bad' },
      { type: 'pinned', pinnedSessionIds: 'bad' },
      { type: 'parents', sessionParents: null },
      { type: 'order', workspaceIds: ['other'] },
    ])
    const restored = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    expect(await collect(restored.stream('workspace/follow', { args: {} }, signal, () => items()), 10)).toEqual([
      { type: 'baseline', value: { items: [w2, w1], archivedSessionIds: [], pinnedSessionIds: [], sessionParents: {}, detachedSessionIds: [] } },
      { type: 'unknown' },
      { type: 'replace', value: null },
      { type: 'registry', value: null },
      { type: 'upsert', workspace: null },
      { type: 'remove', workspaceId: 7 },
      { type: 'order', workspaceIds: 'bad' },
      { type: 'archived', archivedSessionIds: 'bad' },
      { type: 'pinned', pinnedSessionIds: 'bad' },
      { type: 'parents', sessionParents: null },
    ])
    restored.dispose()

    // Unrecognized workspace stream logs cap at STREAM_LOG_LIMIT and stay verbatim on read.
    const cappedStore = memoryStore()
    const capped = new OfflineReplay(cappedStore, fakeConnection(), fakeEnvironment())
    const rawValues = Array.from({ length: 20_001 }, (_, index) => index)
    await collect(capped.stream('workspace/follow', { args: {} }, signal, () => items(...rawValues)), rawValues.length)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(cappedStore.data.get(key)).toHaveLength(20_000)
    capped.dispose()
    const rawRestored = new OfflineReplay(cappedStore, fakeConnection(), fakeEnvironment(false))
    expect(await collect(rawRestored.stream('workspace/follow', { args: {} }, signal, () => items()), 2)).toEqual([0, 1])
    rawRestored.dispose()
  })

  it('leaves non-baseline control logs verbatim and handles flush with settled timers', async () => {
    const store = memoryStore()
    const signal = new AbortController().signal
    const recorder = new OfflineReplay(store, fakeConnection(), fakeEnvironment())
    await collect(recorder.stream('session/control', { args: {} }, signal, () => items('not-a-baseline', 'second')), 2)
    await vi.advanceTimersByTimeAsync(1_000)
    // Already flushed by timer; a second flush skips settled timers cleanly.
    recorder.flush()
    recorder.dispose()

    const replay = new OfflineReplay(store, fakeConnection(), fakeEnvironment(false))
    expect(await collect(replay.stream('session/control', { args: {} }, signal, () => items()), 2))
      .toEqual(['not-a-baseline', 'second'])
    replay.dispose()

    // Reconnecting before the 1s persist timer folds uncompacted earlier frames directly.
    const hex = (seq: number): string => seq.toString(16).padStart(64, '0')
    const quickStore = memoryStore()
    const quick = new OfflineReplay(quickStore, fakeConnection(), fakeEnvironment())
    const base = { type: 'baseline', value: { projections: { s1: { asOfSeq: 1, values: { title: 'A' }, link: hex(1) } } } }
    await collect(quick.stream('session/control', { args: { request: { known: [], delta: true } } }, signal, () => items(
      base,
      { type: 'projection', sessionId: 's1', seq: 2, changes: [{ key: 'title', val: 'B' }], link: hex(2) },
      { type: 'projection', sessionId: 'unseen', seq: 1, changes: [{ key: 'title' }] },
    )), 3)
    await collect(quick.stream('session/control', { args: { request: { known: [{ sessionId: 's1', asOfSeq: 2, link: hex(2) }], delta: true } } }, signal, () => items(
      { type: 'baseline', value: { projections: {}, retained: ['s1'] } },
    )), 1)
    await vi.advanceTimersByTimeAsync(1_000)
    quick.dispose()
    expect(quickStore.data.get('stream session/control {"args":{"request":{"delta":true}}}')).toEqual([
      { type: 'baseline', value: { projections: { s1: { asOfSeq: 2, values: { title: 'B' }, link: hex(2) } } } },
    ])
  })

  it('holds unrecorded follow/watch streams while offline and rejects job/follow and unresumed session/follow', async () => {
    const environment = fakeEnvironment(false)
    environment.reachable = false
    const replay = new OfflineReplay(memoryStore(), fakeConnection(), environment)
    const signal = new AbortController().signal
    const heldIterators = [
      replay.stream('remoteAccess/follow', { args: {} }, signal, () => items())[Symbol.asyncIterator](),
      replay.stream('sessionStatus/follow', { args: {} }, signal, () => items())[Symbol.asyncIterator](),
      replay.stream('workspaceFiles/watch', { args: {} }, signal, () => items())[Symbol.asyncIterator](),
    ]
    const settled = heldIterators.map(iterator => expect(iterator.next()).rejects.toThrow('the Host is reachable again'))
    await expect(collect(replay.stream('job/follow', { args: {} }, signal, () => items()), 1))
      .rejects.toBeInstanceOf(RemoteStreamCarrierError)
    await expect(collect(replay.stream('terminal/attach', { args: {} }, signal, () => items()), 1))
      .rejects.toBeInstanceOf(RemoteStreamCarrierError)

    environment.reachable = true
    replay.probeNow()
    await vi.advanceTimersByTimeAsync(0)
    await Promise.all(settled)
    replay.dispose()
  })

  it('falls back to recorded reads on HTTP 502/503/504 and TimeoutError, and flushes pending logs on demand', async () => {
    const store = memoryStore()
    const connection = fakeConnection()
    const environment = fakeEnvironment()
    const replay = new OfflineReplay(store, connection, environment)
    const signal = new AbortController().signal
    await replay.call('session/list', {}, () => Promise.resolve(ok(['cached'])), signal)
    await collect(replay.stream('job/list', { args: {} }, signal, () => items({ type: 'rows', jobs: [] })), 1)
    replay.flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.data.get('stream job/list {"args":{}}')).toEqual([{ type: 'rows', jobs: [] }])

    environment.reachable = false
    const gatewayError = new Error('transport failure for /api/session/list: HTTP 502')
    await expect(replay.call('session/list', {}, () => Promise.reject(gatewayError), signal))
      .resolves.toEqual(ok(['cached']))
    expect(replay.active).toBe(true)
    expect(replay.consumeInternalReconnect()).toBe(true)
    expect(replay.consumeInternalReconnect()).toBe(false)

    environment.reachable = true
    replay.probeNow()
    await vi.advanceTimersByTimeAsync(0)
    expect(replay.active).toBe(false)

    environment.reachable = false
    const timeout = new DOMException('The operation timed out.', 'TimeoutError')
    await expect(replay.call('session/list', {}, () => Promise.reject(timeout), signal))
      .resolves.toEqual(ok(['cached']))
    replay.dispose()
    // probeNow and flush are inert after disposal.
    replay.probeNow()
    replay.flush()
  })

  it('shares one probe, treats a failed probe as unreachable, and does nothing once disposed', async () => {
    let settle: ((reachable: boolean) => void) | undefined
    let fail: ((error: Error) => void) | undefined
    const probe = vi.fn(() => new Promise<boolean>((resolve, reject) => { settle = resolve; fail = reject }))
    const environment = { ...fakeEnvironment(false), probe }
    const replay = new OfflineReplay(memoryStore(), fakeConnection(), environment)
    expect(replay.active).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    environment.emit(true)
    expect(probe).toHaveBeenCalledTimes(1)
    fail?.(new Error('network down'))
    await vi.advanceTimersByTimeAsync(0)
    expect(replay.active).toBe(true)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(probe).toHaveBeenCalledTimes(2)
    replay.dispose()
    settle?.(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(replay.active).toBe(true)
  })

  it('treats records it cannot read as absent and reports writes it cannot store', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store: OfflineReplayStore = {
      get: () => Promise.reject(new Error('read refused')),
      put: () => Promise.reject(new Error('write refused')),
    }
    const environment = fakeEnvironment()
    const replay = new OfflineReplay(store, fakeConnection(), environment)
    const signal = new AbortController().signal
    await expect(replay.call('session/list', {}, () => Promise.resolve(ok([])), signal)).resolves.toEqual(ok([]))
    await vi.advanceTimersByTimeAsync(0)
    environment.reachable = false
    await expect(replay.call('session/list', {}, () => Promise.reject(new TypeError('fetch failed')), signal))
      .rejects.toThrow('fetch failed')
    expect(warn).toHaveBeenCalledWith('[offline-replay] write failed:', new Error('write refused'))
    expect(warn).toHaveBeenCalledWith('[offline-replay] read failed:', new Error('read refused'))
    replay.dispose()
    warn.mockRestore()
  })

  it('reports the browser network state and its transitions', () => {
    expect(browserReplayEnvironment('http://127.0.0.1/api/offline-probe')).toBeUndefined()
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    vi.stubGlobal('navigator', { onLine: false })
    try {
      const environment = browserReplayEnvironment('http://127.0.0.1/api/offline-probe')!
      expect(environment.online()).toBe(false)
      const seen: boolean[] = []
      const unwatch = environment.watch((online) => { seen.push(online) })
      target.dispatchEvent(new Event('online'))
      target.dispatchEvent(new Event('offline'))
      unwatch()
      target.dispatchEvent(new Event('online'))
      expect(seen).toEqual([true, false])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

const DATABASE = 'dsh-offline-replay'

/**
 * Open the record database directly, as another page or an earlier build would.
 * @param factory - the IndexedDB factory the store under test also uses.
 * @param version - version to open, or undefined for the current one.
 * @param upgrade - runs in an upgrade; omitted, an upgrade creates no object store.
 * @returns the open connection, which the caller closes.
 */
function openDirectly(factory: IDBFactory, version?: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = version === undefined ? factory.open(DATABASE) : factory.open(DATABASE, version)
    request.onupgradeneeded = () => { upgrade?.(request.result) }
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { reject(request.error ?? new Error('record database open failed')) }
  })
}

/** Leave a version-1 record database with no object store, the state some browser profiles hold. */
async function leaveStorelessDatabase(factory: IDBFactory): Promise<void> {
  const db = await openDirectly(factory, 1)
  expect([...db.objectStoreNames]).toEqual([])
  db.close()
}

describe('openIndexedDbReplayStore', () => {
  let factory: IDBFactory
  let warn: MockInstance<typeof console.warn>

  beforeEach(() => {
    factory = new IDBFactory()
    vi.stubGlobal('indexedDB', factory)
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('is absent without IndexedDB, and stores and reads records', async () => {
    vi.stubGlobal('indexedDB', undefined)
    expect(openIndexedDbReplayStore()).toBeUndefined()
    vi.stubGlobal('indexedDB', factory)
    const store = openIndexedDbReplayStore()!
    await expect(store.get('k')).resolves.toBeUndefined()
    await store.put('k', { value: 1 })
    await expect(store.get('k')).resolves.toEqual({ value: 1 })
    expect(warn).not.toHaveBeenCalled()
  })

  it('adds the object store to a version-1 database left without it, once, and keeps what it then stores', async () => {
    await leaveStorelessDatabase(factory)
    const store = openIndexedDbReplayStore()!
    await store.put('k', { value: 1 })
    await store.put('j', { value: 2 })
    await expect(store.get('k')).resolves.toEqual({ value: 1 })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[offline-replay] the record database has no "records" object store and so holds no records; adding the store')

    // The next page load reads what this one stored, without repairing again.
    const reloaded = openIndexedDbReplayStore()!
    await expect(reloaded.get('j')).resolves.toEqual({ value: 2 })
    expect(warn).toHaveBeenCalledTimes(1)
    const db = await openDirectly(factory)
    expect(db.version).toBe(2)
    expect([...db.objectStoreNames]).toEqual(['records'])
    db.close()
  })

  it('reports a repair that another page blocks once, keeps no records for the rest of the page, and repairs on the next load', async () => {
    await leaveStorelessDatabase(factory)
    // An earlier build's page holds the database open and never answers a version change.
    const holder = await openDirectly(factory)
    const store = openIndexedDbReplayStore()!
    await expect(store.put('k', 1)).resolves.toBeUndefined()
    await expect(store.get('k')).resolves.toBeUndefined()
    await store.put('j', 2)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenLastCalledWith(
      '[offline-replay] the record database cannot be repaired; this page keeps no offline records until it reloads:',
      new Error('offline replay: another page keeps the record database open at its older version'),
    )

    // The blocked upgrade completes once the holder closes; the store closes that late connection.
    holder.close()
    const reloaded = openIndexedDbReplayStore()!
    await reloaded.put('k', 3)
    await expect(reloaded.get('k')).resolves.toBe(3)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('reports an upgrade that leaves the store missing, and a store that goes missing again after the repair', async () => {
    await leaveStorelessDatabase(factory)
    const open = factory.open.bind(factory)
    // The repair's upgrade answers with the unchanged database.
    vi.spyOn(factory, 'open').mockImplementationOnce(name => open(name)).mockImplementationOnce(name => open(name, 1))
    await expect(openIndexedDbReplayStore()!.get('k')).resolves.toBeUndefined()
    expect(warn).toHaveBeenLastCalledWith(
      '[offline-replay] the record database cannot be repaired; this page keeps no offline records until it reloads:',
      new Error('offline replay: the record object store is still missing after the upgrade'),
    )

    warn.mockClear()
    const store = openIndexedDbReplayStore()!
    await store.put('k', 1)
    // Another page deletes the database and leaves it without the store again.
    await new Promise<void>((resolve) => { factory.deleteDatabase(DATABASE).onsuccess = () => { resolve() } })
    await leaveStorelessDatabase(factory)
    await expect(store.get('k')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenLastCalledWith(
      '[offline-replay] the record database cannot be repaired; this page keeps no offline records until it reloads:',
      new Error('offline replay: the record object store is missing again after this page added it'),
    )
  })

  it('reopens after the browser closes the connection, and retries an open that failed', async () => {
    const open = factory.open.bind(factory)
    const opens = vi.spyOn(factory, 'open')
    const store = openIndexedDbReplayStore()!
    await store.put('k', 1)
    const first = opens.mock.results[0]!.value as { readonly result: IDBDatabase }
    // An abnormal closure: the connection is closed, then the browser fires `close`.
    first.result.close()
    first.result.onclose?.call(first.result, new Event('close'))
    await expect(store.get('k')).resolves.toBe(1)

    // A close the event has not reported yet fails the transaction; the store reopens once.
    const second = opens.mock.results[1]!.value as { readonly result: IDBDatabase }
    second.result.close()
    await expect(store.get('k')).resolves.toBe(1)
    expect(opens).toHaveBeenCalledTimes(3)
    // Its close event, arriving late, leaves the replacement connection in place.
    second.result.onclose?.call(second.result, new Event('close'))
    await expect(store.get('k')).resolves.toBe(1)
    expect(opens).toHaveBeenCalledTimes(3)

    const third = opens.mock.results[2]!.value as { readonly result: IDBDatabase }
    third.result.close()
    const upgraded = await openDirectly(factory, 2)
    upgraded.close()
    opens.mockImplementationOnce(name => open(name, 1)).mockImplementationOnce(name => open(name, 1))
    await expect(store.get('k')).rejects.toMatchObject({ name: 'VersionError' })
    await expect(store.get('k')).rejects.toMatchObject({ name: 'VersionError' })
    await expect(store.get('k')).resolves.toBe(1)
  })

  it('gives way to another page\'s upgrade, then reads the upgraded database', async () => {
    const store = openIndexedDbReplayStore()!
    await store.put('k', 1)
    const upgraded = await openDirectly(factory, 2, (db) => { db.createObjectStore('other') })
    upgraded.close()
    await expect(store.get('k')).resolves.toBe(1)
  })

  it('fails a request the database refuses, and a transaction that fails again after reopening', async () => {
    const store = openIndexedDbReplayStore()!
    await store.put('k', 1)
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      return this.add(value, key)
    })
    await expect(store.put('k', 2)).rejects.toMatchObject({ name: 'ConstraintError' })
    await expect(store.put('k', () => {})).rejects.toMatchObject({ name: 'DataCloneError' })
    const closed = new DOMException('The connection is closing.', 'InvalidStateError')
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => { throw closed })
    await expect(store.get('k')).rejects.toBe(closed)
  })
})
