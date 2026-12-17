import type { ContentBlock, EventBody, ModelSelection, ThreadEvent } from '@hub/protocol'
import type { ChatMessage } from './interfaces.js'

export function bodyOf(e: ThreadEvent | EventBody): EventBody {
  return 'body' in e && 'seq' in e ? (e as ThreadEvent).body : (e as EventBody)
}

export interface BuiltHistory {
  messages: ChatMessage[]
  systemNotes: string[] // role:'system' messages from history, appended to the system prompt
  lastModel?: ModelSelection
}

const textOf = (blocks: ContentBlock[]) =>
  blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')

// Turn normalized thread events into provider-neutral chat messages.
// - consecutive same-role messages are merged
// - tool_result blocks always live in user messages
// - tool_use without a matching tool_result (e.g. interrupted turn) gets a synthetic error result
// - report_update / decision answers are surfaced to the model as user-side text notes
export function buildMessages(events: Array<ThreadEvent | EventBody>): BuiltHistory {
  const out: ChatMessage[] = []
  const systemNotes: string[] = []
  let lastModel: ModelSelection | undefined

  const push = (role: ChatMessage['role'], content: ContentBlock[]) => {
    if (!content.length) return
    const last = out[out.length - 1]
    if (last && last.role === role) last.content.push(...content)
    else out.push({ role, content: [...content] })
  }

  for (const e of events) {
    const b = bodyOf(e)
    switch (b.kind) {
      case 'message': {
        if (b.role === 'system') {
          const t = textOf(b.content)
          if (t) systemNotes.push(t)
          break
        }
        if (b.role === 'assistant') {
          // tool_result never belongs to the assistant
          push('assistant', b.content.filter((c) => c.type !== 'tool_result'))
          const stray = b.content.filter((c) => c.type === 'tool_result')
          if (stray.length) push('user', stray)
        } else {
          push('user', b.content.filter((c) => c.type !== 'tool_use'))
        }
        if (b.model) lastModel = b.model
        break
      }
      case 'model_changed':
        lastModel = b.model
        break
      case 'turn_start':
        if (b.model) lastModel = b.model
        break
      case 'report_update':
        push('user', [{ type: 'text', text: `[report ${b.childId}${b.done ? ' done' : ''}] ${b.text}` }])
        break
      case 'decision':
        if (b.decision.status === 'decided' && b.decision.answer)
          push('user', [{ type: 'text', text: `[D${b.decision.number} answered] ${b.decision.answer}` }])
        break
      case 'qa':
        if (b.qa.answer) push('user', [{ type: 'text', text: `[Q${b.qa.number} answered] ${b.qa.answer}` }])
        break
      default:
        break
    }
  }

  return { messages: repairToolPairs(out), systemNotes, lastModel }
}

// Ensure every assistant tool_use is followed by a user message holding its tool_result,
// and drop orphan tool_results whose tool_use is missing.
export function repairToolPairs(msgs: ChatMessage[]): ChatMessage[] {
  const res: ChatMessage[] = []
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!
    if (m.role === 'user') {
      const prev = res[res.length - 1]
      const known = new Set(
        prev && prev.role === 'assistant'
          ? prev.content.filter((c) => c.type === 'tool_use').map((c) => (c as { id: string }).id)
          : [],
      )
      const content = m.content.filter((c) => c.type !== 'tool_result' || known.has(c.toolUseId))
      if (content.length) res.push({ role: 'user', content })
      continue
    }
    res.push({ role: 'assistant', content: [...m.content] })
    const uses = m.content.filter((c) => c.type === 'tool_use') as Extract<ContentBlock, { type: 'tool_use' }>[]
    if (!uses.length) continue
    let next = msgs[i + 1]
    if (next && next.role === 'user') {
      // providers require tool_result blocks to lead the user message that answers a tool_use
      // (notes like [report ...] can be merged in between by concurrent events)
      const results = next.content.filter((c) => c.type === 'tool_result')
      const rest = next.content.filter((c) => c.type !== 'tool_result')
      next = msgs[i + 1] = { role: 'user', content: [...results, ...rest] }
    }
    const have = new Set(
      next && next.role === 'user'
        ? next.content.filter((c) => c.type === 'tool_result').map((c) => (c as { toolUseId: string }).toolUseId)
        : [],
    )
    const missing: ContentBlock[] = uses
      .filter((u) => !have.has(u.id))
      .map((u) => ({ type: 'tool_result', toolUseId: u.id, content: 'Tool call did not complete (interrupted).', isError: true }))
    if (missing.length) {
      if (next && next.role === 'user') {
        // results must come first in the next user message
        msgs[i + 1] = { role: 'user', content: [...missing, ...next.content] }
      } else res.push({ role: 'user', content: missing })
    }
  }
  return res
}

// Compaction stub: keeps the system intact and drops the oldest whole exchanges once a char budget is exceeded.
// Real summarizing compaction is TODO.
export function compactMessages(msgs: ChatMessage[], maxChars: number): ChatMessage[] {
  const size = (m: ChatMessage) => JSON.stringify(m.content).length
  let total = msgs.reduce((n, m) => n + size(m), 0)
  if (total <= maxChars) return msgs
  let start = 0
  while (total > maxChars && start < msgs.length - 1) {
    total -= size(msgs[start]!)
    start++
  }
  // Never drop the latest real user prompt (a user message with no tool_result): inside a tool loop the
  // last message is a tool_result continuation, and keeping only it would orphan it from its tool_use.
  let lastClean = -1
  for (let i = msgs.length - 1; i >= 0; i--)
    if (msgs[i]!.role === 'user' && !msgs[i]!.content.some((c) => c.type === 'tool_result')) {
      lastClean = i
      break
    }
  // start on a user message that is not a bare tool_result continuation
  while (
    start < msgs.length - 1 &&
    (msgs[start]!.role !== 'user' || msgs[start]!.content.some((c) => c.type === 'tool_result'))
  )
    start++
  if (lastClean >= 0 && start > lastClean) start = lastClean
  if (start <= 0) return msgs
  // drop any tool_result whose tool_use was compacted away (providers reject orphans)
  const kept = repairToolPairs(msgs.slice(start))
  return [{ role: 'user', content: [{ type: 'text', text: `[${start} earlier messages omitted by compaction]` }] }, ...mergeLead(kept)]
}

function mergeLead(kept: ChatMessage[]): ChatMessage[] {
  // the placeholder is a user message; if kept starts with user, merge to keep alternation
  if (kept[0]?.role === 'user') {
    const [first, ...rest] = kept
    return [{ role: 'assistant', content: [{ type: 'text', text: '(continuing)' }] }, first!, ...rest]
  }
  return kept
}
