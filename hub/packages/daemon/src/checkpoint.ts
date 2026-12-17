// Mirror checkpoints: {[absolute path]: FileCheckpoint} in one JSON file, written atomically
// (temp file in the same directory, fsync, rename). The format is a superset of @hub/tail's OffsetStore
// ({path: {offset, inode, updatedAt}}) and still reads the round-1 format ({path: offset}).
import { promises as fsp, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export interface FileCheckpoint {
  /** Local byte offset the hub has confirmed (raw_ack / welcome rawEnds): every byte before it is stored at the hub. */
  offset: number
  /** Inode the offset belongs to; a different inode means the file was replaced and is mirrored again from 0. */
  inode?: number
  /** Thread the offset belongs to; binding the path to another thread starts that thread from 0. */
  threadId?: string
  /** Offset mapping after a materialize that changed the file's length: local `local` is hub offset `hub`. */
  base?: { local: number; hub: number }
  /** Lines starting before this local offset are shipped raw only (a driver already emitted their events). */
  floor?: number
  /** Set after the file was truncated/replaced: resend from `offset` and let the hub compare, never jump ahead. */
  verify?: boolean
  /** The path exists only compressed (`<path>.zst`, Codex's idle rollouts) and this `.zst` (size, mtime) was mirrored
   *  completely: its decompressed size is `plain`. Unchanged, it is not decompressed again after a restart. */
  zst?: { size: number; mtimeMs: number; plain: number }
  updatedAt?: string
}

const isOffset = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function sanitize(raw: unknown): Map<string, FileCheckpoint> {
  const out = new Map<string, FileCheckpoint>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isOffset(v)) { out.set(k, { offset: v }); continue } // round 1
    if (!v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    if (!isOffset(o.offset)) continue
    const e: FileCheckpoint = { offset: o.offset }
    if (typeof o.inode === 'number') e.inode = o.inode
    if (typeof o.threadId === 'string') e.threadId = o.threadId
    const b = o.base as Record<string, unknown> | undefined
    if (b && isOffset(b.local) && isOffset(b.hub)) e.base = { local: b.local, hub: b.hub }
    if (isOffset(o.floor)) e.floor = o.floor
    if (o.verify === true) e.verify = true
    const z = o.zst as Record<string, unknown> | undefined
    if (z && isOffset(z.size) && typeof z.mtimeMs === 'number' && Number.isFinite(z.mtimeMs) && isOffset(z.plain)) e.zst = { size: z.size, mtimeMs: z.mtimeMs, plain: z.plain }
    if (typeof o.updatedAt === 'string') e.updatedAt = o.updatedAt
    out.set(k, e)
  }
  return out
}

export class CheckpointStore {
  private data = new Map<string, FileCheckpoint>()
  private dirty = false
  private timer?: NodeJS.Timeout
  private writing?: Promise<void>
  private seq = 0

  /** `file` undefined keeps checkpoints in memory only. */
  constructor(readonly file?: string, private flushDelayMs = 200) {
    if (!file) return
    try { this.data = sanitize(JSON.parse(readFileSync(file, 'utf8'))) } catch { /* missing or corrupt: start empty */ }
  }

  get(path: string): FileCheckpoint | undefined {
    const e = this.data.get(path)
    return e ? structuredClone(e) : undefined
  }
  entries(): Record<string, FileCheckpoint> { return Object.fromEntries([...this.data].map(([k, v]) => [k, structuredClone(v)])) }
  /** First checkpoint matching `pred` (a copy), without copying the others. */
  find(pred: (path: string, e: Readonly<FileCheckpoint>) => boolean): [string, FileCheckpoint] | undefined {
    for (const [k, v] of this.data) if (pred(k, v)) return [k, structuredClone(v)]
    return undefined
  }

  set(path: string, e: FileCheckpoint): void {
    const clean: FileCheckpoint = { offset: e.offset }
    if (e.inode !== undefined) clean.inode = e.inode
    if (e.threadId !== undefined) clean.threadId = e.threadId
    if (e.base) clean.base = { local: e.base.local, hub: e.base.hub }
    if (e.floor !== undefined) clean.floor = e.floor
    if (e.verify) clean.verify = true
    if (e.zst) clean.zst = { size: e.zst.size, mtimeMs: e.zst.mtimeMs, plain: e.zst.plain }
    const prev = this.data.get(path)
    if (prev && JSON.stringify({ ...prev, updatedAt: undefined }) === JSON.stringify({ ...clean, updatedAt: undefined })) return
    clean.updatedAt = new Date().toISOString()
    this.data.set(path, clean)
    this.markDirty()
  }
  delete(path: string): void { if (this.data.delete(path)) this.markDirty() }

  private markDirty() {
    this.dirty = true
    if (!this.file || this.flushDelayMs <= 0 || this.timer) return
    this.timer = setTimeout(() => { this.timer = undefined; this.flush().catch(() => this.markDirty()) }, this.flushDelayMs)
    this.timer.unref?.()
  }

  /** Writes pending changes atomically; concurrent calls are serialized. No-op without a file. */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    while (this.writing) await this.writing
    if (!this.file || !this.dirty) return
    this.dirty = false
    const body = JSON.stringify(Object.fromEntries(this.data), null, 2) + '\n'
    this.writing = this.writeAtomic(this.file, body)
      .catch((e) => { this.dirty = true; throw e })
      .finally(() => { this.writing = undefined })
    await this.writing
  }

  private async writeAtomic(file: string, body: string) {
    const dir = dirname(file)
    await fsp.mkdir(dir, { recursive: true })
    const tmp = join(dir, `.${basename(file)}.${process.pid}.${++this.seq}.tmp`)
    const fh = await fsp.open(tmp, 'w', 0o600)
    try { await fh.writeFile(body, 'utf8'); await fh.sync() } finally { await fh.close() }
    try { await fsp.rename(tmp, file) } catch (e) { await fsp.rm(tmp, { force: true }); throw e }
  }
}
