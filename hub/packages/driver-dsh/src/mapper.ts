// DSH session events -> hub EventBody values. Shapes verified against the fork's source
// (packages/core/session/src/types.ts SessionEventMap, packages/llm/llm/src/types.ts ContentBlock) and against
// events captured from a real jsonrpc child (see README "Verified").
import { randomUUID } from 'node:crypto'
import type { ContentBlock, EventBody, ModelSelection, Usage } from '@hub/protocol'

/** One DSH session-log envelope: `{type, seq, time, data}`. */
export interface DshSessionEvent { type: string; seq?: number; time?: number; data?: any }

/** DSH content blocks (dsh-llm ContentBlockMap). */
type DshBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'image'; attachment?: { id?: string; mediaType?: string } }
  | { type: 'tool-call'; id: string; name: string; arguments: string }
  | { type: 'tool-result'; toolCallId: string; content: DshBlock[]; isError?: boolean }

/** DSH tool-call `arguments` is the raw JSON string the model produced; parse it, keep the string if invalid. */
export function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {}
  if (raw.trim() === '') return {}
  try { return JSON.parse(raw) } catch { return raw }
}

const imageText = (b: any) => `[image${b?.attachment?.mediaType ? ' ' + b.attachment.mediaType : ''}${b?.attachment?.id ? ' ' + b.attachment.id : ''}]`

/** Flatten DSH tool-result content (text and image blocks) into the hub's string tool_result content. */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content === undefined ? '' : JSON.stringify(content)
  return content.map((c: any) => (c?.type === 'text' ? String(c.text ?? '') : c?.type === 'image' ? imageText(c) : JSON.stringify(c))).join('')
}

/** Map one assistant-message content list to hub blocks. Unknown block types are dropped. */
export function assistantBlocks(content: unknown): ContentBlock[] {
  const out: ContentBlock[] = []
  for (const c of Array.isArray(content) ? (content as DshBlock[]) : []) {
    if (c?.type === 'text') { if (c.text) out.push({ type: 'text', text: c.text }) }
    else if (c?.type === 'reasoning') { if (c.text) out.push({ type: 'thinking', text: c.text }) }
    else if (c?.type === 'tool-call') out.push({ type: 'tool_use', id: String(c.id ?? randomUUID()), name: String(c.name ?? 'tool'), input: parseArguments(c.arguments) })
    else if (c?.type === 'image') out.push({ type: 'text', text: imageText(c) })
  }
  return out
}

/**
 * Map one DSH session event to hub EventBody values.
 * - `assistant/message` -> assistant `message` (text, thinking, tool_use; `data.interrupted` prefixes are kept)
 * - `tool/result` -> user `message` with one `tool_result` per `tool-result` block of `data.message.content`
 * Everything else (turn/step markers, chunks, user/message echoes, request/header, session/title, approval audit,
 * todo/write, ...) yields nothing: the driver owns turn_start/turn_end, and the hub already has the user's input.
 */
export function mapDshEvent(ev: DshSessionEvent | undefined, model?: ModelSelection): EventBody[] {
  const d = ev?.data ?? {}
  switch (ev?.type) {
    case 'assistant/message': {
      const blocks = assistantBlocks(d.message?.content ?? d.content)
      return blocks.length ? [{ kind: 'message', role: 'assistant', content: blocks, ...(model ? { model } : {}) }] : []
    }
    case 'tool/result': {
      const content: unknown[] = Array.isArray(d.message?.content) ? d.message.content : []
      const blocks: ContentBlock[] = []
      for (const c of content as any[]) {
        if (c?.type !== 'tool-result') continue
        blocks.push({ type: 'tool_result', toolUseId: String(c.toolCallId ?? ''), content: resultText(c.content), ...(c.isError ? { isError: true } : {}) })
      }
      return blocks.length ? [{ kind: 'message', role: 'user', content: blocks }] : []
    }
    default:
      return []
  }
}

