// The signed-in app: thread list, thread view, decisions & Q&A, machines & tools, settings tab.
// Data comes from the shared HubApi and LiveSocket owned by App (see app.tsx); `epoch` changes after each
// sign-in/unlock so lists are reloaded.
import type { ComponentChild } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { ContentBlock, Decision, HarnessKind, MachineInfo, ModelSelection, ProviderProfile, QAItem, Thread, ThreadEvent, ToolDescriptor } from '@hub/protocol'
import type { HubApi, LiveSocket, SocketStatus } from './api'
import type { KV } from './auth'
import { activityOf, applyEvents, buildTree, hasGap, emptyView, filterThreads, flattenTree, isArchived, mergeThreads, upsertThread, type Item, type ThreadView, type TreeNode } from './reducer'
import { formatDate } from './format'

const HUB = 'm_hub'
const HARNESSES: HarnessKind[] = ['server', 'claude-code', 'codex', 'acp', 'dsh']
/** archived threads drawn per "Show more" (there can be thousands: 1,743 Codex sessions on the owner's Mac) */
export const ARCHIVED_PAGE = 200

type Panel = 'thread' | 'decisions' | 'machines' | 'settings'

export interface ShellProps {
  api: HubApi
  live: LiveSocket
  /** bumps after each sign-in/unlock: reload lists */
  epoch: number
  /** kept mounted but hidden behind the locked screen */
  hidden?: boolean
  /** last hub check failed: showing cached copies */
  offline?: boolean
  storage?: KV
  cacheThread?: (msg: unknown) => void
  /** switch to the Settings tab (after a recovery-key sign-in) */
  openSettings?: boolean
  settings: () => ComponentChild
}

