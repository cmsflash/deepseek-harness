/**
 * Generic per-session projection value store (push model; see the
 * session-projection subsystem page, docs/subsystems/session-projection.md):
 * the host is the only computation site; the client holds finished whole
 * values per key in one of two row kinds. A `sequenced` row
 * (`{ value, seq }`) comes from the connected Host — a follow opening
 * baseline, a Session Controller `projection` frame, a splice entry of one, a
 * list block the Host computed for an attached Session — and merges under
 * **higher seq wins** against other sequenced rows. A `cached` row
 * (`{ value }`) comes from a Host view of the persisted checkpoint, carries no
 * comparable seq, and yields to every sequenced write. No client-side domain
 * folding exists: a domain ships projection support with zero client code; a
 * splice only rebuilds an array the Host computed from the elements it names.
 * Per-key bare observable faces feed `useProjection` (ui-renderer binds them).
 */
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import type { SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionChainLink } from '../../types.ts'
import { Notifier } from './notifier.ts'

// The single projection type table, typed end to end (host unit, wire block,
// client store, React hook) — the Service Definition package's pure-type outlet
// (`/types`, zero imports), never the package root: the root's dsh-agent →
// dsh-session chain would drag the host `Context.sessions` merge into the
// client program (one program must not hold both sides). No second
// client-side "views" table (rejected in the Alternatives of
// .agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md).
export type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'

/**
 * The fifth framework hook seat (see the session-projection subsystem page,
 * docs/subsystems/session-projection.md): key-addressed
 * projection reader delivered through the standard kit. `undefined` uniformly
 * means capability absent — host unit unmounted, or no baseline/frame has
 * carried the key yet. The selector overload mirrors useSession (per-key uSES
 * binding; reference stability holds because a key's value reference changes
 * only when a frame or baseline lands).
 */
export type UseProjection = {
  <K extends Extract<keyof SessionProjectionMap, string>>(key: K): SessionProjectionMap[K] | undefined
  <K extends Extract<keyof SessionProjectionMap, string>, S>(
    key: K,
    selector: (value: SessionProjectionMap[K] | undefined) => S,
    eq?: (a: S, b: S) => boolean,
  ): S
}

/**
 * Follow-opening projection baseline, restated here so the
 * React-free store depends only on the type table, not the wire package's
 * response vocabulary.
 */
export interface ProjectionsBaseline {
  /** The consistent-cut seq (equals the window tail seq by construction). */
  asOfSeq: SessionSeqCursor
  /** Whole current values by key; a registered key absent here means the capability is absent. */
  values: Readonly<Record<string, unknown>>
  /** Session log chain link at `asOfSeq`, when the Host keeps a chain for the log. */
  link?: SessionChainLink
  /**
   * Keys the Host left out of `values` because the store it answered holds
   * them: each one's value at `asOfSeq` is the value that store has.
   */
  retained?: readonly string[]
  /** Summary-only control baseline: updates carried keys without clearing other keys or setting a version. */
  summary?: true
}

/**
 * The cut a store holds every value of: the values the Host computed at
 * `asOfSeq` of the Session log whose chain link there is `link`. A row may hold
 * a value newer than the cut, never an older one.
 */
export interface ProjectionsVersion {
  readonly asOfSeq: SessionSeqCursor
  readonly link: SessionChainLink
}

/**
 * One array value stated as a change of the value its key held before: the
 * elements before `start` are kept and `items` replace the rest.
 */
export interface ProjectionSplice {
  /** The new value's durable watermark. */
  readonly seq: SessionSeqCursor
  /** Session log chain link at `seq`, on the last frame the Host sends for that event. */
  readonly link?: SessionChainLink
  /** Seq of the change that produced the earlier value, which the key held from there through `seq - 1`. */
  readonly base: number
  /** Number of elements in the earlier value. */
  readonly length: number
  /** Index of the first element that differs from the earlier value. */
  readonly start: number
  /** The new value's elements from `start` on. */
  readonly items: readonly unknown[]
}

/**
 * One key's row. A `sequenced` row was computed by the Host for this Session
 * within the current connection generation and carries the seq it is
 * consistent with; seqs of sequenced rows are comparable with each other. A
 * `cached` row was viewed from the persisted projection checkpoint by a
 * header-only listing without a Session: its origin cannot vouch that its
 * stored seq is comparable with the log the client later opens, so it carries
 * none and yields to every sequenced write. A cached value that arrives while a
 * sequenced row holds the same key stays underneath it as a hint, so it is
 * still readable once the Host stops vouching for that sequenced value.
 */
