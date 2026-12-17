// Mirror loop: discover native sessions, tail their transcripts, ship raw lines + normalized events.
// Reading uses @hub/tail's JsonlTailer in pull mode (partial lines, truncation, inode replacement); conversion
// defaults to @hub/convert's line parsers. Delivery is acknowledged: the hub answers every `raw` frame with
// `raw_ack` (stored or duplicate) or `raw_nack` (rejected, with its stored end), and a file's checkpoint only
// moves to offsets the hub confirmed. Unacked bytes are re-read from the file and resent after a reconnect.
// Compressed transcripts: Codex keeps idle rollouts only as `<name>.jsonl.zst` (thread/list still reports
// `<name>.jsonl`). Such a file is read through a decompressed copy in a private cache dir, with the offsets of the
// plain JSONL, so the hub's copy is the same bytes whether Codex later turns the session back into a plain file or not.
import { promises as fsp, existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, statSync, openSync, readSync, fstatSync, closeSync, watch as fsWatch, type FSWatcher } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { DiscoveredSession, EventBody, HarnessDriver, NativeRef, ThreadId, DaemonToHub, HubToDaemon, ThreadEvent } from '@hub/protocol'
import { JsonlTailer, decompressZstFile, type TailReset } from '../../tail/src/index.ts'
import { claudeRecordToEvents, codexRecordToEvents, safeJson } from '../../convert/src/index.ts'
import { CheckpointStore, type FileCheckpoint } from './checkpoint.js'

export interface TailLine { line: string; offset: number } // offset = byte offset of line start
export interface Converter {
  /** Convert raw native lines to normalized events. Must be pure w.r.t. already-seen lines. */
  /** `at` is the time the native line itself carries, when it has one; the mirror falls back to the upload time. */
  convert(harness: NativeRef['harness'], lines: TailLine[]): { body: EventBody; nativeOffset?: number; at?: string }[]
}

/** Fallback converter: emits only a native_raw marker per batch. */
export const markerConverter: Converter = {
  convert: (_h, lines) => (lines.length ? [{ body: { kind: 'native_raw', lines: lines.length }, nativeOffset: lines[0]!.offset }] : []),
}

/** Converter backed by @hub/convert: claude-code -> parseClaudeLine, codex -> parseCodexLine.
 *  A batch that yields no events (unknown harness or no recognised records) emits a native_raw marker. */
export const harnessConverter: Converter = {
  convert(harness, lines) {
    const toEvents = harness === 'claude-code' ? claudeRecordToEvents : harness === 'codex' ? codexRecordToEvents : undefined
    const out: { body: EventBody; nativeOffset?: number; at?: string }[] = []
    if (toEvents) for (const l of lines) {
      let bodies: EventBody[] = []
      let at: string | undefined
      try {
        const rec = safeJson(l.line) as any
        if (rec && typeof rec === 'object') {
          bodies = toEvents(rec)
          // Both transcript formats carry the line's own time as a top-level `timestamp`.
          if (typeof rec.timestamp === 'string' && Number.isFinite(Date.parse(rec.timestamp))) at = new Date(rec.timestamp).toISOString()
        }
      } catch {}
      for (const body of bodies) out.push(at ? { body, nativeOffset: l.offset, at } : { body, nativeOffset: l.offset })
    }
    return out.length ? out : markerConverter.convert(harness, lines)
  },
}

export interface TailResult { startOffset: number; data: string; lines: TailLine[]; nextOffset: number; reset: boolean }

/** @deprecated The mirror reads through @hub/tail's JsonlTailer. Kept as a small standalone helper.
 *  Read complete lines from `offset`, at most `maxBytes` (always at least one whole line if one exists). */
export async function readLines(path: string, offset: number, maxBytes = 256 * 1024): Promise<TailResult> {
  const st = await fsp.stat(path)
  let reset = false
  if (st.size < offset) { offset = 0; reset = true } // truncated / rotated
  if (st.size === offset) return { startOffset: offset, data: '', lines: [], nextOffset: offset, reset }
  const fh = await fsp.open(path, 'r')
  try {
    let want = Math.min(st.size - offset, maxBytes)
    let grew = false
    for (;;) {
      const buf = Buffer.alloc(want)
      const { bytesRead } = await fh.read(buf, 0, want, offset)
      const b = buf.subarray(0, bytesRead)
      const last = grew ? b.indexOf(0x0a) : b.lastIndexOf(0x0a)
      if (last < 0) {
        if (offset + bytesRead >= st.size) return { startOffset: offset, data: '', lines: [], nextOffset: offset, reset } // partial line
        want = Math.min(st.size - offset, want * 2) // a single line longer than maxBytes
        grew = true
        continue
      }
      const whole = b.subarray(0, last + 1)
      const lines: TailLine[] = []
      let pos = 0
      while (pos < whole.length) {
        const nl = whole.indexOf(0x0a, pos)
        const line = whole.subarray(pos, nl).toString('utf8')
        if (line.trim()) lines.push({ line, offset: offset + pos })
        pos = nl + 1
      }
      return { startOffset: offset, data: whole.toString('utf8'), lines, nextOffset: offset + whole.length, reset }
    }
  } finally { await fh.close() }
}

