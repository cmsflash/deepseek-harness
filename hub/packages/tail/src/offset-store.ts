import { promises as fsp, readFileSync } from 'node:fs'
import { dirname, basename, join } from 'node:path'

export interface OffsetEntry {
  offset: number
  inode?: number
  updatedAt?: string
}

export interface OffsetStoreOptions {
  /** Debounce for automatic flush after set(); 0 disables auto-flush. Default 500 ms. */
  flushDelayMs?: number
}

/**
 * Persists {path: {offset, inode}} checkpoints to a JSON file. Writes are atomic
 * (write temp file in the same directory, fsync, rename). A corrupt or missing
 * file loads as empty.
 */
export class OffsetStore {
  readonly file: string
  private data: Record<string, OffsetEntry> = Object.create(null)
  private readonly flushDelayMs: number
  private timer: NodeJS.Timeout | undefined
  private dirty = false
  private writing: Promise<void> | undefined
  private seq = 0

  constructor(file: string, opts: OffsetStoreOptions = {}) {
    this.file = file
    this.flushDelayMs = opts.flushDelayMs ?? 500
  }

  static loadSync(file: string, opts?: OffsetStoreOptions): OffsetStore {
    const s = new OffsetStore(file, opts)
    try {
      s.data = sanitize(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      s.data = Object.create(null)
    }
    return s
  }

  async load(): Promise<this> {
    try {
      this.data = sanitize(JSON.parse(await fsp.readFile(this.file, 'utf8')))
    } catch {
      this.data = Object.create(null)
    }
    return this
  }

  get(path: string): OffsetEntry | undefined {
    const e = this.data[path]
    return e ? { ...e } : undefined
  }

  entries(): Record<string, OffsetEntry> {
    return structuredClone(this.data)
  }

  set(path: string, offset: number, inode?: number): void {
    const prev = this.data[path]
    if (prev && prev.offset === offset && prev.inode === inode) return
    this.data[path] = { offset, inode, updatedAt: new Date().toISOString() }
    this.markDirty()
  }

  delete(path: string): void {
    if (!(path in this.data)) return
    delete this.data[path]
    this.markDirty()
  }

  private markDirty(): void {
    this.dirty = true
    if (this.flushDelayMs > 0 && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        // On failure dirty stays true; retry so a checkpoint is not lost when no further set() comes.
        void this.flush().catch(() => this.markDirty())
      }, this.flushDelayMs)
      this.timer.unref?.()
    }
  }

  /** Writes pending changes atomically. Concurrent calls are serialized. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    while (this.writing) await this.writing
    if (!this.dirty) return
    this.dirty = false
    const body = JSON.stringify(this.data, null, 2) + '\n'
    this.writing = this.writeAtomic(body)
      .catch((e) => {
        this.dirty = true
        throw e
      })
      .finally(() => {
        this.writing = undefined
      })
    await this.writing
  }

  private async writeAtomic(body: string): Promise<void> {
    const dir = dirname(this.file)
    await fsp.mkdir(dir, { recursive: true })
    const tmp = join(dir, `.${basename(this.file)}.${process.pid}.${++this.seq}.tmp`)
    const fh = await fsp.open(tmp, 'w', 0o600)
    try {
      await fh.writeFile(body, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    try {
      await fsp.rename(tmp, this.file)
    } catch (e) {
      await fsp.rm(tmp, { force: true })
      throw e
    }
  }

  /** Flushes and cancels the timer. */
  async close(): Promise<void> {
    await this.flush()
  }
}

function sanitize(raw: unknown): Record<string, OffsetEntry> {
  const out: Record<string, OffsetEntry> = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    if (typeof o.offset !== 'number' || !Number.isFinite(o.offset) || o.offset < 0) continue
    const e: OffsetEntry = { offset: o.offset }
    if (typeof o.inode === 'number') e.inode = o.inode
    if (typeof o.updatedAt === 'string') e.updatedAt = o.updatedAt
    out[k] = e
  }
  return out
}
