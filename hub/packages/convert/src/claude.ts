// Claude Code JSONL (~/.claude/projects/<dir>/<session>.jsonl) -> normalized events.
import { createHash } from 'node:crypto'
import type { ContentBlock, EventBody } from '@hub/protocol'

export interface ParsedEvent { body: EventBody; at?: string; nativeOffset?: number; uuid?: string }
export interface ClaudeMeta { title?: string; summary?: string; sessionId?: string; cwd?: string; model?: string; version?: string }

// Loose shape of a Claude Code JSONL record.
export interface ClaudeRecord {
  type?: string
  subtype?: string
  uuid?: string
  parentUuid?: string | null
  logicalParentUuid?: string | null
  isSidechain?: boolean
  isMeta?: boolean
  isCompactSummary?: boolean
  sessionId?: string
  cwd?: string
  version?: string
  timestamp?: string
  message?: { role?: string; content?: unknown; model?: string; id?: string }
  content?: unknown
  summary?: string
  customTitle?: string
  attachment?: { type?: string; prompt?: string; [k: string]: unknown }
  [k: string]: unknown
}

const CHAIN_TYPES = new Set(['user', 'assistant', 'system', 'attachment'])

export function safeJson(line: string): unknown {
  const s = line.trim()
  if (!s) return undefined
  try { return JSON.parse(s) } catch { return undefined }
}

const hashRef = (data: string) => 'sha256:' + createHash('sha256').update(data).digest('hex')

function textOf(c: unknown): string {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c.map((b: any) => {
      if (typeof b === 'string') return b
      if (b?.type === 'text') return b.text ?? ''
      if (b?.type === 'image') return '[image]'
      if (b?.type === 'tool_reference') return `[tool ${b.tool_name ?? ''}]`
      return b?.text ?? ''
    }).filter(Boolean).join('\n')
  }
  if (c && typeof c === 'object' && 'text' in (c as any)) return String((c as any).text)
  return c == null ? '' : JSON.stringify(c)
}

function imageBlock(b: any): ContentBlock {
  const src = b?.source ?? {}
  const data = typeof src.data === 'string' ? src.data : (src.url ?? JSON.stringify(src))
  return { type: 'image', mediaType: src.media_type ?? 'image/png', dataRef: hashRef(data) }
}

/** Convert one parsed Claude record into events (no chain logic). */
export function claudeRecordToEvents(rec: ClaudeRecord): EventBody[] {
  const t = rec.type
  if (t === 'user') {
    const c = rec.message?.content
    if (rec.isCompactSummary) return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: textOf(c) }] }]
    const role = rec.isMeta ? 'system' : 'user'
    if (typeof c === 'string') return c ? [{ kind: 'message', role, content: [{ type: 'text', text: c }] }] : []
    if (!Array.isArray(c)) return []
    const results: ContentBlock[] = []
    const other: ContentBlock[] = []
    for (const b of c as any[]) {
      if (b?.type === 'tool_result') results.push({ type: 'tool_result', toolUseId: String(b.tool_use_id ?? ''), content: textOf(b.content), ...(b.is_error ? { isError: true } : {}) })
      else if (b?.type === 'text') { if (b.text) other.push({ type: 'text', text: b.text }) }
      else if (b?.type === 'image') other.push(imageBlock(b))
      else if (typeof b === 'string') other.push({ type: 'text', text: b })
    }
    const out: EventBody[] = []
    if (results.length) out.push({ kind: 'message', role: 'user', content: results })
    if (other.length) out.push({ kind: 'message', role, content: other })
    return out
  }
  if (t === 'assistant') {
    const c = rec.message?.content
    const blocks: ContentBlock[] = []
    if (typeof c === 'string') { if (c) blocks.push({ type: 'text', text: c }) }
    else if (Array.isArray(c)) {
      for (const b of c as any[]) {
        if (b?.type === 'text') { if (b.text) blocks.push({ type: 'text', text: b.text }) }
        else if (b?.type === 'thinking') { if (b.thinking) blocks.push({ type: 'thinking', text: b.thinking }) }
        else if (b?.type === 'tool_use' || b?.type === 'server_tool_use') blocks.push({ type: 'tool_use', id: String(b.id ?? ''), name: String(b.name ?? ''), input: b.input ?? {} })
        else if (typeof b?.type === 'string' && b.type.endsWith('_tool_result')) blocks.push({ type: 'tool_result', toolUseId: String(b.tool_use_id ?? ''), content: textOf(b.content) })
      }
    }
    if (!blocks.length) return []
    const model = rec.message?.model
    return [{ kind: 'message', role: 'assistant', content: blocks, ...(model && model !== '<synthetic>' ? { model: { providerId: 'anthropic', model } } : {}) }]
  }
  if (t === 'summary' && rec.summary) return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: `Summary: ${rec.summary}` }] }]
  if (t === 'system') {
    const st = rec.subtype
    if (st === 'compact_boundary') return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: '[conversation compacted]' }] }]
    if (st === 'api_error') return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: `API error: ${textOf(rec.content ?? (rec as any).error ?? '')}`.trim() }] }]
    if ((st === 'informational' || st === 'local_command') && typeof rec.content === 'string' && rec.content) return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: rec.content }] }]
    return []
  }
  if (t === 'attachment') {
    const a = rec.attachment
    if (a?.type === 'queued_command' && typeof a.prompt === 'string' && a.prompt) return [{ kind: 'message', role: 'user', content: [{ type: 'text', text: a.prompt }] }]
    return []
  }
  return [] // custom-title, file-history-snapshot, queue-operation, mode, last-prompt, ... carry no events
}