type Row =
  | { kind: 'cached'; value: unknown }
  | { kind: 'sequenced'; value: unknown; seq: SessionSeqCursor; hint?: unknown }

/** Per-key notification channel: the bare face plus its batching notifier. */
interface Channel {
  face: ObservableSnapshot<unknown>
  notifier: Notifier
}

/**
 * One session's projection values. Framework semantics, uniform across every
 * key. Sequenced writes (a baseline seeds rows at its cut, a push frame
 * updates one row) compare seqs among themselves: a lower-or-equal seq within
 * the Host generation loses, so a replayed frame cannot regress a value and a
 * stale baseline cannot overwrite a newer frame. Cached writes (the session
 * list's zero-I/O block) only fill keys no sequenced row holds and stay
 * underneath one otherwise, while a baseline discards every cached row before
 * it seeds, regardless of seq: the connected
 * Session is the truth and a cached value never outranks it. A generation
 * change marks the shown values unconfirmed instead of discarding them, and the
 * first cached write such a store receives replaces them, so a Host that
 * restarted keeps showing what it sent before until something newer describes
 * the Session. A key the store
 * has never seen reads `undefined` (capability absent).
 *
 * The store also keeps its {@link ProjectionsVersion}: the linked cut it holds
 * every value of. A seeded block with a link sets it and one without clears
 * it; a frame carrying a link moves an existing version forward and never
 * creates one. The owner reports the version to the Host, which then leaves out
 * the values the store holds: a block lists them as `retained` keys, and an
 * array change arrives as a splice of the held value. When the store turns out
 * to lack a value the Host left out, it drops its version and calls
 * `onIncomplete`, and its owner reads the Session's projections again.
 *
 * Faces are identity-stable
 * per key (create-on-demand, cached) so the React side binds each exactly
 * once; the store-level channel (`subscribeAny`) serves coarse consumers (the
 * manager's list projection reads the `title` key).
 */
export class ProjectionValueStore {
  private readonly rows = new Map<string, Row>()
  private readonly channels = new Map<string, Channel>()
  private versionValue: ProjectionsVersion | undefined
  private awaitingGenerationValue = false
  /** True while the store has only received summary-only control baselines, never a complete baseline. */
  private summaryOnly = false
  private valuesCache: Readonly<Partial<SessionProjectionMap>> | undefined
  /** Coarse any-key channel (no snapshot cache to rebuild: reads hit rows directly). */
  private readonly anyNotifier = new Notifier(() => {})

  /**
   * @param onIncomplete - called after the store dropped its version because it lacks a value
   *   the Host left out; omitted, the store stays without a version until its next seeded block.
   */
  constructor(private readonly onIncomplete?: () => void) {}

  /**
   * Key-addressed bare observable face (the useProjection resolution path).
   * Always defined — absence is an `undefined` snapshot, never a missing
   * face, so a component may subscribe before the key ever carries a value.
   * @param key - projection key.
   * @returns the identity-stable face for this key.
   */
  faceOf(key: string): ObservableSnapshot<unknown> {
    return this.channel(key).face
  }

  /**
   * Current whole value for a key (erased framework read; typed reads go
   * through `useProjection`'s map lookup).
   * @param key - projection key.
   * @returns the value, or undefined while the key is absent.
   */
  get(key: string): unknown {
    return this.rows.get(key)?.value
  }

  /**
   * Read the accepted Host watermark without subscribing or copying a value.
   * @param key - projection key.
   * @returns the current sequence, or undefined for absent and cached values.
   */
  seqOf(key: string): SessionSeqCursor | undefined {
    const row = this.rows.get(key)
    return row?.kind === 'sequenced' ? row.seq : undefined
  }

  /**
   * Read every current projection value as one reference-stable snapshot.
   * @returns The same frozen value map until a row changes.
   */
  values(): Readonly<Partial<SessionProjectionMap>> {
    if (this.valuesCache === undefined) {
      this.valuesCache = Object.freeze(Object.fromEntries(
        [...this.rows].map(([key, row]) => [key, row.value]),
      ))
    }
    return this.valuesCache
  }

  /**
   * Read the linked cut this store holds every value of.
   * @returns the version, or `undefined` when the store cannot name such a cut.
   */
  version(): ProjectionsVersion | undefined {
    return this.versionValue
  }

