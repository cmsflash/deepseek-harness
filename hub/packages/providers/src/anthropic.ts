import type { ContentBlock, ProviderProfile, Usage } from '@hub/protocol'
import type { ClientOptions, ModelClient, StopReason, StreamEvent, StreamRequest } from './types.js'
import { parseSse } from './sse.js'
import { errorEvent, joinUrl, postStream, safeJson } from './common.js'

const BUDGET: Record<string, number> = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32000, max: 64000 }

export function anthropicUrl(baseUrl: string): string {
  return /\/v1\/?$/.test(baseUrl) ? joinUrl(baseUrl, 'messages') : joinUrl(baseUrl, 'v1/messages')
}

async function toAnthropicBlocks(blocks: ContentBlock[], opts: ClientOptions): Promise<unknown[]> {
  const out: unknown[] = []
  for (const b of blocks) {
    switch (b.type) {
      case 'text': if (b.text) out.push({ type: 'text', text: b.text }); break
      case 'thinking': break // no signature in protocol -> cannot replay thinking; drop
      case 'image':
        if (opts.resolveImage) out.push({ type: 'image', source: { type: 'base64', media_type: b.mediaType, data: await opts.resolveImage(b.dataRef, b.mediaType) } })
        else out.push({ type: 'text', text: `[image ${b.dataRef}]` })
        break
      case 'tool_use': out.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input ?? {} }); break
      case 'tool_result': out.push({ type: 'tool_result', tool_use_id: b.toolUseId, content: b.content, ...(b.isError ? { is_error: true } : {}) }); break
    }
  }
  return out
}

export async function buildAnthropicBody(req: StreamRequest, opts: ClientOptions = {}): Promise<Record<string, unknown>> {
  const messages: { role: string; content: unknown[] }[] = []
  for (const m of req.messages) {
    const content = await toAnthropicBlocks(m.content, opts)
    if (!content.length) continue
    const last = messages[messages.length - 1]
    if (last && last.role === m.role) last.content.push(...content) // API requires alternation
    else messages.push({ role: m.role, content })
  }
  // tool_result blocks must lead their user message (API rejects text before them)
  for (const m of messages) if (m.role === 'user') {
    const isTr = (b: unknown) => (b as { type?: string }).type === 'tool_result'
    m.content = [...m.content.filter(isTr), ...m.content.filter((b) => !isTr(b))]
  }
  // Thinking blocks are dropped (no signature in protocol). With thinking enabled the API rejects a
  // tool loop whose last assistant message lacks a thinking block, so disable thinking mid-tool-loop.
  const lastAsst = [...messages].reverse().find((m) => m.role === 'assistant')
  const midToolLoop = messages[messages.length - 1]?.role === 'user' &&
    messages[messages.length - 1]!.content.some((b) => (b as { type?: string }).type === 'tool_result') &&
    !!lastAsst?.content.some((b) => (b as { type?: string }).type === 'tool_use')
  let maxTokens = req.maxTokens ?? 8192
  const body: Record<string, unknown> = { model: req.model, max_tokens: maxTokens, messages, stream: true }
  if (req.system) body.system = req.system
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))
  if (req.effort && !midToolLoop) {
    // TODO: newer Claude models prefer thinking:{type:'adaptive'} + output_config.effort; budget form kept for compatibility.
    const budget = BUDGET[req.effort] ?? 8192
    if (maxTokens <= budget) { maxTokens = budget + 4096; body.max_tokens = maxTokens }
    body.thinking = { type: 'enabled', budget_tokens: budget }
  } else if (req.temperature !== undefined) body.temperature = req.temperature
  return body
}

function mapStop(s?: string): StopReason {
  switch (s) {
    case 'end_turn': case 'pause_turn': return 'end_turn'
    case 'tool_use': return 'tool_use'
    case 'max_tokens': case 'model_context_window_exceeded': return 'max_tokens'
    case 'stop_sequence': return 'stop_sequence'
    case 'refusal': return 'refusal'
    default: return 'other'
  }
}

export class AnthropicMessagesClient implements ModelClient {
  readonly api = 'anthropic-messages'
  readonly profileId: string
  constructor(private profile: ProviderProfile, private apiKey: string, private opts: ClientOptions = {}) { this.profileId = profile.id }

  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    const f = this.opts.fetch ?? fetch
    const headers: Record<string, string> = {
      'x-api-key': this.apiKey,
      'anthropic-version': '2023-06-01',
      ...this.profile.headers, ...this.opts.headers,
    }
    let body: Record<string, unknown>
    try { body = await buildAnthropicBody(req, this.opts) } catch (e) { yield errorEvent(e, req.signal); return }
    const res = await postStream(f, anthropicUrl(this.profile.baseUrl), headers, body, req.signal)
    if (!(res instanceof Response)) { yield res; return }
    const usage: Usage = {}
    let rawStop: string | undefined
    const blocks = new Map<number, { kind: string; id?: string; name?: string; json: string }>()
    try {
      for await (const m of parseSse(res.body!, req.signal)) {
        if (!m.data) continue
        const ev = safeJson(m.data) as any
        const type = ev?.type ?? m.event
        switch (type) {
          case 'message_start': {
            const u = ev.message?.usage ?? {}
            usage.inputTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
            if (u.cache_read_input_tokens !== undefined) usage.cacheReadTokens = u.cache_read_input_tokens
            if (u.output_tokens !== undefined) usage.outputTokens = u.output_tokens
            break
          }
          case 'content_block_start': {
            const cb = ev.content_block ?? {}
            blocks.set(ev.index, { kind: cb.type, id: cb.id, name: cb.name, json: '' })
            if (cb.type === 'text' && cb.text) yield { type: 'text_delta', text: cb.text }
            break
          }
          case 'content_block_delta': {
            const d = ev.delta ?? {}
            if (d.type === 'text_delta') yield { type: 'text_delta', text: d.text }
            else if (d.type === 'thinking_delta') yield { type: 'thinking_delta', text: d.thinking }
            else if (d.type === 'input_json_delta') { const b = blocks.get(ev.index); if (b) b.json += d.partial_json ?? '' }
            break
          }
          case 'content_block_stop': {
            const b = blocks.get(ev.index)
            if (b && b.kind === 'tool_use') yield { type: 'tool_use', id: b.id ?? `tu_${ev.index}`, name: b.name ?? '', input: safeJson(b.json) }
            blocks.delete(ev.index)
            break
          }
          case 'message_delta': {
            if (ev.delta?.stop_reason) rawStop = ev.delta.stop_reason
            if (ev.usage?.output_tokens !== undefined) usage.outputTokens = ev.usage.output_tokens
            break
          }
          case 'message_stop':
            yield { type: 'done', usage, stopReason: mapStop(rawStop), rawStopReason: rawStop }
            return
          case 'error': {
            const t = ev.error?.type as string | undefined
            yield { type: 'error', message: ev.error?.message ?? 'stream error', retryable: t === 'overloaded_error' || t === 'api_error' || t === 'rate_limit_error' }
            return
          }
          default: break // ping etc.
        }
      }
      yield { type: 'error', message: 'stream ended before message_stop', retryable: true }
    } catch (e) {
      yield errorEvent(e, req.signal)
    }
  }
}
