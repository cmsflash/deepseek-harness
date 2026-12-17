// Adapts @hub/store's HubStore (SQLite) to the hub's local Store interface and to KvLike (contract [A]).
// Typed structurally so this package does not need @hub/store at typecheck time; the round-4 additions (kv*, readRawIter)
// are optional here and checked at runtime so the hub keeps typechecking against an older store.
import type {
  ContentBlock, Decision, EventBody, HarnessKind, HubToDaemon, MachineId, MachineInfo, ModelSelection, QAItem, RawChunk, Thread, ThreadEvent, ThreadId,
} from '@hub/protocol'
import type { NewEvent, RawAppendResult, Store, ThreadFilter } from './store.ts'
import type { KvLike } from './auth-store.ts'

export interface HubStoreLike {
  createThread(input: Partial<Thread> & { harness: HarnessKind; machineId: MachineId }): Thread
  getThread(id: ThreadId): Thread | undefined
  findByNative(harness: string, nativeId: string, machineId?: MachineId): Thread | undefined
  updateThread(id: ThreadId, patch: Partial<Thread>): Thread
  listThreads(f?: { state?: Thread['state']; machineId?: MachineId; q?: string; includeArchived?: boolean; archived?: boolean; limit?: number }): Thread[]
  appendEvents(threadId: ThreadId, bodies: { body: EventBody; at?: string; nativeOffset?: number; key?: string }[]): ThreadEvent[]
  listEvents(threadId: ThreadId, after?: number, limit?: number): ThreadEvent[]
  appendRaw(chunk: RawChunk): RawAppendResult
  rawEnd(threadId: ThreadId, file: string): number
  rawFiles(threadId: ThreadId): { file: string; size: number }[]
  readRaw(threadId: ThreadId, file: string, from?: number): Buffer
  readRawIter?(threadId: ThreadId, file: string, from: number, chunkBytes?: number): Iterable<Buffer>
  deleteRaw(threadId: ThreadId, file?: string): number
  upsertMachine(m: MachineInfo): MachineInfo
  getMachine(id: MachineId): MachineInfo | undefined
  listMachines(): MachineInfo[]
  enqueue(threadId: ThreadId, machineId: MachineId, content: ContentBlock[], model?: ModelSelection): { id: string }
  pendingForMachine(machineId: MachineId): { id: string; threadId: ThreadId; content: ContentBlock[]; model?: ModelSelection }[]
  ack(id: string): boolean
  upsertDecision(d: Decision): unknown
  listDecisions(threadId: ThreadId): Decision[]
  upsertQA(q: QAItem): unknown
  listQA(threadId: ThreadId): QAItem[]
  acquireLock(threadId: ThreadId, machineId: MachineId, ttlMs: number): boolean
  releaseLock(threadId: ThreadId, machineId?: MachineId): boolean
  lockHolder(threadId: ThreadId): { machineId: MachineId } | undefined
  kvGet?(ns: string, key: string): unknown | undefined
  kvSet?(ns: string, key: string, value: unknown): void
  kvDelete?(ns: string, key: string): boolean
  kvList?(ns: string): { key: string; value: unknown }[]
  close?(): void
}

const LOCK_TTL = 10 * 365 * 24 * 3600 * 1000
// Queued frames for offline machines, per machine, in the encrypted kv (the store's queue table keeps content_json in
// plaintext). Whole frames are kept, so a queued run_turn replays with the reqId the client was given.
const QUEUE_NS = 'hub.queue'

