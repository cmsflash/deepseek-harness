// @hub/store — SQLite (node:sqlite DatabaseSync) persistence for the hub.
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type {
  Thread, ThreadId, ThreadState, HarnessKind, MachineId, EventBody, ThreadEvent, EventSeq,
  RawChunk, MachineInfo, ContentBlock, ModelSelection, Decision, QAItem, ProviderProfile,
} from '@hub/protocol'

export class StoreError extends Error {
  constructor(public code: 'not_found' | 'raw_gap' | 'raw_overlap' | 'conflict' | 'invalid', msg: string) { super(msg) }
}

const MIGRATIONS: string[] = [
  // v1
  `CREATE TABLE threads (
     id TEXT PRIMARY KEY, title TEXT NOT NULL, harness TEXT NOT NULL, machine_id TEXT NOT NULL,
     native_json TEXT, native_harness TEXT, native_id TEXT, model_json TEXT, parent_id TEXT, reports_to TEXT,
     state TEXT NOT NULL, origin TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL, migrated_from_json TEXT);
   CREATE INDEX threads_machine ON threads(machine_id);
   CREATE INDEX threads_parent ON threads(parent_id);
   CREATE UNIQUE INDEX threads_native ON threads(native_harness, native_id, machine_id) WHERE native_id IS NOT NULL;
   CREATE TABLE events (thread_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, body_json TEXT NOT NULL,
     native_offset INTEGER, PRIMARY KEY (thread_id, seq)) WITHOUT ROWID;
   CREATE TABLE raw_chunks (thread_id TEXT NOT NULL, file TEXT NOT NULL, start_offset INTEGER NOT NULL,
     end_offset INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (thread_id, file, start_offset)) WITHOUT ROWID;
   CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT NOT NULL, os TEXT NOT NULL, online INTEGER NOT NULL,
     last_seen TEXT NOT NULL, harnesses_json TEXT NOT NULL, tools_json TEXT NOT NULL, daemon_version TEXT NOT NULL);
   CREATE TABLE queue (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, machine_id TEXT NOT NULL, pos INTEGER NOT NULL,
     content_json TEXT NOT NULL, model_json TEXT, created_at TEXT NOT NULL, acked_at TEXT);
   CREATE INDEX queue_thread ON queue(thread_id, acked_at, pos);
   CREATE INDEX queue_machine ON queue(machine_id, acked_at, pos);
   CREATE TABLE decisions (thread_id TEXT NOT NULL, number INTEGER NOT NULL, json TEXT NOT NULL, status TEXT NOT NULL,
     PRIMARY KEY (thread_id, number));
   CREATE TABLE decision_counters (thread_id TEXT PRIMARY KEY, last INTEGER NOT NULL);
   CREATE TABLE qa (thread_id TEXT NOT NULL, number TEXT NOT NULL, major INTEGER NOT NULL, minor INTEGER NOT NULL,
     json TEXT NOT NULL, PRIMARY KEY (thread_id, number));
   CREATE TABLE providers (id TEXT PRIMARY KEY, json TEXT NOT NULL);
   CREATE TABLE blobs (id TEXT PRIMARY KEY, size INTEGER NOT NULL, media_type TEXT, created_at TEXT NOT NULL);
   CREATE TABLE tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL, label TEXT,
     created_at TEXT NOT NULL, revoked_at TEXT);
   CREATE TABLE writer_locks (thread_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, expires_at INTEGER NOT NULL);`,
  // v2 (round 4): generic key/value store (auth state, sessions, settings) and event idempotency keys.
  // events.key holds sha256(key) (32 bytes), never the key text; NULL for events appended without a key.
  `CREATE TABLE kv (ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (ns, key)) WITHOUT ROWID;
   ALTER TABLE events ADD COLUMN key BLOB;
   CREATE UNIQUE INDEX events_key ON events(thread_id, key) WHERE key IS NOT NULL;`,
  // v3 (D12 B): threads archived in their native app (Codex), and the native session's last activity for ordering.
  `ALTER TABLE threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE threads ADD COLUMN activity_at TEXT;`,
]

/**
 * `archived`: the Thread.archived flag (archived in the native app): true = only those, false = only the others.
 * `includeArchived` is about state 'archived' (threads that migrated away), which is left out unless set.
 * Results are ordered by last activity: `activityAt ?? updatedAt`, newest first.
 */
export interface ThreadFilter { state?: ThreadState; machineId?: MachineId; harness?: HarnessKind; parentId?: ThreadId | null; q?: string; origin?: Thread['origin']; includeArchived?: boolean; archived?: boolean; limit?: number }
export type NewThread = Partial<Omit<Thread, 'lastSeq'>> & { harness: HarnessKind; machineId: MachineId }
/** One input of `appendEvents`. `key` is an idempotency key unique within the thread (round 4 wire `events[].key`). */
export interface NewEventInput { body: EventBody; at?: string; nativeOffset?: number; key?: string }
export interface QueuedMessage { id: string; threadId: ThreadId; machineId: MachineId; content: ContentBlock[]; model?: ModelSelection; createdAt: string; ackedAt?: string }
export interface TokenInfo { kind: 'user' | 'machine'; subject: string; label?: string; createdAt: string }
export interface BlobInfo { id: string; size: number; mediaType?: string }
export interface LockHolder { machineId: MachineId; expiresAt: number }

