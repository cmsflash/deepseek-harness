import { EventEmitter } from 'node:events'
import { promises as fsp, watch as fsWatch, type FSWatcher } from 'node:fs'

export const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024

export interface TailLine {
  /** Decoded line text without the trailing "\n" (and without a trailing "\r"). */
  line: string
  /** Byte offset of the first byte of this line in the file. */
  offset: number
  /** Byte offset just past the terminating "\n" (the next line's start). */
  endOffset: number
}

export type ResetReason = 'truncated' | 'replaced' | 'missing'

export interface TailReset {
  reason: ResetReason
  /** Committed offset before the reset. */
  previousOffset: number
  previousInode?: number
}

export interface TailBatch {
  lines: TailLine[]
  reset?: TailReset
}

export interface TailerOptions {
  /** Committed byte offset to resume from (must be at a line boundary). Default 0. */
  startOffset?: number
  /** Inode recorded with startOffset; if the file's inode differs, tailing restarts at 0. */
  inode?: number
  /** Max bytes read per read() call. Default 4 MiB. */
  chunkSize?: number
  /** Poll interval for the fallback/safety poll in ms. Default 1000. */
  pollIntervalMs?: number
  /** Use fs.watch in addition to polling. Default true. */
  useWatch?: boolean
  /** Max lines delivered per emitted batch; bounds memory for huge backlogs. Default 10000. */
  maxLinesPerBatch?: number
}

export interface TailerEvents {
  lines: [TailLine[]]
  reset: [TailReset]
  error: [Error]
}

/**
 * Follows a growing JSONL file by byte offset. Only complete ("\n"-terminated)
 * lines are delivered; a partial trailing line is held until its newline arrives.
 * Decoding happens per complete line, so multibyte UTF-8 split across chunk or
 * write boundaries is always decoded correctly.
 *
 * Use pull-style via `readAvailable()` or push-style via `start()` + events.
 */
export class JsonlTailer extends EventEmitter<TailerEvents> {
  readonly path: string
  private committed: number
  private readPos: number
  private inodeValue: number | undefined
  private partial: Buffer[] = []
  private partialLen = 0
  private readonly chunkSize: number
  private readonly pollIntervalMs: number
  private readonly useWatch: boolean
  private readonly maxLinesPerBatch: number
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private running = false
  private busy: Promise<void> | undefined
  private again = false
  private hadFile = false

  constructor(path: string, opts: TailerOptions = {}) {
    super()
    this.path = path
    this.committed = opts.startOffset ?? 0
    this.readPos = this.committed
    this.inodeValue = opts.inode
    this.chunkSize = Math.max(1, opts.chunkSize ?? DEFAULT_CHUNK_SIZE)
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000
    this.useWatch = opts.useWatch ?? true
    this.maxLinesPerBatch = Math.max(1, opts.maxLinesPerBatch ?? 10000)
  }

  /** Offset just past the last delivered complete line; safe to persist. */
  get offset(): number {
    return this.committed
  }

  get inode(): number | undefined {
    return this.inodeValue
  }

  /** Bytes of a held partial trailing line. */
  get pendingBytes(): number {
    return this.partialLen
  }

