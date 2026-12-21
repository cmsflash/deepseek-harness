/**
 * Offline replay for a browser page: while the Host is reachable, successful
 * read responses and selected stream logs are persisted in browser storage;
 * while it is not, the same calls are answered from that record so the page can
 * show what it last saw. Calls without a record fail as carrier failures.
 */

import type { ConnectionHandle, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection/client'
import { RemoteStreamCarrierError } from './stream-client.ts'

/** Persistence for replay records; values are structured-clone data. */
export interface OfflineReplayStore {
  /**
   * @param key - record key.
   * @returns the stored value, or undefined when absent.
   */
  get(key: string): Promise<unknown>
  /**
   * @param key - record key.
   * @param value - structured-clone value replacing the record.
   */
  put(key: string, value: unknown): Promise<void>
}

/**
 * How one recorded stream stores its state for offline replay (see {@link REPLAYED_STREAMS}):
 * `opening` keeps only the opening frame, `latest` keeps only the newest frame,
 * `workspace` folds Workspace increments into one baseline frame, and `control`
 * folds Session control frames into a compact baseline plus latest unbaselined frames.
 */
type StreamRecording = 'opening' | 'latest' | 'workspace' | 'control'

/**
 * Unary endpoints whose successful results are recorded and replayed. Only
 * reads belong here: replaying a mutation would report an effect that did not happen.
 */
const REPLAYED_CALLS: ReadonlySet<string> = new Set([
  'agentPresets/list',
  'commands/list',
  'credentials/describe',
  'dynamicCordisRunner/inventory',
  'dynamicCordisRunner/syncInspectManifest',
  'llm/listConfigurableProviders',
  'llm/listProviders',
  'messageFeedback/list',
  'permissionPresets/catalog',
  'schedule/catalog',
  'schedule/list',
  'session/events',
  'session/expandSteps',
  'session/list',
  'session/modelCatalog',
  'session/page',
  'session/projections',
  'settings/describe',
  'skills/list',
])

/**
 * Streams replayed offline. The forwarded-event stream replays only its ready
 * item: its later frames are deliveries and requests that must not run twice.
 * Session follow is not recorded: the browser's local thread copy serves held
 * transcripts. While replaying, a follow that offers a resume point stays open
 * without items, so its Session keeps the window it holds until the Host is
 * back; a follow without one fails as a carrier failure, so a thread with
 * nothing to show reports it.
 */
const REPLAYED_STREAMS: ReadonlyMap<string, StreamRecording> = new Map([
  ['$events', 'opening'],
  ['job/list', 'latest'],
  ['session/control', 'control'],
  ['workspace/follow', 'workspace'],
])

/**
 * Explicit unrecorded streams held open without items while replaying, in
 * addition to any other unrecorded `\/follow` or `\/watch` subscription (except
 * unresumed `session/follow` and `job/follow`). Holding them keeps background
 * consumers alive until the Host returns, when each fails as a carrier failure
 * and reopens live.
 */
const HELD_STREAMS: ReadonlySet<string> = new Set(['pluginEvents/follow'])

/** Upper bound on raw items for an uncompacted stream log. */
const STREAM_LOG_LIMIT = 20_000
/** Compact a `session/control` log in memory once this many raw frames accumulate. */
const CONTROL_COMPACT_THRESHOLD = 64
const STREAM_PERSIST_DELAY_MS = 1_000
/** One stream's items since its latest opening, with its pending persistence and fold. */
interface StreamLog {
  readonly recording: StreamRecording
  readonly items: unknown[]
  timer: ReturnType<typeof setTimeout> | undefined
  /** Settles once the opening item holds the earlier record's folded blocks. */
  folding: Promise<void> | undefined
}

const PROBE_TIMEOUT_MS = 4_000
const PROBE_INTERVAL_MS = 5_000
const SLOW_CONNECT_MS = 3_000
const LIVE_READ_TIMEOUT_MS = 10_000

/** Connection controls the replay drives. */
export type OfflineReplayConnection = Pick<ConnectionHandle, 'state' | 'generation' | 'holdNetworkAvailable' | 'reconnect'>

/** Network operations the replay needs from the page. */
export interface OfflineReplayEnvironment {
  /** Resolve true when the Host answers any HTTP response, false when it is unreachable. */
  probe(signal: AbortSignal): Promise<boolean>
  /** Current browser network report. */
  online(): boolean
  /**
   * Subscribe to browser network transitions.
   * @returns the unsubscriber.
   */
  watch(listener: (online: boolean) => void): () => void
}

/** Observable boolean: `getSnapshot` is stable until the value changes. */
export interface OfflineReplayObservable {
  getSnapshot(): boolean
  /**
   * @param listener - called after each change of the snapshot.
   * @returns the unsubscriber.
   */
  subscribe(listener: () => void): () => void
}

/** Records Host reads and answers them while the Host is unreachable. */
export class OfflineReplay {
  /** Present while calls are answered from the record; aborting it ends every stream served from the record. */
  private episode: AbortController | undefined
  private disposed = false
  private suppressNextManualProbe = false
  private probing: Promise<void> | undefined
  private probeTimer: ReturnType<typeof setTimeout> | undefined
  private readonly listeners = new Set<() => void>()
  private readonly logs = new Map<string, StreamLog>()
  private readonly stopWatching: () => void
  private readonly stopObservingState: () => void

  /**
   * @param store - persistence for records.
   * @param connection - Connection whose generation loop is redirected while replaying.
   * @param environment - Host reachability and browser network signals.
   */
  constructor(
    private readonly store: OfflineReplayStore,
    private readonly connection: OfflineReplayConnection,
    private readonly environment: OfflineReplayEnvironment,
  ) {
    this.stopWatching = environment.watch((online) => {
      if (online) this.check()
      else this.enter()
    })
    let slow: ReturnType<typeof setTimeout> | undefined
    const observe = (): void => {
      clearTimeout(slow)
      if (connection.state.getSnapshot() === 'connected') return
      slow = setTimeout(() => {
        if (connection.generation.getSnapshot() === undefined) this.check()
      }, SLOW_CONNECT_MS)
    }
    const unsubscribe = connection.state.subscribe(observe)
    observe()
    this.stopObservingState = () => {
      clearTimeout(slow)
      unsubscribe()
    }
    if (!environment.online()) this.enter()
  }

  /** Whether calls are currently answered from the record. */
  get active(): boolean {
    return this.episode !== undefined
  }

  /**
   * Consume the one-shot marker set when `enter()` triggers `connection.reconnect()`.
   * @returns true once for the reconnect triggered by `enter()`, false for any manual reconnect.
   */
  consumeInternalReconnect(): boolean {
    if (!this.suppressNextManualProbe) return false
    this.suppressNextManualProbe = false
    return true
  }

  /** Observable form of {@link OfflineReplay.active}; the object keeps its identity and notifies on `enter` and `leave`. */
  readonly offline: OfflineReplayObservable = {
    getSnapshot: () => this.active,
    subscribe: (listener) => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }

  /**
   * Run one unary call live, or answer it from the record while replaying.
   * @param endpoint - Remote endpoint.
   * @param args - wire arguments; part of the record key.
   * @param live - the network call.
   * @param signal - caller cancellation.
   * @returns the live or recorded result.
   */
  async call(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    live: (signal: AbortSignal) => Promise<ConnectionRpcResult<unknown>>,
    signal: AbortSignal,
  ): Promise<ConnectionRpcResult<unknown>> {
    const recorded = REPLAYED_CALLS.has(endpoint)
    if (this.episode !== undefined) {
      const value = recorded ? await this.read(callKey(endpoint, args)) : undefined
      if (value === undefined) throw new Error('the Host is unreachable')
      return value as ConnectionRpcResult<unknown>
    }
    const callSignal = (): AbortSignal => (recorded ? AbortSignal.any([signal, AbortSignal.timeout(LIVE_READ_TIMEOUT_MS)]) : signal)
    let result: ConnectionRpcResult<unknown>
    try {
      result = await live(callSignal())
    } catch (error) {
      if (signal.aborted) throw error
      this.check()
      // fetch rejects with TypeError on network loss, TimeoutError on our read
      // deadline, or HTTP 502/503/504 from a proxy in front of a stopped Host.
      // The probe decides who answers: the record once the Host is unreachable,
      // otherwise the Host, asked once more.
      if (!recorded || !isUnreachableCallError(error)) throw error
      if (!await this.probed()) {
        const value = await this.read(callKey(endpoint, args))
        if (value === undefined) throw error
        return value as ConnectionRpcResult<unknown>
      }
      result = await live(callSignal())
    }
    if (recorded && result.ok) this.write(callKey(endpoint, args), result)
    return result
  }

  /** @returns whether the probe in flight, if any, left the Host reachable. */
  private async probed(): Promise<boolean> {
    await this.probing
    return this.episode === undefined
  }

  /**
   * Open one stream live, recording it, or replay its record while replaying.
   * @param endpoint - Remote endpoint.
   * @param payload - wire payload; part of the record key.
   * @param signal - stream cancellation.
   * @param live - the network stream opener.
   * @returns the live or replayed item sequence. A replayed sequence fails as a carrier failure
   * once the Host is reachable again, so its consumer reopens it on the live Host.
   */
  stream(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    live: () => AsyncIterable<unknown>,
  ): AsyncIterable<unknown> {
    const recording = REPLAYED_STREAMS.get(endpoint)
    const key = streamKey(endpoint, payload)
    const episode = this.episode
    if (episode !== undefined) {
      const held = isHeldStream(endpoint, payload)
      return this.replay(recording, key, held, signal, episode.signal)
    }
    return this.record(recording, key, signal, live(), endpoint === 'session/control' ? knownOf(payload) : [])
  }

  /** Probe Host reachability immediately, cancelling any scheduled probe wait. */
  probeNow(): void {
    if (this.disposed) return
    clearTimeout(this.probeTimer)
    this.check()
  }

  /** Persist any pending stream logs immediately without waiting for their debounce timer. */
  flush(): void {
    if (this.disposed) return
    for (const [key, log] of this.logs) {
      if (log.timer === undefined) continue
      clearTimeout(log.timer)
      log.timer = undefined
      this.persist(key, log)
    }
  }

  /** Stop probing and flush pending stream logs. */
  dispose(): void {
    this.disposed = true
    this.stopWatching()
    this.stopObservingState()
    clearTimeout(this.probeTimer)
    for (const [key, log] of this.logs) {
      if (log.timer === undefined) continue
      clearTimeout(log.timer)
      log.timer = undefined
      this.persist(key, log)
    }
    this.logs.clear()
  }

  private async * replay(
    recording: StreamRecording | undefined,
    key: string,
    held: boolean,
    signal: AbortSignal,
    episode: AbortSignal,
  ): AsyncIterable<unknown> {
    const recorded = recording === undefined ? undefined : await this.read(key)
    if (!Array.isArray(recorded) && !held) {
      throw new RemoteStreamCarrierError('the Host is unreachable and no offline copy exists')
    }
    for (const item of Array.isArray(recorded) ? recorded : []) {
      episode.throwIfAborted()
      yield item
    }
    const ended = AbortSignal.any([signal, episode])
    if (!ended.aborted) await new Promise<void>((resolve) => { ended.addEventListener('abort', () => { resolve() }, { once: true }) })
    if (!signal.aborted) episode.throwIfAborted()
  }

  private async * record(
    recording: StreamRecording | undefined,
    key: string,
    signal: AbortSignal,
    source: AsyncIterable<unknown>,
    known: readonly unknown[],
  ): AsyncIterable<unknown> {
    let opened = false
    try {
      for await (const item of source) {
        if (!opened) {
          opened = true
          if (recording !== undefined) this.restartLog(recording, key, item, known)
        } else if (recording !== undefined && recording !== 'opening') {
          this.appendLog(recording, key, item)
        }
        yield item
      }
    } catch (error) {
      if (!opened && !signal.aborted) this.check()
      throw error
    }
  }

  /**
   * Start a new log with an opening item.
   * @param key - record key.
   * @param item - the opening item.
   * @param known - the versions a control opening's request named. With any, the
   *   baseline restates only what changed since them, and the earlier record is
   *   folded into it (see {@link foldControlBaseline}) so the record still describes
   *   every Session with whole values.
   */
  private restartLog(recording: StreamRecording, key: string, item: unknown, known: readonly unknown[]): void {
    const previous = this.logs.get(key)
    clearTimeout(previous?.timer)
    const log: StreamLog = { recording, items: [item], timer: undefined, folding: undefined }
    if (known.length > 0) {
      const earlier = previous === undefined
        ? this.read(key).then((stored): readonly unknown[] => Array.isArray(stored) ? stored as readonly unknown[] : [])
        : (previous.folding ?? Promise.resolve()).then(() => previous.items)
      log.folding = earlier.then((items) => { log.items.splice(0, 1, ...foldControlBaseline(items, item, known)) })
    }
    this.logs.set(key, log)
    this.schedulePersist(key)
  }

  private appendLog(recording: Exclude<StreamRecording, 'opening'>, key: string, item: unknown): void {
    const log = this.logs.get(key)
    /* v8 ignore next -- record() always calls restartLog() before appendLog() */
    if (log === undefined) return
    if (recording === 'latest') {
      log.items.splice(0, log.items.length, item)
      this.schedulePersist(key)
      return
    }
    if (recording === 'workspace') {
      const folded = applyWorkspaceIncrement(log.items[0], item)
      if (folded !== undefined) {
        log.items.splice(0, log.items.length, folded)
        this.schedulePersist(key)
        return
      }
    }
    if (log.items.length >= STREAM_LOG_LIMIT) return
    log.items.push(item)
    if (recording === 'control' && log.folding === undefined && log.items.length >= CONTROL_COMPACT_THRESHOLD) {
      const compacted = compactControlItems(log.items)
      log.items.splice(0, log.items.length, ...compacted)
    }
    this.schedulePersist(key)
  }

  private schedulePersist(key: string): void {
    const log = this.logs.get(key)
    if (log === undefined || log.timer !== undefined) return
    log.timer = setTimeout(() => {
      log.timer = undefined
      this.persist(key, log)
    }, STREAM_PERSIST_DELAY_MS)
  }

  private persist(key: string, log: StreamLog): void {
    const flushItems = (): void => {
      if (log.recording === 'control' && log.items.length > 1) {
        const compacted = compactControlItems(log.items)
        log.items.splice(0, log.items.length, ...compacted)
      }
      this.write(key, log.items)
    }
    if (log.folding === undefined) flushItems()
    else void log.folding.then(flushItems)
  }

  /** Replay while the Host is unreachable; the next generation attempt opens the recorded one. */
  private enter(): void {
    if (this.episode !== undefined || this.disposed) return
    this.episode = new AbortController()
    console.warn('[offline-replay] Host unreachable; showing recorded data')
    this.notify()
    this.connection.holdNetworkAvailable(true)
    this.suppressNextManualProbe = true
    this.connection.reconnect()
    this.scheduleProbe()
  }

  /** Return to the live Host; the reconnect replaces the recorded generation, and streams served from the record end. */
  private leave(): void {
    const episode = this.episode
    if (episode === undefined || this.disposed) return
    this.episode = undefined
    this.suppressNextManualProbe = false
    clearTimeout(this.probeTimer)
    console.warn('[offline-replay] Host reachable; reconnecting')
    this.notify()
    this.connection.holdNetworkAvailable(false)
    this.connection.reconnect()
    episode.abort(new RemoteStreamCarrierError('the Host is reachable again'))
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private scheduleProbe(): void {
    clearTimeout(this.probeTimer)
    this.probeTimer = setTimeout(() => { this.check() }, PROBE_INTERVAL_MS)
  }

  /** Probe the Host once; enter or leave replay by the outcome. Concurrent requests share one probe. */
  private check(): void {
    if (this.disposed || this.probing !== undefined) return
    this.probing = this.environment.probe(AbortSignal.timeout(PROBE_TIMEOUT_MS))
      .catch((_unreachable: unknown) => false)
      .then((reachable) => {
        this.probing = undefined
        if (reachable) this.leave()
        else if (this.episode !== undefined) this.scheduleProbe()
        else this.enter()
      })
  }

  /**
   * Read one stored record. Its `session/control` items are restated in the
   * change-frame form this build reads, because a page of an earlier build
   * wrote some of those records under the same request in forms of one frame
   * per changed key.
   */
  private async read(key: string): Promise<unknown> {
    try {
      const stored = await this.store.get(key)
      if (!Array.isArray(stored)) return stored
      if (key.startsWith(CONTROL_RECORD_KEY)) {
        const translated = stored.map(translateRecordedItem)
        return translated.length > 1 ? compactControlItems(translated) : translated
      }
      if (key.startsWith(WORKSPACE_RECORD_KEY) && stored.length > 1) {
        return compactWorkspaceItems(stored)
      }
      if (key.startsWith(JOB_LIST_RECORD_KEY) && stored.length > 1 && isJobListFrame(stored.at(-1))) {
        return [stored.at(-1)]
      }
      return stored
    } catch (error) {
      console.warn('[offline-replay] read failed:', error)
      return undefined
    }
  }

  private write(key: string, value: unknown): void {
    this.store.put(key, value).catch((error: unknown) => {
      console.warn('[offline-replay] write failed:', error)
    })
  }
}

/** Start of every `session/control` record key, whatever the opening's request. */
const CONTROL_RECORD_KEY = 'stream session/control '
const WORKSPACE_RECORD_KEY = 'stream workspace/follow '
const JOB_LIST_RECORD_KEY = 'stream job/list '

function callKey(endpoint: string, args: unknown): string {
  return `call ${endpoint} ${stableJson(args)}`
}

function streamKey(endpoint: string, payload: unknown): string {
  return `stream ${endpoint} ${stableJson(endpoint === 'session/control' ? withoutKnown(payload) : payload)}`
}

/**
 * Drop the checkpoints a control opening names: they change with every
 * generation, while the recorded baseline answers any of them.
 * @param payload - wire payload of one stream opening.
 * @returns the payload as recorded, or the payload itself when it carries no checkpoints.
 */
function withoutKnown(payload: unknown): unknown {
  if (!isRecord(payload) || !isRecord(payload.args) || !isRecord(payload.args.request)) return payload
  const request = Object.fromEntries(
    Object.entries(payload.args.request).filter(([key]) => key !== 'known'),
  )
  return { ...payload, args: { ...payload.args, request } }
}

/**
 * @param payload - wire payload of one control opening.
 * @returns the versions the opening names, so its baseline leaves out what they cover; empty when it names none.
 */
function knownOf(payload: unknown): readonly unknown[] {
  if (!isRecord(payload) || !isRecord(payload.args) || !isRecord(payload.args.request)) return []
  const known: unknown = payload.args.request.known
  return Array.isArray(known) ? known : []
}

/**
 * Complete a relative control baseline from the earlier record. A Session with
 * a block in the earlier baseline gets that block, updated by the record's
 * later frames. The record follows each such Session's version as the Client's
 * projection store does: a block's linked cut, moved by every later frame that
 * carries a link. A block a frame changed carries that version's link when its
 * newest value is at that cut and no link otherwise, so a page seeded from it
 * never claims a version the Host did not state for exactly these values.
 * A Session known only from frames keeps its newest frame per key after the
 * baseline: a block would replace every value the page holds for it, including
 * list-cached ones, while a frame changes only its keys.
 *
 * A splice entry of a recorded frame rebuilds its key's array from the recorded
 * value under the rule the Client's projection store applies. When the recorded
 * value is not the one the splice changes, the record cannot state the new
 * value: it drops the key and the Session's version.
 *
 * The new baseline's own blocks replace both. A block of it that lists
 * `retained` keys takes from the earlier record the values that record holds
 * and goes on listing the rest, so a page that still holds those keeps them
 * when the block seeds it. The block keeps its link only when the record
 * holds every one of them and its version of the Session is the one the
 * request named; otherwise the record's values may be older than the ones the
 * Host left out.
 * @param earlier - the earlier record's items, opening first.
 * @param opening - the new opening item.
 * @param known - the versions the new opening's request named.
 * @returns the items that replace the opening: a baseline whose blocks hold
 *   every value the record can state, followed by the carried frames; or the
 *   opening alone when it is not a baseline, or when nothing earlier completes
 *   it and none of its blocks lists `retained` keys.
 */
function foldControlBaseline(earlier: readonly unknown[], opening: unknown, known: readonly unknown[]): unknown[] {
  if (!isBaselineFrame(opening) || !isRecord(opening.value.projections)) return [opening]
  const restated = opening.value.projections
  const partial = new Map<string, PartialBlock>()
  for (const [sessionId, block] of Object.entries(restated)) {
    if (isPartialBlock(block)) partial.set(sessionId, block)
  }
  const sessions = new Map<string, RecordedSession>()
  const frames = new Map<string, ProjectionFrame>()
  for (const item of earlier) {
    if (isBaselineFrame(item) && isRecord(item.value.projections)) {
      for (const [sessionId, block] of Object.entries(item.value.projections)) {
        if (isRecord(block)) sessions.set(sessionId, recordedSession(block))
      }
      continue
    }
    const frame = isProjectionFrame(item) ? item : undefined
    // A Session the new baseline restates whole takes nothing from the earlier record.
    if (frame === undefined || (Object.hasOwn(restated, frame.sessionId) && !partial.has(frame.sessionId))) continue
    const session = sessions.get(frame.sessionId)
    if (session === undefined) {
      for (const entry of frame.changes) foldFrameEntry(frames, frame.sessionId, entry, frame.seq, frame.link)
    } else foldChangeSession(session, frame)
  }
  if (sessions.size === 0 && frames.size === 0 && partial.size === 0) return [opening]
  const blocks = [...sessions].map(([sessionId, session]) => [sessionId, recordedBlock(session)] as const)
  const knownById = new Map<string, { readonly asOfSeq: number; readonly link: string }>()
  for (const entry of known) {
    if (isRecord(entry) && typeof entry.sessionId === 'string' && typeof entry.asOfSeq === 'number' && typeof entry.link === 'string') {
      knownById.set(entry.sessionId, { asOfSeq: entry.asOfSeq, link: entry.link })
    }
  }
  const completed = [...partial].map(([sessionId, block]) => {
    const session = sessions.get(sessionId)
    const version = session?.version
    const knownEntry = knownById.get(sessionId)
    const vouched = version !== undefined && knownEntry !== undefined
      && knownEntry.asOfSeq === version.asOfSeq && knownEntry.link === version.link
    const held = session === undefined
      ? (key: string): HeldValue | undefined => heldOfFrame(frames.get(frameKey(sessionId, key)))
      : (key: string): HeldValue | undefined => session.rows.get(key)
    return [sessionId, completedBlock(block, held, vouched)] as const
  })
  const { retained: _covered, ...value } = opening.value
  return [
    { ...opening, value: { ...value, projections: { ...Object.fromEntries(blocks), ...restated, ...Object.fromEntries(completed) } } },
    ...[...frames.values()].filter(frame => !partial.has(frame.sessionId)),
  ]
}

/** One recorded value of one projection key and the seq it was recorded at. */
interface HeldValue {
  readonly value: unknown
  readonly seq: number
}

/**
 * What the earlier record states about one Session its baseline held a block
 * for: the block's values with the later frames applied, each at its own seq,
 * and the version those values are, tracked as the Client's projection store
 * tracks its own.
 */
interface RecordedSession {
  /** The block as recorded, emitted again when no frame changed it. */
  readonly block: Readonly<Record<string, unknown>>
  /** The block's cut: the seq a key the block does not carry is absent at. */
  readonly cut: number
  readonly rows: Map<string, HeldValue>
  readonly summary: boolean
  readonly retained: Set<unknown> | undefined
  version: { readonly asOfSeq: number; readonly link: string } | undefined
  changed: boolean
}

/** One baseline block that leaves out the values of its `retained` keys. */
type PartialBlock = Readonly<Record<string, unknown>> & { readonly retained: readonly unknown[] }

/** One key's new whole value, as a recorded change frame entry. */
interface WholeEntry {
  readonly key: string
  readonly val: unknown
}

/** One key's array value stated as a splice of its earlier value, as a change frame entry from a `delta` opening. */
interface SpliceEntry {
  readonly key: string
  readonly base: number
  readonly length: number
  readonly start: number
  readonly items: readonly unknown[]
}

/** One recorded control change frame: entries for the keys one event changed, whole or splice. */
interface ProjectionFrame {
  readonly type: 'projection'
  readonly sessionId: string
  readonly seq: number
  readonly changes: readonly (WholeEntry | SpliceEntry)[]
  readonly link?: unknown
}

function isBaselineFrame(item: unknown): item is { readonly type: 'baseline'; readonly value: Readonly<Record<string, unknown>> } {
  return isRecord(item) && item.type === 'baseline' && isRecord(item.value)
}

function isProjectionFrame(item: unknown): item is ProjectionFrame {
  return isRecord(item) && item.type === 'projection' && typeof item.sessionId === 'string'
    && typeof item.seq === 'number' && Array.isArray(item.changes)
    && item.changes.every(change => isRecord(change) && typeof change.key === 'string')
}

/**
 * Whether one recorded change entry states an array value as a splice of the
 * value the key had before it.
 */
function isSpliceEntry(change: {
  readonly key: string
  readonly base?: unknown
  readonly length?: unknown
  readonly start?: unknown
  readonly items?: unknown
}): change is SpliceEntry {
  return typeof change.base === 'number' && typeof change.length === 'number'
    && typeof change.start === 'number' && Array.isArray(change.items)
}

function isPartialBlock(block: unknown): block is PartialBlock {
  return isRecord(block) && Array.isArray(block.retained)
}

/** Whether one stored record item is an older build's change frame stating one whole key. */
function isForkKeyFrame(item: unknown): item is Readonly<Record<string, unknown>> {
  return isRecord(item) && item.type === 'projection' && typeof item.sessionId === 'string'
    && typeof item.key === 'string' && typeof item.seq === 'number' && !Array.isArray(item.changes)
}

/** Whether one stored record item is an older build's splice frame for one key. */
function isForkSpliceFrame(item: unknown): item is Readonly<Record<string, unknown>> {
  return isRecord(item) && item.type === 'projection-splice' && typeof item.sessionId === 'string'
    && typeof item.key === 'string' && typeof item.seq === 'number' && typeof item.base === 'number'
    && typeof item.length === 'number' && typeof item.start === 'number' && Array.isArray(item.items)
}

/**
 * One stored `session/control` item, restated in the change-frame form this
 * build reads. An earlier build's page wrote some records of the same stream
 * key under the same request, so its per-key frames and splice frames are
 * translated here instead of being shown to a reader that cannot apply them:
 * a per-key frame becomes the same change as one whole entry, and a splice
 * frame becomes that entry. Every other item is read as it
 * was written; items that state neither form stay as they are, as they already
 * do when a record outlives every reader of its build.
 * @param item - one item of a stored record.
 * @returns the item this build's replay consumers and fold take.
 */
function translateRecordedItem(item: unknown): unknown {
  if (isForkKeyFrame(item)) {
    const { type, sessionId, key, value, seq, ...rest } = item
    return { type, sessionId, seq, changes: [{ key, val: value }], ...rest }
  }
  if (!isForkSpliceFrame(item)) return item
  const { type: _splice, sessionId, key, seq, base, length, start, items, ...rest } = item
  return { type: 'projection', sessionId, seq, changes: [{ key, base, length, start, items }], ...rest }
}

function frameKey(sessionId: string, key: string): string {
  return JSON.stringify([sessionId, key])
}

function recordedSession(block: Readonly<Record<string, unknown>>): RecordedSession {
  const cut = typeof block.asOfSeq === 'number' ? block.asOfSeq : -1
  const values = isRecord(block.values) ? block.values : {}
  return {
    block,
    cut,
    rows: new Map(Object.entries(values).map(([key, value]) => [key, { value, seq: cut }])),
    summary: block.summary === true,
    retained: Array.isArray(block.retained) && block.retained.length > 0 ? new Set(block.retained) : undefined,
    version: typeof block.asOfSeq === 'number' && typeof block.link === 'string' ? { asOfSeq: cut, link: block.link } : undefined,
    changed: false,
  }
}

/**
 * The value and seq one single-entry recorded frame states, when that entry is
 * a whole value.
 * @param frame - a frame `foldFrame` keyed by Session and key.
 * @returns the value it holds, or undefined without one.
 */
function heldOfFrame(frame: ProjectionFrame | undefined): HeldValue | undefined {
  if (frame === undefined) return undefined
  const entry = frame.changes[0]
  /* v8 ignore next -- foldFrameEntry only stores single-entry whole frames carrying `val` */
  return entry !== undefined && 'val' in entry ? { value: entry.val, seq: frame.seq } : undefined
}

/**
 * The array one splice produces from a recorded value, by the rule the Client's
 * projection store applies: the value is an array of the stated length, recorded
 * at a seq from the splice's `base` on. The caller has shown that seq to be below the splice's.
 * @param held - the recorded value of the splice's key, when the record holds one.
 * @param splice - the splice entry.
 * @returns the new array, or undefined when the record does not hold the value the splice changes.
 */
function splicedValue(held: HeldValue | undefined, splice: SpliceEntry): readonly unknown[] | undefined {
  if (held === undefined || !Array.isArray(held.value) || held.value.length !== splice.length || held.seq < splice.base) return undefined
  const earlier: readonly unknown[] = held.value
  return [...earlier.slice(0, splice.start), ...splice.items]
}

/** Apply the entries of one frame to a Session the earlier record holds a block for. */
function foldChangeSession(session: RecordedSession, frame: ProjectionFrame): void {
  for (const change of frame.changes) {
    const row = session.rows.get(change.key)
    if (frame.seq <= (row?.seq ?? session.cut)) continue
    if (isSpliceEntry(change)) {
      session.changed = true
      const value = splicedValue(row, change)
      if (value === undefined) {
        // The record does not hold the value the splice changes, so it cannot state the new one.
        session.rows.delete(change.key)
        session.version = undefined
        continue
      }
      session.rows.set(change.key, { value, seq: frame.seq })
      continue
    }
    // An entry without `val` is neither a whole value nor a splice: the record cannot state it.
    if (!('val' in change)) continue
    session.changed = true
    session.retained?.delete(change.key)
    session.rows.set(change.key, { value: change.val, seq: frame.seq })
  }
  if (session.version !== undefined && typeof frame.link === 'string' && frame.seq > session.version.asOfSeq) {
    session.version = { asOfSeq: frame.seq, link: frame.link }
  }
}

/** Apply one entry of a frame to the newest whole values of a Session the earlier record holds no block for. */
function foldFrameEntry(
  frames: Map<string, ProjectionFrame>,
  sessionId: string,
  change: WholeEntry | SpliceEntry,
  seq: number,
  link: unknown,
): void {
  const key = frameKey(sessionId, change.key)
  const held = heldOfFrame(frames.get(key))
  if (seq <= (held?.seq ?? -1)) return
  if (!isSpliceEntry(change)) {
    // An entry without `val` is neither a whole value nor a splice: the record cannot state it.
    if (!('val' in change)) return
    frames.set(key, { type: 'projection', sessionId, seq, changes: [change], ...(link === undefined ? {} : { link }) })
    return
  }
  const value = splicedValue(held, change)
  if (value === undefined) {
    frames.delete(key)
    return
  }
  frames.set(key, { type: 'projection', sessionId, seq, changes: [{ key: change.key, val: value }], ...(link === undefined ? {} : { link }) })
}

/**
 * @param session - one Session of the earlier record with its later frames applied.
 * @returns the block as recorded when no frame changed it; otherwise its values
 *   at the newest seq a frame stated, with the version's link when the version is at that seq.
 */
function recordedBlock(session: RecordedSession): Readonly<Record<string, unknown>> {
  if (!session.changed) return session.block
  let asOfSeq = session.cut
  const values: Record<string, unknown> = {}
  for (const [key, row] of session.rows) {
    values[key] = row.value
    asOfSeq = Math.max(asOfSeq, row.seq)
  }
  // A value above the version's cut belongs to an event whose last frame the record lacks.
  return {
    asOfSeq,
    values,
    ...(session.summary ? { summary: true } : {}),
    ...(session.retained !== undefined && session.retained.size > 0 ? { retained: [...session.retained] } : {}),
    ...(session.version?.asOfSeq === asOfSeq ? { link: session.version.link } : {}),
  }
}

/**
 * Compact a `session/control` item log into one baseline (folding frames of
 * baselined Sessions into their blocks) plus at most one newest whole frame per
 * `(sessionId, key)` for Sessions absent from the baseline, preserving any
 * unrecognized trailing frames verbatim.
 */
function compactControlItems(items: readonly unknown[]): unknown[] {
  const opening = items[0]
  if (!isBaselineFrame(opening) || !isRecord(opening.value.projections)) return [...items]
  const sessions = new Map<string, RecordedSession>()
  const preserved = new Map<string, unknown>()
  for (const [sessionId, block] of Object.entries(opening.value.projections)) {
    if (isRecord(block)) sessions.set(sessionId, recordedSession(block))
    else preserved.set(sessionId, block)
  }
  const frames = new Map<string, ProjectionFrame>()
  const extras: unknown[] = []
  for (let index = 1; index < items.length; index++) {
    const item = items[index]
    if (!isProjectionFrame(item)) {
      extras.push(item)
      continue
    }
    const session = sessions.get(item.sessionId)
    if (session === undefined) {
      for (const entry of item.changes) foldFrameEntry(frames, item.sessionId, entry, item.seq, item.link)
    } else {
      foldChangeSession(session, item)
    }
  }
  const projections: Record<string, unknown> = {}
  for (const [sessionId, value] of preserved) projections[sessionId] = value
  for (const [sessionId, session] of sessions) projections[sessionId] = recordedBlock(session)
  return [{ ...opening, value: { ...opening.value, projections } }, ...frames.values(), ...extras]
}

interface WorkspaceBaselineValue {
  readonly items: readonly Readonly<Record<string, unknown>>[]
  readonly archivedSessionIds: readonly unknown[]
  readonly pinnedSessionIds: readonly unknown[]
  readonly sessionParents?: Readonly<Record<string, unknown>>
  readonly detachedSessionIds?: readonly unknown[]
}

function isWorkspaceBaselineValue(value: unknown): value is WorkspaceBaselineValue {
  return isRecord(value)
    && Array.isArray(value.items)
    && Array.isArray(value.archivedSessionIds)
    && Array.isArray(value.pinnedSessionIds)
}

function isWorkspaceBaselineFrame(item: unknown): item is { readonly type: 'baseline'; readonly value: WorkspaceBaselineValue } {
  return isRecord(item) && item.type === 'baseline' && isWorkspaceBaselineValue(item.value)
}

function isWorkspaceViewRecord(value: unknown): value is Readonly<Record<string, unknown>> & { readonly workspaceId: string } {
  return isRecord(value) && typeof value.workspaceId === 'string'
}

/** Fold one `workspace/follow` increment into the current baseline frame; returns `undefined` when either item is unrecognized. */
function applyWorkspaceIncrement(current: unknown, increment: unknown): { readonly type: 'baseline'; readonly value: WorkspaceBaselineValue } | undefined {
  if (!isWorkspaceBaselineFrame(current) || !isRecord(increment) || typeof increment.type !== 'string') return undefined
  const base = current.value
  switch (increment.type) {
    case 'replace':
      return isWorkspaceBaselineValue(increment.value)
        ? { type: 'baseline', value: increment.value }
        : undefined
    case 'registry': {
      if (!isRecord(increment.value) || !Array.isArray(increment.value.workspaceIds)
        || !Array.isArray(increment.value.archivedSessionIds) || !Array.isArray(increment.value.pinnedSessionIds)
        || !isRecord(increment.value.sessionParents) || !Array.isArray(increment.value.detachedSessionIds)) return undefined
      return {
        type: 'baseline',
        value: {
          items: orderWorkspaceItems(base.items, increment.value.workspaceIds),
          archivedSessionIds: increment.value.archivedSessionIds,
          pinnedSessionIds: increment.value.pinnedSessionIds,
          sessionParents: increment.value.sessionParents,
          detachedSessionIds: increment.value.detachedSessionIds,
        },
      }
    }
    case 'upsert': {
      if (!isWorkspaceViewRecord(increment.workspace)) return undefined
      const workspace = increment.workspace
      const index = base.items.findIndex(entry => isWorkspaceViewRecord(entry) && entry.workspaceId === workspace.workspaceId)
      const items = index === -1
        ? [workspace, ...base.items]
        : base.items.map((entry, position) => position === index ? workspace : entry)
      return { type: 'baseline', value: { ...base, items } }
    }
    case 'remove': {
      if (typeof increment.workspaceId !== 'string') return undefined
      const items = base.items.filter(entry => !isWorkspaceViewRecord(entry) || entry.workspaceId !== increment.workspaceId)
      return { type: 'baseline', value: { ...base, items } }
    }
    case 'order': {
      if (!Array.isArray(increment.workspaceIds)) return undefined
      return { type: 'baseline', value: { ...base, items: orderWorkspaceItems(base.items, increment.workspaceIds) } }
    }
    case 'archived': {
      if (!Array.isArray(increment.archivedSessionIds)) return undefined
      return { type: 'baseline', value: { ...base, archivedSessionIds: increment.archivedSessionIds } }
    }
    case 'pinned': {
      if (!Array.isArray(increment.pinnedSessionIds)) return undefined
      return { type: 'baseline', value: { ...base, pinnedSessionIds: increment.pinnedSessionIds } }
    }
    case 'parents': {
      if (!isRecord(increment.sessionParents)) return undefined
      return { type: 'baseline', value: { ...base, sessionParents: increment.sessionParents } }
    }
    default:
      return undefined
  }
}

function orderWorkspaceItems(
  items: readonly Readonly<Record<string, unknown>>[],
  workspaceIds: readonly unknown[],
): readonly Readonly<Record<string, unknown>>[] {
  const rank = new Map<unknown, number>()
  workspaceIds.forEach((id, index) => { rank.set(id, index) })
  return [...items].sort((left, right) =>
    (rank.get(left.workspaceId) ?? Number.MAX_SAFE_INTEGER)
    - (rank.get(right.workspaceId) ?? Number.MAX_SAFE_INTEGER))
}

/** Fold a stored `workspace/follow` log into one baseline frame when its items are structured Workspace frames. */
function compactWorkspaceItems(items: readonly unknown[]): unknown[] {
  let current = items[0]
  if (!isWorkspaceBaselineFrame(current)) return [...items]
  const trailing: unknown[] = []
  for (let index = 1; index < items.length; index++) {
    const next = applyWorkspaceIncrement(current, items[index])
    if (next !== undefined) current = next
    else trailing.push(items[index])
  }
  return [current, ...trailing]
}

function isJobListFrame(item: unknown): boolean {
  return isRecord(item) && item.type === 'rows' && Array.isArray(item.jobs)
}

/** Whether an unrecorded stream should stay open without items during offline replay instead of failing terminally. */
function isHeldStream(endpoint: string, payload: unknown): boolean {
  if (HELD_STREAMS.has(endpoint) || resumesHeldWindow(endpoint, payload)) return true
  if (REPLAYED_STREAMS.has(endpoint) || endpoint === 'session/follow' || endpoint === 'job/follow') return false
  return endpoint.endsWith('/follow') || endpoint.endsWith('/watch')
}

/** Whether a unary call failure indicates an unreachable Host (network error, read timeout, or proxy 502/503/504). */
function isUnreachableCallError(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (error instanceof Error && error.name === 'TimeoutError') return true
  return error instanceof Error && /\bHTTP (502|503|504)\b/.test(error.message)
}

/**
 * One baseline block with the values of its `retained` keys filled in from the earlier record.
 * @param block - a block that lists `retained` keys.
 * @param held - the earlier record's value of one key of the block's Session.
 * @param vouched - whether the earlier record holds the Session at the version the request named.
 * @returns the block with every retained value the record holds. The keys the
 *   record does not hold stay in `retained`, and the block has no `retained`
 *   once none is left. It keeps its link only when `vouched` and none is left.
 */
function completedBlock(
  block: PartialBlock, held: (key: string) => HeldValue | undefined, vouched: boolean,
): Readonly<Record<string, unknown>> {
  const { retained, link, ...rest } = block
  const values: Record<string, unknown> = {}
  const unheld: unknown[] = []
  for (const key of retained) {
    const row = typeof key === 'string' ? held(key) : undefined
    if (typeof key !== 'string' || row === undefined) unheld.push(key)
    else values[key] = row.value
  }
  return {
    ...rest,
    values: { ...values, ...(isRecord(block.values) ? block.values : {}) },
    ...(unheld.length === 0 ? {} : { retained: unheld }),
    ...(vouched && unheld.length === 0 && link !== undefined ? { link } : {}),
  }
}

/** Whether a stream request is a Session follow that resumes a window its caller already holds. */
function resumesHeldWindow(endpoint: string, payload: unknown): boolean {
  if (endpoint !== 'session/follow' || !isRecord(payload) || !isRecord(payload.args) || !isRecord(payload.args.request)) return false
  return payload.args.request.resume !== undefined
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (typeof field !== 'object' || field === null || Array.isArray(field)) return field
    return Object.fromEntries(Object.entries(field).sort(([left], [right]) => left < right ? -1 : 1))
  })
}