export function Shell({ api, live, epoch, hidden, offline, storage, cacheThread, openSettings, settings }: ShellProps) {
  const [threads, setThreads] = useState<Thread[]>([])
  const [machines, setMachines] = useState<MachineInfo[]>([])
  const [providers, setProviders] = useState<ProviderProfile[]>([])
  const [sel, setSel] = useState<string | null>(() => storage?.get('hub.sel') ?? null)
  const [views, setViews] = useState<Record<string, ThreadView>>({})
  const [status, setStatus] = useState<SocketStatus>(live.status)
  const [panel, setPanel] = useState<Panel>(openSettings ? 'settings' : 'thread')
  const [machineFilter, setMF] = useState('')
  const [q, setQ] = useState('')
  const [showList, setShowList] = useState(!openSettings)
  // Archived (D12 B): loaded when first opened, then kept current by the live index like the rest
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [archivedLoad, setArchivedLoad] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle')
  const [archivedShown, setArchivedShown] = useState(ARCHIVED_PAGE)

  const ingest = (threadId: string, events: ThreadEvent[], base = false) => {
    rememberRaw(threadId, events)
    setViews((vs) => ({ ...vs, [threadId]: applyEvents(vs[threadId] ?? emptyView(), events, { base }) }))
  }

  useEffect(() => {
    setStatus(live.status)
    const off = live.listen({
      onEvents: ingest,
      onThread: (t) => setThreads((l) => upsertThread(l, t)),
      onMachine: (m) => setMachines((l) => { const i = l.findIndex((x) => x.id === m.id); if (i < 0) return [...l, m]; const c = [...l]; c[i] = m; return c }),
      onStatus: setStatus,
    })
    live.subscribeIndex()
    return () => { off(); rawStore.clear() }
  }, [live])

  // the main list leaves out threads archived in their app; those already loaded stay until Archived reloads
  const loadThreads = () => api.threads({ archived: false }).then((l) => setThreads((cur) => mergeThreads(cur.filter((t) => t.archived), l))).catch(() => {})
  const loadArchived = () => {
    setArchivedLoad('loading')
    api.threads({ archived: true, limit: 10_000 })
      .then((l) => { setThreads((cur) => mergeThreads(cur.filter((t) => !t.archived), l)); setArchivedLoad('loaded') })
      .catch(() => setArchivedLoad('error'))
  }
  useEffect(() => {
    loadThreads()
    setArchivedLoad('idle')
    api.machines().then(setMachines).catch(() => {})
    api.providers().then(setProviders).catch(() => {})
  }, [api, epoch])
  useEffect(() => { if (archivedOpen && archivedLoad === 'idle') loadArchived() }, [archivedOpen, archivedLoad])
  // a remembered selection that is not in the loaded lists (an archived thread, say)
  useEffect(() => {
    if (!sel || threads.some((t) => t.id === sel)) return
    api.thread(sel).then((t) => setThreads((l) => upsertThread(l, t))).catch(() => {})
  }, [sel, epoch])

  useEffect(() => { if (openSettings) { setPanel('settings'); setShowList(false) } }, [openSettings])

  // load + subscribe the selected thread
  useEffect(() => {
    if (!sel) return
    storage?.set('hub.sel', sel)
    let cancelled = false
    const after = views[sel]?.lastSeq ?? 0
    api.allEvents(sel, after).then((evs) => { if (!cancelled) ingest(sel, evs) })
      .catch(async () => {
        // offline: read the copy the service worker saved (it may not start at seq 1, hence base)
        const j = await api.offlineCopy(sel)
        if (j?.events && !cancelled) ingest(sel, j.events, after === 0)
      })
      .finally(() => { if (!cancelled) live.subscribe(sel, after) })
    return () => { cancelled = true; live.unsubscribe(sel) }
  }, [sel])

  // keep the live sub's afterSeq current, and hand last-viewed thread to the SW for offline reading
  const view = sel ? views[sel] : undefined
  const thread = threads.find((t) => t.id === sel)
  // events beyond a seq gap are held by the reducer; fill the gap over REST, then let the socket resume past it
  const filling = useRef(new Set<string>())
  useEffect(() => {
    if (!sel || !view) return
    live.ack(sel, view.lastSeq)
    if (!hasGap(view) || filling.current.has(sel)) return
    const id = sel
    filling.current.add(id)
    api.allEvents(id, view.lastSeq).then((evs) => ingest(id, evs)).catch(() => {}).finally(() => filling.current.delete(id))
  }, [sel, view?.lastSeq, view?.held.length])
  useEffect(() => {
    if (!sel || !view || !cacheThread) return
    const id = setTimeout(() => cacheThread({ t: 'cache-thread', threadId: sel, thread, events: rawEvents(sel) }), 1000)
    return () => clearTimeout(id)
  }, [view?.lastSeq])

  const shown = filterThreads(threads, { machine: machineFilter || undefined, q })
  const rows = flattenTree(buildTree(shown.filter((t) => !isArchived(t))))
  const archivedRows = archivedOpen ? flattenTree(buildTree(shown.filter(isArchived))) : []
  const archivedCount = archivedLoad === 'loaded' ? threads.filter(isArchived).length : undefined
  const pick = (id: string) => { setSel(id); setPanel('thread'); setShowList(false) }
  const row = (n: TreeNode, date = false) => (
    <ThreadRow key={n.thread.id} n={n} selected={n.thread.id === sel} machines={machines} date={date} onPick={pick} />
  )
  const go = (p: Panel) => { setPanel(p); setShowList(false) }

  return (
    <div class={`shell ${showList ? 'list-open' : ''}`} hidden={hidden}>
      <aside class="sidebar">
        <header class="bar">
          <strong>Agent Hub</strong>
          <span class={`dot ${status}`} title={`socket ${status}`} />
          <button class="ghost" onClick={() => go('machines')}>Machines</button>
          <button class="ghost" onClick={() => go('settings')}>Settings</button>
        </header>
        <div class="filters">
          <input placeholder="Search threads" value={q} onInput={(e) => setQ(e.currentTarget.value)} />
          <select value={machineFilter} onChange={(e) => setMF(e.currentTarget.value)}>
            <option value="">All machines</option>
            {machines.map((m) => <option value={m.id}>{m.name}{m.online ? '' : ' (offline)'}</option>)}
          </select>
        </div>
        <NewThread api={api} machines={machines} providers={providers} onCreated={(t) => { setThreads((l) => upsertThread(l, t)); pick(t.id) }} />
        <div class="lists">
          <ul class="tree">
            {rows.map((n) => row(n))}
            {rows.length === 0 && <li class="empty">No threads</li>}
          </ul>
          <button class="ghost archived-toggle" aria-expanded={archivedOpen} onClick={() => setArchivedOpen(!archivedOpen)}>
            {archivedOpen ? '▾' : '▸'} Archived{archivedCount !== undefined ? ` (${archivedCount})` : ''}
          </button>
          {archivedOpen && (
            <ul class="tree archived-list">
              {archivedLoad === 'loading' && <li class="empty">Loading archived threads…</li>}
              {archivedLoad === 'error' && <li class="empty">Could not load archived threads. <button class="ghost" onClick={loadArchived}>Retry</button></li>}
              {archivedRows.slice(0, archivedShown).map((n) => row(n, true))}
              {archivedLoad === 'loaded' && archivedRows.length === 0 && <li class="empty">No archived threads</li>}
              {archivedRows.length > archivedShown && (
                <li class="more"><button class="ghost" onClick={() => setArchivedShown(archivedShown + ARCHIVED_PAGE)}>Show more ({archivedRows.length - archivedShown} more)</button></li>
              )}
            </ul>
          )}
        </div>
      </aside>
      <main class="main">
        {offline && <div class="banner" role="status">Offline: showing saved copies. Sending needs the hub.</div>}
        <header class="bar">
          <button class="ghost mobile-only" aria-label="Thread list" onClick={() => setShowList(true)}>☰</button>
          <nav class="tabs">
            <button class={panel === 'thread' ? 'on' : ''} onClick={() => setPanel('thread')}>Thread</button>
            <button class={panel === 'decisions' ? 'on' : ''} onClick={() => setPanel('decisions')} disabled={!sel}>
              Decisions & Q&A{view && openDecisions(view) ? ` (${openDecisions(view)})` : ''}
            </button>
            <button class={panel === 'machines' ? 'on' : ''} onClick={() => setPanel('machines')}>Machines & Tools</button>
            <button class={panel === 'settings' ? 'on' : ''} onClick={() => setPanel('settings')}>Settings</button>
          </nav>
        </header>
        {panel === 'settings' && settings()}
        {panel === 'machines' && <MachinesPanel api={api} machines={machines} />}
        {panel === 'decisions' && sel && <DecisionsPanel api={api} threadId={sel} view={view} />}
        {panel === 'thread' && (thread && sel
          ? <ThreadPane key={thread.id} api={api} thread={thread} view={view ?? emptyView()} machines={machines} providers={providers} onMigrated={(id) => { loadThreads(); pick(id) }} />
          : <p class="empty pad">Select a thread.</p>)}
      </main>
    </div>
  )
}