export interface MirrorOptions {
  drivers: HarnessDriver[]
  /** Outgoing frames. For `raw` / `events` a `false` return means "not written" (offline): the mirror stops and
   *  resends those bytes after the next welcome. Mirror frames must not be buffered across a reconnect.
   *  Any other return value counts as written. */
  send: (msg: DaemonToHub) => unknown
  converter?: Converter
  intervalMs?: number
  discoverEveryMs?: number
  checkpointPath?: string // JSON {[path]: FileCheckpoint}
  maxChunkBytes?: number
  /** Unconfirmed raw bytes allowed per file (default 4 MiB). Tailing that file pauses until raw_ack frees room. */
  maxInFlightBytes?: number
  /** Watch recently active transcripts with fs.watch so new lines go out at once (default true). Polling stays on. */
  useWatch?: boolean
  /** At most this many files are watched at a time (default 64): the most recently active ones. */
  maxWatched?: number
  /** After a file is truncated/replaced while chunks are unconfirmed, wait this long (default 5 s) so late
   *  answers about the old content are not taken for answers about the new content. */
  resetQuietMs?: number
  // while true (a hub-driven turn is emitting events itself), raw lines are still shipped but not converted
  suppressEvents?: (threadId: ThreadId) => boolean
  /** While this returns true for a harness (a hub-started turn is creating a session there), sessions never announced
   *  before are left for a later pass. The hub binds the new session to its own thread when the turn ends; announcing
   *  it earlier makes the hub open a second thread for it, and the first thread then never learns its session. */
  deferNew?: (harness: NativeRef['harness']) => boolean
  // tail only while this returns true (hub connected + welcomed)
  online?: () => boolean
  /** Where decompressed copies of compressed transcripts (`<path>.zst`) live while they are mirrored. Created 0700;
   *  only this mirror's cache files in it are removed (at start and stop). Default: a private temp dir per Mirror. */
  cacheDir?: string
  /** Compressed transcripts decompressed at a time (default 2). Each copy takes its plain size on disk until the hub
   *  has confirmed all of it, then it is deleted. */
  maxOpenCompressed?: number
  /**
   * Bytes written but not yet handed to the network (the daemon passes its WebSocket's `bufferedAmount`). While it is at
   * or above `maxBacklogBytes` (default 16 MiB; Infinity turns the cap off) no file sends more, so a slow uplink cannot
   * pile transcripts up in memory; sending resumes once it is below half of that.
   */
  backlog?: () => number
  maxBacklogBytes?: number
  log?: (msg: string) => void
}

type Boundary = 'ok' | 'mid-line' | 'eof'
type WireEvent = Omit<ThreadEvent, 'seq' | 'threadId'> & { key?: string }

/** Per bound transcript. All offsets are local file offsets unless named hub*. */
interface FileState {
  path: string
  threadId: ThreadId
  native: NativeRef
  file: string // raw file name on the wire
  acked: number // hub confirmed [0, acked); persisted
  next: number // next byte to send; next - acked = unconfirmed bytes in flight
  inode?: number
  base?: { local: number; hub: number }
  floor?: number
  verify: boolean
  gen: number // bumped whenever the read position is reset; a read started under an older gen is discarded
  sentEnds: number[] // end offsets of chunks sent since the read position was last reset, ascending
  tailer?: JsonlTailer
  rewoundTo?: number // set by a nack; later nacks to the same offset answer chunks sent before the rewind
  diverged?: string
  quietUntil?: number // after a reset with bytes in flight: answers until then belong to the old file content
  quietTimer?: NodeJS.Timeout
  chain: Promise<void>
  queued: boolean
  lastActive: number
  watcher?: FSWatcher
  /** what is read: the plain file, or a decompressed copy of `<path>.zst` */
  src: 'plain' | 'zst'
  cache?: { path: string; size: number; zst: ZstStat }
  /** a welcome's hub end for a compressed file, applied once it is decompressed */
  deferredHubEnd?: number
  /** this `.zst` was mirrored completely (persisted) */
  zstDone?: ZstStat & { plain: number }
  /** moved here from another folder (Codex archived or unarchived the session): before sending anything new, resend
   *  the line ending at `acked` so the hub compares it with its copy */
  probe?: boolean
  /** another file of the session (a driver's `extraFiles`: Claude subagents, older Codex rollouts): raw only, no events */
  extra?: boolean
}

interface ZstStat { size: number; mtimeMs: number }

const HOT_MS = 10 * 60_000
const RESET_QUIET_MS = 5_000
const PROBE_MAX = 1 << 20
const wireKey = (threadId: string, file: string) => `${threadId}\0${file}`
/** `<x>.jsonl.zst` -> `<x>.jsonl`: a compressed transcript is tracked (and named on the wire) as its plain path. */
export const plainPathOf = (p: string) => (p.endsWith('.zst') ? p.slice(0, -4) : p)
const zstPathOf = (p: string) => `${p}.zst`
const CACHE_FILE = /^[0-9a-f]{40}\.jsonl(\..+\.tmp)?$/

export class Mirror {
  private bound = new Map<string, { threadId: ThreadId; native: NativeRef }>() // key = harness:nativeId
  private known = new Map<string, DiscoveredSession & { archived: boolean }>()
  private roomWaiters = new Set<FileState>() // files that stopped because the send backlog was full
  private roomTimer?: NodeJS.Timeout
  private ck: CheckpointStore
  private files = new Map<string, FileState>() // by path
  private byWire = new Map<string, FileState>() // by threadId\0file
  private hubEnds = new Map<string, number>() // welcome rawEnds of this connection, by wire key; taken once per file
  private hubThreads = new Set<ThreadId>()
  private taken = new Set<string>()
  private timer?: NodeJS.Timeout
  private running = false
  private ticking?: Promise<void>
  private lastDiscover = 0
  private logged = new Set<string>()
  private openZst = new Set<FileState>() // files with a decompressed copy on disk
  private waitingZst = new Set<FileState>() // compressed files waiting for a decompression slot
  private cacheRoot?: string
  private ownsCacheRoot = false
  private stopped = false // set by stop(): passes still in flight must not decompress anything new

  constructor(private o: MirrorOptions) {
    this.ck = new CheckpointStore(o.checkpointPath, o.checkpointPath ? 200 : 0)
  }

  static key(n: NativeRef) { return `${n.harness}:${n.nativeId}` }

  private log(m: string, once?: string) {
    if (once) {
      if (this.logged.has(once)) return
      if (this.logged.size > 1000) this.logged.clear()
      this.logged.add(once)
    }
    this.o.log?.(m)
  }
  private isOnline() { return this.o.online ? this.o.online() : true }

  // ---------- binding ----------
  bind(threadId: ThreadId, native: NativeRef) {
    const prev = this.known.get(Mirror.key(native))?.native
    const merged: NativeRef = { ...prev, ...native, path: native.path ?? prev?.path }
    this.bound.set(Mirror.key(native), { threadId, native: merged })
    if (merged.path) this.attach(threadId, merged)
  }
  unbind(threadId: ThreadId) {
    for (const [k, v] of this.bound) if (v.threadId === threadId) this.bound.delete(k)
    for (const fs of [...this.files.values()]) if (fs.threadId === threadId) this.dropFile(fs)
  }
  threadFor(native: NativeRef): ThreadId | undefined { return this.bound.get(Mirror.key(native))?.threadId }