/** At-rest encryption. `aad` binds a ciphertext to its location (table + id). Must be synchronous. */
export interface Cipher { encrypt(buf: Buffer, aad: string): Buffer; decrypt(buf: Buffer, aad: string): Buffer }
export interface HubStoreOptions { dbPath?: string; blobDir?: string; now?: () => number; cipher?: Cipher }
const ENC = 'enc:'

const ulidish = () => Date.now().toString(36).padStart(9, '0') + randomBytes(8).toString('hex')
const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
const isUniqueErr = (e: unknown) => /UNIQUE constraint failed/i.test(String((e as Error)?.message ?? e))
const parse = <T>(s: unknown): T | undefined => (s == null ? undefined : (JSON.parse(String(s)) as T))
type Row = Record<string, unknown>

export class HubStore {
  readonly db: DatabaseSync
  private blobDir?: string
  private now: () => number
  private cipher?: Cipher
  constructor(opts: HubStoreOptions = {}) {
    this.cipher = opts.cipher
    this.db = new DatabaseSync(opts.dbPath ?? ':memory:')
    this.now = opts.now ?? Date.now
    this.blobDir = opts.blobDir
    if (this.blobDir) mkdirSync(this.blobDir, { recursive: true })
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    this.migrate()
  }
  private closed = false
  /** Closes the database. Safe to call more than once. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
  private iso() { return new Date(this.now()).toISOString() }
  /** Encrypt a text column value (base64 with 'enc:' prefix) when a cipher is set. */
  private encT(aad: string, s: string): string {
    return this.cipher ? ENC + this.cipher.encrypt(Buffer.from(s, 'utf8'), aad).toString('base64') : s
  }
  private decT(aad: string, v: unknown): string {
    const s = String(v)
    if (!s.startsWith(ENC)) return s
    if (!this.cipher) throw new StoreError('invalid', 'encrypted data but no cipher configured')
    return this.cipher.decrypt(Buffer.from(s.slice(ENC.length), 'base64'), aad).toString('utf8')
  }
  private encB(aad: string, b: Buffer): Buffer { return this.cipher ? this.cipher.encrypt(b, aad) : b }
  private decB(aad: string, b: Buffer): Buffer { return this.cipher ? this.cipher.decrypt(b, aad) : b }