/** Add one DSH TokenUsage (`{inputTokens, outputTokens, cacheReadTokens?, ...}`, disjoint counts) to a hub Usage. */
export function addUsage(acc: Usage, u: any): Usage {
  if (!u || typeof u !== 'object') return acc
  if (typeof u.inputTokens === 'number') acc.inputTokens = (acc.inputTokens ?? 0) + u.inputTokens
  if (typeof u.outputTokens === 'number') acc.outputTokens = (acc.outputTokens ?? 0) + u.outputTokens
  if (typeof u.cacheReadTokens === 'number') acc.cacheReadTokens = (acc.cacheReadTokens ?? 0) + u.cacheReadTokens
  return acc
}

export interface TurnOutcome { status: 'completed' | 'interrupted' | 'error'; error?: string }

/**
 * DSH TurnEndReason (`completed | aborted | blocked | error | max-tokens | interrupted`) -> hub turn_end status.
 * `interrupted` is the persistence crash-closer; `aborted` is a cancel.
 */
export function turnStatus(reason: any): TurnOutcome {
  switch (reason?.kind) {
    case 'completed': return { status: 'completed' }
    case 'max-tokens': return { status: 'completed', error: 'max-tokens' }
    case 'aborted': case 'interrupted': return { status: 'interrupted' }
    case 'blocked': return { status: 'error', error: 'blocked by a DSH hook' }
    case 'error': return { status: 'error', error: String(reason.error?.message ?? reason.message ?? 'error') }
    case undefined: return { status: 'error', error: 'no turn/end event' }
    default: return { status: 'error', error: String(reason?.message ?? reason.kind) }
  }
}

/**
 * Outcome of one prompt interval, which may span several DSH turns: an error in any turn wins, then a cancel,
 * then the last turn's reason. `cancelled` marks an interval the driver interrupted itself.
 */
export function intervalStatus(reasons: any[], cancelled: boolean): TurnOutcome {
  const outs = reasons.map(turnStatus)
  const err = outs.find((o) => o.status === 'error')
  if (err && !cancelled) return err
  if (cancelled || outs.some((o) => o.status === 'interrupted')) return { status: 'interrupted' }
  return outs.at(-1) ?? { status: 'error', error: 'no turn/end event' }
}

/** Hub input blocks -> DSH content blocks. Hub images are blob refs the child cannot read, so they become text. */
export function toDshBlocks(input: ContentBlock[]): { type: 'text'; text: string }[] {
  const out: { type: 'text'; text: string }[] = []
  for (const b of input) {
    const text = b.type === 'text' || b.type === 'thinking' ? b.text
      : b.type === 'image' ? `[image ${b.mediaType} ${b.dataRef}]`
      : b.type === 'tool_result' ? b.content
      : JSON.stringify(b)
    if (text) out.push({ type: 'text', text })
  }
  return out.length ? out : [{ type: 'text', text: '' }]
}

/** True when `ev` is the durable inbox receipt (`agent/inbox/spliced`) for `messageId`. */
export function isInboxReceipt(ev: DshSessionEvent | undefined, messageId: string): boolean {
  const inserted = ev?.type === 'agent/inbox/spliced' ? ev.data?.inserted : undefined
  return Array.isArray(inserted) && inserted.some((m: any) => m?.id === messageId)
}

/**
 * Parse one stored DSH session-log line (raw `.jsonl` persistence) into hub events, for a mirror converter.
 * Header lines (`type: 'session'`) and packed chunk rows (`text-chunks`, ...) yield nothing. A user prompt
 * (`user/message` with source.kind 'user') becomes a user message here, because a mirrored session has no
 * hub-side copy of it.
 */
export function parseDshLine(line: string, model?: ModelSelection): EventBody[] {
  let ev: DshSessionEvent
  try { ev = JSON.parse(line) } catch { return [] }
  if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
    const text = resultText(ev.data.content)
    return text ? [{ kind: 'message', role: 'user', content: [{ type: 'text', text }] }] : []
  }
  if (ev?.type === 'turn/start') return [{ kind: 'turn_start', turnId: `dsh-turn-${ev.data?.turn ?? ev.seq ?? ''}` }]
  if (ev?.type === 'turn/end') {
    const st = turnStatus(ev.data?.reason)
    return [{ kind: 'turn_end', turnId: `dsh-turn-${ev.data?.turn ?? ''}`, status: st.status, ...(st.error ? { error: st.error } : {}) }]
  }
  return mapDshEvent(ev, model)
}