  /** Mark a file as confirmed by the hub up to `offset` (local bytes). */
  setOffset(path: string, offset: number) {
    path = plainPathOf(path)
    const fs = this.files.get(path)
    let inode: number | undefined
    try { inode = statSync(path).ino } catch {}
    if (fs) { fs.acked = offset; fs.inode = inode; this.setNext(fs, offset); this.save(fs) }
    else this.ck.set(path, { ...this.ck.get(path), offset, inode })
    void this.persist()
  }
  /** Hub-confirmed local offset of a file (its checkpoint). */
  getOffset(path: string) { path = plainPathOf(path); return this.files.get(path)?.acked ?? this.ck.get(path)?.offset ?? 0 }
  /** Bytes sent but not yet confirmed by the hub. */
  inFlight(path: string) { const fs = this.files.get(plainPathOf(path)); return fs ? fs.next - fs.acked : 0 }
  /** Why a file stopped mirroring (the hub's copy differs from the local file), if it did. */
  divergedReason(path: string) { return this.files.get(plainPathOf(path))?.diverged }
  /** Whether a compressed transcript is read through a decompressed copy right now (tests, diagnostics). */
  compressedOpen(path: string) { return !!this.files.get(plainPathOf(path))?.cache }
  /** Lines starting before `offset` are shipped raw but never converted (their events came from a driver). */
  setEventFloor(path: string, offset: number) {
    path = plainPathOf(path)
    const fs = this.files.get(path)
    if (fs) { fs.floor = offset; this.save(fs); return }
    this.ck.set(path, { offset: 0, ...this.ck.get(path), floor: offset })
  }
  /** After a hub-driven turn: bind, and keep the turn's lines (already emitted by the driver) out of conversion. */
  turnEnded(threadId: ThreadId, native: NativeRef) {
    this.bind(threadId, native)
    if (!native.path) return
    try { this.setEventFloor(native.path, statSync(native.path).size) } catch {}
  }
  /**
   * After `materialize` wrote `native.path` from hub bytes: the hub holds `hubSize` bytes of this file, the local
   * file has its current size. When the driver changed the length (e.g. rewrote cwd), later local offsets are
   * mapped onto hub offsets so appended lines continue the hub's copy.
   */
  materialized(threadId: ThreadId, native: NativeRef, hubSize?: number) {
    const prev = this.known.get(Mirror.key(native))?.native
    const merged: NativeRef = { ...prev, ...native, path: native.path ?? prev?.path }
    this.bound.set(Mirror.key(native), { threadId, native: merged })
    const path = merged.path
    if (!path) return
    let st
    try { st = statSync(path) } catch { return }
    const fs = this.attach(threadId, merged, false) // offsets come from the materialized file, not the welcome
    this.taken.add(wireKey(threadId, fs.file)) // this connection's rawEnds snapshot predates the materialize
    fs.acked = st.size
    fs.inode = st.ino
    fs.base = hubSize !== undefined && hubSize !== st.size ? { local: st.size, hub: hubSize } : undefined
    fs.floor = st.size
    fs.verify = false
    fs.diverged = undefined
    fs.rewoundTo = undefined
    this.setNext(fs, st.size)
    this.save(fs)
    void this.persist()
  }

  /** The state of one transcript of a bound thread: its main file, or `extra` (another file of the session, under its
   *  own wire name, raw only). */
  private attach(threadId: ThreadId, native: NativeRef, resume = true, extra?: { path: string; file: string }): FileState {
    const path = plainPathOf(extra ? extra.path : native.path!)
    const cur = this.files.get(path)
    if (cur && cur.threadId === threadId) { cur.native = native; cur.extra = extra ? true : undefined; return cur }
    if (cur) this.dropFile(cur)
    const file = extra ? extra.file : rawFileName(native)
    const elsewhere = this.byWire.get(wireKey(threadId, file))
    if (elsewhere && elsewhere.path !== path) { const moved = this.move(elsewhere, path, native); moved.extra = extra ? true : undefined; return moved }
    let cp = this.ck.get(path)
    let adopted = false
    if (!cp) {
      // Moved while the daemon was stopped: a checkpoint of the same thread and file name under another folder.
      const old = this.ck.find((p, e) => e.threadId === threadId && p !== path && basename(p) === file && !this.files.has(p))
      if (old) { cp = old[1]; this.ck.delete(old[0]); this.ck.set(path, cp); adopted = true }
    }
    const same = !!cp && (cp.threadId === undefined || cp.threadId === threadId)
    const fs: FileState = {
      path, threadId, native, file,
      acked: same ? cp!.offset : 0, next: 0,
      inode: same ? cp!.inode : undefined, base: same ? cp!.base : undefined, floor: same ? cp!.floor : undefined, verify: same ? !!cp!.verify : false,
      gen: 0, sentEnds: [], chain: Promise.resolve(), queued: false, lastActive: 0,
      src: same && cp!.zst ? 'zst' : 'plain', ...(same && cp!.zst ? { zstDone: cp!.zst } : {}),
      ...(adopted && cp!.offset > 0 ? { probe: true } : {}),
      ...(extra ? { extra: true } : {}),
    }
    fs.next = fs.acked
    this.files.set(path, fs)
    this.byWire.set(wireKey(threadId, file), fs)
    if (!same) this.save(fs)
    if (resume && this.isOnline()) this.resume(fs, this.takeHubEnd(fs)) // bound after this connection's welcome
    return fs
  }
  /**
   * The thread's transcript is now at `path`: Codex moves a rollout between sessions/YYYY/MM/DD/ and archived_sessions/
   * when it is archived or unarchived (same file name, same bytes). Mirroring goes on from where it was and the
   * checkpoint moves along; the first read resends one line so the hub can compare. A compressed file that was mirrored
   * completely and is unchanged (rename keeps size and mtime) is not decoded again.
   */
  private move(fs: FileState, path: string, native: NativeRef): FileState {
    this.waitingZst.delete(fs)
    this.closeCache(fs)
    fs.watcher?.close(); fs.watcher = undefined
    if (this.files.get(fs.path) === fs) this.files.delete(fs.path)
    const cur = this.files.get(path)
    if (cur && cur !== fs) this.dropFile(cur)
    this.ck.delete(fs.path)
    this.log(`mirror: ${fs.file} (${fs.threadId}) moved to ${path}`)
    fs.path = path
    fs.native = native
    fs.gen++; fs.tailer = undefined
    if (fs.acked > 0) fs.probe = true
    this.files.set(path, fs)
    this.save(fs)
    void this.persist()
    return fs
  }
  private dropFile(fs: FileState) {
    fs.gen++
    this.waitingZst.delete(fs)
    this.closeCache(fs)
    fs.watcher?.close(); fs.watcher = undefined
    if (fs.quietTimer) clearTimeout(fs.quietTimer)
    fs.tailer = undefined
    if (this.files.get(fs.path) === fs) this.files.delete(fs.path)
    const wk = wireKey(fs.threadId, fs.file)
    if (this.byWire.get(wk) === fs) this.byWire.delete(wk)
  }