const DATABASE = 'dsh-offline-replay'
const OBJECT_STORE = 'records'

/**
 * Open the page's IndexedDB record store, one database per origin.
 *
 * The database opens at whatever version it has. A database without the record
 * object store holds no records; the store adds it once per page by upgrading
 * to the next version, which keeps any records another page's repair wrote in
 * the meantime. If that repair fails, the store warns once and, for the rest of
 * the page, finds no record and drops every write; the next page load tries
 * again. A connection the browser closes, or that another page's upgrade or
 * deletion asks to close, is replaced on the next call, and a failed open is
 * retried on the next call.
 * @returns the store, or undefined when IndexedDB is unavailable.
 */
export function openIndexedDbReplayStore(): OfflineReplayStore | undefined {
  if (typeof indexedDB === 'undefined') return undefined
  const factory = indexedDB
  let database: Promise<IDBDatabase | undefined> | undefined
  let repaired = false
  const forget = (connection: Promise<IDBDatabase | undefined>): void => {
    if (database === connection) database = undefined
  }
  const reportUnavailable = (error: unknown): void => {
    console.warn('[offline-replay] the record database cannot be repaired; this page keeps no offline records until it reloads:', error)
  }
  const connect = async (): Promise<IDBDatabase | undefined> => {
    const db = await openRecordDatabase(factory, undefined)
    if (db.objectStoreNames.contains(OBJECT_STORE)) return db
    db.close()
    if (repaired) {
      reportUnavailable(new Error('offline replay: the record object store is missing again after this page added it'))
      return undefined
    }
    repaired = true
    console.warn(`[offline-replay] the record database has no "${OBJECT_STORE}" object store and so holds no records; adding the store`)
    let upgraded: IDBDatabase
    try {
      upgraded = await openRecordDatabase(factory, db.version + 1)
    } catch (error) {
      reportUnavailable(error)
      return undefined
    }
    if (upgraded.objectStoreNames.contains(OBJECT_STORE)) return upgraded
    upgraded.close()
    reportUnavailable(new Error('offline replay: the record object store is still missing after the upgrade'))
    return undefined
  }
  const connection = (): Promise<IDBDatabase | undefined> => {
    if (database !== undefined) return database
    const opening: Promise<IDBDatabase | undefined> = connect().then((db) => {
      if (db !== undefined) {
        db.onclose = () => { forget(opening) }
        db.onversionchange = () => {
          db.close()
          forget(opening)
        }
      }
      return db
    }, (error: unknown) => {
      forget(opening)
      throw error
    })
    database = opening
    return opening
  }
  const run = async <T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
    reconnect = true,
  ): Promise<T | undefined> => {
    const current = connection()
    const db = await current
    if (db === undefined) return undefined
    let request: IDBRequest<T>
    try {
      request = operation(db.transaction(OBJECT_STORE, mode).objectStore(OBJECT_STORE))
    } catch (error) {
      // A connection the browser closed before its close event arrived.
      if (!reconnect || !(error instanceof Error && error.name === 'InvalidStateError')) throw error
      forget(current)
      return await run(mode, operation, false)
    }
    return await new Promise<T>((resolve, reject) => {
      request.onsuccess = () => { resolve(request.result) }
      /* v8 ignore next -- an error event always sets the request's error */
      request.onerror = () => { reject(request.error ?? new Error('offline replay: IndexedDB request failed')) }
    })
  }
  return {
    get: key => run('readonly', store => store.get(key)),
    put: async (key, value) => { await run('readwrite', store => store.put(value, key)) },
  }
}

