// normalized events -> minimal Claude Code JSONL transcript that `claude --resume <sessionId>` can load.
import { randomUUID } from 'node:crypto'
import type { ContentBlock, EventBody, ThreadEvent } from '@hub/protocol'

export interface ToClaudeOptions {
  sessionId: string
  cwd: string
  version?: string // Claude Code version string stamped on records
  gitBranch?: string
  title?: string // appended as a custom-title record
  startTime?: string | Date // timestamps for events without `at`
  uuid?: () => string // id generator (tests)
  /** 'auto' (default): tool calls structured only for Claude Code tool names / mcp__*; others rendered as text. */
  toolMode?: 'auto' | 'structured' | 'text'
  defaultModel?: string
}

export const CLAUDE_CODE_TOOLS = new Set([
  'Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS',
  'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'ExitPlanMode', 'Skill', 'SlashCommand', 'ToolSearch', 'AskUserQuestion',
])

type In = EventBody | ThreadEvent | { body: EventBody; at?: string }
const bodyOf = (e: In): EventBody => ('body' in e ? e.body : e)
const atOf = (e: In): string | undefined => ('body' in e ? (e as any).at : undefined)
const sanitizeId = (s: string) => (s.replace(/[^a-zA-Z0-9_-]/g, '_') || 'toolu_x').slice(0, 64)
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `… [${s.length - n} more chars]` : s)
const inputStr = (i: unknown) => (typeof i === 'string' ? i : JSON.stringify(i))