  // ---------- hub frames ----------
  /** New connection: the hub reports its stored end per bound thread and file; resume every file from there. */
  onWelcome(rawEnds?: Extract<HubToDaemon, { t: 'welcome' }>['rawEnds']) {
    this.hubEnds.clear(); this.hubThreads.clear(); this.taken.clear()
    if (rawEnds && typeof rawEnds === 'object') {
      for (const [threadId, files] of Object.entries(rawEnds)) {
        if (!files || typeof files !== 'object') continue
        this.hubThreads.add(threadId)
        for (const [file, end] of Object.entries(files)) if (Number.isSafeInteger(end) && end >= 0) this.hubEnds.set(wireKey(threadId, file), end)
      }
    }
    for (const fs of this.files.values()) {
      // a new connection carries no answers to frames of the old one
      fs.rewoundTo = undefined; fs.quietUntil = undefined; fs.diverged = undefined
      this.resume(fs, this.takeHubEnd(fs))
      this.kickFile(fs)
    }
  }
  onDisconnect() {
    this.hubEnds.clear(); this.hubThreads.clear(); this.taken.clear()
    for (const fs of this.files.values()) { fs.rewoundTo = undefined; this.setNext(fs, fs.acked) }
  }
  private quiet(fs: FileState) { return fs.quietUntil !== undefined && Date.now() < fs.quietUntil }
  onRawAck(msg: Extract<HubToDaemon, { t: 'raw_ack' }>) {
    const fs = this.byWire.get(wireKey(msg.threadId, msg.file))
    if (!fs || this.quiet(fs) || !Number.isSafeInteger(msg.endOffset)) return
    const end = this.toLocal(fs, msg.endOffset)
    if (end === undefined) return
    // The hub answers a connection's frames in order and every pre-rewind chunk after a gap is a gap too,
    // so any ack after a rewind answers a chunk sent after it: stale nacks are over.
    fs.rewoundTo = undefined
    let sent = false // `end` is the end of a chunk we sent: a line boundary by construction
    while (fs.sentEnds.length && fs.sentEnds[0]! <= end) if (fs.sentEnds.shift() === end) sent = true
    if (end <= fs.next) {
      if (end > fs.acked && (sent || this.boundary(this.readPath(fs), end) === 'ok')) { fs.acked = end; this.save(fs) }
    } else if (!fs.verify && this.boundary(this.readPath(fs), end) === 'ok') {
      this.jump(fs, end) // the hub holds more than this connection sent
    } else if (fs.next > fs.acked) { fs.acked = fs.next; this.save(fs) }
    this.kickFile(fs)
  }
  onRawNack(msg: Extract<HubToDaemon, { t: 'raw_nack' }>) {
    const fs = this.byWire.get(wireKey(msg.threadId, msg.file))
    if (!fs || fs.diverged || this.quiet(fs) || !Number.isSafeInteger(msg.expected) || msg.expected < 0) return
    const at = this.toLocal(fs, msg.expected)
    if (at === undefined) { this.diverge(fs, `hub end ${msg.expected} lies before the materialized copy`); return }
    // Overlap first: answers to chunks sent before a rewind are always gaps, an overlap is about our bytes.
    if (/overlap/i.test(String(msg.error ?? ''))) { this.diverge(fs, `hub rejected the bytes (${msg.error})`); return }
    if (fs.rewoundTo === at) return // answer to a chunk sent before we rewound here
    const b = this.boundary(this.readPath(fs), at)
    if (b === 'mid-line') { this.diverge(fs, `hub end ${msg.expected} is not a line boundary of the local file`); return }
    if (fs.verify && at > fs.next) return // re-verifying after a rewrite: never jump past unverified bytes
    this.log(`mirror: ${fs.file} (${fs.threadId}) rejected: ${msg.error}; resending from ${msg.expected}`, `nack:${fs.path}:${msg.expected}:${msg.error}`)
    fs.rewoundTo = at
    if (b === 'eof') this.moveTo(fs, at) // file now shorter than the hub's copy: the tailer resets it
    else this.jump(fs, at)
    this.kickFile(fs)
  }