/**
 * Open the record database, creating the record object store in any upgrade.
 * @param factory - the page's IndexedDB factory.
 * @param version - the version to upgrade to, or undefined to open the current one.
 * @returns the connection. It rejects when another page keeps the database open
 *   at its older version, and an upgrade that completes after that is closed again.
 */
function openRecordDatabase(factory: IDBFactory, version: number | undefined): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = version === undefined ? factory.open(DATABASE) : factory.open(DATABASE, version)
    let blocked = false
    request.onupgradeneeded = () => { request.result.createObjectStore(OBJECT_STORE) }
    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
    /* v8 ignore next -- an error event always sets the request's error */
    request.onerror = () => { reject(request.error ?? new Error('offline replay: IndexedDB open failed')) }
    request.onblocked = () => {
      blocked = true
      reject(new Error('offline replay: another page keeps the record database open at its older version'))
    }
  })
}

/** Statuses a proxy in front of a stopped Host answers with instead of failing the request. */
const GATEWAY_FAILURE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504])

/**
 * Browser reachability signals for {@link OfflineReplay}.
 * @param probeUrl - Host URL answered with any HTTP status while the Host runs;
 * a 502, 503 or 504 answer counts as an unreachable Host.
 * @returns the environment, or undefined outside a browser window.
 */
export function browserReplayEnvironment(probeUrl: string): OfflineReplayEnvironment | undefined {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return undefined
  return {
    probe: async (signal) => {
      // POST bypasses the page's service worker, which answers GETs from its cache.
      const response = await fetch(probeUrl, { method: 'POST', cache: 'no-store', signal })
      return !GATEWAY_FAILURE_STATUSES.has(response.status)
    },
    online: () => navigator.onLine,
    watch: (listener) => {
      const online = (): void => { listener(true) }
      const offline = (): void => { listener(false) }
      window.addEventListener('online', online)
      window.addEventListener('offline', offline)
      return () => {
        window.removeEventListener('online', online)
        window.removeEventListener('offline', offline)
      }
    },
  }
}
