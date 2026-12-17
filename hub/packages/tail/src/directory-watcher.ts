import { EventEmitter } from 'node:events'
import { promises as fsp, watch as fsWatch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'

export interface DirectoryWatcherOptions {
  /** File-name filter. Default: names ending in ".jsonl". */
  match?: (name: string) => boolean
  /** Rescan interval in ms (polling fallback). Default 5000. */
  pollIntervalMs?: number
  /** Use recursive fs.watch to react faster. Default true. */
  useWatch?: boolean
  /** Max directory depth below root. Default 8. */
  maxDepth?: number
}

export interface DirectoryWatcherEvents {
  add: [string]
  remove: [string]
  error: [Error]
}

/**
 * Discovers *.jsonl files recursively under a root (e.g. ~/.claude/projects or
 * ~/.codex/sessions). Emits 'add' once per newly seen absolute path, and
 * 'remove' when a previously seen file disappears. Root may not exist yet.
 */
export class DirectoryWatcher extends EventEmitter<DirectoryWatcherEvents> {
  readonly root: string
  private readonly match: (name: string) => boolean
  private readonly pollIntervalMs: number
  private readonly useWatch: boolean
  private readonly maxDepth: number
  private readonly known = new Set<string>()
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private running = false
  private scanning: Promise<void> | undefined
  private again = false

  constructor(root: string, opts: DirectoryWatcherOptions = {}) {
    super()
    this.root = root
    this.match = opts.match ?? ((n) => n.endsWith('.jsonl'))
    this.pollIntervalMs = opts.pollIntervalMs ?? 5000
    this.useWatch = opts.useWatch ?? true
    this.maxDepth = opts.maxDepth ?? 8
  }

  get files(): string[] {
    return [...this.known].sort()
  }

  /** One full scan; returns newly discovered files (also emitted as 'add'). */
  async scan(): Promise<string[]> {
    const found = new Set<string>()
    await this.walk(this.root, 0, found)
    const added: string[] = []
    for (const p of [...found].sort()) {
      if (!this.known.has(p)) {
        this.known.add(p)
        added.push(p)
        this.emit('add', p)
      }
    }
    for (const p of [...this.known]) {
      if (!found.has(p)) {
        this.known.delete(p)
        this.emit('remove', p)
      }
    }
    return added
  }

  private async walk(dir: string, depth: number, found: Set<string>): Promise<void> {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return
      throw e
    }
    for (const ent of entries) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (depth < this.maxDepth) await this.walk(p, depth + 1, found)
      } else if (ent.isFile() && this.match(ent.name)) {
        found.add(p)
      }
    }
  }

  start(): this {
    if (this.running) return this
    this.running = true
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

  async idle(): Promise<void> {
    while (this.scanning) await this.scanning
  }

  kick(): void {
    if (this.scanning) {
      this.again = true
      return
    }
    this.scanning = this.scan()
      .then(() => undefined)
      .catch((e: Error) => {
        if (this.listenerCount('error') > 0) this.emit('error', e)
      })
      .finally(() => {
        this.scanning = undefined
        if (this.again && this.running) {
          this.again = false
          this.kick()
        }
      })
  }

  private attachWatch(): void {
    try {
      const w = fsWatch(this.root, { recursive: true, persistent: false }, () => this.kick())
      w.on('error', () => {
        this.watcher?.close()
        this.watcher = undefined
      })
      this.watcher = w
    } catch {
      this.watcher = undefined // root missing or recursive watch unsupported: polling covers it
    }
  }
}
