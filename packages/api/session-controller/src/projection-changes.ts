/**
 * The projection changes this Host process observed in live Sessions, and the
 * two decisions read from them: whether one change can be stated as a splice
 * of the key's earlier value, and which values a requester that names the
 * version it holds can keep.
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionLogChain } from '@deepseek-ai/dsh-session-persistence'
import { deepEqualJson, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  SessionProjectionBaseline,
  SessionProjectionsHeld,
} from './types.ts'

/** The last change of one projection key this process observed. */
interface ChangeRecord {
  /** Seq of that change. */
  readonly since: number
  /** The value it produced, kept only for an array, as the value the next splice changes. */
  readonly value?: readonly JsonValue[]
}

/** The fields that state an array value as a change of the value the key had before it. */
export interface ProjectionSpliceFields {
  /** Seq of the change that produced the earlier value, which held from there through the new change's seq minus one. */
  readonly base: number
  /** Number of elements in the earlier value. */
  readonly length: number
  /** Index of the first element that differs from the earlier value; at least 1. */
  readonly start: number
  /** The new value's elements from `start` on. */
  readonly items: readonly JsonValue[]
}

/**
 * Per live Session and projection key, the seq of the last change this
 * process observed and, for an array, the value it produced. A key without a
 * record was never seen changing here, so nothing is known about when its
 * value last changed.
 */
export class ProjectionChanges {
  private readonly sessions = new Map<SessionId, Map<string, ChangeRecord>>()

  /**
   * Record one change reported by the projection change feed.
   * @param sessionId - Session whose value changed.
   * @param key - projection key.
   * @param value - the new whole value.
   * @param seq - seq of the event that caused the change.
   * @returns the splice that states `value` as a change of the recorded array
   *   value, or `undefined` when either value is not an array, no earlier
   *   value is recorded, or the two share no leading element.
   */
  observe(sessionId: SessionId, key: string, value: JsonValue, seq: number): ProjectionSpliceFields | undefined {
    let records = this.sessions.get(sessionId)
    if (records === undefined) {
      records = new Map()
      this.sessions.set(sessionId, records)
    }
    const earlier = records.get(key)
    if (!Array.isArray(value)) {
      records.set(key, { since: seq })
      return undefined
    }
    records.set(key, { since: seq, value })
    if (earlier?.value === undefined) return undefined
    const base = earlier.value
    let start = 0
    while (start < base.length && start < value.length && deepEqualJson(base[start], value[start])) start += 1
    if (start === 0) return undefined
    return { base: earlier.since, length: base.length, start, items: value.slice(start) }
  }

  /**
   * Drop every record of a Session that left the Host.
   * @param sessionId - the disposed Session.
   */
  forget(sessionId: SessionId): void {
    this.sessions.delete(sessionId)
  }

  /**
   * State one whole projections block to a requester that holds `held`. The
   * held version is usable only when its seq is an event position, the chain
   * has its link there, and it is not past the block's cut. At the cut itself
   * every key is retained; below it, a key is retained only when its recorded
   * last change is at or before the held seq.
   * @param sessionId - Session the block describes; one that is not live has no
   *   record, so its block retains keys only at the same cut.
   * @param block - every value at the block's cut.
   * @param held - the version the requester holds.
   * @param chain - the Session log chain the block was read with.
   * @returns `block` itself when the held version is unusable or no key is
   *   retained; otherwise the block with the retained keys left out of
   *   `values` and listed in `retained`.
   */
  relativeTo(
    sessionId: SessionId,
    block: SessionProjectionBaseline,
    held: SessionProjectionsHeld,
    chain: SessionLogChain | undefined,
  ): SessionProjectionBaseline {
    // The wire states the held seq only as a number, and a chain answers only for event positions.
    if (!Number.isSafeInteger(held.asOfSeq) || held.asOfSeq > block.asOfSeq) return block
    const link: string | undefined = chain?.linkAt(held.asOfSeq)
    if (link !== held.link) return block
    const sameCut = held.asOfSeq === block.asOfSeq
    const records = this.sessions.get(sessionId)
    const values: Record<string, JsonValue> = {}
    const retained: string[] = []
    for (const [key, value] of Object.entries(block.values as Readonly<Record<string, JsonValue>>)) {
      const since = records?.get(key)?.since
      if (sameCut || (since !== undefined && since <= held.asOfSeq)) retained.push(key)
      else values[key] = value
    }
    if (retained.length === 0) return block
    return { ...block, values, retained }
  }
}