export class HubStoreAdapter implements Store, KvLike {
  constructor(public s: HubStoreLike) {}
  listThreads(f: ThreadFilter = {}) {
    return this.s.listThreads({ includeArchived: true, ...(f.state ? { state: f.state } : {}), ...(f.machine ? { machineId: f.machine } : {}), ...(f.q ? { q: f.q } : {}), ...(f.archived !== undefined ? { archived: f.archived } : {}), ...(f.limit ? { limit: f.limit } : {}) })
  }
  getThread(id: ThreadId) { return this.s.getThread(id) }
  createThread(t: Omit<Thread, 'id' | 'lastSeq' | 'createdAt' | 'updatedAt'> & { id?: ThreadId }) { return this.s.createThread(t) }
  updateThread(id: ThreadId, patch: Partial<Thread>) {
    const { id: _i, lastSeq: _l, createdAt: _c, ...rest } = patch
    return this.s.updateThread(id, rest)
  }
  findThreadByNative(harness: HarnessKind, nativeId: string) { return this.s.findByNative(harness, nativeId) }
  appendEvents(threadId: ThreadId, evs: NewEvent[]) { return this.s.appendEvents(threadId, evs) }
  listEvents(threadId: ThreadId, after?: number, limit?: number) { return this.s.listEvents(threadId, after, limit) }
  appendRaw(c: RawChunk) { return this.s.appendRaw(c) }
  rawEnd(threadId: ThreadId, file: string) { return this.s.rawEnd(threadId, file) }
  rawFiles(threadId: ThreadId) { return this.s.rawFiles(threadId) }
  *readRawIter(threadId: ThreadId, file: string, from = 0): Generator<Buffer> {
    if (this.s.readRawIter) { yield* this.s.readRawIter(threadId, file, from); return }
    yield this.s.readRaw(threadId, file, from) // older store without streaming
  }
  deleteRaw(threadId: ThreadId, file?: string) { return this.s.deleteRaw(threadId, file) }
  upsertMachine(m: MachineInfo) { this.s.upsertMachine(m) }
  getMachine(id: MachineId) { return this.s.getMachine(id) }
  listMachines() { return this.s.listMachines() }
  enqueue(machineId: MachineId, msg: HubToDaemon) {
    const q = (this.kvGet(QUEUE_NS, machineId) as HubToDaemon[] | undefined) ?? []
    q.push(msg)
    this.kvSet(QUEUE_NS, machineId, q)
  }
  drainQueue(machineId: MachineId): HubToDaemon[] {
    const out: HubToDaemon[] = []
    for (const q of this.s.pendingForMachine(machineId)) { // rows queued by an earlier hub version (store queue table)
      const t = this.s.getThread(q.threadId)
      this.s.ack(q.id)
      if (!t) continue
      out.push({
        t: 'run_turn', reqId: q.id, threadId: t.id, harness: t.harness, input: q.content,
        ...(t.native ? { native: t.native } : { createNative: true }), ...(q.model ? { model: q.model } : {}), ...(t.native?.cwd ? { cwd: t.native.cwd } : {}),
      })
    }
    const kvq = (this.kvGet(QUEUE_NS, machineId) as HubToDaemon[] | undefined) ?? []
    if (kvq.length) this.kvDelete(QUEUE_NS, machineId)
    return [...out, ...kvq]
  }
  upsertDecision(d: Decision) { this.s.upsertDecision(d) }
  listDecisions(threadId: ThreadId) { return this.s.listDecisions(threadId) }
  upsertQA(q: QAItem) { this.s.upsertQA(q) }
  listQA(threadId: ThreadId) { return this.s.listQA(threadId) }
  getLock(threadId: ThreadId) { return this.s.lockHolder(threadId)?.machineId }
  setLock(threadId: ThreadId, machineId: MachineId) { this.s.releaseLock(threadId); this.s.acquireLock(threadId, machineId, LOCK_TTL) }

  // ---- KvLike (contract [A]) ----
  private kv(): Required<Pick<HubStoreLike, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvList'>> {
    const s = this.s
    if (!s.kvGet || !s.kvSet || !s.kvDelete || !s.kvList) throw new Error('@hub/store has no kv API (kvGet/kvSet/kvDelete/kvList, contract [A])')
    return s as Required<Pick<HubStoreLike, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvList'>>
  }
  kvGet(ns: string, key: string) { return this.kv().kvGet(ns, key) }
  kvSet(ns: string, key: string, value: unknown) { this.kv().kvSet(ns, key, value) }
  kvDelete(ns: string, key: string) { return this.kv().kvDelete(ns, key) }
  kvList(ns: string) { return this.kv().kvList(ns) }
  close() { this.s.close?.() }
}
