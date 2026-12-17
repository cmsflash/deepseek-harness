import type { ProviderProfile, Usage } from '@hub/protocol'
import type { ClientOptions, ModelClient, StopReason, StreamEvent, StreamRequest } from './types.js'
import { parseSse } from './sse.js'
import { errorEvent, joinUrl, openaiEffort, postStream, safeJson } from './common.js'

export async function buildResponsesBody(req: StreamRequest, opts: ClientOptions = {}): Promise<Record<string, unknown>> {
  const input: unknown[] = []
  for (const m of req.messages) {
    let parts: unknown[] = []
    const flush = () => { if (parts.length) { input.push({ role: m.role, content: parts }); parts = [] } }
    for (const b of m.content) {
      switch (b.type) {
        case 'text': if (b.text) parts.push({ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: b.text }); break
        case 'thinking': break
        case 'image':
          if (m.role === 'user' && opts.resolveImage) parts.push({ type: 'input_image', image_url: `data:${b.mediaType};base64,${await opts.resolveImage(b.dataRef, b.mediaType)}` })
          else parts.push({ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: `[image ${b.dataRef}]` })
          break
        case 'tool_use': flush(); input.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) }); break
        case 'tool_result': flush(); input.push({ type: 'function_call_output', call_id: b.toolUseId, output: b.isError ? `ERROR: ${b.content}` : b.content }); break
      }
    }
    flush()
  }
  const body: Record<string, unknown> = { model: req.model, input, stream: true, store: false }
  if (req.system) body.instructions = req.system
  if (req.maxTokens) body.max_output_tokens = req.maxTokens
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.inputSchema }))
  const eff = openaiEffort(req.effort)
  if (eff) body.reasoning = { effort: eff, summary: 'auto' }
  else if (req.temperature !== undefined) body.temperature = req.temperature
  return body
}

export class OpenAIResponsesClient implements ModelClient {
  readonly api = 'openai-responses'
  readonly profileId: string
  constructor(private profile: ProviderProfile, private apiKey: string, private opts: ClientOptions = {}) { this.profileId = profile.id }

  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    const f = this.opts.fetch ?? fetch
    const headers: Record<string, string> = { ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}), ...this.profile.headers, ...this.opts.headers }
    let body: Record<string, unknown>
    try { body = await buildResponsesBody(req, this.opts) } catch (e) { yield errorEvent(e, req.signal); return }
    const res = await postStream(f, joinUrl(this.profile.baseUrl, 'responses'), headers, body, req.signal)
    if (!(res instanceof Response)) { yield res; return }
    const calls = new Map<string, { callId: string; name: string; args: string; emitted: boolean }>()
    let sawTool = false
    try {
      for await (const m of parseSse(res.body!, req.signal)) {
        if (!m.data || m.data === '[DONE]') continue
        const ev = safeJson(m.data) as any
        const type: string = ev?.type ?? m.event ?? ''
        switch (type) {
          case 'response.output_text.delta': yield { type: 'text_delta', text: ev.delta ?? '' }; break
          case 'response.reasoning_summary_text.delta':
          case 'response.reasoning_text.delta': yield { type: 'thinking_delta', text: ev.delta ?? '' }; break
          case 'response.output_item.added': {
            const it = ev.item ?? {}
            if (it.type === 'function_call') calls.set(it.id, { callId: it.call_id ?? it.id, name: it.name ?? '', args: it.arguments ?? '', emitted: false })
            break
          }
          case 'response.function_call_arguments.delta': { const c = calls.get(ev.item_id); if (c) c.args += ev.delta ?? ''; break }
          case 'response.function_call_arguments.done': { const c = calls.get(ev.item_id); if (c && typeof ev.arguments === 'string') c.args = ev.arguments; break }
          case 'response.output_item.done': {
            const it = ev.item ?? {}
            if (it.type === 'function_call') {
              const c = calls.get(it.id) ?? { callId: it.call_id, name: it.name, args: '', emitted: false }
              if (!c.emitted) {
                c.emitted = true; sawTool = true
                yield { type: 'tool_use', id: it.call_id ?? c.callId, name: it.name ?? c.name, input: safeJson(typeof it.arguments === 'string' ? it.arguments : c.args) }
              }
            }
            break
          }
          case 'response.completed':
          case 'response.incomplete': {
            const r = ev.response ?? {}
            const u = r.usage ?? {}
            const usage: Usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens }
            if (u.input_tokens_details?.cached_tokens !== undefined) usage.cacheReadTokens = u.input_tokens_details.cached_tokens
            for (const c of calls.values()) if (!c.emitted) { // output_item.done missing: don't lose the call
              c.emitted = true; sawTool = true
              yield { type: 'tool_use', id: c.callId, name: c.name, input: safeJson(c.args) }
            }
            let stop: StopReason = sawTool ? 'tool_use' : 'end_turn'
            const raw = type === 'response.incomplete' ? (r.incomplete_details?.reason ?? 'incomplete') : r.status
            if (type === 'response.incomplete') stop = r.incomplete_details?.reason === 'content_filter' ? 'refusal' : 'max_tokens'
            yield { type: 'done', usage, stopReason: stop, rawStopReason: raw }
            return
          }
          case 'response.failed': {
            const err = ev.response?.error ?? {}
            yield { type: 'error', message: err.message ?? 'response failed', retryable: err.code === 'server_error' || err.code === 'rate_limit_exceeded' }
            return
          }
          case 'error': yield { type: 'error', message: ev.message ?? ev.error?.message ?? 'stream error', retryable: true }; return
          default: break
        }
      }
      yield { type: 'error', message: 'stream ended before response.completed', retryable: true }
    } catch (e) {
      yield errorEvent(e, req.signal)
    }
  }
}
