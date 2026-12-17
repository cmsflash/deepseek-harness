// Map ACP session/update notifications to normalized hub EventBody values.
import type { ContentBlock, EventBody } from '@hub/protocol'
import type * as acp from '@agentclientprotocol/sdk'

/** Render an ACP content block as plain text (non-text blocks become short placeholders). */
export function acpBlockText(b: acp.ContentBlock): string {
  switch (b.type) {
    case 'text':
      return b.text
    case 'image':
      return `[image ${b.mimeType}]`
    case 'audio':
      return `[audio ${b.mimeType}]`
    case 'resource_link':
      return `[resource ${b.uri}]`
    case 'resource': {
      const r = b.resource as { uri: string; text?: string }
      return r.text ?? `[resource ${r.uri}]`
    }
    default:
      return ''
  }
}

export function toolContentText(content: acp.ToolCallContent[] | null | undefined, rawOutput: unknown): string {
  const parts: string[] = []
  for (const c of content ?? []) {
    if (c.type === 'content') parts.push(acpBlockText(c.content))
    else if (c.type === 'diff') parts.push(`--- ${c.path}\n+++ ${c.path}\n${c.newText}`)
    else if (c.type === 'terminal') parts.push(`[terminal ${c.terminalId}]`)
  }
  if (parts.length === 0 && rawOutput !== undefined && rawOutput !== null)
    parts.push(typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput))
  return parts.join('\n')
}

/** Hub input -> ACP prompt blocks. */
export function toAcpPrompt(input: ContentBlock[]): acp.ContentBlock[] {
  const out: acp.ContentBlock[] = []
  for (const b of input) {
    if (b.type === 'text') out.push({ type: 'text', text: b.text })
    else if (b.type === 'thinking') continue
    else if (b.type === 'image') out.push({ type: 'text', text: `[image ${b.mediaType} blob:${b.dataRef}]` })
    else if (b.type === 'tool_use') out.push({ type: 'text', text: `[tool_use ${b.name}] ${JSON.stringify(b.input)}` })
    else if (b.type === 'tool_result') out.push({ type: 'text', text: `[tool_result ${b.toolUseId}] ${b.content}` })
  }
  if (out.length === 0) out.push({ type: 'text', text: '' })
  return out
}

/**
 * Stateful mapper: aggregates consecutive message/thought chunks into one message event,
 * emits tool_use on tool_call and tool_result when a tool call reaches completed/failed.
 */
export class UpdateMapper {
  private pending: { role: 'user' | 'assistant'; kind: 'text' | 'thinking'; text: string } | null = null
  private tools = new Map<string, { name: string; input: unknown; done: boolean }>()
  constructor(private emit: (b: EventBody) => void) {}

  flush() {
    const p = this.pending
    if (!p) return
    this.pending = null
    if (p.text.length === 0) return
    const block: ContentBlock = p.kind === 'text' ? { type: 'text', text: p.text } : { type: 'thinking', text: p.text }
    this.emit({ kind: 'message', role: p.role, content: [block] })
  }

  private chunk(role: 'user' | 'assistant', kind: 'text' | 'thinking', text: string) {
    if (this.pending && (this.pending.role !== role || this.pending.kind !== kind)) this.flush()
    if (!this.pending) this.pending = { role, kind, text: '' }
    this.pending.text += text
  }

  private toolResult(id: string, status: string | null | undefined, content: acp.ToolCallContent[] | null | undefined, rawOutput: unknown) {
    const t = this.tools.get(id)
    if (!t || t.done) return
    if (status !== 'completed' && status !== 'failed') return
    t.done = true
    this.emit({ kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: id, content: toolContentText(content, rawOutput), isError: status === 'failed' || undefined }] })
  }

  /** Look up the title/name of a known tool call (for permission prompts). */
  toolName(id: string): string | undefined {
    return this.tools.get(id)?.name
  }

  handle(u: acp.SessionUpdate) {
    switch (u.sessionUpdate) {
      case 'user_message_chunk':
        return this.chunk('user', 'text', acpBlockText(u.content))
      case 'agent_message_chunk':
        return this.chunk('assistant', 'text', acpBlockText(u.content))
      case 'agent_thought_chunk':
        return this.chunk('assistant', 'thinking', acpBlockText(u.content))
      case 'tool_call': {
        this.flush()
        const name = u.name ?? u.title
        const existing = this.tools.get(u.toolCallId)
        if (!existing) {
          this.tools.set(u.toolCallId, { name, input: u.rawInput ?? {}, done: false })
          this.emit({ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: u.toolCallId, name, input: u.rawInput ?? { title: u.title } }] })
        }
        return this.toolResult(u.toolCallId, u.status, u.content, u.rawOutput)
      }
      case 'tool_call_update': {
        this.flush()
        if (!this.tools.has(u.toolCallId)) {
          const name = u.name ?? u.title ?? 'tool'
          this.tools.set(u.toolCallId, { name, input: u.rawInput ?? {}, done: false })
          this.emit({ kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: u.toolCallId, name, input: u.rawInput ?? {} }] })
        }
        return this.toolResult(u.toolCallId, u.status, u.content, u.rawOutput)
      }
      case 'plan': {
        this.flush()
        const p = u as unknown as { entries?: { content: string; status?: string }[] }
        const text = (p.entries ?? []).map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n')
        if (text) this.emit({ kind: 'message', role: 'system', content: [{ type: 'text', text: `Plan:\n${text}` }] })
        return
      }
      case 'notice': {
        this.flush()
        const n = u as unknown as { message?: string; text?: string }
        const text = n.message ?? n.text ?? JSON.stringify(u)
        this.emit({ kind: 'message', role: 'system', content: [{ type: 'text', text }] })
        return
      }
      default:
        // available_commands_update, current_mode_update, usage_update, config, session info, ... : not mirrored
        return
    }
  }
}
