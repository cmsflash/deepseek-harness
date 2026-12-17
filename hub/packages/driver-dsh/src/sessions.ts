// Read DSH session logs from disk for discover(): the dsh-session-persistence-jsonl layout
//   <root>/--<normalized-cwd>--/<encoded-id>/session.jsonl.zstd   (default: one zstd frame per append batch)
//   <root>/--<normalized-cwd>--/<encoded-id>/session.jsonl        (compression: 'none')
// The first logical line is the SessionHeader {type:'session', version, id, cwd?, createdAt, parentSession?, ...}.
// Node's zstd decoder stops after the first frame, so frames are split (packages/tail/src/zstd.ts, RFC 8878 headers).
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { scanZstdFrames } from '../../tail/src/zstd.ts'

export { scanZstdFrames, type FrameRange } from '../../tail/src/zstd.ts'

/** Decode the logical JSONL lines of a session log, stopping once `maxPlainBytes` of text was produced. */
export function decodeSessionLines(buf: Buffer, compressed: boolean, maxPlainBytes = 64 << 20): string[] {
  const lines: string[] = []
  let total = 0
  const push = (text: string) => {
    for (const l of text.split('\n')) if (l.trim()) lines.push(l)
  }
  if (!compressed) {
    // A torn final line (no trailing newline) is dropped, as the backend does.
    const text = buf.subarray(0, Math.min(buf.length, maxPlainBytes)).toString('utf8')
    const lastNl = text.lastIndexOf('\n')
    push(lastNl < 0 ? '' : text.slice(0, lastNl))
    return lines
  }
  for (const f of scanZstdFrames(buf).frames) {
    let plain: Buffer
    try { plain = zstdDecompressSync(buf.subarray(f.start, f.end)) } catch { break } // corrupt frame: stop here
    push(plain.toString('utf8'))
    total += plain.length
    if (total >= maxPlainBytes) break
  }
  return lines
}

export interface DshSessionInfo {
  id: string
  cwd?: string
  createdAt?: string
  parentSession?: string
  delegationDepth?: number
  title: string
  path: string
  compressed: boolean
  size: number
  mtimeMs: number
}

const clip = (s: string, n = 80) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n - 1) + '…' : one
}

/** Header + title from decoded lines. Title: last `session/title`, else the first user prompt, else a fallback. */
export function sessionInfoFromLines(lines: string[], meta: { path: string; compressed: boolean; size: number; mtimeMs: number }): DshSessionInfo | undefined {
  let header: any
  try { header = JSON.parse(lines[0] ?? '') } catch { return undefined }
  if (header?.type !== 'session' || typeof header.id !== 'string') return undefined
  let title: string | undefined
  let firstPrompt: string | undefined
  for (const line of lines.slice(1)) {
    // Cheap prefilter: most lines are chunk rows.
    if (!line.includes('"session/title"') && (firstPrompt !== undefined || !line.includes('"user/message"'))) continue
    let ev: any
    try { ev = JSON.parse(line) } catch { continue }
    if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) title = ev.data.title
    else if (ev?.type === 'user/message' && firstPrompt === undefined && ev.data?.source?.kind === 'user' && Array.isArray(ev.data.content)) {
      const text = ev.data.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join(' ')
      if (text.trim()) firstPrompt = text
    }
  }
  return {
    id: header.id,
    ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
    ...(typeof header.createdAt === 'string' ? { createdAt: header.createdAt } : typeof header.createdAt === 'number' ? { createdAt: new Date(header.createdAt).toISOString() } : {}),
    ...(header.parentSession !== undefined ? { parentSession: String(header.parentSession) } : {}),
    ...(typeof header.delegationDepth === 'number' ? { delegationDepth: header.delegationDepth } : {}),
    title: clip(title ?? firstPrompt ?? `DSH session ${header.id.slice(0, 12)}`),
    ...meta,
  }
}

export interface ScanOptions {
  /** Files larger than this are read only up to this many bytes (header and early title). Default 32 MiB. */
  maxReadBytes?: number
}

async function readHead(path: string, n: number): Promise<Buffer> {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(n)
    const { bytesRead } = await fh.read(buf, 0, n, 0)
    return buf.subarray(0, bytesRead)
  } finally { await fh.close() }
}

/** Cache keyed by path: re-decode only when size or mtime changed. */
export class SessionScanner {
  private cache = new Map<string, DshSessionInfo>()
  private opts: ScanOptions
  constructor(opts: ScanOptions = {}) { this.opts = opts }

  async info(path: string, compressed: boolean): Promise<DshSessionInfo | undefined> {
    let st
    try { st = await stat(path) } catch { this.cache.delete(path); return undefined }
    const hit = this.cache.get(path)
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit
    const cap = this.opts.maxReadBytes ?? 32 << 20
    let buf: Buffer
    try { buf = await readHead(path, Math.min(st.size, cap)) } catch { return undefined }
    let info: DshSessionInfo | undefined
    try { info = sessionInfoFromLines(decodeSessionLines(buf, compressed), { path, compressed, size: st.size, mtimeMs: st.mtimeMs }) } catch { info = undefined }
    if (info) this.cache.set(path, info)
    else this.cache.delete(path)
    return info
  }

  /** Every readable session log under `root` (both encodings), newest first. Missing root -> []. */
  async scan(root: string): Promise<DshSessionInfo[]> {
    let projects
    try { projects = await readdir(root, { withFileTypes: true }) } catch { return [] }
    const out: DshSessionInfo[] = []
    for (const p of projects) {
      if (!p.isDirectory()) continue
      let sessions
      try { sessions = await readdir(join(root, p.name), { withFileTypes: true }) } catch { continue }
      for (const s of sessions) {
        if (!s.isDirectory()) continue
        const dir = join(root, p.name, s.name)
        for (const [file, compressed] of [['session.jsonl.zstd', true], ['session.jsonl', false]] as const) {
          const info = await this.info(join(dir, file), compressed)
          if (info) out.push(info)
        }
      }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  }
}
