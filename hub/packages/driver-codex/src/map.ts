// Map codex app-server ThreadItems / notifications to hub EventBody values.
import type { ContentBlock, EventBody, Usage } from '@hub/protocol'

const text = (t: string): ContentBlock => ({ type: 'text', text: t })

function userContent(content: any[] | undefined): ContentBlock[] {
  const out: ContentBlock[] = []
  for (const c of content ?? []) {
    if (c?.type === 'text' && typeof c.text === 'string') out.push(text(c.text))
    else if (c?.type === 'localImage') out.push(text(`[image: ${c.path}]`))
    else if (c?.type === 'image') out.push(text('[image]'))
  }
  return out
}

/** Map a started ThreadItem (item/started). Only tool-like items produce an event at start. */
export function mapItemStarted(item: any): EventBody[] {
  switch (item?.type) {
    case 'commandExecution':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: item.id, name: 'shell', input: { command: item.command, cwd: item.cwd } }] }]
    case 'fileChange':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: item.id, name: 'apply_patch', input: { changes: item.changes } }] }]
    case 'mcpToolCall':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: item.id, name: `mcp.${item.server}.${item.tool}`, input: item.arguments }] }]
    case 'dynamicToolCall':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: item.id, name: String(item.tool ?? 'dynamic'), input: item.arguments }] }]
    case 'webSearch':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: item.id, name: 'web_search', input: { query: item.query } }] }]
    default:
      return []
  }
}

function stringify(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') return v
  try { return JSON.stringify(v) } catch { return String(v) }
}

/**
 * Map a completed ThreadItem (item/completed, or an item inside thread/read turns).
 * `withToolUse`: also emit the tool_use (used for history replay where there was no item/started).
 */
export function mapItemCompleted(item: any, opts: { withToolUse?: boolean; includeUser?: boolean; deltaText?: string } = {}): EventBody[] {
  const pre = opts.withToolUse ? mapItemStarted(item) : []
  const result = (content: string, isError: boolean): EventBody[] => [
    ...pre,
    { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: item.id, content, isError: isError || undefined }] },
  ]
  switch (item?.type) {
    case 'userMessage':
      return opts.includeUser ? [{ kind: 'message', role: 'user', content: userContent(item.content) }] : []
    case 'agentMessage': {
      const t = typeof item.text === 'string' && item.text ? item.text : opts.deltaText ?? ''
      return t ? [{ kind: 'message', role: 'assistant', content: [text(t)] }] : []
    }
    case 'plan':
      return item.text ? [{ kind: 'message', role: 'assistant', content: [text(item.text)] }] : []
    case 'reasoning': {
      const parts = [...(item.summary ?? []), ...(item.content ?? [])].filter((s: unknown) => typeof s === 'string' && s)
      const t = parts.length ? parts.join('\n\n') : opts.deltaText ?? ''
      return t ? [{ kind: 'message', role: 'assistant', content: [{ type: 'thinking', text: t }] }] : []
    }
    case 'commandExecution':
      return result(item.aggregatedOutput ?? (item.status === 'declined' ? 'declined' : ''), item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0))
    case 'fileChange':
      return result((item.changes ?? []).map((c: any) => `${c.kind?.type ?? c.kind ?? 'update'} ${c.path}`).join('\n') || item.status, item.status !== 'completed')
    case 'mcpToolCall':
      return result(item.error ? stringify(item.error) : stringify(item.result), item.status === 'failed' || !!item.error)
    case 'dynamicToolCall':
      return result(stringify(item.contentItems ?? item.result ?? ''), item.status === 'failed' || item.success === false)
    case 'webSearch':
      return result(stringify(item.results ?? item.action ?? ''), false)
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return item.review ? [{ kind: 'message', role: 'assistant', content: [text(String(item.review))] }] : []
    case 'contextCompaction':
      return [{ kind: 'state', state: 'running', detail: 'context compacted' }]
    default:
      return []
  }
}

export function mapUsage(tokenUsage: any): Usage | undefined {
  const b = tokenUsage?.last ?? tokenUsage?.total
  if (!b) return undefined
  return { inputTokens: b.inputTokens, outputTokens: b.outputTokens, cacheReadTokens: b.cachedInputTokens }
}

/**
 * Usage of a whole turn from its `thread/tokenUsage/updated` notifications. Each one carries `last` (the latest
 * model call) and `total` (thread cumulative), and a turn with tool calls makes several calls, so `last` alone
 * under-counts. Turn usage = latest.total - (first.total - first.last), i.e. the total minus what the thread had
 * used before the turn's first call. Falls back to mapUsage(latest) when the totals are missing.
 */
export function mapTurnUsage(first: any, latest: any): Usage | undefined {
  const lt = latest?.total, ft = first?.total, fl = first?.last
  const num = (o: any) => o && typeof o.inputTokens === 'number' && typeof o.outputTokens === 'number'
  if (!num(lt) || !num(ft) || !num(fl)) return mapUsage(latest)
  const d = (k: string) => (lt[k] ?? 0) - ((ft[k] ?? 0) - (fl[k] ?? 0))
  return { inputTokens: d('inputTokens'), outputTokens: d('outputTokens'), cacheReadTokens: d('cachedInputTokens') }
}

/**
 * Readable text of a TurnError. Upstream API failures arrive as the raw JSON body in `message`
 * (e.g. `{"type":"error","status":400,"error":{"message":"The 'x' model is not supported ...","code":"model_not_found"}}`);
 * those become "<message> (<code>)". Anything else is returned as is.
 */
export function turnErrorText(err: any): string | undefined {
  const m = err?.message
  if (typeof m !== 'string' || !m) return undefined
  if (!m.trimStart().startsWith('{')) return m
  try {
    const j = JSON.parse(m)
    const inner = j?.error?.message ?? j?.message
    if (typeof inner !== 'string' || !inner) return m
    const code = j?.error?.code ?? j?.code
    return typeof code === 'string' && code ? `${inner} (${code})` : inner
  } catch { return m }
}

export function mapTurnStatus(s: string | undefined): 'completed' | 'interrupted' | 'error' {
  return s === 'completed' ? 'completed' : s === 'interrupted' ? 'interrupted' : 'error'
}

/** Convert a thread/read (includeTurns) Thread into normalized events (history import). */
export function threadToEvents(thread: any): EventBody[] {
  const out: EventBody[] = []
  for (const turn of thread?.turns ?? []) {
    out.push({ kind: 'turn_start', turnId: turn.id })
    for (const item of turn.items ?? []) out.push(...mapItemCompleted(item, { withToolUse: true, includeUser: true }))
    if (turn.status !== 'inProgress') out.push({ kind: 'turn_end', turnId: turn.id, status: mapTurnStatus(turn.status), error: turnErrorText(turn.error) })
  }
  return out
}

/** Hub ContentBlock[] -> codex UserInput[]. */
export function toUserInput(blocks: ContentBlock[]): any[] {
  const out: any[] = []
  for (const b of blocks) {
    if (b.type === 'text') out.push({ type: 'text', text: b.text, text_elements: [] })
    else if (b.type === 'image') {
      // dataRef is a blob id; the daemon may have resolved it to a local path or data URL.
      if (b.dataRef.startsWith('data:')) out.push({ type: 'image', url: b.dataRef })
      else if (b.dataRef.startsWith('/')) out.push({ type: 'localImage', path: b.dataRef })
      else out.push({ type: 'text', text: `[image ${b.dataRef}]`, text_elements: [] })
    } else if (b.type === 'tool_result') out.push({ type: 'text', text: b.content, text_elements: [] })
  }
  return out
}
