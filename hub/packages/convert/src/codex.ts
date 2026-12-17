// Codex rollout JSONL (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) -> normalized events.
import type { ContentBlock, EventBody, ModelSelection, Usage } from '@hub/protocol'
import { safeJson, type ParsedEvent } from './claude.ts'

export interface CodexMeta { id?: string; cwd?: string; cliVersion?: string; modelProvider?: string; model?: string; title?: string }

const CONTEXT_PREFIXES = ['<environment_context', '<user_instructions', '# AGENTS.md', '<permissions', '<collaboration_mode', '<turn_aborted']

function outputText(o: unknown): { text: string; isError?: boolean } {
  if (typeof o === 'string') {
    const j = safeJson(o) as any
    if (j && typeof j === 'object' && typeof j.output === 'string') return { text: j.output, ...(j.metadata?.exit_code ? { isError: true } : {}) }
    return { text: o }
  }
  if (Array.isArray(o)) return { text: o.map((b: any) => (typeof b === 'string' ? b : b?.text ?? (b?.type?.includes('image') ? '[image]' : ''))).filter(Boolean).join('\n') }
  if (o && typeof o === 'object') {
    const x = o as any
    const inner = x.content ?? x.output
    const r = inner !== undefined ? outputText(inner) : { text: JSON.stringify(o) }
    return x.success === false ? { text: r.text, isError: true } : r
  }
  return { text: o == null ? '' : String(o) }
}

function parseArgs(a: unknown): unknown {
  if (typeof a !== 'string') return a ?? {}
  const j = safeJson(a)
  return j === undefined ? a : j
}

export interface CodexParseState { model?: string; provider?: string; usage?: Usage; turnId?: string }

/** Convert one rollout record. Pass a state object to track model/usage across lines (createCodexParser does this). */
export function codexRecordToEvents(rec: any, st: CodexParseState = {}): EventBody[] {
  if (!rec || typeof rec !== 'object') return []
  const type = rec.type
  const p = rec.payload ?? {}
  if (type === 'session_meta') { if (p.model_provider) st.provider = p.model_provider; return [] }
  if (type === 'turn_context') {
    if (p.model && p.model !== st.model) {
      const first = st.model === undefined
      st.model = p.model
      const model: ModelSelection = { providerId: st.provider ?? 'openai', model: p.model, ...(p.effort ? { effort: p.effort } : {}) }
      return first ? [] : [{ kind: 'model_changed', model }]
    }
    return []
  }
  if (type === 'compacted') return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: '[conversation compacted]' + (p.message ? `\n${p.message}` : '') }] }]
  if (type === 'event_msg') {
    switch (p.type) {
      case 'task_started': st.turnId = p.turn_id; st.usage = undefined; return [{ kind: 'turn_start', turnId: String(p.turn_id ?? '') }]
      case 'task_complete': return [{ kind: 'turn_end', turnId: String(p.turn_id ?? st.turnId ?? ''), status: 'completed', ...(st.usage ? { usage: st.usage } : {}) }]
      case 'turn_aborted': return [{ kind: 'turn_end', turnId: String(p.turn_id ?? st.turnId ?? ''), status: 'interrupted' }]
      case 'error': return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: `Error: ${p.message ?? ''}` }] }]
      case 'token_count': {
        const u = p.info?.last_token_usage ?? p.info?.total_token_usage
        if (u) st.usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadTokens: u.cached_input_tokens }
        return []
      }
      default: return [] // user_message/agent_message duplicate response_item messages
    }
  }
  if (type !== 'response_item') return []
  const model: ModelSelection | undefined = st.model ? { providerId: st.provider ?? 'openai', model: st.model } : undefined
  switch (p.type) {
    case 'message': {
      const role = p.role
      if (role !== 'user' && role !== 'assistant') return [] // developer/system prompts
      const blocks: ContentBlock[] = []
      const parts = typeof p.content === 'string' ? [{ type: 'input_text', text: p.content }] : (p.content ?? [])
      for (const c of parts as any[]) {
        if (c?.type === 'input_text' || c?.type === 'output_text' || c?.type === 'text') { if (c.text) blocks.push({ type: 'text', text: c.text }) }
        else if (c?.type === 'input_image') blocks.push({ type: 'image', mediaType: 'image/*', dataRef: String(c.image_url ?? '').slice(0, 200) })
        else if (c?.type === 'refusal') blocks.push({ type: 'text', text: c.refusal ?? '' })
      }
      if (!blocks.length) return []
      if (role === 'user') {
        const allCtx = blocks.every((b) => b.type === 'text' && CONTEXT_PREFIXES.some((x) => b.text.trimStart().startsWith(x)))
        return [{ kind: 'message', role: allCtx ? 'system' : 'user', content: blocks }]
      }
      return [{ kind: 'message', role: 'assistant', content: blocks, ...(model ? { model } : {}) }]
    }
    case 'reasoning': {
      const texts = [...(p.summary ?? []), ...(p.content ?? [])].map((s: any) => s?.text).filter(Boolean)
      return texts.length ? [{ kind: 'message', role: 'assistant', content: [{ type: 'thinking', text: texts.join('\n') }], ...(model ? { model } : {}) }] : []
    }
    case 'function_call':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: String(p.call_id ?? p.id ?? ''), name: String(p.name ?? ''), input: parseArgs(p.arguments) }], ...(model ? { model } : {}) }]
    case 'custom_tool_call':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: String(p.call_id ?? p.id ?? ''), name: String(p.name ?? ''), input: p.input ?? '' }], ...(model ? { model } : {}) }]
    case 'local_shell_call':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: String(p.call_id ?? p.id ?? ''), name: 'local_shell', input: p.action ?? {} }], ...(model ? { model } : {}) }]
    case 'web_search_call':
      return [{ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: String(p.id ?? p.call_id ?? 'ws'), name: 'web_search', input: p.action ?? {} }], ...(model ? { model } : {}) }]
    case 'function_call_output':
    case 'custom_tool_call_output':
    case 'local_shell_call_output': {
      const o = outputText(p.output)
      return [{ kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: String(p.call_id ?? ''), content: o.text, ...(o.isError ? { isError: true } : {}) }] }]
    }
    case 'compaction':
      return [{ kind: 'message', role: 'system', content: [{ type: 'text', text: '[conversation compacted]' }] }]
    default: return []
  }
}

