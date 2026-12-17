// Local Store interface for the hub core (mirrors the @hub/store API it needs) + an in-memory implementation for tests.
import type {
  Decision, EventBody, HarnessKind, HubToDaemon, MachineId, MachineInfo, QAItem, RawChunk, Thread, ThreadEvent, ThreadId, ThreadState,
} from '@hub/protocol'

/** One event to append. `key` (round 4) is an idempotency key unique within the thread: a key already stored is skipped. */
export type NewEvent = { at?: string; body: EventBody; nativeOffset?: number; key?: string }
/** `archived` (D12 B): true = only threads archived in their native app, false = only the others, unset = all.
 *  Lists are ordered by last activity (`activityAt ?? updatedAt`), newest first. */
export interface ThreadFilter { state?: ThreadState; machine?: MachineId; q?: string; archived?: boolean; limit?: number }
export const activityOf = (t: Thread) => t.activityAt ?? t.updatedAt
export type RawAppendResult = 'appended' | 'duplicate'

/** Thrown by appendRaw; same codes as @hub/store's StoreError. */
export class RawError extends Error {
  constructor(public code: 'raw_gap' | 'raw_overlap' | 'invalid', msg: string) { super(msg) }
}

type Awaitable<T> = T | Promise<T>

export interface Store {
  listThreads(f?: ThreadFilter): Awaitable<Thread[]>
  getThread(id: ThreadId): Awaitable<Thread | undefined>
  createThread(t: Omit<Thread, 'id' | 'lastSeq' | 'createdAt' | 'updatedAt'> & { id?: ThreadId }): Awaitable<Thread>
  updateThread(id: ThreadId, patch: Partial<Thread>): Awaitable<Thread>
  findThreadByNative(harness: HarnessKind, nativeId: string): Awaitable<Thread | undefined>
  /** Returns only the events that were appended (inputs with an already-stored key are dropped), gapless seq. */
  appendEvents(threadId: ThreadId, events: NewEvent[]): Awaitable<ThreadEvent[]>
  listEvents(threadId: ThreadId, after?: number, limit?: number): Awaitable<ThreadEvent[]>
  /** Throws an error with `code` 'raw_gap' (start > stored end), 'raw_overlap' (differs from stored bytes) or 'invalid'. */
  appendRaw(chunk: RawChunk): Awaitable<RawAppendResult>
  rawEnd(threadId: ThreadId, file: string): Awaitable<number>
  rawFiles(threadId: ThreadId): Awaitable<{ file: string; size: number }[]>
  /** Raw bytes of `file` from `from` to the stored end, in chunks (never one big buffer). */
  readRawIter(threadId: ThreadId, file: string, from?: number): Iterable<Buffer> | AsyncIterable<Buffer>
  deleteRaw(threadId: ThreadId, file?: string): Awaitable<number>
  upsertMachine(m: MachineInfo): Awaitable<void>
  getMachine(id: MachineId): Awaitable<MachineInfo | undefined>
  listMachines(): Awaitable<MachineInfo[]>
  enqueue(machineId: MachineId, msg: HubToDaemon): Awaitable<void>
  drainQueue(machineId: MachineId): Awaitable<HubToDaemon[]>
  upsertDecision(d: Decision): Awaitable<void>
  listDecisions(threadId: ThreadId): Awaitable<Decision[]>
  upsertQA(q: QAItem): Awaitable<void>
  listQA(threadId: ThreadId): Awaitable<QAItem[]>
  getLock(threadId: ThreadId): Awaitable<MachineId | undefined>
  setLock(threadId: ThreadId, machineId: MachineId): Awaitable<void>
}

