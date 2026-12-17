// normalized events -> compact handoff text used to seed a thread in a different harness.
import type { ContentBlock, EventBody, ThreadEvent } from '@hub/protocol'

export interface SeedOptions {
  title?: string
  fromHarness?: string
  toolInputChars?: number // per tool call input (default 200)
  toolResultChars?: number // per tool result (default 300)
  recentShare?: number // fraction of budget for verbatim recent turns (default 0.7)
}

type In = EventBody | ThreadEvent | { body: EventBody }
const bodyOf = (e: In): EventBody => ('body' in e ? e.body : e)
const clip = (s: string, n: number) => { const t = s.replace(/\s+$/g, ''); return t.length > n ? t.slice(0, n) + '…' : t }
const one = (s: string, n: number) => clip(s.replace(/\s+/g, ' ').trim(), n)
const inputStr = (i: unknown) => (typeof i === 'string' ? i : JSON.stringify(i) ?? '')

interface Turn { user: string; parts: { role: string; blocks: ContentBlock[] }[]; tools: string[] }

function groupTurns(events: In[]): { turns: Turn[]; decisions: Map<number, any>; reports: string[] } {
  const turns: Turn[] = []
  const decisions = new Map<number, any>()
  const reports: string[] = []
  let cur: Turn | undefined
  for (const e of events) {
    const b = bodyOf(e)
    if (b.kind === 'decision') { decisions.set(b.decision.number, b.decision); continue }
    if (b.kind === 'report_spawned') { reports.push(`${b.childId}: ${one(b.brief, 160)}`); continue }
    if (b.kind === 'model_changed') { (cur ??= newTurn('')).parts.push({ role: 'system', blocks: [{ type: 'text', text: `[model -> ${b.model.providerId}/${b.model.model}]` }] }); continue }
    if (b.kind !== 'message') continue
    const userText = b.role === 'user' ? b.content.filter((c) => c.type === 'text').map((c) => (c as any).text).join('\n') : ''
    if (b.role === 'user' && userText) { cur = newTurn(userText); turns.push(cur); continue }
    cur ??= (() => { const t = newTurn(''); turns.push(t); return t })()
    cur.parts.push({ role: b.role, blocks: b.content })
    for (const c of b.content) if (c.type === 'tool_use') cur.tools.push(c.name)
  }
  return { turns, decisions, reports }
  function newTurn(user: string): Turn { return { user, parts: [], tools: [] } }
}

function renderTurn(t: Turn, o: Required<Pick<SeedOptions, 'toolInputChars' | 'toolResultChars'>>): string {
  const out: string[] = []
  if (t.user) out.push(`**User:** ${t.user.trim()}`)
  for (const p of t.parts) {
    for (const c of p.blocks) {
      if (c.type === 'text' && c.text.trim()) out.push(p.role === 'system' ? `_(system) ${one(c.text, 400)}_` : `**${p.role === 'assistant' ? 'Assistant' : 'User'}:** ${c.text.trim()}`)
      else if (c.type === 'tool_use') out.push(`- tool \`${c.name}\`${c.machineId ? ` @${c.machineId}` : ''}(${one(inputStr(c.input), o.toolInputChars)})`)
      else if (c.type === 'tool_result') out.push(`  -> ${c.isError ? 'ERROR ' : ''}${one(c.content, o.toolResultChars)}`)
      else if (c.type === 'image') out.push(`[image ${c.mediaType}]`)
    }
  }
  return out.join('\n')
}

function condenseTurn(t: Turn, i: number): string {
  const lastA = [...t.parts].reverse().flatMap((p) => (p.role === 'assistant' ? [...p.blocks].reverse() : [])).find((c) => c.type === 'text') as any
  const counts = new Map<string, number>()
  for (const n of t.tools) counts.set(n, (counts.get(n) ?? 0) + 1)
  const tools = [...counts].map(([n, k]) => (k > 1 ? `${n}x${k}` : n)).join(', ')
  return `${i + 1}. U: ${one(t.user || '(continued)', 160)}${lastA ? ` | A: ${one(lastA.text, 200)}` : ''}${tools ? ` | tools: ${tools}` : ''}`
}

export function seedPrompt(events: In[], maxChars = 24000, opts: SeedOptions = {}): string {
  const o = { toolInputChars: opts.toolInputChars ?? 200, toolResultChars: opts.toolResultChars ?? 300 }
  const { turns, decisions, reports } = groupTurns(events)
  const head = [
    `# Handoff${opts.title ? `: ${opts.title}` : ''}`,
    `You are continuing a conversation that began in ${opts.fromHarness ?? 'another agent harness'}. Its history is below: older turns condensed, recent turns verbatim, tool calls abbreviated. Tool results shown may be stale; re-check files before editing. Continue from where it left off; do not redo finished work.`,
  ].join('\n\n')
  const tail: string[] = []
  const open = [...decisions.values()].filter((d) => d.status === 'open')
  if (open.length) tail.push('## Open decisions\n' + open.map((d) => `- D${d.number}: ${one(d.title, 120)} (options ${d.options.map((x: any) => x.key).join('/')})`).join('\n'))
  if (reports.length) tail.push('## Reports dispatched\n' + reports.map((r) => `- ${r}`).join('\n'))
  const tailText = tail.join('\n\n')

  let budget = maxChars - head.length - tailText.length - 200
  const recentBudget = Math.max(0, Math.floor(budget * (opts.recentShare ?? 0.7)))
  const recent: string[] = []
  let used = 0
  let k = turns.length
  while (k > 0) {
    const r = renderTurn(turns[k - 1]!, o)
    if (used + r.length + 2 > recentBudget) {
      if (recent.length === 0) { recent.unshift(clip(r, Math.max(0, recentBudget - 20)) + '\n[turn truncated]'); used = recentBudget; k-- }
      break
    }
    recent.unshift(r); used += r.length + 2; k--
  }
  budget -= used
  const older: string[] = []
  let oUsed = 0
  let omitted = 0
  for (let i = k - 1; i >= 0; i--) {
    const line = condenseTurn(turns[i]!, i)
    if (oUsed + line.length + 1 > budget - 60) { omitted = i + 1; break }
    older.unshift(line); oUsed += line.length + 1
  }
  const sections = [head]
  if (k > 0) sections.push('## Earlier turns (condensed)\n' + (omitted ? `(${omitted} earliest turns omitted)\n` : '') + older.join('\n'))
  if (recent.length) sections.push('## Recent turns (verbatim)\n\n' + recent.join('\n\n'))
  if (tailText) sections.push(tailText)
  const text = sections.join('\n\n') + '\n'
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text
}