export function toClaudeJsonl(events: In[], opts: ToClaudeOptions): string {
  const gen = opts.uuid ?? randomUUID
  const base = opts.startTime ? new Date(opts.startTime).getTime() : Date.now()
  let tick = 0
  const version = opts.version ?? '2.0.0'
  const lines: string[] = []
  let parent: string | null = null
  let lastAt = new Date(base).toISOString()
  const structured = (name: string) => opts.toolMode === 'structured' || (opts.toolMode !== 'text' && (CLAUDE_CODE_TOOLS.has(name) || name.startsWith('mcp__')))

  const common = (at?: string) => {
    const parsed = at ? new Date(at) : undefined
    let ts = parsed && !isNaN(parsed.getTime()) ? parsed.toISOString() : new Date(base + tick++).toISOString()
    if (ts < lastAt) ts = lastAt
    lastAt = ts
    const uuid = gen()
    const rec: Record<string, unknown> = { parentUuid: parent, isSidechain: false, userType: 'external', cwd: opts.cwd, sessionId: opts.sessionId, version, ...(opts.gitBranch ? { gitBranch: opts.gitBranch } : {}), uuid, timestamp: ts }
    parent = uuid
    return rec
  }
  // pending structured tool_use ids awaiting a result (Claude API requires results right after tool_use)
  let pending: string[] = []
  const textCalls = new Set<string>() // tool ids rendered as text
  const knownIds = new Set<string>()
  const idMap = new Map<string, string>() // source tool id -> unique written id
  const uniqueId = (raw: string) => {
    let id = sanitizeId(raw)
    for (let n = 2; knownIds.has(id); n++) id = sanitizeId(raw).slice(0, 58) + '_' + n
    knownIds.add(id); idMap.set(raw, id); return id
  }
  const mapped = (raw: string) => idMap.get(raw) ?? sanitizeId(raw)
  let wroteAny = false
  let lastToolOnlyMsgId: string | undefined // consecutive tool_use-only assistant records share message.id so Claude Code merges them

  const pushUser = (content: unknown, at?: string, extra: Record<string, unknown> = {}) => {
    wroteAny = true
    lastToolOnlyMsgId = undefined
    lines.push(JSON.stringify({ ...common(at), type: 'user', message: { role: 'user', content }, ...extra }))
  }
  // real results collected across consecutive tool_result-only events (Codex emits one event per output)
  let resultBuf: any[] = []
  let resultAt: string | undefined
  const flushPending = (at?: string) => {
    if (!pending.length && !resultBuf.length) return
    const all = [...resultBuf, ...pending.map((id) => ({ type: 'tool_result', tool_use_id: id, content: '[no result recorded]', is_error: true }))]
    const when = resultAt ?? at
    resultBuf = []; resultAt = undefined; pending = []
    pushUser(all, when)
  }

  for (const e of events) {
    const b = bodyOf(e)
    const at = atOf(e)
    if (b.kind !== 'message') continue
    if (b.role === 'assistant') {
      const content: any[] = []
      for (const c of b.content) {
        if (c.type === 'text' && c.text) content.push({ type: 'text', text: c.text })
        else if (c.type === 'tool_use') {
          if (structured(c.name)) { const id = uniqueId(c.id); content.push({ type: 'tool_use', id, name: c.name, input: typeof c.input === 'object' && c.input ? c.input : { input: c.input } }); pending.push(id) }
          else { const id = uniqueId(c.id); textCalls.add(id); content.push({ type: 'text', text: `[tool call ${c.name}${c.machineId ? ` on ${c.machineId}` : ''}] ${short(inputStr(c.input), 2000)}` }) }
        } else if (c.type === 'tool_result') content.push({ type: 'text', text: `[tool result] ${short(c.content, 2000)}` })
        else if (c.type === 'image') content.push({ type: 'text', text: `[image ${c.mediaType}]` })
        // thinking dropped: foreign thinking has no valid signature
      }
      if (!content.length) continue
      // results must directly follow; if an assistant message arrives with open tool_use, close them first
      const toolOnly = content.every((x) => x.type === 'tool_use')
      if (resultBuf.length || (pending.length && !toolOnly)) flushPending(at)
      if (!wroteAny) pushUser('[conversation imported]', at, { isMeta: true }) // API history must start with a user turn
      wroteAny = true
      const msgId = pending.length && toolOnly && lastToolOnlyMsgId ? lastToolOnlyMsgId : 'msg_' + gen().replace(/-/g, '').slice(0, 24)
      lastToolOnlyMsgId = toolOnly && content.length ? msgId : undefined
      const model = b.model?.providerId === 'anthropic' ? b.model.model : (opts.defaultModel ?? 'claude-sonnet-5-5')
      lines.push(JSON.stringify({ ...common(at), type: 'assistant', message: { id: msgId, type: 'message', role: 'assistant', model, content, stop_reason: content.some((x) => x.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }))
      continue
    }
    // user / system
    const results: any[] = []
    const rest: any[] = []
    for (const c of b.content) {
      if (c.type === 'tool_result') {
        const id = mapped(c.toolUseId)
        if (pending.includes(id)) { results.push({ type: 'tool_result', tool_use_id: id, content: c.content, ...(c.isError ? { is_error: true } : {}) }); pending = pending.filter((x) => x !== id) }
        else rest.push({ type: 'text', text: `[tool result${textCalls.has(id) ? '' : ` ${c.toolUseId}`}${c.isError ? ' (error)' : ''}] ${short(c.content, 4000)}` })
      } else if (c.type === 'text' && c.text) rest.push({ type: 'text', text: c.text })
      else if (c.type === 'image') rest.push({ type: 'text', text: `[image ${c.mediaType}]` })
    }
    if (results.length) {
      resultBuf.push(...results); resultAt ??= at
      if (!pending.length) flushPending(at) // all open calls answered
    }
    if (rest.length) {
      flushPending(at)
      if (b.role === 'system') pushUser(rest.map((r) => r.text).join('\n'), at, { isMeta: true })
      else pushUser(rest.length === 1 ? rest[0].text : rest, at)
    }
  }
  flushPending()
  if (opts.title) lines.push(JSON.stringify({ type: 'custom-title', customTitle: opts.title, sessionId: opts.sessionId }))
  return lines.length ? lines.join('\n') + '\n' : ''
}