  /** Set where a file resumes on this connection from the hub's stored end (hub offset), or the checkpoint
   *  when the hub reported none. Never past bytes the hub lacks; duplicates are only what the hub dedupes. */
  private resume(fs: FileState, hubEnd: number | undefined) {
    if (hubEnd === undefined || fs.diverged) { this.setNext(fs, fs.acked); return }
    const at = this.toLocal(fs, hubEnd)
    if (at === undefined) { this.diverge(fs, `hub end ${hubEnd} lies before the materialized copy`); return }
    if (at === fs.acked) { this.setNext(fs, at); return }
    // compressed and not decompressed yet: decide once its bytes can be read
    if (this.awaitingCache(fs)) { fs.deferredHubEnd = hubEnd; this.setNext(fs, fs.acked); return }
    const b = this.boundary(this.readPath(fs), at)
    if (b === 'mid-line') { this.diverge(fs, `hub end ${hubEnd} is not a line boundary of the local file`); return }
    if (b === 'eof') { this.moveTo(fs, at); return } // local file shorter than the hub's copy: the tailer resets it
    if (at > fs.acked && fs.verify) { this.setNext(fs, fs.acked); return } // rewritten file: resend ours, the hub compares
    // at > acked: stored, but its raw_ack was lost. at < acked: the hub holds less (restored hub, re-created thread).
    this.jump(fs, at)
  }
  /** Continue from hub-confirmed local offset `at` (a line boundary): the hub holds [0, at). The one line ending
   *  at `at` is resent first, so the hub compares it with its copy before anything past it is appended. */
  private jump(fs: FileState, at: number) {
    fs.probe = false // this resends the line before `at` anyway
    const s = this.probeStart(this.readPath(fs), at)
    fs.acked = s; this.save(fs)
    this.setNext(fs, s)
  }
  /** Like jump, without the probe line (the local file is shorter than `at`). */
  private moveTo(fs: FileState, at: number) { fs.acked = at; this.save(fs); this.setNext(fs, at) }
  /** Start of the line ending at `end` (lines over 1 MiB are not probed: `end` itself). */
  private probeStart(path: string, end: number): number {
    if (end <= 0) return 0
    let fd: number
    try { fd = openSync(path, 'r') } catch { return end }
    try {
      const step = 64 * 1024
      const buf = Buffer.alloc(step)
      let pos = end - 1 // the "\n" ending that line
      while (pos > 0) {
        if (end - pos > PROBE_MAX) return end
        const from = Math.max(0, pos - step)
        const n = readSync(fd, buf, 0, pos - from, from)
        const i = buf.subarray(0, n).lastIndexOf(0x0a)
        if (i >= 0) return from + i + 1
        pos = from
      }
      return 0
    } catch { return end } finally { closeSync(fd) }
  }
  private takeHubEnd(fs: FileState): number | undefined {
    if (!this.hubThreads.has(fs.threadId)) return undefined
    const wk = wireKey(fs.threadId, fs.file)
    if (this.taken.has(wk)) return undefined
    this.taken.add(wk)
    return this.hubEnds.get(wk) ?? 0 // thread listed without this file: the hub has none of it
  }
  private toLocal(fs: FileState, hub: number): number | undefined {
    if (!fs.base) return hub
    return hub < fs.base.hub ? undefined : hub - fs.base.hub + fs.base.local
  }
  private toHub(fs: FileState, local: number): number { return fs.base ? local - fs.base.local + fs.base.hub : local }
  private boundary(path: string, off: number): Boundary {
    if (off === 0) return 'ok'
    let fd: number
    try { fd = openSync(path, 'r') } catch { return 'eof' }
    try {
      if (fstatSync(fd).size < off) return 'eof'
      const b = Buffer.alloc(1)
      return readSync(fd, b, 0, 1, off - 1) === 1 && b[0] === 0x0a ? 'ok' : 'mid-line'
    } catch { return 'eof' } finally { closeSync(fd) }
  }
  private diverge(fs: FileState, why: string) {
    fs.diverged = why
    fs.gen++; fs.tailer = undefined; fs.next = fs.acked
    this.log(`mirror: ${fs.path} (${fs.threadId}) stopped: ${why}. It is retried after the next reconnect, re-bind or restart.`, `div:${fs.path}`)
  }
  private setNext(fs: FileState, off: number) { fs.gen++; fs.next = off; fs.tailer = undefined; fs.sentEnds = [] }
  private save(fs: FileState) {
    const e: FileCheckpoint = { offset: fs.acked, threadId: fs.threadId }
    if (fs.inode !== undefined) e.inode = fs.inode
    if (fs.base) e.base = fs.base
    if (fs.floor !== undefined) e.floor = fs.floor
    if (fs.verify) e.verify = true
    if (fs.zstDone) e.zst = fs.zstDone
    this.ck.set(fs.path, e)
  }

