// Pure helpers: fold a thread's event log into renderable view state; build the thread tree.
import type { ContentBlock, Decision, ModelSelection, QAItem, Thread, ThreadEvent, ThreadId, ThreadState } from '@hub/protocol'

export type Item =
  | { k: 'msg'; seq: number; role: 'user' | 'assistant' | 'system'; blocks: ContentBlock[]; model?: ModelSelection }
  | { k: 'tool'; seq: number; id: string; name: string; input: unknown; machineId?: string; result?: { content: string; isError?: boolean } }
  | { k: 'perm'; seq: number; requestId: string; tool: string; input: unknown; answer?: { allow: boolean; note?: string } }
  | { k: 'note'; seq: number; text: string }

export interface ThreadView {
  lastSeq: number
  items: Item[]
  model?: ModelSelection
  state?: ThreadState
  running: boolean
  decisions: Map<number, Decision>
  qa: Map<string, QAItem>
  pendingPermissions: number
  /** Events past a gap (seq > lastSeq + 1), held until the missing seqs arrive. Seqs are gapless per thread. */
  held: ThreadEvent[]
}

export const emptyView = (): ThreadView => ({ lastSeq: 0, items: [], running: false, decisions: new Map(), qa: new Map(), pendingPermissions: 0, held: [] })

/** True when events are waiting on missing seqs; the caller should refetch `after=lastSeq` over REST. */
export const hasGap = (v: ThreadView) => v.held.length > 0

/**
 * Apply events strictly in seq order (seqs are gapless). Already-seen seqs are ignored (safe on resume);
 * events beyond a gap are held, not applied, so a late replay (e.g. hub resends 501..1000 after live 1001
 * arrived) is never dropped. `base: true` lets an empty view start at the first given seq (an offline
 * snapshot that does not begin at 1).
 */
export function applyEvents(v: ThreadView, events: ThreadEvent[], opts: { base?: boolean } = {}): ThreadView {
  const pool = new Map<number, ThreadEvent>()
  for (const e of v.held) pool.set(e.seq, e)
  for (const e of events) if (e.seq > v.lastSeq) pool.set(e.seq, e)
  const sorted = [...pool.values()].sort((a, b) => a.seq - b.seq)
  let next: ThreadView | null = null
  let last = v.lastSeq
  if (opts.base && last === 0 && v.items.length === 0 && sorted.length) last = sorted[0]!.seq - 1
  let i = 0
  for (; i < sorted.length && sorted[i]!.seq === last + 1; i++) {
    const ev = sorted[i]!
    if (!next) next = { ...v, items: [...v.items], decisions: new Map(v.decisions), qa: new Map(v.qa) }
    applyOne(next, ev)
    next.lastSeq = last = ev.seq
  }
  const held = sorted.slice(i)
  if (!next) {
    if (held.length === v.held.length) return v
    return { ...v, held }
  }
  next.held = held
  next.pendingPermissions = next.items.filter((x) => x.k === 'perm' && !x.answer).length
  return next
}

function applyOne(v: ThreadView, ev: ThreadEvent) {
  const b = ev.body
  switch (b.kind) {
    case 'message': {
      let plain: ContentBlock[] = []
      const flush = () => { if (plain.length) v.items.push({ k: 'msg', seq: ev.seq, role: b.role, blocks: plain, model: b.model }); plain = [] }
      for (const c of b.content) {
        if (c.type === 'tool_use') flush(), v.items.push({ k: 'tool', seq: ev.seq, id: c.id, name: c.name, input: c.input, machineId: c.machineId })
        else if (c.type === 'tool_result') {
          const t = findLast(v.items, (i) => i.k === 'tool' && i.id === c.toolUseId)
          if (t && t.k === 'tool') replace(v, t, { ...t, result: { content: c.content, isError: c.isError } })
          else v.items.push({ k: 'note', seq: ev.seq, text: `tool result (${c.toolUseId}): ${c.content}` })
        } else plain.push(c)
      }
      flush()
      if (b.model) v.model = b.model
      break
    }
    case 'turn_start': v.running = true; if (b.model) v.model = b.model; break
    case 'turn_end':
      v.running = false
      // The hub records 'state running' when a turn starts but sets the thread idle/error on turn_end without a
      // separate state event (packages/hub server.ts), so derive the state here the same way.
      if (v.state === 'running' || v.state === 'waiting_input' || v.state === 'queued') v.state = b.status === 'error' ? 'error' : 'idle'
      if (b.status !== 'completed') v.items.push({ k: 'note', seq: ev.seq, text: `turn ${b.status}${b.error ? ': ' + b.error : ''}` })
      break
    case 'state': v.state = b.state; break
    case 'model_changed': v.model = b.model; v.items.push({ k: 'note', seq: ev.seq, text: `model → ${b.model.providerId}/${b.model.model}` }); break
    case 'permission_request': v.items.push({ k: 'perm', seq: ev.seq, requestId: b.requestId, tool: b.tool, input: b.input }); break
    case 'permission_response': {
      const p = findLast(v.items, (i) => i.k === 'perm' && i.requestId === b.requestId)
      if (p && p.k === 'perm') replace(v, p, { ...p, answer: { allow: b.allow, note: b.note } })
      break
    }
    case 'decision': v.decisions.set(b.decision.number, b.decision); break
    case 'qa': v.qa.set(b.qa.number, b.qa); break
    case 'report_spawned': v.items.push({ k: 'note', seq: ev.seq, text: `Report spawned → ${b.childId}: ${b.brief}` }); break
    case 'report_update': v.items.push({ k: 'note', seq: ev.seq, text: `Report ${b.childId}${b.done ? ' (done)' : ''}: ${b.text}` }); break
    case 'migrated': v.items.push({ k: 'note', seq: ev.seq, text: `Migrated → ${b.to.threadId} (${b.to.harness} on ${b.to.machineId})` }); break
    case 'native_raw': break
  }
}