  /**
   * Subscribe to any-key changes (microtask-batched) — the manager's list
   * rebuild channel.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribeAny(listener: () => void): () => void {
    return this.anyNotifier.subscribe(listener)
  }

  /**
   * Apply one finished value the Host sequenced: a `projection` frame of the
   * Session control stream, a list block's value, or a command's answer.
   * @param key - projection key.
   * @param value - whole value computed by the host unit.
   * @param seq - the unit's watermark at emission.
   * @param link - Session log chain link at `seq`, which the Host puts on the last frame of
   *   that event; with it an existing version below `seq` moves there, whether or not the row
   *   took the value.
   */
  apply(key: string, value: unknown, seq: SessionSeqCursor, link?: SessionChainLink): void {
    this.write(key, value, seq)
    this.advance(seq, link)
  }

  /**
   * Apply one splice entry of a change frame: rebuild the key's array from the
   * value the row holds. The row must be sequenced at a seq from `base` up to
   * but not including the splice's own, and hold an array of `length`
   * elements. A splice at or below the row's seq is stale and changes no
   * value. Any other row lacks the value the splice changes: it stays as it
   * is, the store drops its version, and `onIncomplete` runs.
   * @param key - projection key.
   * @param splice - the change, as the Host stated it.
   */
  applySplice(key: string, splice: ProjectionSplice): void {
    const row = this.rows.get(key)
    if (row?.kind === 'sequenced' && splice.seq <= row.seq) {
      this.advance(splice.seq, splice.link)
      return
    }
    if (this.summaryOnly && row?.kind !== 'sequenced') {
      return
    }
    if (row?.kind !== 'sequenced' || row.seq < splice.base
      || !Array.isArray(row.value) || row.value.length !== splice.length) {
      this.incomplete()
      return
    }
    const kept: readonly unknown[] = row.value
    this.rows.set(key, { ...row, value: [...kept.slice(0, splice.start), ...splice.items], seq: splice.seq })
    this.awaitingGenerationValue = false
    this.changed(key)
    this.advance(splice.seq, splice.link)
  }

  /**
   * Fill keys from a Host block labeled `cached`: a zero-I/O view of the
   * persisted checkpoint. While a value of the current Host generation still
   * confirms the Session, such a view never outranks a sequenced value: a key
   * the Host already answered for keeps its value and stores the view as a hint
   * underneath. When nothing has confirmed the generation yet, the view is the
   * newest statement about the Session, so it replaces the values an earlier
   * generation sequenced for the keys it carries and every earlier view.
   * @param values - whole values by key viewed from the persisted checkpoint.
   */
  applyCached(values: Readonly<Record<string, unknown>>): void {
    if (this.awaitingGenerationValue) {
      this.awaitingGenerationValue = false
      this.versionValue = undefined
      for (const [key, row] of this.rows) {
        if (row.kind !== 'cached' || Object.hasOwn(values, key)) continue
        this.rows.delete(key)
        this.changed(key)
      }
      for (const key of Object.keys(values)) {
        this.rows.set(key, { kind: 'cached', value: values[key] })
        this.changed(key)
      }
      return
    }
    for (const key of Object.keys(values)) {
      const row = this.rows.get(key)
      if (row?.kind === 'sequenced') {
        this.rows.set(key, { ...row, hint: values[key] })
        continue
      }
      this.rows.set(key, { kind: 'cached', value: values[key] })
      this.changed(key)
    }
  }