/** Parse one JSONL line. `offset` is its byte offset in the file (kept for API symmetry; see parseClaudeLineDetailed). */
export function parseClaudeLine(line: string, _offset = 0): EventBody[] {
  const rec = safeJson(line)
  if (!rec || typeof rec !== 'object') return []
  return claudeRecordToEvents(rec as ClaudeRecord)
}

export function parseClaudeLineDetailed(line: string, offset = 0): { events: ParsedEvent[]; meta: ClaudeMeta; record?: ClaudeRecord } {
  const rec = safeJson(line) as ClaudeRecord | undefined
  if (!rec || typeof rec !== 'object') return { events: [], meta: {} }
  return { events: claudeRecordToEvents(rec).map((body) => ({ body, at: rec.timestamp, nativeOffset: offset, uuid: rec.uuid })), meta: claudeMeta(rec), record: rec }
}

export function claudeMeta(rec: ClaudeRecord): ClaudeMeta {
  const m: ClaudeMeta = {}
  if (rec.type === 'custom-title' && rec.customTitle) m.title = rec.customTitle
  if (rec.type === 'summary' && rec.summary) m.summary = rec.summary
  if (rec.sessionId) m.sessionId = rec.sessionId
  if (rec.cwd) m.cwd = rec.cwd
  if (rec.version) m.version = rec.version
  if (rec.type === 'assistant' && rec.message?.model && rec.message.model !== '<synthetic>') m.model = rec.message.model
  return m
}

/** Parse a whole transcript text into records (bad lines skipped), with byte offsets. */
export function parseClaudeFile(text: string): { record: ClaudeRecord; offset: number }[] {
  const out: { record: ClaudeRecord; offset: number }[] = []
  let off = 0
  for (const line of text.split('\n')) {
    const r = safeJson(line)
    if (r && typeof r === 'object') out.push({ record: r as ClaudeRecord, offset: off })
    off += Buffer.byteLength(line, 'utf8') + 1
  }
  return out
}

export interface ChainOptions {
  /** Follow logicalParentUuid across compact boundaries so pre-compaction history is included (default true). */
  acrossCompaction?: boolean
  /** Include sidechain records (subagent) when choosing the leaf (default false). */
  includeSidechains?: boolean
}

/**
 * Return the active branch of a Claude transcript: pick the last chain record in file order (the leaf)
 * and walk parentUuid back to the root. Abandoned branches from rewinds/edits are excluded. Records
 * whose parent is missing end the walk. Result is in root -> leaf order.
 */
export function buildClaudeChain<R extends ClaudeRecord>(records: R[], opts: ChainOptions = {}): R[] {
  const across = opts.acrossCompaction ?? true
  const byId = new Map<string, R>()
  let leaf: R | undefined
  for (const r of records) {
    if (!r || !r.uuid || !CHAIN_TYPES.has(r.type ?? '')) continue
    byId.set(r.uuid, r)
    if (r.isSidechain && !opts.includeSidechains) continue
    leaf = r
  }
  const chain: R[] = []
  const seen = new Set<string>()
  let cur = leaf
  while (cur && cur.uuid && !seen.has(cur.uuid)) {
    seen.add(cur.uuid)
    chain.push(cur)
    let p = cur.parentUuid ?? null
    if (!p && across && cur.logicalParentUuid) p = cur.logicalParentUuid
    cur = p ? byId.get(p) : undefined
  }
  return chain.reverse()
}

/** Convenience: full transcript text -> events of the active branch. */
export function claudeTranscriptToEvents(text: string, opts: ChainOptions = {}): { events: ParsedEvent[]; meta: ClaudeMeta } {
  const parsed = parseClaudeFile(text)
  const offsets = new Map(parsed.map((p) => [p.record, p.offset]))
  const meta: ClaudeMeta = {}
  for (const { record } of parsed) {
    const m = claudeMeta(record)
    if (m.title) meta.title = m.title
    if (m.summary) meta.summary = m.summary
    meta.sessionId ??= m.sessionId
    meta.cwd ??= m.cwd
    if (m.version) meta.version = m.version
    if (m.model) meta.model = m.model
  }
  const chain = buildClaudeChain(parsed.map((p) => p.record), opts)
  const events: ParsedEvent[] = []
  for (const r of chain) for (const body of claudeRecordToEvents(r)) events.push({ body, at: r.timestamp, nativeOffset: offsets.get(r), uuid: r.uuid })
  meta.title ??= meta.summary // explicit custom-title wins over auto summary
  return { events, meta }
}

/** Claude Code's project directory name for a cwd ("/a/b.c" -> "-a-b-c"). */
export const claudeProjectDirName = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-')