  // ---------- compressed transcripts (`<path>.zst`) ----------
  /** The bytes being mirrored: the plain file, or the decompressed copy of `<path>.zst`. */
  private readPath(fs: FileState) { return fs.cache?.path ?? fs.path }
  private awaitingCache(fs: FileState) { return !fs.cache && !existsSync(fs.path) && existsSync(zstPathOf(fs.path)) }
  private cacheDir(): string {
    if (this.cacheRoot) return this.cacheRoot
    if (this.o.cacheDir) { mkdirSync(this.o.cacheDir, { recursive: true, mode: 0o700 }); this.cacheRoot = this.o.cacheDir }
    else { this.cacheRoot = mkdtempSync(join(tmpdir(), 'agent-hub-zst-')); this.ownsCacheRoot = true }
    return this.cacheRoot
  }
  /** Removes this mirror's cache files (never anything else) from the cache dir. */
  private clearCacheDir(dir: string | undefined) {
    if (!dir) return
    let names: string[] = []
    try { names = readdirSync(dir) } catch { return }
    for (const n of names) if (CACHE_FILE.test(n)) { try { rmSync(join(dir, n), { force: true }) } catch { /* ignore */ } }
  }
  /**
   * Chooses what to read before each pass. False: nothing to read now (no file yet, a compressed file already
   * mirrored completely and unchanged, or waiting for a decompression slot).
   */
  private async prepareSource(fs: FileState): Promise<boolean> {
    if (this.stopped) return false
    let plain = false
    try { plain = (await fsp.stat(fs.path)).isFile() } catch { /* missing */ }
    if (plain) {
      if (fs.src === 'zst') this.toPlain(fs)
      this.probeAfterMove(fs)
      return !fs.diverged
    }
    let z: ZstStat | undefined
    try { const st = await fsp.stat(zstPathOf(fs.path)); if (st.isFile()) z = { size: st.size, mtimeMs: st.mtimeMs } } catch { /* none */ }
    if (!z) {
      this.waitingZst.delete(fs)
      if (fs.cache) this.closeCache(fs) // the compressed file went away: keep what the hub has
      // Neither form exists: not written yet, deleted, or moved (Codex archives by moving the file; discovery reports
      // the new folder). Keep the position and what the hub has; a file that comes back replaced is caught by its inode.
      return false
    }
    if (fs.cache) {
      if (fs.cache.zst.size === z.size && fs.cache.zst.mtimeMs === z.mtimeMs) return true
      this.closeCache(fs) // recompressed while open: decode the new one
    }
    const done = fs.zstDone
    const unchanged = !!done && done.size === z.size && done.mtimeMs === z.mtimeMs
    if (unchanged && fs.acked >= done!.plain && fs.deferredHubEnd === undefined) { fs.src = 'zst'; return false }
    if (!this.openZst.has(fs) && this.openZst.size >= Math.max(1, this.o.maxOpenCompressed ?? 2)) { this.waitingZst.add(fs); return false }
    this.waitingZst.delete(fs)
    this.openZst.add(fs)
    const dest = join(this.cacheDir(), `${createHash('sha1').update(fs.path).digest('hex')}.jsonl`)
    let r: Awaited<ReturnType<typeof decompressZstFile>>
    try { r = await decompressZstFile(zstPathOf(fs.path), dest) } catch (e) {
      this.openZst.delete(fs)
      if (this.stopped) return false // the cache dir was emptied under it
      this.log(`mirror: cannot read ${zstPathOf(fs.path)}: ${(e as Error).message}`, `zst:${fs.path}:${z.size}:${z.mtimeMs}`)
      this.handOnSlot()
      return false
    }
    if (this.stopped || this.files.get(fs.path) !== fs) { // stopped or dropped meanwhile
      this.openZst.delete(fs)
      try { rmSync(dest, { force: true }) } catch { /* ignore */ }
      this.handOnSlot()
      return false
    }
    if (r.torn) this.log(`mirror: ${zstPathOf(fs.path)} ends in an incomplete frame; mirroring the complete frames`, `torn:${fs.path}:${z.size}`)
    const wasPlain = fs.src === 'plain' && fs.acked > 0
    fs.cache = { path: dest, size: r.plainBytes, zst: z }
    fs.src = 'zst'
    if (fs.inode !== undefined) { fs.inode = undefined; this.save(fs) } // inodes of cache copies mean nothing
    this.setNext(fs, fs.acked)
    const deferred = fs.deferredHubEnd
    fs.deferredHubEnd = undefined
    if (deferred !== undefined) this.resume(fs, deferred)
    // the plain file was compressed, or the .zst changed: the hub compares the line before `acked` first
    else if (fs.acked > 0 && (wasPlain || (!!done && !unchanged))) this.jump(fs, fs.acked)
    this.probeAfterMove(fs)
    return !fs.diverged
  }
  /** After a move: resend the line ending at `acked`, so the hub compares it with its copy before anything new goes out. */
  private probeAfterMove(fs: FileState) {
    if (!fs.probe) return
    fs.probe = false
    if (fs.acked === 0 || fs.diverged || fs.verify) return
    const b = this.boundary(this.readPath(fs), fs.acked)
    if (b === 'ok') this.jump(fs, fs.acked)
    else if (b === 'mid-line') this.diverge(fs, `the moved transcript has no line end at ${fs.acked}, where the hub's copy ends`)
    // eof: shorter than the hub's copy; the tailer sees the truncation and the hub compares from 0
  }
  /** The session is a plain file again (Codex resumed it): continue at the same offset after a probe line. */
  private toPlain(fs: FileState) {
    this.closeCache(fs)
    this.waitingZst.delete(fs)
    fs.src = 'plain'
    fs.zstDone = undefined
    fs.inode = undefined
    this.save(fs)
    if (fs.acked > 0) this.jump(fs, fs.acked)
    else this.setNext(fs, 0)
  }
  /** Everything up to the copy's end is confirmed: remember the .zst as done and free the disk space. */
  private finishCache(fs: FileState, unterminated: number) {
    const c = fs.cache!
    if (unterminated > 0) this.log(`mirror: the last ${unterminated} bytes of ${zstPathOf(fs.path)} have no line end; not mirrored`, `tail:${fs.path}:${c.zst.size}`)
    fs.zstDone = { size: c.zst.size, mtimeMs: c.zst.mtimeMs, plain: c.size }
    this.save(fs)
    void this.persist()
    this.closeCache(fs)
  }
  private closeCache(fs: FileState) {
    const c = fs.cache
    if (!c) return
    fs.cache = undefined
    fs.gen++; fs.tailer = undefined
    this.openZst.delete(fs)
    try { rmSync(c.path, { force: true }) } catch { /* ignore */ }
    this.handOnSlot()
  }
  private handOnSlot() {
    if (!this.running) return
    const next = this.waitingZst.values().next().value
    if (next) { this.waitingZst.delete(next); this.kickFile(next) }
  }