function findLast<T>(a: T[], f: (x: T) => boolean): T | undefined { for (let i = a.length - 1; i >= 0; i--) if (f(a[i]!)) return a[i]; return undefined }
function replace(v: ThreadView, old: Item, neu: Item) { const i = v.items.lastIndexOf(old); if (i >= 0) v.items[i] = neu }

export interface TreeNode { thread: Thread; children: TreeNode[]; depth: number }

/** Listed under Archived: archived in its native app (Codex, D12 B), or a thread that migrated away. */
export const isArchived = (t: Thread) => !!t.archived || t.state === 'archived'
/** Last activity: the native session's own time for mirrored threads (their history may be uploaded much later). */
export const activityOf = (t: Thread) => t.activityAt ?? t.updatedAt

/** Merge `incoming` into `base` by id (incoming wins). */
export function mergeThreads(base: Thread[], incoming: Thread[]): Thread[] {
  const m = new Map(base.map((t) => [t.id, t]))
  for (const t of incoming) m.set(t.id, t)
  return [...m.values()]
}

/** Build a forest by parentId; orphans (parent missing) become roots. Newest activity first. */
export function buildTree(threads: Thread[]): TreeNode[] {
  const byId = new Map<ThreadId, TreeNode>()
  for (const t of threads) byId.set(t.id, { thread: t, children: [], depth: 0 })
  const roots: TreeNode[] = []
  // a parentId cycle (A->B->A) would hide every thread in it; such threads become roots instead
  const inCycle = (t: Thread) => {
    const seen = new Set<ThreadId>([t.id])
    for (let c = t.parentId; c; c = byId.get(c)?.thread.parentId) { if (seen.has(c)) return true; seen.add(c) }
    return false
  }
  for (const n of byId.values()) {
    const p = n.thread.parentId ? byId.get(n.thread.parentId) : undefined
    if (p && p !== n && !inCycle(n.thread)) p.children.push(n); else roots.push(n)
  }
  const sort = (ns: TreeNode[], d: number) => {
    ns.sort((a, b) => activityOf(b.thread).localeCompare(activityOf(a.thread)))
    for (const n of ns) { n.depth = d; sort(n.children, d + 1) }
  }
  sort(roots, 0)
  return roots
}

export function flattenTree(ns: TreeNode[], out: TreeNode[] = []): TreeNode[] {
  for (const n of ns) { out.push(n); flattenTree(n.children, out) }
  return out
}

/** Client-side filter; keeps ancestors of matches so the tree stays readable. */
export function filterThreads(threads: Thread[], f: { machine?: string; q?: string }): Thread[] {
  const q = f.q?.trim().toLowerCase()
  const hit = (t: Thread) => (!f.machine || t.machineId === f.machine) && (!q || t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q))
  const byId = new Map(threads.map((t) => [t.id, t]))
  const keep = new Set<ThreadId>()
  for (const t of threads) if (hit(t)) {
    let c: Thread | undefined = t
    while (c && !keep.has(c.id)) { keep.add(c.id); c = c.parentId ? byId.get(c.parentId) : undefined }
  }
  return threads.filter((t) => keep.has(t.id))
}

export function upsertThread(list: Thread[], t: Thread): Thread[] {
  const i = list.findIndex((x) => x.id === t.id)
  if (i < 0) return [t, ...list]
  const c = [...list]; c[i] = t; return c
}