  /**
   * Reads everything currently available (in bounded chunks) and returns the
   * complete lines. If a reset was detected it is returned and tailing restarts at 0.
   * With `limit`, stops after at least `limit` lines (rest is read on the next call).
   */
  readAvailable(limit = Infinity): Promise<TailBatch> {
    // Serialize: a pull call racing the push-mode drain (or another pull) would
    // read the same bytes twice from a shared readPos and corrupt the partial buffer.
    const run = this.lock.then(() => this.readAvailableUnlocked(limit))
    this.lock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private lock: Promise<void> = Promise.resolve()

  private async readAvailableUnlocked(limit: number): Promise<TailBatch> {
    const out: TailLine[] = []
    let reset: TailReset | undefined
    let st
    try {
      st = await fsp.stat(this.path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.hadFile && (this.committed > 0 || this.partialLen > 0)) {
          reset = this.doReset('missing')
        }
        return { lines: out, reset }
      }
      throw e
    }
    this.hadFile = true
    if (this.inodeValue !== undefined && st.ino !== this.inodeValue) {
      reset = this.doReset('replaced')
    } else if (st.size < this.readPos) {
      reset = this.doReset('truncated')
    }
    this.inodeValue = st.ino
    if (st.size <= this.readPos) return { lines: out, reset }

    const fh = await fsp.open(this.path, 'r')
    try {
      // Re-check inode on the opened handle to avoid a stat/open race with replacement.
      const hst = await fh.stat()
      if (hst.ino !== this.inodeValue) {
        const r = this.doReset('replaced')
        reset = reset ?? r
        this.inodeValue = hst.ino
      }
      const buf = Buffer.allocUnsafe(this.chunkSize)
      while (out.length < limit) {
        const { bytesRead } = await fh.read(buf, 0, this.chunkSize, this.readPos)
        if (bytesRead === 0) break
        const chunkStart = this.readPos
        this.readPos += bytesRead
        let segStart = 0
        for (;;) {
          const nl = buf.indexOf(0x0a, segStart)
          if (nl === -1 || nl >= bytesRead) break
          const piece = buf.subarray(segStart, nl)
          let lineBuf: Buffer
          if (this.partialLen > 0) {
            this.partial.push(piece)
            lineBuf = Buffer.concat(this.partial, this.partialLen + piece.length)
            this.partial = []
            this.partialLen = 0
          } else {
            lineBuf = piece
          }
          const endOffset = chunkStart + nl + 1
          let text = lineBuf.toString('utf8')
          if (text.endsWith('\r')) text = text.slice(0, -1)
          out.push({ line: text, offset: this.committed, endOffset })
          this.committed = endOffset
          segStart = nl + 1
        }
        if (segStart < bytesRead) {
          // Copy: `buf` is reused for the next read.
          const rest = Buffer.from(buf.subarray(segStart, bytesRead))
          this.partial.push(rest)
          this.partialLen += rest.length
        }
        if (bytesRead < this.chunkSize) break
      }
    } finally {
      await fh.close()
    }
    return { lines: out, reset }
  }

  private doReset(reason: ResetReason): TailReset {
    const r: TailReset = { reason, previousOffset: this.committed, previousInode: this.inodeValue }
    this.committed = 0
    this.readPos = 0
    this.partial = []
    this.partialLen = 0
    this.inodeValue = undefined
    return r
  }

  /** Starts following: fs.watch (if available) plus a polling fallback. */
  start(): this {
    if (this.running) return this
    this.running = true
    if (this.useWatch) this.attachWatch()
    const tick = () => {
      if (!this.running) return
      if (this.useWatch && !this.watcher) this.attachWatch()
      this.kick()
      this.timer = setTimeout(tick, this.pollIntervalMs)
      this.timer.unref?.()
    }
    tick()
    return this
  }

  stop(): void {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.watcher?.close()
    this.watcher = undefined
  }

  /** Resolves when any in-flight read finished. */
  async idle(): Promise<void> {
    while (this.busy) await this.busy
  }

  /** Triggers a read now (coalesced with any in-flight read). */
  kick(): void {
    if (this.busy) {
      this.again = true
      return
    }
    this.busy = this.drain().finally(() => {
      this.busy = undefined
      if (this.again && this.running) {
        this.again = false
        this.kick()
      }
    })
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        const batch = await this.readAvailable(this.maxLinesPerBatch)
        if (batch.reset) {
          // Watcher is bound to the old inode after replacement.
          if (batch.reset.reason !== 'truncated') this.detachWatch()
          this.emit('reset', batch.reset)
        }
        if (batch.lines.length) this.emit('lines', batch.lines)
        if (batch.lines.length < this.maxLinesPerBatch || !this.running) break
      }
    } catch (e) {
      if (this.listenerCount('error') > 0) this.emit('error', e as Error)
    }
  }

  private attachWatch(): void {
    try {
      const w = fsWatch(this.path, { persistent: false }, (ev) => {
        if (ev === 'rename') this.detachWatch()
        this.kick()
      })
      w.on('error', () => this.detachWatch())
      this.watcher = w
    } catch {
      this.watcher = undefined // file missing or watch unsupported: polling covers it
    }
  }

  private detachWatch(): void {
    this.watcher?.close()
    this.watcher = undefined
  }
}