function ThreadRow({ n, selected, machines, date, onPick }: { n: TreeNode; selected: boolean; machines: MachineInfo[]; date: boolean; onPick: (id: string) => void }) {
  const t = n.thread
  return (
    <li class={selected ? 'sel' : ''} style={{ paddingLeft: `${8 + n.depth * 16}px` }} onClick={() => onPick(t.id)}>
      <span class="branch">{n.depth > 0 ? '└' : ''}</span>{/* always present: keeps the 3-column grid aligned */}
      <span class="title">{t.title || t.id}</span>
      <span class={`badge ${t.state}`}>{t.state}</span>
      <span class="meta">{t.harness} · {machineName(machines, t.machineId)}{date ? ` · ${formatDate(activityOf(t)).slice(0, 10)}` : ''}</span>
    </li>
  )
}

// events are folded into views; for the offline copy we also keep the raw events (last 5000 per thread)
// keyed by seq so out-of-order frames (a late replay behind live events) are not dropped
const rawStore = new Map<string, Map<number, ThreadEvent>>()
function rememberRaw(id: string, evs: ThreadEvent[]) {
  let m = rawStore.get(id)
  if (!m) rawStore.set(id, m = new Map())
  for (const e of evs) m.set(e.seq, e)
}
function rawEvents(id: string, max = 5000): ThreadEvent[] {
  return [...(rawStore.get(id)?.values() ?? [])].sort((a, b) => a.seq - b.seq).slice(-max)
}