  // ---------- migrations ----------
  schemaVersion(): number { return Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version) }
  private migrate() {
    const v = this.schemaVersion()
    for (let i = v; i < MIGRATIONS.length; i++) {
      this.tx(() => { this.db.exec(MIGRATIONS[i]!); this.db.exec(`PRAGMA user_version = ${i + 1}`) })
    }
  }
  private depth = 0
  tx<T>(fn: () => T): T {
    if (this.depth > 0) { this.depth++; try { return fn() } finally { this.depth-- } }
    this.db.exec('BEGIN IMMEDIATE'); this.depth = 1
    try { const r = fn(); this.db.exec('COMMIT'); return r } catch (e) { this.db.exec('ROLLBACK'); throw e } finally { this.depth = 0 }
  }

  // ---------- threads ----------
  private rowToThread(r: Row): Thread {
    const t: Thread = { id: String(r.id), title: this.decT(`threads:${r.id}`, r.title), harness: r.harness as HarnessKind, machineId: String(r.machine_id),
      state: r.state as ThreadState, origin: r.origin as Thread['origin'], lastSeq: Number(r.last_seq),
      createdAt: String(r.created_at), updatedAt: String(r.updated_at) }
    const native = parse<Thread['native']>(r.native_json); if (native) t.native = native
    const model = parse<ModelSelection>(r.model_json); if (model) t.model = model
    if (r.parent_id != null) t.parentId = String(r.parent_id)
    if (r.reports_to != null) t.reportsTo = String(r.reports_to)
    const mf = parse<Thread['migratedFrom']>(r.migrated_from_json); if (mf) t.migratedFrom = mf
    if (Number(r.archived ?? 0) === 1) t.archived = true
    if (r.activity_at != null) t.activityAt = String(r.activity_at)
    return t
  }
  createThread(input: NewThread): Thread {
    const at = this.iso()
    const t: Thread = { title: 'Untitled', state: 'idle', origin: 'hub', createdAt: at, updatedAt: at, ...defined(input), id: input.id ?? `t_${ulidish()}`, lastSeq: 0 }
    if (!t.archived) delete t.archived
    try {
    this.db.prepare(`INSERT INTO threads (id,title,harness,machine_id,native_json,native_harness,native_id,model_json,parent_id,reports_to,state,origin,last_seq,created_at,updated_at,migrated_from_json,archived,activity_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)`).run(t.id, this.encT(`threads:${t.id}`, t.title), t.harness, t.machineId, t.native ? JSON.stringify(t.native) : null,
      t.native?.harness ?? null, t.native?.nativeId ?? null, t.model ? JSON.stringify(t.model) : null, t.parentId ?? null, t.reportsTo ?? null,
      t.state, t.origin, t.createdAt, t.updatedAt, t.migratedFrom ? JSON.stringify(t.migratedFrom) : null, t.archived ? 1 : 0, t.activityAt ?? null)
    } catch (e) { if (isUniqueErr(e)) throw new StoreError('conflict', `thread ${t.id} or native ${t.native?.nativeId} already exists`); throw e }
    return t
  }
  getThread(id: ThreadId): Thread | undefined {
    const r = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as Row | undefined
    return r ? this.rowToThread(r) : undefined
  }
  findByNative(harness: string, nativeId: string, machineId?: MachineId): Thread | undefined {
    const r = (machineId
      ? this.db.prepare('SELECT * FROM threads WHERE native_harness=? AND native_id=? AND machine_id=?').get(harness, nativeId, machineId)
      : this.db.prepare('SELECT * FROM threads WHERE native_harness=? AND native_id=? ORDER BY updated_at DESC').get(harness, nativeId)) as Row | undefined
    return r ? this.rowToThread(r) : undefined
  }
  updateThread(id: ThreadId, patch: Partial<Omit<Thread, 'id' | 'lastSeq' | 'createdAt'>>): Thread {
    return this.tx(() => {
      const cur = this.getThread(id); if (!cur) throw new StoreError('not_found', `thread ${id}`)
      const t: Thread = { ...cur, ...patch, id, lastSeq: cur.lastSeq, createdAt: cur.createdAt, updatedAt: patch.updatedAt ?? this.iso() }
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete (t as unknown as Row)[k]
      if (!t.archived) delete t.archived
      try {
      this.db.prepare(`UPDATE threads SET title=?,harness=?,machine_id=?,native_json=?,native_harness=?,native_id=?,model_json=?,parent_id=?,reports_to=?,state=?,origin=?,updated_at=?,migrated_from_json=?,archived=?,activity_at=? WHERE id=?`)
        .run(this.encT(`threads:${id}`, t.title), t.harness, t.machineId, t.native ? JSON.stringify(t.native) : null, t.native?.harness ?? null, t.native?.nativeId ?? null,
          t.model ? JSON.stringify(t.model) : null, t.parentId ?? null, t.reportsTo ?? null, t.state, t.origin, t.updatedAt,
          t.migratedFrom ? JSON.stringify(t.migratedFrom) : null, t.archived ? 1 : 0, t.activityAt ?? null, id)
      } catch (e) { if (isUniqueErr(e)) throw new StoreError('conflict', `native ${t.native?.nativeId} already bound on ${t.machineId}`); throw e }
      return t
    })
  }
  deleteThread(id: ThreadId): boolean {
    return this.tx(() => {
      for (const tbl of ['events', 'raw_chunks', 'queue', 'decisions', 'decision_counters', 'qa', 'writer_locks'])
        this.db.prepare(`DELETE FROM ${tbl} WHERE thread_id = ?`).run(id)
      return Number(this.db.prepare('DELETE FROM threads WHERE id = ?').run(id).changes) > 0
    })
  }
  listThreads(f: ThreadFilter = {}): Thread[] {
    const where: string[] = []; const args: (string | number | null)[] = []
    if (f.state) { where.push('state = ?'); args.push(f.state) } else if (!f.includeArchived) where.push("state != 'archived'")
    if (f.archived !== undefined) where.push(f.archived ? 'archived = 1' : 'archived = 0')
    if (f.machineId) { where.push('machine_id = ?'); args.push(f.machineId) }
    if (f.harness) { where.push('harness = ?'); args.push(f.harness) }
    if (f.origin) { where.push('origin = ?'); args.push(f.origin) }
    if (f.parentId === null) where.push('parent_id IS NULL')
    else if (f.parentId) { where.push('parent_id = ?'); args.push(f.parentId) }
    if (f.q && !this.cipher) { where.push("title LIKE ? ESCAPE '\\'"); args.push(`%${f.q.replace(/[\\%_]/g, (c) => '\\' + c)}%`) }
    const sql = `SELECT * FROM threads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY COALESCE(activity_at, updated_at) DESC, id DESC LIMIT ?`
    if (f.q && this.cipher) {
      // titles are encrypted: filter after decryption
      const q = f.q.toLowerCase()
      args.push(-1)
      return (this.db.prepare(sql).all(...args) as Row[]).map((r) => this.rowToThread(r))
        .filter((t) => t.title.toLowerCase().includes(q)).slice(0, f.limit ?? 1000)
    }
    args.push(f.limit ?? 1000)
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => this.rowToThread(r))
  }

  // ---------- events ----------
  /**
   * Appends events with gapless seq in one transaction. An input whose `key` is already stored for this thread
   * (or repeats an earlier key of the same batch) is skipped silently. Returns only the newly appended events.
   * Keys are stored as sha256 digests; `null`/`undefined`/'' mean "no key" (never deduplicated).
   */
  appendEvents(threadId: ThreadId, inputs: (EventBody | NewEventInput)[]): ThreadEvent[] {
    return this.tx(() => {
      const r = this.db.prepare('SELECT last_seq FROM threads WHERE id = ?').get(threadId) as Row | undefined
      if (!r) throw new StoreError('not_found', `thread ${threadId}`)
      let seq = Number(r.last_seq)
      const ins = this.db.prepare('INSERT INTO events (thread_id,seq,at,body_json,native_offset,key) VALUES (?,?,?,?,?,?)')
      const seen = this.db.prepare('SELECT 1 FROM events WHERE thread_id = ? AND key = ?')
      const batch = new Set<string>()
      const out: ThreadEvent[] = []
      for (const b of inputs) {
        const item: NewEventInput = 'kind' in b ? { body: b as EventBody } : b
        let digest: Buffer | null = null
        if (item.key != null && item.key !== '') {
          digest = createHash('sha256').update(String(item.key), 'utf8').digest()
          const hex = digest.toString('hex')
          if (batch.has(hex) || seen.get(threadId, digest)) continue
          batch.add(hex)
        }
        const ev: ThreadEvent = { threadId, seq: ++seq, at: item.at ?? this.iso(), body: item.body }
        if (item.nativeOffset != null) ev.nativeOffset = item.nativeOffset
        ins.run(threadId, ev.seq, ev.at, this.encT(`events:${threadId}:${ev.seq}`, JSON.stringify(ev.body)), ev.nativeOffset ?? null, digest)
        out.push(ev)
      }
      if (out.length) this.db.prepare('UPDATE threads SET last_seq = ?, updated_at = ? WHERE id = ?').run(seq, this.iso(), threadId)
      return out
    })
  }
  listEvents(threadId: ThreadId, after: EventSeq = 0, limit = 500): ThreadEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(threadId, after, limit) as Row[]).map((r) => {
      const ev: ThreadEvent = { threadId, seq: Number(r.seq), at: String(r.at), body: JSON.parse(this.decT(`events:${threadId}:${r.seq}`, r.body_json)) }
      if (r.native_offset != null) ev.nativeOffset = Number(r.native_offset)
      return ev
    })
  }

  // ---------- raw chunks ----------
  /** Returns 'appended' | 'duplicate'. Throws StoreError raw_gap / raw_overlap. */
  appendRaw(chunk: RawChunk): 'appended' | 'duplicate' {
    const data = Buffer.from(chunk.data, 'utf8')
    const start = chunk.startOffset; const end = start + data.length
    if (!Number.isSafeInteger(start) || start < 0) throw new StoreError('invalid', `bad startOffset ${start}`)
    if (!chunk.file) throw new StoreError('invalid', 'raw chunk needs a file name')
    return this.tx(() => {
      const fileEnd = this.rawEnd(chunk.threadId, chunk.file)
      if (start > fileEnd) throw new StoreError('raw_gap', `chunk ${start} > stored end ${fileEnd}`)
      let tail = data
      if (start < fileEnd) {
        // replay of an already-stored range (possibly spanning several chunks), optionally extended past the end
        const storedLen = Math.min(end, fileEnd) - start
        if (!this.readRawBytes(chunk.threadId, chunk.file, start, start + storedLen).equals(data.subarray(0, storedLen)))
          throw new StoreError('raw_overlap', `chunk at ${start} overlaps stored data (end ${fileEnd}) and differs`)
        tail = data.subarray(storedLen)
      }
      if (tail.length === 0) return 'duplicate'
      this.db.prepare('INSERT INTO raw_chunks (thread_id,file,start_offset,end_offset,data) VALUES (?,?,?,?,?)').run(chunk.threadId, chunk.file, fileEnd, fileEnd + tail.length, this.encB(`raw_chunks:${chunk.threadId}:${chunk.file}:${fileEnd}`, Buffer.from(tail)))
      return 'appended'
    })
  }
  rawEnd(threadId: ThreadId, file: string): number {
    const r = this.db.prepare('SELECT MAX(end_offset) AS e FROM raw_chunks WHERE thread_id=? AND file=?').get(threadId, file) as Row
    return r.e == null ? 0 : Number(r.e)
  }
  rawFiles(threadId: ThreadId): { file: string; size: number }[] {
    return (this.db.prepare('SELECT file, MAX(end_offset) AS e FROM raw_chunks WHERE thread_id=? GROUP BY file ORDER BY file').all(threadId) as Row[])
      .map((r) => ({ file: String(r.file), size: Number(r.e) }))
  }
  private readRawBytes(threadId: ThreadId, file: string, from: number, to = Number.MAX_SAFE_INTEGER): Buffer {
    const rows = this.db.prepare('SELECT start_offset, end_offset, data FROM raw_chunks WHERE thread_id=? AND file=? AND end_offset > ? AND start_offset < ? ORDER BY start_offset')
      .all(threadId, file, from, to) as Row[]
    const parts = rows.map((r) => {
      const s = Number(r.start_offset); const buf = this.decB(`raw_chunks:${threadId}:${file}:${s}`, Buffer.from(r.data as Uint8Array))
      return buf.subarray(Math.max(0, from - s), Math.min(buf.length, to - s))
    })
    return Buffer.concat(parts)
  }
  /** Drop stored raw bytes for one file (e.g. native file truncated/rewritten) or all files of a thread. */
  deleteRaw(threadId: ThreadId, file?: string): number {
    const r = file != null
      ? this.db.prepare('DELETE FROM raw_chunks WHERE thread_id=? AND file=?').run(threadId, file)
      : this.db.prepare('DELETE FROM raw_chunks WHERE thread_id=?').run(threadId)
    return Number(r.changes)
  }
  /** Bytes of `file` from byte offset `from` to the stored end, as Buffer. */
  readRaw(threadId: ThreadId, file: string, from = 0): Buffer { return this.readRawBytes(threadId, file, from) }
  /**
   * Streams the bytes of `file` from byte offset `from` to the stored end without building one big Buffer.
   * Every yielded Buffer is `chunkBytes` long except the last. Each step is its own indexed point query
   * (no statement stays open across yields), so the caller may pause or write to the store between steps;
   * rows appended meanwhile are included, and a `deleteRaw` meanwhile ends the stream.
   */
  *readRawIter(threadId: ThreadId, file: string, from = 0, chunkBytes = 1 << 20): Generator<Buffer> {
    if (!Number.isSafeInteger(from) || from < 0) throw new StoreError('invalid', `bad from ${from}`)
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) throw new StoreError('invalid', `bad chunkBytes ${chunkBytes}`)
    const first = this.db.prepare('SELECT start_offset, end_offset, data FROM raw_chunks WHERE thread_id=? AND file=? AND start_offset <= ? ORDER BY start_offset DESC LIMIT 1')
    const next = this.db.prepare('SELECT start_offset, end_offset, data FROM raw_chunks WHERE thread_id=? AND file=? AND start_offset >= ? ORDER BY start_offset LIMIT 1')
    let pending: Buffer[] = []
    let pendingLen = 0
    let pos = from
    let row = first.get(threadId, file, from) as Row | undefined
    if (row && Number(row.end_offset) <= from) row = undefined // `from` is at or past that row's end: continue at the next row
    if (!row) row = next.get(threadId, file, from) as Row | undefined
    while (row) {
      const s = Number(row.start_offset), e = Number(row.end_offset)
      let piece = this.decB(`raw_chunks:${threadId}:${file}:${s}`, Buffer.from(row.data as Uint8Array)).subarray(Math.max(0, pos - s))
      pos = e
      while (piece.length) {
        if (!pendingLen && piece.length >= chunkBytes) { yield piece.subarray(0, chunkBytes); piece = piece.subarray(chunkBytes); continue }
        const take = Math.min(piece.length, chunkBytes - pendingLen)
        pending.push(piece.subarray(0, take)); pendingLen += take; piece = piece.subarray(take)
        if (pendingLen === chunkBytes) { const out = Buffer.concat(pending, pendingLen); pending = []; pendingLen = 0; yield out }
      }
      row = next.get(threadId, file, pos) as Row | undefined
    }
    if (pendingLen) yield Buffer.concat(pending, pendingLen)
  }

  // ---------- key/value (auth state, sessions, settings) ----------
  // Values are JSON, encrypted with aad "kv:<ns>:<key>" when a cipher is set. ns and key are stored in plaintext:
  // never use a secret (session id, token, code) as a key; hash it first.
  private static kvArgs(ns: unknown, key: unknown) {
    if (typeof ns !== 'string' || typeof key !== 'string') throw new StoreError('invalid', 'kv ns and key must be strings')
  }
  kvGet(ns: string, key: string): unknown | undefined {
    HubStore.kvArgs(ns, key)
    const r = this.db.prepare('SELECT value FROM kv WHERE ns=? AND key=?').get(ns, key) as Row | undefined
    return r ? JSON.parse(this.decT(`kv:${ns}:${key}`, r.value)) : undefined
  }
  kvSet(ns: string, key: string, value: unknown): void {
    HubStore.kvArgs(ns, key)
    let json: string | undefined
    try { json = JSON.stringify(value) } catch (e) { throw new StoreError('invalid', `kv value for ${ns}/${key}: ${(e as Error).message}`) }
    if (json === undefined) throw new StoreError('invalid', `kv value for ${ns}/${key} is not JSON-serializable`)
    this.db.prepare('INSERT INTO kv (ns,key,value) VALUES (?,?,?) ON CONFLICT(ns,key) DO UPDATE SET value=excluded.value')
      .run(ns, key, this.encT(`kv:${ns}:${key}`, json))
  }
  kvDelete(ns: string, key: string): boolean {
    HubStore.kvArgs(ns, key)
    return Number(this.db.prepare('DELETE FROM kv WHERE ns=? AND key=?').run(ns, key).changes) > 0
  }
  /** All entries of a namespace, ordered by key. */
  kvList(ns: string): { key: string; value: unknown }[] {
    HubStore.kvArgs(ns, '')
    return (this.db.prepare('SELECT key, value FROM kv WHERE ns=? ORDER BY key').all(ns) as Row[])
      .map((r) => ({ key: String(r.key), value: JSON.parse(this.decT(`kv:${ns}:${r.key}`, r.value)) }))
  }

  // ---------- machines ----------
  upsertMachine(m: Omit<MachineInfo, 'online' | 'lastSeen'> & Partial<Pick<MachineInfo, 'online' | 'lastSeen'>>): MachineInfo {
    const full: MachineInfo = { online: true, lastSeen: this.iso(), ...m }
    this.db.prepare(`INSERT INTO machines (id,name,os,online,last_seen,harnesses_json,tools_json,daemon_version) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, os=excluded.os, online=excluded.online, last_seen=excluded.last_seen,
      harnesses_json=excluded.harnesses_json, tools_json=excluded.tools_json, daemon_version=excluded.daemon_version`)
      .run(full.id, full.name, full.os, full.online ? 1 : 0, full.lastSeen, JSON.stringify(full.harnesses), JSON.stringify(full.tools), full.daemonVersion)
    return full
  }
  setPresence(id: MachineId, online: boolean): MachineInfo | undefined {
    this.db.prepare('UPDATE machines SET online=?, last_seen=? WHERE id=?').run(online ? 1 : 0, this.iso(), id)
    return this.getMachine(id)
  }
  private rowToMachine(r: Row): MachineInfo {
    return { id: String(r.id), name: String(r.name), os: r.os as MachineInfo['os'], online: Number(r.online) === 1, lastSeen: String(r.last_seen),
      harnesses: JSON.parse(String(r.harnesses_json)), tools: JSON.parse(String(r.tools_json)), daemonVersion: String(r.daemon_version) }
  }
  getMachine(id: MachineId): MachineInfo | undefined {
    const r = this.db.prepare('SELECT * FROM machines WHERE id=?').get(id) as Row | undefined
    return r ? this.rowToMachine(r) : undefined
  }
  listMachines(): MachineInfo[] { return (this.db.prepare('SELECT * FROM machines ORDER BY id').all() as Row[]).map((r) => this.rowToMachine(r)) }
  /** Mark every machine offline (hub restart). */
  markAllOffline() { this.db.prepare('UPDATE machines SET online=0').run() }

  // ---------- message queue ----------
  enqueue(threadId: ThreadId, machineId: MachineId, content: ContentBlock[], model?: ModelSelection): QueuedMessage {
    return this.tx(() => {
      const r = this.db.prepare('SELECT COALESCE(MAX(pos),0) AS p FROM queue WHERE thread_id=?').get(threadId) as Row
      const q: QueuedMessage = { id: `q_${ulidish()}`, threadId, machineId, content, createdAt: this.iso() }
      if (model) q.model = model
      this.db.prepare('INSERT INTO queue (id,thread_id,machine_id,pos,content_json,model_json,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(q.id, threadId, machineId, Number(r.p) + 1, JSON.stringify(content), model ? JSON.stringify(model) : null, q.createdAt)
      return q
    })
  }
  private rowToQueued(r: Row): QueuedMessage {
    const q: QueuedMessage = { id: String(r.id), threadId: String(r.thread_id), machineId: String(r.machine_id), content: JSON.parse(String(r.content_json)), createdAt: String(r.created_at) }
    const m = parse<ModelSelection>(r.model_json); if (m) q.model = m
    if (r.acked_at != null) q.ackedAt = String(r.acked_at)
    return q
  }
  peek(threadId: ThreadId): QueuedMessage | undefined {
    const r = this.db.prepare('SELECT * FROM queue WHERE thread_id=? AND acked_at IS NULL ORDER BY pos LIMIT 1').get(threadId) as Row | undefined
    return r ? this.rowToQueued(r) : undefined
  }
  ack(id: string): boolean { return Number(this.db.prepare('UPDATE queue SET acked_at=? WHERE id=? AND acked_at IS NULL').run(this.iso(), id).changes) > 0 }
  pendingForThread(threadId: ThreadId): QueuedMessage[] {
    return (this.db.prepare('SELECT * FROM queue WHERE thread_id=? AND acked_at IS NULL ORDER BY pos').all(threadId) as Row[]).map((r) => this.rowToQueued(r))
  }
  pendingForMachine(machineId: MachineId): QueuedMessage[] {
    return (this.db.prepare('SELECT * FROM queue WHERE machine_id=? AND acked_at IS NULL ORDER BY created_at, thread_id, pos').all(machineId) as Row[]).map((r) => this.rowToQueued(r))
  }
  /** Re-target pending messages of a thread (migration). */
  retargetQueue(threadId: ThreadId, machineId: MachineId): number {
    return Number(this.db.prepare('UPDATE queue SET machine_id=? WHERE thread_id=? AND acked_at IS NULL').run(machineId, threadId).changes)
  }

  // ---------- decisions ----------
  nextDecisionNumber(threadId: ThreadId): number {
    const c = this.db.prepare('SELECT last FROM decision_counters WHERE thread_id=?').get(threadId) as Row | undefined
    const m = this.db.prepare('SELECT COALESCE(MAX(number),0) AS n FROM decisions WHERE thread_id=?').get(threadId) as Row
    return Math.max(c ? Number(c.last) : 0, Number(m.n)) + 1
  }
  /** Upsert. If number is omitted (or 0), assigns next number. Numbers are never reused, even after delete. */
  upsertDecision(d: Omit<Decision, 'number' | 'createdAt' | 'status'> & Partial<Pick<Decision, 'number' | 'createdAt' | 'status'>>): Decision {
    return this.tx(() => {
      const number = d.number && d.number > 0 ? d.number : this.nextDecisionNumber(d.threadId)
      const prev = this.getDecision(d.threadId, number)
      const full: Decision = { status: 'open', ...prev, ...d, number, createdAt: d.createdAt ?? prev?.createdAt ?? this.iso() } as Decision
      if (full.options.length < 2) throw new StoreError('invalid', 'decision needs at least two options')
      this.db.prepare('INSERT INTO decisions (thread_id,number,json,status) VALUES (?,?,?,?) ON CONFLICT(thread_id,number) DO UPDATE SET json=excluded.json, status=excluded.status')
        .run(d.threadId, number, this.encT(`decisions:${d.threadId}:${number}`, JSON.stringify(full)), full.status)
      this.db.prepare('INSERT INTO decision_counters (thread_id,last) VALUES (?,?) ON CONFLICT(thread_id) DO UPDATE SET last=MAX(last, excluded.last)').run(d.threadId, number)
      return full
    })
  }
  getDecision(threadId: ThreadId, number: number): Decision | undefined {
    const r = this.db.prepare('SELECT json FROM decisions WHERE thread_id=? AND number=?').get(threadId, number) as Row | undefined
    return r ? JSON.parse(this.decT(`decisions:${threadId}:${number}`, r.json)) : undefined
  }
  listDecisions(threadId: ThreadId, status?: Decision['status']): Decision[] {
    const rows = (status
      ? this.db.prepare('SELECT number, json FROM decisions WHERE thread_id=? AND status=? ORDER BY number').all(threadId, status)
      : this.db.prepare('SELECT number, json FROM decisions WHERE thread_id=? ORDER BY number').all(threadId)) as Row[]
    return rows.map((r) => JSON.parse(this.decT(`decisions:${threadId}:${r.number}`, r.json)))
  }
  answerDecision(threadId: ThreadId, number: number, answer: string): Decision {
    const d = this.getDecision(threadId, number); if (!d) throw new StoreError('not_found', `D${number}`)
    return this.upsertDecision({ ...d, answer, status: 'decided', decidedAt: this.iso() })
  }
  deleteDecision(threadId: ThreadId, number: number): boolean {
    return Number(this.db.prepare('DELETE FROM decisions WHERE thread_id=? AND number=?').run(threadId, number).changes) > 0
  }

  // ---------- Q&A ----------
  private static parseQ(n: string): [number, number] {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(n); if (!m) throw new StoreError('invalid', `bad Q number ${n}`)
    return [Number(m[1]), m[2] ? Number(m[2]) : 0]
  }
  /** Next top-level number ("4"), or next follow-up of `parent` ("3.2"). */
  nextQANumber(threadId: ThreadId, parent?: string): string {
    if (parent) {
      const [maj] = HubStore.parseQ(parent)
      if (!this.db.prepare('SELECT 1 FROM qa WHERE thread_id=? AND major=? AND minor=0').get(threadId, maj)) throw new StoreError('not_found', `Q${maj}`)
      const r = this.db.prepare('SELECT COALESCE(MAX(minor),0) AS m FROM qa WHERE thread_id=? AND major=?').get(threadId, maj) as Row
      return `${maj}.${Number(r.m) + 1}`
    }
    const r = this.db.prepare('SELECT COALESCE(MAX(major),0) AS m FROM qa WHERE thread_id=?').get(threadId) as Row
    return String(Number(r.m) + 1)
  }
  addQuestion(threadId: ThreadId, question: string, opts: { followUpOf?: string; dispatchedTo?: ThreadId } = {}): QAItem {
    return this.tx(() => this.upsertQA({ threadId, number: this.nextQANumber(threadId, opts.followUpOf), question, at: this.iso(), ...(opts.dispatchedTo ? { dispatchedTo: opts.dispatchedTo } : {}) }))
  }
  upsertQA(q: QAItem): QAItem {
    const [maj, min] = HubStore.parseQ(q.number)
    const prev = this.getQA(q.threadId, q.number)
    const full: QAItem = { ...prev, ...q }
    this.db.prepare('INSERT INTO qa (thread_id,number,major,minor,json) VALUES (?,?,?,?,?) ON CONFLICT(thread_id,number) DO UPDATE SET json=excluded.json')
      .run(q.threadId, q.number, maj, min, this.encT(`qa:${q.threadId}:${q.number}`, JSON.stringify(full)))
    return full
  }
  getQA(threadId: ThreadId, number: string): QAItem | undefined {
    const r = this.db.prepare('SELECT json FROM qa WHERE thread_id=? AND number=?').get(threadId, number) as Row | undefined
    return r ? JSON.parse(this.decT(`qa:${threadId}:${number}`, r.json)) : undefined
  }
  answerQA(threadId: ThreadId, number: string, answer: string): QAItem {
    const q = this.getQA(threadId, number); if (!q) throw new StoreError('not_found', `Q${number}`)
    return this.upsertQA({ ...q, answer })
  }
  listQA(threadId: ThreadId): QAItem[] {
    return (this.db.prepare('SELECT number, json FROM qa WHERE thread_id=? ORDER BY major, minor').all(threadId) as Row[]).map((r) => JSON.parse(this.decT(`qa:${threadId}:${r.number}`, r.json)))
  }

  // ---------- providers ----------
  upsertProvider(p: ProviderProfile): ProviderProfile {
    this.db.prepare('INSERT INTO providers (id,json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(p.id, JSON.stringify(p)); return p
  }
  getProvider(id: string): ProviderProfile | undefined {
    const r = this.db.prepare('SELECT json FROM providers WHERE id=?').get(id) as Row | undefined
    return r ? JSON.parse(String(r.json)) : undefined
  }
  listProviders(): ProviderProfile[] { return (this.db.prepare('SELECT json FROM providers ORDER BY id').all() as Row[]).map((r) => JSON.parse(String(r.json))) }
  deleteProvider(id: string): boolean { return Number(this.db.prepare('DELETE FROM providers WHERE id=?').run(id).changes) > 0 }
  /** Seed defaults without overwriting user edits. */
  seedProviders(ps: ProviderProfile[]) { for (const p of ps) if (!this.getProvider(p.id)) this.upsertProvider(p) }

  // ---------- blobs (content-addressed) ----------
  private blobPath(id: string) {
    if (!this.blobDir) throw new StoreError('invalid', 'no blobDir configured')
    if (!/^[0-9a-f]{64}$/.test(id)) throw new StoreError('invalid', `bad blob id ${id}`)
    return join(this.blobDir, id.slice(0, 2), id)
  }
  putBlob(data: Buffer | string, mediaType?: string): BlobInfo {
    const buf = typeof data === 'string' ? Buffer.from(data) : data
    const id = sha256(buf); const p = this.blobPath(id)
    if (!existsSync(p)) {
      mkdirSync(join(this.blobDir!, id.slice(0, 2)), { recursive: true })
      const tmp = `${p}.${randomUUID()}.tmp`; writeFileSync(tmp, this.encB(`blobs:${id}`, buf)); renameSync(tmp, p)
    }
    this.db.prepare('INSERT INTO blobs (id,size,media_type,created_at) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING').run(id, buf.length, mediaType ?? null, this.iso())
    return { id, size: buf.length, ...(mediaType ? { mediaType } : {}) }
  }
  getBlob(id: string): Buffer | undefined { const p = this.blobPath(id); return existsSync(p) ? this.decB(`blobs:${id}`, readFileSync(p)) : undefined }
  blobInfo(id: string): BlobInfo | undefined {
    const r = this.db.prepare('SELECT * FROM blobs WHERE id=?').get(id) as Row | undefined
    return r ? { id, size: Number(r.size), ...(r.media_type != null ? { mediaType: String(r.media_type) } : {}) } : undefined
  }

  // ---------- auth tokens ----------
  /** Creates a token and returns the plaintext once; only its sha256 is stored. */
  createToken(kind: TokenInfo['kind'], subject: string, label?: string): string {
    const token = `${kind === 'user' ? 'hu' : 'hm'}_${randomBytes(24).toString('base64url')}`
    this.db.prepare('INSERT INTO tokens (hash,kind,subject,label,created_at) VALUES (?,?,?,?,?)').run(sha256(token), kind, subject, label ?? null, this.iso())
    return token
  }
  verifyToken(token: string, kind?: TokenInfo['kind']): TokenInfo | undefined {
    const r = this.db.prepare('SELECT * FROM tokens WHERE hash=? AND revoked_at IS NULL').get(sha256(token)) as Row | undefined
    if (!r || (kind && r.kind !== kind)) return undefined
    return { kind: r.kind as TokenInfo['kind'], subject: String(r.subject), createdAt: String(r.created_at), ...(r.label != null ? { label: String(r.label) } : {}) }
  }
  revokeToken(token: string): boolean { return Number(this.db.prepare('UPDATE tokens SET revoked_at=? WHERE hash=? AND revoked_at IS NULL').run(this.iso(), sha256(token)).changes) > 0 }
  revokeTokensFor(subject: string): number { return Number(this.db.prepare('UPDATE tokens SET revoked_at=? WHERE subject=? AND revoked_at IS NULL').run(this.iso(), subject).changes) }
  listTokens(): (TokenInfo & { hash: string; revoked: boolean })[] {
    return (this.db.prepare('SELECT * FROM tokens ORDER BY created_at').all() as Row[]).map((r) => ({ hash: String(r.hash), kind: r.kind as TokenInfo['kind'], subject: String(r.subject),
      createdAt: String(r.created_at), revoked: r.revoked_at != null, ...(r.label != null ? { label: String(r.label) } : {}) }))
  }

  // ---------- writer lock ----------
  /** Acquire or renew. Returns true if machineId now holds the lock. */
  acquireLock(threadId: ThreadId, machineId: MachineId, ttlMs: number): boolean {
    return this.tx(() => {
      const now = this.now(); const h = this.lockHolder(threadId)
      if (h && h.machineId !== machineId) return false
      this.db.prepare('INSERT INTO writer_locks (thread_id,machine_id,expires_at) VALUES (?,?,?) ON CONFLICT(thread_id) DO UPDATE SET machine_id=excluded.machine_id, expires_at=excluded.expires_at')
        .run(threadId, machineId, now + ttlMs)
      return true
    })
  }
  releaseLock(threadId: ThreadId, machineId?: MachineId): boolean {
    const r = machineId
      ? this.db.prepare('DELETE FROM writer_locks WHERE thread_id=? AND machine_id=?').run(threadId, machineId)
      : this.db.prepare('DELETE FROM writer_locks WHERE thread_id=?').run(threadId)
    return Number(r.changes) > 0
  }
  lockHolder(threadId: ThreadId): LockHolder | undefined {
    const r = this.db.prepare('SELECT machine_id, expires_at FROM writer_locks WHERE thread_id=?').get(threadId) as Row | undefined
    if (!r || Number(r.expires_at) <= this.now()) return undefined
    return { machineId: String(r.machine_id), expiresAt: Number(r.expires_at) }
  }
}
