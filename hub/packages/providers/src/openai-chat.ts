import type { ProviderProfile, Usage } from '@hub/protocol'
import type { ClientOptions, ModelClient, StopReason, StreamEvent, StreamRequest } from './types.js'
import { parseSse } from './sse.js'
import { errorEvent, joinUrl, openaiEffort, postStream, safeJson } from './common.js'

export async function buildChatBody(req: StreamRequest, opts: ClientOptions = {}): Promise<Record<string, unknown>> {
  const messages: Record<string, unknown>[] = []
  if (req.system) messages.push({ role: 'system', content: req.system })
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      let text = ''
      let reasoning = ''
      const toolCalls: unknown[] = []
      for (const b of m.content) {
        if (b.type === 'text') text += b.text
        else if (b.type === 'thinking') reasoning += b.text
        else if (b.type === 'tool_use') toolCalls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } })
      }
      if (!text && !toolCalls.length) continue // thinking-only turn: nothing valid to send
      const msg: Record<string, unknown> = { role: 'assistant', content: text || null }
      if (toolCalls.length) msg.tool_calls = toolCalls
      // TODO: some providers (DeepSeek thinking + tools, Kimi) want reasoning_content echoed back; others reject it.
      if (reasoning && opts.echoReasoning) msg.reasoning_content = reasoning
      messages.push(msg)
      continue
    }
    // user: tool results become role:'tool' messages, emitted before any user text
    const parts: unknown[] = []
    let hasImage = false
    for (const b of m.content) {
      if (b.type === 'tool_result') messages.push({ role: 'tool', tool_call_id: b.toolUseId, content: b.isError ? `ERROR: ${b.content}` : b.content })
      else if (b.type === 'text') { if (b.text) parts.push({ type: 'text', text: b.text }) }
      else if (b.type === 'image') {
        if (opts.resolveImage) { hasImage = true; parts.push({ type: 'image_url', image_url: { url: `data:${b.mediaType};base64,${await opts.resolveImage(b.dataRef, b.mediaType)}` } }) }
        else parts.push({ type: 'text', text: `[image ${b.dataRef}]` })
      }
    }
    if (parts.length) {
      messages.push({ role: 'user', content: hasImage ? parts : (parts as { text: string }[]).map((p) => p.text).join('\n') })
    }
  }
  const body: Record<string, unknown> = { model: req.model, messages, stream: true, stream_options: { include_usage: true } }
  if (req.maxTokens) body.max_tokens = req.maxTokens
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }))
  const eff = openaiEffort(req.effort)
  if (eff) body.reasoning_effort = eff // TODO: provider-specific knobs (zai `thinking`, deepseek model switch)
  if (req.temperature !== undefined) body.temperature = req.temperature
  return body
}

function mapFinish(s?: string): StopReason {
  switch (s) {
    case 'stop': return 'end_turn'
    case 'tool_calls': case 'function_call': return 'tool_use'
    case 'length': return 'max_tokens'
    case 'content_filter': case 'sensitive': return 'refusal'
    default: return s ? 'other' : 'end_turn'
  }
}

export class OpenAIChatClient implements ModelClient {
  readonly api = 'openai-chat'
  readonly profileId: string
  constructor(private profile: ProviderProfile, private apiKey: string, private opts: ClientOptions = {}) { this.profileId = profile.id }

  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    const f = this.opts.fetch ?? fetch
    const headers: Record<string, string> = { ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}), ...this.profile.headers, ...this.opts.headers }
    let body: Record<string, unknown>
    try { body = await buildChatBody(req, this.opts) } catch (e) { yield errorEvent(e, req.signal); return }
    const res = await postStream(f, joinUrl(this.profile.baseUrl, 'chat/completions'), headers, body, req.signal)
    if (!(res instanceof Response)) { yield res; return }
    const calls = new Map<number, { id: string; name: string; args: string }>()
    const usage: Usage = {}
    let finish: string | undefined
    let ended = false
    let lastIdx = 0
    const flushCalls = function* (): Generator<StreamEvent> {
      for (const [i, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) yield { type: 'tool_use', id: c.id || `call_${i}`, name: c.name, input: safeJson(c.args) }
      calls.clear()
    }
    try {
      for await (const m of parseSse(res.body!, req.signal)) {
        if (!m.data) continue
        if (m.data === '[DONE]') { ended = true; break }
        const ev = safeJson(m.data) as any
        if (ev?.error) { yield { type: 'error', message: ev.error.message ?? String(ev.error), retryable: true }; return }
        if (ev?.usage) {
          const u = ev.usage
          usage.inputTokens = u.prompt_tokens
          usage.outputTokens = u.completion_tokens
          const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens
          if (cached !== undefined) usage.cacheReadTokens = cached
          if (typeof u.cost === 'number') usage.costUsd = u.cost // openrouter
        }
        const ch = ev?.choices?.[0]
        if (!ch) continue
        const d = ch.delta ?? {}
        if (typeof d.content === 'string' && d.content) yield { type: 'text_delta', text: d.content }
        const r = d.reasoning_content ?? d.reasoning
        if (typeof r === 'string' && r) yield { type: 'thinking_delta', text: r }
        for (const tc of d.tool_calls ?? []) {
          // Some OpenAI-compatible servers omit `index`; fall back to id matching, else the last call.
          let idx: number
          if (typeof tc.index === 'number') idx = tc.index
          else if (tc.id) idx = [...calls.entries()].find(([, v]) => v.id === tc.id)?.[0] ?? (calls.size ? Math.max(...calls.keys()) + 1 : 0)
          else idx = lastIdx
          lastIdx = idx
          let c = calls.get(idx)
          if (!c) { c = { id: '', name: '', args: '' }; calls.set(idx, c) }
          if (tc.id) c.id = tc.id
          if (tc.function?.name) c.name += tc.function.name
          if (tc.function?.arguments) c.args += tc.function.arguments
        }
        if (ch.finish_reason) finish = ch.finish_reason
      }
      if (!ended && !finish) { yield { type: 'error', message: 'stream ended before [DONE]', retryable: true }; return }
      const hadCalls = calls.size > 0
      yield* flushCalls()
      let stop = mapFinish(finish)
      if (hadCalls && stop === 'end_turn') stop = 'tool_use' // some providers report 'stop' with tool_calls
      yield { type: 'done', usage, stopReason: stop, rawStopReason: finish }
    } catch (e) {
      yield errorEvent(e, req.signal)
    }
  }
}