function openDecisions(v: ThreadView) { return [...v.decisions.values()].filter((d) => d.status === 'open').length }
function machineName(ms: MachineInfo[], id: string) { return ms.find((m) => m.id === id)?.name ?? id }
function modelLabel(m?: ModelSelection) { return m ? `${m.providerId}/${m.model}` : 'default model' }

function NewThread({ api, machines, providers, onCreated }: { api: HubApi; machines: MachineInfo[]; providers: ProviderProfile[]; onCreated: (t: Thread) => void }) {
  const [open, setOpen] = useState(false)
  const [harness, setHarness] = useState<HarnessKind>('server')
  const [machineId, setMachine] = useState(HUB)
  const [model, setModel] = useState('')
  const [title, setTitle] = useState('')
  const [cwd, setCwd] = useState('')
  const [nativeModel, setNativeModel] = useState('')
  const [err, setErr] = useState('')
  if (!open) return <button class="new" onClick={() => setOpen(true)}>+ New thread</button>
  // Native harnesses run the machine's own CLI, which takes its own model names (e.g. Claude Code: opus / sonnet /
  // haiku), so they get a free-text model box instead of the hub's API provider catalog.
  const native = harness !== 'server'
  const create = async () => {
    if (native && machineId === HUB && !machines.some((m) => m.id === HUB)) { setErr('Pick the machine that should run this thread.'); return }
    const nm = nativeModel.trim()
    try {
      const t = await api.createThread({
        title: title || undefined, harness, machineId: native ? machineId : HUB,
        model: native ? (nm ? { providerId: harness, model: nm } : undefined) : parseModel(model),
        cwd: native && cwd.trim() ? cwd.trim() : undefined,
      })
      setOpen(false); setErr(''); onCreated(t)
    } catch (x) { setErr((x as Error).message) }
  }
  return (
    <div class="card">
      <input placeholder="Title" value={title} onInput={(e) => setTitle(e.currentTarget.value)} />
      <HarnessMachine harness={harness} setHarness={setHarness} machineId={machineId} setMachine={setMachine} machines={machines} />
      {native && <input placeholder="Folder on that machine (absolute path)" value={cwd} onInput={(e) => setCwd(e.currentTarget.value)} autocapitalize="off" spellcheck={false} />}
      {native
        ? <input placeholder={harness === 'claude-code' ? 'Model (blank = default; opus, haiku…)' : 'Model (blank = CLI default)'} value={nativeModel} onInput={(e) => setNativeModel(e.currentTarget.value)} autocapitalize="off" spellcheck={false} />
        : <ModelSelect providers={providers} value={model} onChange={setModel} serverOnly />}
      {err && <p class="err">{err}</p>}
      <div class="row"><button onClick={create}>Create</button><button class="ghost" onClick={() => setOpen(false)}>Cancel</button></div>
    </div>
  )
}

function HarnessMachine(p: { harness: HarnessKind; setHarness: (h: HarnessKind) => void; machineId: string; setMachine: (m: string) => void; machines: MachineInfo[] }) {
  return (
    <div class="row">
      <select value={p.harness} onChange={(e) => p.setHarness(e.currentTarget.value as HarnessKind)}>
        {HARNESSES.map((h) => <option value={h}>{h}</option>)}
      </select>
      <select value={p.machineId} onChange={(e) => p.setMachine(e.currentTarget.value)} disabled={p.harness === 'server'}>
        <option value={HUB}>hub server</option>
        {p.machines.filter((m) => m.id !== HUB).map((m) => <option value={m.id}>{m.name}{m.online ? '' : ' (offline)'}</option>)}
      </select>
    </div>
  )
}

function parseModel(s: string): ModelSelection | undefined {
  const i = s.indexOf('/')
  return i > 0 ? { providerId: s.slice(0, i), model: s.slice(i + 1) } : undefined
}

