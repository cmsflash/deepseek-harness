// Plain-text rendering for hubctl output. Pure functions (tested).
import type { ContentBlock, Decision, MachineInfo, QAItem, Thread, ThreadEvent, ToolDescriptor } from '@hub/protocol'

const modelStr = (m?: { providerId: string; model: string; effort?: string }) => (m ? `${m.providerId}/${m.model}${m.effort ? `@${m.effort}` : ''}` : '')

export function threadLine(t: Thread): string {
  return [t.id, t.state.padEnd(13), t.harness.padEnd(11), t.machineId.padEnd(10), modelStr(t.model), t.title].filter(Boolean).join('  ')
}

// Tree by parentId (Reports under their Manager). Orphans (parent missing) are treated as roots.
export function threadTree(threads: Thread[]): string {
  const ids = new Set(threads.map((t) => t.id))
  const kids = new Map<string, Thread[]>()
  const roots: Thread[] = []
  for (const t of threads) {
    if (t.parentId && ids.has(t.parentId) && t.parentId !== t.id) {
      const a = kids.get(t.parentId) ?? []
      a.push(t); kids.set(t.parentId, a)
    } else roots.push(t)
  }
  const out: string[] = []
  const seen = new Set<string>()
  const walk = (t: Thread, prefix: string, last: boolean, top: boolean) => {
    if (seen.has(t.id)) return
    seen.add(t.id)
    out.push((top ? '' : prefix + (last ? '└─ ' : '├─ ')) + threadLine(t))
    const c = kids.get(t.id) ?? []
    c.forEach((k, i) => walk(k, top ? '' : prefix + (last ? '   ' : '│  '), i === c.length - 1, false))
  }
  roots.forEach((r) => walk(r, '', true, true))
  // cycles: anything never reached
  for (const t of threads) if (!seen.has(t.id)) walk(t, '', true, true)
  return out.join('\n')
}

export function machineLine(m: MachineInfo): string {
  return [m.id.padEnd(10), (m.online ? 'online' : 'offline').padEnd(8), m.os.padEnd(7), m.name, `harnesses=${m.harnesses.join(',') || '-'}`, `tools=${m.tools.length}`, m.online ? '' : `lastSeen=${m.lastSeen}`].filter(Boolean).join('  ')
}

export function toolLine(t: ToolDescriptor): string {
  return `${t.name}${t.dangerous ? ' [!]' : ''}  ${t.description.split('\n')[0] ?? ''}`
}

const clip = (s: string, n = 400) => (s.length > n ? s.slice(0, n) + `… (+${s.length - n})` : s)

export function blockText(b: ContentBlock): string {
  switch (b.type) {
    case 'text': return b.text
    case 'thinking': return `(thinking) ${clip(b.text, 200)}`
    case 'image': return `[image ${b.mediaType} ${b.dataRef}]`
    case 'tool_use': return `→ ${b.machineId ? b.machineId + '/' : ''}${b.name} ${clip(JSON.stringify(b.input), 200)}`
    case 'tool_result': return `${b.isError ? '✗' : '←'} ${clip(b.content)}`
  }
}

export function eventLine(e: ThreadEvent): string {
  const b = e.body
  const h = `#${e.seq}`
  switch (b.kind) {
    case 'message': return `${h} ${b.role}${b.model ? ` (${modelStr(b.model)})` : ''}: ${b.content.map(blockText).join('\n    ')}`
    case 'turn_start': return `${h} -- turn ${b.turnId} start ${modelStr(b.model)}`.trimEnd()
    case 'turn_end': return `${h} -- turn ${b.turnId} ${b.status}${b.error ? `: ${b.error}` : ''}`
    case 'state': return `${h} [state ${b.state}${b.detail ? `: ${b.detail}` : ''}]`
    case 'model_changed': return `${h} [model -> ${modelStr(b.model)}]`
    case 'permission_request': return `${h} ? permission ${b.requestId}: ${b.tool} ${clip(JSON.stringify(b.input), 200)}`
    case 'permission_response': return `${h} permission ${b.requestId} ${b.allow ? 'allowed' : 'denied'}`
    case 'decision': return `${h} ${decisionLine(b.decision)}`
    case 'qa': return `${h} Q${b.qa.number}: ${b.qa.question}${b.qa.answer ? ` — ${b.qa.answer}` : ''}`
    case 'report_spawned': return `${h} [report ${b.childId}] ${clip(b.brief, 200)}`
    case 'report_update': return `${h} [report ${b.childId}${b.done ? ' done' : ''}] ${clip(b.text, 200)}`
    case 'migrated': return `${h} [migrated -> ${b.to.threadId} ${b.to.harness}@${b.to.machineId}]`
    case 'native_raw': return `${h} [${b.lines} native lines]`
  }
}

export function decisionLine(d: Decision): string {
  return `D${d.number} [${d.status}] ${d.title}${d.answer ? ` — answered: ${d.answer}` : ''}`
}

export function decisionBlock(d: Decision): string {
  const lines = [decisionLine(d)]
  if (d.context) lines.push('  ' + d.context.split('\n').join('\n  '))
  for (const o of d.options) lines.push(`  ${o.key}. ${o.text}${o.draftReply ? `\n     draft: ${o.draftReply}` : ''}`)
  if (d.recommendation) lines.push(`  Recommendation: ${d.recommendation}`)
  return lines.join('\n')
}

export function qaLine(q: QAItem): string {
  return `Q${q.number}${q.dropped ? ' [dropped]' : ''}: ${q.question}${q.answer ? `\n  A: ${q.answer}` : q.dispatchedTo ? `\n  Dispatched to ${q.dispatchedTo}` : ''}`
}