  /**
   * Seed from one Host block at a consistent cut: a follow opening's, a
   * control baseline's, or a projections read's. Every cached row is
   * discarded first, regardless of seq: the block comes from the connected
   * Session, and a value viewed from the persisted checkpoint never outranks
   * it. Then every carried key lands under the same seq rule as frames. A
   * `retained` key keeps its value, and its row's seq rises to the cut. A key
   * the block neither carries nor retains is capability-absent as of the
   * cut — its row clears unless a newer frame already superseded the cut (a
   * stale baseline can neither overwrite nor clear newer sequenced values).
   *
   * The block's cut becomes the store's version when the block carries a link;
   * a block without one clears the version. A retained key the store has no
   * sequenced value for leaves the store without the value the Host left out:
   * the version is dropped and `onIncomplete` runs.
   * @param baseline - the block.
   */
  seed(baseline: ProjectionsBaseline): void {
    this.awaitingGenerationValue = false
    const values = baseline.values as Record<string, unknown>
    if (baseline.summary === true) {
      if (this.versionValue === undefined && !this.hasFullSeededRows(values)) this.summaryOnly = true
      for (const key of Object.keys(values)) this.write(key, values[key], baseline.asOfSeq)
      return
    }
    this.summaryOnly = false
    for (const [key, row] of this.rows) {
      if (row.kind !== 'cached') continue
      this.rows.delete(key)
      this.changed(key)
    }
    // Erased walk: the framework crosses the open key space; per-key typing
    // is re-established at the consumer (useProjection's map lookup).
    for (const key of Object.keys(values)) this.write(key, values[key], baseline.asOfSeq)
    const retained = new Set(baseline.retained)
    let missing = false
    for (const key of retained) {
      const row = this.rows.get(key)
      // Every cached row was deleted above, so a row here is sequenced.
      if (row?.kind !== 'sequenced') missing = true
      else if (row.seq < baseline.asOfSeq) this.rows.set(key, { ...row, seq: baseline.asOfSeq })
    }
    for (const [key, row] of this.rows) {
      if (Object.hasOwn(values, key) || retained.has(key)) continue
      // The kind test only narrows the type so `row.seq` is readable.
      if (row.kind === 'sequenced' && row.seq > baseline.asOfSeq) continue
      this.rows.delete(key)
      this.changed(key)
    }
    if (missing) {
      this.incomplete()
      return
    }
    this.versionValue = baseline.link === undefined ? undefined : { asOfSeq: baseline.asOfSeq, link: baseline.link }
  }

  /** Whether the store already holds sequenced keys beyond a summary-only block (e.g. from an earlier follow). */
  private hasFullSeededRows(summaryValues: Readonly<Record<string, unknown>>): boolean {
    for (const [key, row] of this.rows) {
      if (row.kind === 'sequenced' && !Object.hasOwn(summaryValues, key)) return true
    }
    return false
  }

  /** Discard one Host generation's values, watermarks and version while preserving subscribed faces. */
  clear(): void {
    this.versionValue = undefined
    this.summaryOnly = false
    this.awaitingGenerationValue = false
    for (const key of this.rows.keys()) {
      this.rows.delete(key)
      this.changed(key)
    }
  }

  /**
   * Record that a new Host generation began. The values now shown come from the
   * previous one until a source of the new generation confirms them: a seeded
   * block, a live frame, or a retained identity.
   */
  beginGeneration(): void {
    this.awaitingGenerationValue = true
  }

  /** Keep the shown values as the current generation's: the Host vouched for their cut. */
  confirmGeneration(): void {
    this.awaitingGenerationValue = false
  }

  /** Write one sequenced value under higher-seq-wins; a cached row always yields. */
  private write(key: string, value: unknown, seq: SessionSeqCursor): void {
    const row = this.rows.get(key)
    // Replays and stale frames drop. A cached row has no comparable seq.
    if (row?.kind === 'sequenced' && seq <= row.seq) return
    const hint = row?.kind === 'cached' ? row.value : row?.hint
    this.rows.set(key, hint === undefined
      ? { kind: 'sequenced', value, seq }
      : { kind: 'sequenced', value, seq, hint })
    this.awaitingGenerationValue = false
    this.changed(key)
  }

  /** Move an existing version to a frame's linked seq above it. */
  private advance(seq: SessionSeqCursor, link: SessionChainLink | undefined): void {
    const version = this.versionValue
    if (link === undefined || version === undefined || seq <= version.asOfSeq) return
    this.versionValue = { asOfSeq: seq, link }
  }

  /** Drop the version of a store that lacks a value the Host left out, and tell the owner. */
  private incomplete(): void {
    this.versionValue = undefined
    this.onIncomplete?.()
  }

  private changed(key: string): void {
    this.valuesCache = undefined
    this.channels.get(key)?.notifier.markDirty()
    this.anyNotifier.markDirty()
  }

  private channel(key: string): Channel {
    let channel = this.channels.get(key)
    if (channel === undefined) {
      // The notifier only batches (no snapshot cache to rebuild: faces read rows directly).
      const notifier = new Notifier(() => {})
      channel = {
        notifier,
        face: {
          getSnapshot: () => this.rows.get(key)?.value,
          subscribe: listener => notifier.subscribe(listener),
        },
      }
      this.channels.set(key, channel)
    }
    return channel
  }
}