function ModelSelect({ providers, value, onChange, serverOnly }: { providers: ProviderProfile[]; value: string; onChange: (v: string) => void; serverOnly?: boolean }) {
  return (
    <select value={value} onChange={(e) => onChange(e.currentTarget.value)}>
      <option value="">default model</option>
      {providers.filter((p) => !serverOnly || p.usage === 'any').map((p) => (
        <optgroup label={p.label}>{p.models.map((m) => <option value={`${p.id}/${m}`}>{m}</option>)}</optgroup>
      ))}
    </select>
  )
}

function ThreadPane({ api, thread, view, machines, providers, onMigrated }: { api: HubApi; thread: Thread; view: ThreadView; machines: MachineInfo[]; providers: ProviderProfile[]; onMigrated: (id: string) => void }) {
  const [text, setText] = useState('')
  const [queued, setQueued] = useState(false)
  const [picker, setPicker] = useState(false)
  const [migrate, setMigrate] = useState(false)
  const [err, setErr] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const machine = machines.find((m) => m.id === thread.machineId)
  const offline = thread.machineId !== HUB && machine ? !machine.online : thread.state === 'offline'
  const model = view.model ?? thread.model
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }) }, [view.lastSeq])

  const send = async () => {
    if (!text.trim()) return
    try {
      const r = await api.send(thread.id, [{ type: 'text', text }])
      setQueued(r.queued); setText(''); setErr('')
    } catch (x) { setErr((x as Error).message) }
  }
  const swap = async (v: string) => { const m = parseModel(v); if (m) await api.setModel(thread.id, m).catch((x) => setErr(x.message)); setPicker(false) }

  return (
    <section class="thread">
      <div class="thead">
        <h2>{thread.title || thread.id}</h2>
        <span class={`badge ${view.state ?? thread.state}`}>{view.state ?? thread.state}</span>
        {thread.archived && <span class="badge archived">{thread.harness === 'codex' ? 'archived in Codex' : 'archived'}</span>}
        <span class="meta">{thread.harness} on {machine?.name ?? thread.machineId}{offline ? ' (offline, read-only mirror)' : ''}</span>
        <button class="chip" onClick={() => setPicker(!picker)} disabled={thread.harness !== 'server'} title={thread.harness === 'server' ? 'Swap model' : 'Native threads: migrate to change model'}>{modelLabel(model)}</button>
        {picker && <ModelSelect providers={providers} value={model ? `${model.providerId}/${model.model}` : ''} onChange={swap} serverOnly />}
        <button class="ghost" onClick={() => setMigrate(true)}>Migrate</button>
        {view.running && <button class="ghost" onClick={() => api.interrupt(thread.id).catch((x) => setErr(x.message))}>Stop</button>}
      </div>
      <div class="events">
        {view.items.map((it, idx) => <ItemView key={`${it.k}-${it.seq}-${idx}`} it={it} onPerm={(allow) => it.k === 'perm' && api.permission(thread.id, it.requestId, allow).catch((x) => setErr(x.message))} />)}
        {view.running && <div class="running">working…</div>}
        <div ref={end} />
      </div>
      {err && <p class="err pad">{err}</p>}
      <div class="composer">
        {(offline || queued) && <span class="queued">{offline ? 'Machine offline: messages will queue' : 'Queued'}</span>}
        {thread.archived && thread.harness === 'codex' && <span class="queued">Archived in Codex: sending a message unarchives it there first.</span>}
        <textarea rows={2} value={text} placeholder="Message" onInput={(e) => setText(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send() }} />
        <button onClick={send}>Send</button>
      </div>
      {migrate && <MigrateDialog api={api} thread={thread} machines={machines} providers={providers} onClose={() => setMigrate(false)} onDone={(id) => { setMigrate(false); onMigrated(id) }} />}
    </section>
  )
}