  // ---------- loop ----------
  start() {
    if (this.running) return
    this.running = true
    this.stopped = false
    this.clearCacheDir(this.o.cacheDir) // copies left by a crash
    this.schedule(0)
  }
  async stop(): Promise<void> {
    this.running = false
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.roomTimer) { clearInterval(this.roomTimer); this.roomTimer = undefined }
    this.roomWaiters.clear()
    for (const fs of this.files.values()) {
      fs.watcher?.close(); fs.watcher = undefined
      if (fs.quietTimer) { clearTimeout(fs.quietTimer); fs.quietTimer = undefined }
      this.closeCache(fs)
    }
    this.waitingZst.clear()
    if (this.cacheRoot) {
      this.clearCacheDir(this.cacheRoot)
      if (this.ownsCacheRoot) { try { rmdirSync(this.cacheRoot) } catch { /* not empty or gone */ } this.cacheRoot = undefined; this.ownsCacheRoot = false }
    }
    await this.persist()
  }
  /** Force pending checkpoints to disk. */
  async flush() { await this.persist() }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.tick().catch(() => {}).finally(() => { if (this.running && !this.timer) this.schedule(this.o.intervalMs ?? 2000) })
    }, ms)
  }
  /** Tail one file soon (window freed by an ack, fs.watch change, resume). Coalesced per file. */
  private kickFile(fs: FileState) {
    if (!this.running || fs.queued) return
    fs.queued = true
    fs.chain = fs.chain.then(() => { fs.queued = false; return this.tailOne(fs) }).catch(() => {})
  }
  private runFile(fs: FileState): Promise<void> {
    fs.chain = fs.chain.then(() => this.tailOne(fs)).catch(() => {})
    return fs.chain
  }

  /** One pass: discovery (when due), then every bound transcript. Resolves after a full pass that began after the call. */
  async tick(): Promise<void> {
    while (this.ticking) await this.ticking.catch(() => {})
    this.ticking = this.tickNow().finally(() => { this.ticking = undefined })
    return this.ticking
  }
  private async tickNow() {
    if (Date.now() - this.lastDiscover >= (this.o.discoverEveryMs ?? 30_000)) {
      this.lastDiscover = Date.now()
      await this.discover()
    }
    for (const [key, { threadId, native }] of [...this.bound.entries()]) {
      if (!this.isOnline()) break
      if (native.path) await this.runFile(this.attach(threadId, native))
      for (const x of this.known.get(key)?.extraFiles ?? []) {
        if (!this.isOnline() || this.bound.get(key)?.threadId !== threadId) break
        await this.runFile(this.attach(threadId, native, true, x))
      }
    }
    this.updateWatches()
    await this.persist()
  }

  async discover() {
    for (const d of this.o.drivers) {
      if (d.kind === 'server') continue
      let found: Awaited<ReturnType<HarnessDriver['discover']>> = []
      try { if (!(await d.available())) continue; found = await d.discover() } catch { continue }
      for (const f of found) {
        const k = Mirror.key(f.native)
        const archived = f.archived === true
        const prev = this.known.get(k)
        if (!prev && !this.bound.has(k) && this.o.deferNew?.(f.native.harness)) continue // see deferNew
        this.known.set(k, { ...f, archived }) // extraFiles may change alone (a new subagent file): the next pass attaches it
        if (prev && prev.updatedAt === f.updatedAt && prev.title === f.title && prev.archived === archived && prev.native.path === f.native.path) continue
        const b = this.bound.get(k)
        // a path first learned, or a new folder (Codex moves a rollout when it is archived or unarchived)
        if (b && f.native.path && (!b.native.path || plainPathOf(b.native.path) !== plainPathOf(f.native.path))) {
          b.native = { ...b.native, path: f.native.path }
          this.attach(b.threadId, b.native)
        }
        this.o.send({ t: 'native_discovered', native: f.native, title: f.title, updatedAt: f.updatedAt, archived, threadId: b?.threadId })
      }
    }
  }

  private tailerFor(fs: FileState): JsonlTailer {
    if (!fs.tailer) {
      const cap = Math.max(64 * 1024, this.o.maxChunkBytes ?? 256 * 1024)
      fs.tailer = new JsonlTailer(this.readPath(fs), { startOffset: fs.next, inode: fs.src === 'zst' ? undefined : fs.inode, useWatch: false, chunkSize: cap, maxLinesPerBatch: 2000 })
      fs.tailer.on('error', () => {})
    }
    return fs.tailer
  }

  private async tailOne(fs: FileState) {
    if (this.files.get(fs.path) !== fs) return
    const conv = this.o.converter ?? markerConverter
    const cap = Math.max(1, this.o.maxChunkBytes ?? 256 * 1024)
    const windowBytes = Math.max(1, this.o.maxInFlightBytes ?? 4 * 1024 * 1024)
    for (let guard = 0; guard < 256; guard++) {
      if (fs.diverged || !this.isOnline() || this.files.get(fs.path) !== fs) return
      if (this.quiet(fs)) { this.later(fs, fs.quietUntil! - Date.now()); return }
      if (fs.next - fs.acked >= windowBytes) return // wait for raw_ack
      if (this.congested()) { this.waitForRoom(fs); return } // the socket has not sent what is queued yet
      if (!(await this.prepareSource(fs))) return
      if (fs.diverged || !this.isOnline() || this.files.get(fs.path) !== fs) return
      const gen = fs.gen
      const t = this.tailerFor(fs)
      let batch: Awaited<ReturnType<JsonlTailer['readAvailable']>>
      try { batch = await t.readAvailable(1) } catch { if (fs.gen === gen) fs.tailer = undefined; return } // ~one read chunk per batch
      if (fs.gen !== gen || fs.tailer !== t) return // rewound / reconnected meanwhile: discard
      if (batch.reset && this.onReset(fs, t, batch.reset)) continue // waiting out answers for the old content
      if (fs.src === 'plain' && t.inode !== undefined && t.inode !== fs.inode) { fs.inode = t.inode; this.save(fs) }
      const all = batch.lines
      if (!all.length) {
        // the hub has confirmed the whole rewritten file
        if (fs.verify && fs.acked > 0 && fs.next === fs.acked) { fs.verify = false; this.save(fs) }
        // a decompressed copy is fully confirmed: done with it
        if (fs.cache && fs.next === fs.acked && fs.acked + t.pendingBytes >= fs.cache.size) this.finishCache(fs, t.pendingBytes)
        return
      }
      if (all[0]!.offset !== fs.next) { fs.gen++; fs.tailer = undefined; return } // defensive: never send out of order
      fs.lastActive = Date.now()
      // Exact bytes for raw chunks (the tailer strips \r); split so each chunk is <= cap (but >= one line).
      const base = all[0]!.offset, last = all[all.length - 1]!.endOffset
      let bytes: Buffer
      try { bytes = await readRange(this.readPath(fs), base, last) } catch { fs.gen++; fs.tailer = undefined; return }
      if (fs.gen !== gen) return
      if (bytes.length !== last - base) { fs.gen++; fs.tailer = undefined; return } // shrank between reads: the tailer sees it next
      let i = 0
      while (i < all.length) {
        // Checked right before each send, in the same synchronous step: files started together (a welcome kicks them
        // all) each see what the others queued, so the backlog overshoots the cap by at most one chunk.
        const full = i > 0 && fs.next - fs.acked >= windowBytes
        if (full || this.congested()) { // the rest is re-read later
          if (!full) this.waitForRoom(fs)
          fs.gen++; fs.tailer = undefined; return
        }
        let j = i + 1
        while (j < all.length && all[j]!.endOffset - all[i]!.offset <= cap) j++
        const lines = all.slice(i, j)
        const from = lines[0]!.offset, to = lines[lines.length - 1]!.endOffset
        const events = this.eventsFor(fs, conv, lines)
        // Events go first: the hub handles a daemon's frames in order, so a raw_ack for this chunk also
        // means its events were processed (stored, or dropped as duplicate keys).
        if (events.length && this.o.send({ t: 'events', threadId: fs.threadId, events }) === false) { fs.gen++; fs.tailer = undefined; return }
        if (this.o.send({ t: 'raw', chunk: { threadId: fs.threadId, file: fs.file, startOffset: this.toHub(fs, from), data: bytes.subarray(from - base, to - base).toString('utf8') } }) === false) { fs.gen++; fs.tailer = undefined; return }
        fs.next = to
        fs.sentEnds.push(to)
        i = j
      }
    }
  }

  private eventsFor(fs: FileState, conv: Converter, lines: { line: string; offset: number }[]): WireEvent[] {
    if (fs.extra || this.o.suppressEvents?.(fs.threadId)) return []
    const floor = fs.floor ?? 0
    const fresh = lines.filter((l) => l.offset >= floor && l.line.trim()).map((l) => ({ line: l.line, offset: this.toHub(fs, l.offset) }))
    if (!fresh.length) return []
    const chunkStart = this.toHub(fs, lines[0]!.offset)
    const n = new Map<number, number>()
    const at = new Date().toISOString()
    // Stable idempotency key per event: "<file>@<hub offset of its line>#<index among that line's events>".
    return conv.convert(fs.native.harness, fresh).map((e) => {
      const off = e.nativeOffset ?? chunkStart
      const k = n.get(off) ?? 0
      n.set(off, k + 1)
      const ev: WireEvent = { at: e.at ?? at, body: e.body, key: `${fs.file}@${off}#${k}` }
      if (e.nativeOffset !== undefined) ev.nativeOffset = e.nativeOffset
      return ev
    })
  }

  /** The file was truncated / replaced / removed. Returns true when the batch must be discarded (quiet period). */
  private onReset(fs: FileState, t: JsonlTailer, r: TailReset): boolean {
    this.log(`mirror: ${fs.path} was ${r.reason} (had ${r.previousOffset} bytes); mirroring it again from 0, the hub compares what it already holds`)
    const inFlight = fs.next > fs.acked
    fs.acked = 0; fs.next = 0; fs.sentEnds = []
    fs.base = undefined; fs.floor = undefined; fs.verify = true; fs.rewoundTo = undefined
    fs.inode = t.inode
    this.save(fs)
    if (!inFlight) return false
    // Answers to chunks of the old content may still arrive and would be read as answers about the new one.
    fs.quietUntil = Date.now() + (this.o.resetQuietMs ?? RESET_QUIET_MS)
    this.setNext(fs, 0)
    return true
  }
  // ---------- send backlog (memory cap) ----------
  private maxBacklog() { return this.o.maxBacklogBytes ?? 16 * 1024 * 1024 }
  private congested(): boolean {
    if (!this.o.backlog) return false
    return this.o.backlog() >= this.maxBacklog()
  }
  /** Files resume in the order they stopped, a few per check, once the backlog is under half the cap. */
  private waitForRoom(fs: FileState) {
    this.roomWaiters.add(fs)
    if (this.roomTimer || !this.running) return
    this.roomTimer = setInterval(() => {
      if (!this.running || !this.roomWaiters.size) { clearInterval(this.roomTimer); this.roomTimer = undefined; return }
      if ((this.o.backlog?.() ?? 0) >= this.maxBacklog() / 2) return
      for (const f of [...this.roomWaiters].slice(0, 8)) { this.roomWaiters.delete(f); this.kickFile(f) }
    }, 25)
    this.roomTimer.unref?.()
  }
  /** Waiting for room in the send backlog (tests, diagnostics). */
  get waitingForRoom() { return this.roomWaiters.size }

  private later(fs: FileState, ms: number) {
    if (fs.quietTimer) return
    fs.quietTimer = setTimeout(() => { fs.quietTimer = undefined; this.kickFile(fs) }, Math.max(1, ms))
    fs.quietTimer.unref?.()
  }

  /** fs.watch the most recently active files (bounded: one fd each on macOS) so their new lines go out at once. */
  private updateWatches() {
    if (this.o.useWatch === false || !this.running) return
    const now = Date.now()
    const hot = new Set([...this.files.values()].filter((f) => !f.diverged && f.lastActive && now - f.lastActive < HOT_MS)
      .sort((a, b) => b.lastActive - a.lastActive).slice(0, Math.max(0, this.o.maxWatched ?? 64)))
    for (const f of this.files.values()) {
      if (!hot.has(f) || f.src === 'zst') { f.watcher?.close(); f.watcher = undefined; continue } // a compressed file only changes when Codex rewrites it
      if (f.watcher) continue
      try {
        const w = fsWatch(f.path, { persistent: false }, (ev) => {
          if (ev === 'rename') { w.close(); if (f.watcher === w) f.watcher = undefined } // replaced: re-attached next tick
          this.kickFile(f)
        })
        w.on('error', () => { w.close(); if (f.watcher === w) f.watcher = undefined })
        f.watcher = w
      } catch { /* unsupported or gone: polling covers it */ }
    }
  }

  private async persist() {
    try { await this.ck.flush() } catch {}
  }
}

async function readRange(path: string, from: number, to: number): Promise<Buffer> {
  const fh = await fsp.open(path, 'r')
  try {
    const buf = Buffer.alloc(to - from)
    const { bytesRead } = await fh.read(buf, 0, buf.length, from)
    return buf.subarray(0, bytesRead)
  } finally { await fh.close() }
}

export function rawFileName(n: NativeRef): string {
  return n.path ? basename(plainPathOf(n.path)) : `${n.nativeId}.jsonl`
}