/** Stateless single-line parse (no model tracking). */
export function parseCodexLine(line: string, _offset = 0): EventBody[] {
  return codexRecordToEvents(safeJson(line))
}

export function codexMeta(rec: any): CodexMeta {
  if (rec?.type === 'session_meta') {
    const p = rec.payload ?? {}
    return { id: p.id ?? p.session_id, cwd: p.cwd, cliVersion: p.cli_version, modelProvider: p.model_provider }
  }
  if (rec?.type === 'turn_context' && rec.payload?.model) return { model: rec.payload.model, cwd: rec.payload.cwd }
  if (rec?.type === 'event_msg' && rec.payload?.type === 'thread_name_updated' && rec.payload.thread_name) return { title: rec.payload.thread_name }
  return {}
}

/** Stateful parser: tracks model/provider/usage across lines and collects meta. */
export function createCodexParser() {
  const st: CodexParseState = {}
  const meta: CodexMeta = {}
  return {
    meta,
    state: st,
    line(line: string, offset = 0): ParsedEvent[] {
      const rec = safeJson(line) as any
      if (!rec || typeof rec !== 'object') return []
      for (const [k, v] of Object.entries(codexMeta(rec))) if (v !== undefined) (meta as any)[k] = v
      return codexRecordToEvents(rec, st).map((body) => ({ body, at: rec.timestamp, nativeOffset: offset }))
    },
  }
}

export function codexTranscriptToEvents(text: string): { events: ParsedEvent[]; meta: CodexMeta } {
  const p = createCodexParser()
  const events: ParsedEvent[] = []
  let off = 0
  for (const line of text.split('\n')) { events.push(...p.line(line, off)); off += Buffer.byteLength(line, 'utf8') + 1 }
  return { events, meta: p.meta }
}