function ItemView({ it, onPerm }: { it: Item; onPerm: (allow: boolean) => void }) {
  if (it.k === 'note') return <div class="note">{it.text}</div>
  if (it.k === 'tool') return (
    <details class={`tool ${it.result?.isError ? 'error' : ''}`}>
      <summary>🔧 {it.machineId ? `${it.machineId}/` : ''}{it.name}{it.result ? '' : ' …'}</summary>
      <pre>{JSON.stringify(it.input, null, 2)}</pre>
      {it.result && <pre class="result">{it.result.content}</pre>}
    </details>
  )
  if (it.k === 'perm') return (
    <div class="perm">
      <div>Permission: <code>{it.tool}</code></div>
      <pre>{JSON.stringify(it.input, null, 2)}</pre>
      {it.answer ? <div class="meta">{it.answer.allow ? 'Allowed' : 'Denied'}{it.answer.note ? ` — ${it.answer.note}` : ''}</div>
        : <div class="row"><button onClick={() => onPerm(true)}>Allow</button><button class="danger" onClick={() => onPerm(false)}>Deny</button></div>}
    </div>
  )
  return (
    <div class={`msg ${it.role}`}>
      {it.blocks.map((b) => <Block b={b} />)}
      {it.model && <div class="meta">{modelLabel(it.model)}</div>}
    </div>
  )
}

function Block({ b }: { b: ContentBlock }) {
  if (b.type === 'text') return <div class="text">{b.text}</div>
  if (b.type === 'thinking') return <details class="thinking"><summary>Thinking</summary><div class="text">{b.text}</div></details>
  if (b.type === 'image') return <div class="meta">[image {b.mediaType}]</div>
  return null
}

function MigrateDialog({ api, thread, machines, providers, onClose, onDone }: { api: HubApi; thread: Thread; machines: MachineInfo[]; providers: ProviderProfile[]; onClose: () => void; onDone: (id: string) => void }) {
  const [harness, setHarness] = useState<HarnessKind>(thread.harness)
  const [machineId, setMachine] = useState(thread.machineId)
  const [model, setModel] = useState('')
  const [cwd, setCwd] = useState(thread.native?.cwd ?? '')
  const [err, setErr] = useState('')
  const go = async () => {
    try {
      const r = await api.migrate(thread.id, { toHarness: harness, toMachineId: harness === 'server' ? HUB : machineId, toModel: parseModel(model), cwd: cwd || undefined })
      onDone(r.newThreadId)
    } catch (x) { setErr((x as Error).message) }
  }
  const same = harness === thread.harness
  return (
    <div class="modal" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div class="card">
        <h3>Migrate thread</h3>
        <HarnessMachine harness={harness} setHarness={setHarness} machineId={machineId} setMachine={setMachine} machines={machines} />
        <ModelSelect providers={providers} value={model} onChange={setModel} serverOnly={harness === 'server'} />
        <input placeholder="Working directory (optional)" value={cwd} onInput={(e) => setCwd(e.currentTarget.value)} />
        <p class="meta">{same ? 'Same harness: the native session is re-materialized on the target, same session id.' : 'Different harness: a new thread is seeded from the history; this one is marked migrated.'}</p>
        {err && <p class="err">{err}</p>}
        <div class="row"><button onClick={go}>Migrate</button><button class="ghost" onClick={onClose}>Cancel</button></div>
      </div>
    </div>
  )
}

function DecisionsPanel({ api, threadId, view }: { api: HubApi; threadId: string; view?: ThreadView }) {
  const [ds, setDs] = useState<Decision[]>([])
  const [qa, setQa] = useState<QAItem[]>([])
  const [question, setQuestion] = useState('')
  const [err, setErr] = useState('')
  const load = () => { api.decisions(threadId).then(setDs).catch(() => {}); api.qa(threadId).then(setQa).catch(() => {}) }
  useEffect(load, [threadId])
  // live upserts from the event stream win over the fetched list
  const decisions = mergeBy(ds, view ? [...view.decisions.values()] : [], (d) => String(d.number)).sort((a, b) => a.number - b.number)
  const qas = mergeBy(qa, view ? [...view.qa.values()] : [], (q) => q.number).sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }))
  return (
    <section class="pad scroll">
      <h3>Decisions</h3>
      {decisions.length === 0 && <p class="empty">None.</p>}
      {decisions.map((d) => <DecisionCard d={d} onAnswer={async (a) => { try { await api.answerDecision(threadId, d.number, a); setErr(''); load() } catch (x) { setErr((x as Error).message) } }} />)}
      {err && <p class="err">{err}</p>}
      <h3>Q&A</h3>
      {qas.filter((x) => !x.dropped).map((x) => (
        <div class="card"><strong>Q{x.number}.</strong> {x.question}
          {x.answer ? <div class="text">{x.answer}</div> : x.dispatchedTo ? <div class="meta">Dispatched to {x.dispatchedTo}</div> : <div class="meta">Unanswered</div>}
        </div>
      ))}
      <div class="row"><input placeholder="Ask a question" value={question} onInput={(e) => setQuestion(e.currentTarget.value)} />
        <button onClick={async () => { if (question.trim()) { try { await api.ask(threadId, question); setQuestion(''); load() } catch (x) { setErr((x as Error).message) } } }}>Ask</button></div>
    </section>
  )
}