let counter = 0
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${(counter++).toString(36).padStart(4, '0')}${Math.random().toString(36).slice(2, 6)}`
}

export class MemoryStore implements Store {
  threads = new Map<ThreadId, Thread>()
  events = new Map<ThreadId, ThreadEvent[]>()
  eventKeys = new Map<ThreadId, Set<string>>()
  raw = new Map<string, Buffer>() // `${threadId}\0${file}` -> bytes from offset 0
  machines = new Map<MachineId, MachineInfo>()
  queues = new Map<MachineId, HubToDaemon[]>()
  decisions = new Map<string, Decision>()
  qa = new Map<string, QAItem>()
  locks = new Map<ThreadId, MachineId>()

  listThreads(f: ThreadFilter = {}) {
    return [...this.threads.values()].filter(t =>
      (!f.state || t.state === f.state) && (!f.machine || t.machineId === f.machine) &&
      (f.archived === undefined || !!t.archived === f.archived) &&
      (!f.q || t.title.toLowerCase().includes(f.q.toLowerCase())))
      .sort((a, b) => activityOf(b).localeCompare(activityOf(a)) || b.id.localeCompare(a.id))
      .slice(0, f.limit ?? 1000)
  }
  getThread(id: ThreadId) { return this.threads.get(id) }
  createThread(t: Omit<Thread, 'id' | 'lastSeq' | 'createdAt' | 'updatedAt'> & { id?: ThreadId }) {
    const now = new Date().toISOString()
    const th: Thread = { ...t, id: t.id ?? newId('t'), lastSeq: 0, createdAt: now, updatedAt: now }
    this.threads.set(th.id, th)
    return th
  }
  updateThread(id: ThreadId, patch: Partial<Thread>) {
    const t = this.threads.get(id)
    if (!t) throw new Error(`no thread ${id}`)
    const n = { ...t, ...patch, id, updatedAt: new Date().toISOString() }
    if (!n.archived) delete n.archived
    this.threads.set(id, n)
    return n
  }
  findThreadByNative(harness: HarnessKind, nativeId: string) {
    return [...this.threads.values()].find(t => t.native?.harness === harness && t.native.nativeId === nativeId)
  }
  appendEvents(threadId: ThreadId, evs: NewEvent[]) {
    const t = this.threads.get(threadId)
    if (!t) throw new Error(`no thread ${threadId}`)
    const list = this.events.get(threadId) ?? []
    this.events.set(threadId, list)
    const keys = this.eventKeys.get(threadId) ?? new Set<string>()
    this.eventKeys.set(threadId, keys)
    let seq = t.lastSeq
    const out: ThreadEvent[] = []
    for (const e of evs) {
      if (e.key !== undefined) { if (keys.has(e.key)) continue; keys.add(e.key) }
      const ev: ThreadEvent = { threadId, seq: ++seq, at: e.at || new Date().toISOString(), body: e.body }
      if (e.nativeOffset !== undefined) ev.nativeOffset = e.nativeOffset
      out.push(ev)
    }
    list.push(...out)
    if (out.length) this.updateThread(threadId, { lastSeq: seq })
    return out
  }
  listEvents(threadId: ThreadId, after = 0, limit = 1000) {
    return (this.events.get(threadId) ?? []).filter(e => e.seq > after).slice(0, limit)
  }
  appendRaw(c: RawChunk): RawAppendResult {
    if (!c.file || !Number.isSafeInteger(c.startOffset) || c.startOffset < 0) throw new RawError('invalid', 'bad raw chunk')
    const k = `${c.threadId}\0${c.file}`
    const cur = this.raw.get(k) ?? Buffer.alloc(0)
    const data = Buffer.from(c.data, 'utf8')
    if (c.startOffset > cur.length) throw new RawError('raw_gap', `chunk ${c.startOffset} > stored end ${cur.length}`)
    const overlap = Math.min(cur.length - c.startOffset, data.length)
    if (!cur.subarray(c.startOffset, c.startOffset + overlap).equals(data.subarray(0, overlap))) throw new RawError('raw_overlap', `chunk at ${c.startOffset} differs from stored bytes`)
    const tail = data.subarray(overlap)
    if (!tail.length) return 'duplicate'
    this.raw.set(k, Buffer.concat([cur, tail]))
    return 'appended'
  }
  rawEnd(threadId: ThreadId, file: string) { return this.raw.get(`${threadId}\0${file}`)?.length ?? 0 }
  rawFiles(threadId: ThreadId) {
    return [...this.raw.entries()].filter(([k]) => k.startsWith(threadId + '\0')).map(([k, b]) => ({ file: k.slice(threadId.length + 1), size: b.length }))
  }
  *readRawIter(threadId: ThreadId, file: string, from = 0, chunkBytes = 64 * 1024): Generator<Buffer> {
    const b = this.raw.get(`${threadId}\0${file}`) ?? Buffer.alloc(0)
    for (let i = from; i < b.length; i += chunkBytes) yield Buffer.from(b.subarray(i, Math.min(b.length, i + chunkBytes)))
  }
  /** Test convenience: the whole stored file as text. */
  readRaw(threadId: ThreadId, file: string, from = 0) { return (this.raw.get(`${threadId}\0${file}`) ?? Buffer.alloc(0)).subarray(from).toString('utf8') }
  deleteRaw(threadId: ThreadId, file?: string) {
    let n = 0
    for (const k of [...this.raw.keys()]) if (file !== undefined ? k === `${threadId}\0${file}` : k.startsWith(threadId + '\0')) { this.raw.delete(k); n++ }
    return n
  }
  upsertMachine(m: MachineInfo) { this.machines.set(m.id, m) }
  getMachine(id: MachineId) { return this.machines.get(id) }
  listMachines() { return [...this.machines.values()] }
  enqueue(machineId: MachineId, msg: HubToDaemon) {
    const q = this.queues.get(machineId) ?? []
    q.push(msg)
    this.queues.set(machineId, q)
  }
  drainQueue(machineId: MachineId) {
    const q = this.queues.get(machineId) ?? []
    this.queues.delete(machineId)
    return q
  }
  upsertDecision(d: Decision) { this.decisions.set(`${d.threadId}#${d.number}`, d) }
  listDecisions(threadId: ThreadId) { return [...this.decisions.values()].filter(d => d.threadId === threadId).sort((a, b) => a.number - b.number) }
  upsertQA(q: QAItem) { this.qa.set(`${q.threadId}#${q.number}`, q) }
  listQA(threadId: ThreadId) { return [...this.qa.values()].filter(q => q.threadId === threadId) }
  getLock(threadId: ThreadId) { return this.locks.get(threadId) }
  setLock(threadId: ThreadId, machineId: MachineId) { this.locks.set(threadId, machineId) }
}
