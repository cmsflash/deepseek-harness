/** Client range access and type narrowing for aligned Session history records. */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  SessionHistoryCoverage, SessionHistoryRecord,
} from '../../types.ts'
import type { LocalHistoryRecord } from '../contract/history-source.ts'
import type { SessionEventLikeEntry, SessionLiveEventEntry } from '../contract/events.ts'

/**
 * Narrow aligned wire records to their Client event types without allocation.
 * @param records - validated history transport records.
 * @returns the same record array with typed inner events.
 */
export function historyEntries(
  records: readonly SessionHistoryRecord[],
): readonly SessionEventLikeEntry[] {
  // Both views share the same validated objects.
  const aligned: readonly unknown[] = records
  return aligned as readonly SessionEventLikeEntry[]
}

/**
 * View durable window entries, which the Client received as validated wire records, as those records again.
 * @param entries - durable entries taken from the event window.
 * @returns the same array typed as history transport records.
 */
export function historyRecords(
  entries: readonly SessionLiveEventEntry[],
): readonly SessionHistoryRecord[] {
  const aligned: readonly unknown[] = entries
  return aligned as readonly SessionHistoryRecord[]
}

/**
 * Select only interiors covered by the captured history pages. A range read
 * may also contain a live Assistant settlement whose end frame has not arrived;
 * that event must stay owned by the Assistant stream rather than enter via splice.
 * @param records - validated full-detail records.
 * @param window - immutable window captured before the read.
 * @returns historical interiors eligible for insertion into that window.
 */
export function historyInteriorEntries(
  records: readonly SessionHistoryRecord[],
  window: readonly SessionEventLikeEntry[],
): readonly SessionEventLikeEntry[] {
  const ranges: SessionHistoryCoverage[] = []
  for (const entry of window) {
    if (entry.type !== 'event' || entry.covers === undefined) continue
    const { from, to } = entry.covers
    const { seq } = entry.event
    if (from < seq) ranges.push({ from, to: seq - 1 })
    if (to > seq) ranges.push({ from: seq + 1, to })
  }
  let index = 0
  return historyEntries(records.filter(({ event }) => {
    let range = ranges[index]
    while (range !== undefined && range.to < event.seq) range = ranges[++index]
    return range !== undefined && range.from <= event.seq
  }))
}

/**
 * Read the first logical sequence represented by one wire record, including
 * withheld events a collapsed-page record stands for.
 * @param record - validated Session event.
 * @returns inclusive first Session sequence.
 */
export function historyRecordFirstSeq(record: SessionHistoryRecord): number {
  return record.covers?.from ?? record.event.seq
}

/**
 * Read the final logical sequence represented by one wire record, including
 * withheld events a collapsed-page record stands for.
 * @param record - validated Session event.
 * @returns inclusive final Session sequence.
 */
export function historyRecordLastSeq(record: SessionHistoryRecord): number {
  return record.covers?.to ?? record.event.seq
}

/**
 * Read the first logical sequence a page's records stand for.
 * @param records - one page's records, ascending.
 * @returns the covered head, or undefined for an empty page.
 */
export function historyPageFirstSeq(records: readonly SessionHistoryRecord[]): number | undefined {
  const head = records[0]
  return head === undefined ? undefined : historyRecordFirstSeq(head)
}

/**
 * Replace identical local request headers with one shared object.
 * Records without a `headerKey`, and the first record carrying a key, keep
 * their own header; every later record with the same key gets the held
 * object, so one window holds each distinct header once.
 * @param records - records the local copy served.
 * @param shared - the Session's map from header key to the first header object it held.
 * @returns the records to install, first occurrences unchanged.
 */
export function shareLocalHeaders(
  records: readonly LocalHistoryRecord[],
  shared: Map<string, JsonValue>,
): readonly LocalHistoryRecord[] {
  let sharedRecords: LocalHistoryRecord[] | undefined
  for (const [index, record] of records.entries()) {
    const key = record.headerKey
    if (key === undefined) continue
    const data = record.event.data
    if (typeof data !== 'object' || data === null || Array.isArray(data)) continue
    const header = data['header']
    if (header === undefined) continue
    const held = shared.get(key)
    if (held === undefined) {
      shared.set(key, header)
      continue
    }
    if (held === header) continue
    sharedRecords ??= [...records]
    sharedRecords[index] = {
      ...record,
      event: { ...record.event, data: { ...data, header: held } },
    }
  }
  return sharedRecords ?? records
}