function DecisionCard({ d, onAnswer }: { d: Decision; onAnswer: (a: string) => void }) {
  const [free, setFree] = useState('')
  return (
    <div class={`card decision ${d.status}`}>
      <div><strong>D{d.number}.</strong> {d.title} <span class={`badge ${d.status}`}>{d.status}</span></div>
      <div class="text">{d.context}</div>
      {d.recommendation && <div class="meta">Recommendation: {d.recommendation}</div>}
      {d.status === 'open' ? <>
        <div class="options">{d.options.map((o) => <button title={o.draftReply} onClick={() => onAnswer(`D${d.number}: ${o.key}`)}>{o.key}. {o.text}</button>)}</div>
        <div class="row"><input placeholder="Answer in your own words" value={free} onInput={(e) => setFree(e.currentTarget.value)} />
          <button onClick={() => free.trim() && onAnswer(`D${d.number}: ${free}`)}>Answer</button></div>
      </> : d.answer && <div class="text">Answer: {d.answer}</div>}
    </div>
  )
}

function mergeBy<T>(a: T[], b: T[], key: (x: T) => string): T[] {
  const m = new Map<string, T>()
  for (const x of a) m.set(key(x), x)
  for (const x of b) m.set(key(x), x)
  return [...m.values()]
}

function MachinesPanel({ api, machines }: { api: HubApi; machines: MachineInfo[] }) {
  const [tools, setTools] = useState<ToolDescriptor[]>([])
  const [tool, setTool] = useState('')
  const [input, setInput] = useState('{}')
  const [out, setOut] = useState('')
  useEffect(() => { api.tools().then(setTools).catch(() => {}) }, [machines.length])
  const call = async () => {
    try { setOut(JSON.stringify((await api.callTool(tool, JSON.parse(input))).output, null, 2)) }
    catch (x) { setOut(`Error: ${(x as Error).message}`) }
  }
  const desc = tools.find((t) => t.name === tool)
  return (
    <section class="pad scroll">
      <h3>Machines</h3>
      {machines.map((m) => (
        <div class="card"><strong>{m.name}</strong> <span class={`badge ${m.online ? 'idle' : 'offline'}`}>{m.online ? 'online' : 'offline'}</span>
          <div class="meta">{m.id} · {m.os} · harnesses: {m.harnesses.join(', ') || 'none'} · {m.tools.length} tools · last seen {m.lastSeen}</div>
        </div>
      ))}
      <h3>Call a tool</h3>
      <select value={tool} onChange={(e) => { setTool(e.currentTarget.value); setInput('{}') }}>
        <option value="">Choose tool</option>
        {tools.map((t) => <option value={t.name}>{t.name}{t.dangerous ? ' ⚠' : ''}</option>)}
      </select>
      {desc && <p class="meta">{desc.description}</p>}
      {desc && <details><summary>Input schema</summary><pre>{JSON.stringify(desc.inputSchema, null, 2)}</pre></details>}
      <textarea rows={6} value={input} onInput={(e) => setInput(e.currentTarget.value)} />
      <button onClick={call} disabled={!tool}>Call</button>
      {out && <pre class="result">{out}</pre>}
    </section>
  )
}
