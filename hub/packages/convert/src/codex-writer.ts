// normalized events -> minimal Codex rollout JSONL (best effort; not yet verified against `codex resume`).
import { randomUUID } from 'node:crypto'
import type { EventBody, ThreadEvent } from '@hub/protocol'

export interface ToCodexOptions { threadId: string; cwd: string; cliVersion?: string; modelProvider?: string; model?: string; startTime?: string | Date }

type In = EventBody | ThreadEvent | { body: EventBody; at?: string }
const bodyOf = (e: In): EventBody => ('body' in e ? e.body : e)

/** Rollout file name Codex uses: rollout-YYYY-MM-DDThh-mm-ss-<id>.jsonl, under sessions/YYYY/MM/DD/. */
export function codexRolloutPath(threadId: string, start: Date): string {
  const iso = start.toISOString().slice(0, 19)
  const [d, t] = iso.split('T') as [string, string]
  return `${d.replace(/-/g, '/')}/rollout-${d}T${t.replace(/:/g, '-')}-${threadId}.jsonl`
}

export function toCodexRolloutJsonl(events: In[], opts: ToCodexOptions): string {
  const start = opts.startTime ? new Date(opts.startTime) : new Date()
  let tick = 0
  const ts = () => new Date(start.getTime() + tick++).toISOString()
  const out: any[] = []
  const rec = (type: string, payload: unknown) => out.push({ timestamp: ts(), type, payload })
  rec('session_meta', { id: opts.threadId, timestamp: start.toISOString(), cwd: opts.cwd, originator: 'agent_hub', cli_version: opts.cliVersion ?? '0.60.0', model_provider: opts.modelProvider ?? 'openai' })
  let turn = 0
  let open = false
  const endTurn = () => { if (open) rec('event_msg', { type: 'task_complete', turn_id: `hub-turn-${turn}` }); open = false }
  for (const e of events) {
    const b = bodyOf(e)
    if (b.kind !== 'message') continue
    for (const c of b.content) {
      if (c.type === 'text' && c.text) {
        if (b.role === 'user') {
          endTurn(); turn++; open = true
          rec('turn_context', { turn_id: `hub-turn-${turn}`, cwd: opts.cwd, model: opts.model ?? b.model?.model ?? 'gpt-5.1-codex' })
          rec('event_msg', { type: 'task_started', turn_id: `hub-turn-${turn}` })
          rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: c.text }] })
          rec('event_msg', { type: 'user_message', message: c.text, images: [] })
        } else if (b.role === 'assistant') {
          rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: c.text }] })
          rec('event_msg', { type: 'agent_message', message: c.text })
        } else rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<hub_note>${c.text}</hub_note>` }] })
      } else if (c.type === 'thinking') rec('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: c.text }], content: null })
      else if (c.type === 'tool_use') rec('response_item', { type: 'function_call', name: c.name.replace(/[^a-zA-Z0-9_-]/g, '_'), arguments: typeof c.input === 'string' ? c.input : JSON.stringify(c.input), call_id: c.id || 'call_' + randomUUID() })
      else if (c.type === 'tool_result') rec('response_item', { type: 'function_call_output', call_id: c.toolUseId, output: c.content })
      else if (c.type === 'image') rec('response_item', { type: 'message', role: b.role === 'assistant' ? 'assistant' : 'user', content: [{ type: b.role === 'assistant' ? 'output_text' : 'input_text', text: `[image ${c.mediaType}]` }] })
    }
  }
  endTurn()
  return out.map((r) => JSON.stringify(r)).join('\n') + '\n'
}
