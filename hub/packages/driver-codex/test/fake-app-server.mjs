// Fake `codex app-server`: newline-delimited JSON-RPC over stdio. Behaviour scripted by env FAKE_MODE.
import { createInterface } from 'node:readline'
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n')
let initialized = false
let srvId = 1000
const pendingSrv = new Map()
const threads = new Map()
for (let i = 0; i < 5; i++) threads.set(`thr_${i}`, { id: `thr_${i}`, preview: `preview ${i}`, name: i === 0 ? 'Named' : null, cwd: '/w', path: `/h/sessions/2026/01/0${i + 1}/rollout-2026-01-0${i + 1}T00-00-00-thr_${i}.jsonl`, ephemeral: false, createdAt: 1767225600 + i, updatedAt: 1767225600 + i, turns: [] })
// archived in Codex: listed only with `archived: true`; arc_1 is missing from Codex's index (useStateDbOnly)
const archivedPath = (id) => `/h/archived_sessions/rollout-2025-12-0${id.slice(-1)}T00-00-00-${id}.jsonl`
const sessionsPath = (id) => `/h/sessions/2025/12/0${id.slice(-1)}/rollout-2025-12-0${id.slice(-1)}T00-00-00-${id}.jsonl`
for (let i = 0; i < 2; i++) threads.set(`arc_${i}`, { id: `arc_${i}`, preview: `old ${i}`, name: null, cwd: '/w', path: archivedPath(`arc_${i}`), ephemeral: false, createdAt: 1764547200 + i, updatedAt: 1764547200 + i, turns: [], _archived: true, _unindexed: i === 1 })
// threads thread/list never returns (Codex leaves some thread-spawn subagents out); thread/read knows them
threads.set('sub_0', { id: 'sub_0', preview: 'subagent work', name: null, cwd: '/w', path: '/h/sessions/2025/11/30/rollout-2025-11-30T00-00-00-sub_0.jsonl', ephemeral: false, createdAt: 1764460800, updatedAt: 1764460800, turns: [], _hidden: true })
threads.set('sub_1', { id: 'sub_1', preview: 'archived subagent', name: null, cwd: '/w', path: '/h/archived_sessions/rollout-2025-10-01T00-00-00-sub_1.jsonl', ephemeral: false, createdAt: 1759276800, updatedAt: 1759276800, turns: [], _hidden: true })
// listed but not in `threads`: an older rollout file of thr_1 (same id, another file), and thr_2's file seen under
// archived_sessions by a listing that raced a move (same file name)
const extraListed = { active: [{ id: 'thr_1', preview: 'preview 1', name: null, cwd: '/w', path: '/h/sessions/2025/12/31/rollout-2025-12-31T00-00-00-thr_1.jsonl', ephemeral: false, createdAt: 1767139200, updatedAt: 1767139200 }],
  archived: [{ id: 'thr_2', preview: 'preview 2', name: null, cwd: '/w', path: '/h/archived_sessions/rollout-2026-01-03T00-00-00-thr_2.jsonl', ephemeral: false, createdAt: 1767225602, updatedAt: 1767225602 }] }
let turnN = 0
const mode = process.env.FAKE_MODE ?? 'normal'
const log = []

function askClient(method, params) {
  const id = srvId++
  out({ id, method, params })
  return new Promise((res) => pendingSrv.set(id, res))
}

async function runTurn(threadId, turnId, input) {
  const n = (method, params) => out({ method, params: { threadId, turnId, ...params } })
  n('turn/started', { turn: { id: turnId, items: [], status: 'inProgress' } })
  if (mode === 'approval') {
    n('item/started', { item: { type: 'commandExecution', id: 'cmd1', command: 'ls', cwd: '/w', status: 'inProgress' } })
    const r = await askClient('item/commandExecution/requestApproval', { threadId, turnId, itemId: 'cmd1', command: 'ls', cwd: '/w', reason: 'list' })
    log.push({ approvalDecision: r.decision })
    if (r.decision === 'cancel') return // hub aborted: wait for turn/interrupt
    const ok = r.decision === 'accept'
    n('item/completed', { item: { type: 'commandExecution', id: 'cmd1', command: 'ls', cwd: '/w', status: ok ? 'completed' : 'declined', aggregatedOutput: ok ? 'a\nb\n' : null, exitCode: ok ? 0 : null } })
  }
  if (mode === 'legacy') {
    const r = await askClient('execCommandApproval', { conversationId: threadId, callId: 'c1', command: ['ls'], cwd: '/w', parsedCmd: [], reason: 'list' })
    log.push({ approvalDecision: r.decision })
  }
  if (mode === 'hang') return // wait for interrupt
  n('item/started', { item: { type: 'agentMessage', id: 'msg1', text: '' } })
  n('item/agentMessage/delta', { itemId: 'msg1', delta: 'Hello ' })
  n('item/agentMessage/delta', { itemId: 'msg1', delta: 'world' })
  n('item/completed', { item: { type: 'agentMessage', id: 'msg1', text: mode === 'nodelta-text' ? '' : 'Hello world' } })
  if (mode === 'multiusage') { // two model calls in one turn, thread already had 100 in / 10 out / 50 cached
    n('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 4 }, total: { inputTokens: 110, outputTokens: 12, cachedInputTokens: 54 } } })
    n('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 20, outputTokens: 3, cachedInputTokens: 8 }, total: { inputTokens: 130, outputTokens: 15, cachedInputTokens: 62 } } })
  } else n('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, totalTokens: 15 }, total: {} } })
  const t = threads.get(threadId)
  t.turns.push({ id: turnId, status: 'completed', items: [{ type: 'userMessage', id: 'u', content: input }, { type: 'agentMessage', id: 'msg1', text: 'Hello world' }] })
  n('turn/completed', { turn: { id: turnId, items: [], status: 'completed', error: null } })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && msg.method === undefined) { pendingSrv.get(msg.id)?.(msg.result); pendingSrv.delete(msg.id); return }
  if (msg.id === undefined) { if (msg.method === 'initialized') initialized = true; return }
  const reply = (result) => out({ id: msg.id, result })
  const fail = (code, message) => out({ id: msg.id, error: { code, message } })
  const p = msg.params ?? {}
  log.push(msg.method)
  if (msg.method === 'initialize') {
    if (!p.clientInfo?.name) return fail(-32602, 'clientInfo required')
    return reply({ userAgent: 'fake/0', codexHome: process.env.CODEX_HOME, platformFamily: 'unix', platformOs: 'macos' })
  }
  if (!initialized) return fail(-32600, 'Not initialized')
  switch (msg.method) {
    case 'debug/log': return reply({ log })
    case 'debug/env': return reply(Object.fromEntries((p.keys ?? []).map((k) => [k, process.env[k] ?? null])))
    case 'thread/list': {
      if (!p.cursor) log.push({ list: { archived: p.archived === true, stateDbOnly: p.useStateDbOnly === true } })
      if (!Array.isArray(p.sourceKinds) || p.sourceKinds.length < 5) return reply({ data: [], nextCursor: null })
      const all = [...threads.values()].filter((t) => !t._hidden && !!t._archived === (p.archived === true) && !(p.useStateDbOnly && t._unindexed))
        .concat(extraListed[p.archived === true ? 'archived' : 'active'])
      const start = p.cursor ? Number(p.cursor) : 0
      const lim = p.limit ?? 2
      const page = all.slice(start, start + lim).map(({ _archived, _unindexed, _params, _hidden, ...t }) => ({ ...t, turns: [] }))
      return reply({ data: page, nextCursor: start + lim < all.length ? String(start + lim) : null, backwardsCursor: null })
    }
    case 'thread/unarchive': {
      const t = threads.get(p.threadId)
      if (!t?._archived) return fail(-32600, 'not archived')
      t._archived = false; t.path = sessionsPath(t.id)
      return reply({ thread: { ...t, turns: [] } })
    }
    case 'thread/archive': {
      const t = threads.get(p.threadId)
      if (!t || t._archived) return fail(-32600, 'cannot archive')
      t._archived = true; t.path = archivedPath(t.id)
      return reply({})
    }
    case 'thread/read': {
      const t = threads.get(p.threadId)
      if (!t) return fail(-32600, 'no such thread')
      return reply({ thread: { ...t, turns: p.includeTurns ? t.turns : [] } })
    }
    case 'thread/start': {
      const id = `thr_new${threads.size}`
      const t = { id, preview: '', name: null, cwd: p.cwd ?? '/w', path: `/h/${id}.jsonl`, ephemeral: false, createdAt: 1, updatedAt: 1, turns: [], _params: p }
      threads.set(id, t)
      reply({ thread: t, model: p.model ?? 'gpt-x' })
      return out({ method: 'thread/started', params: { thread: t } })
    }
    case 'thread/resume': {
      const t = threads.get(p.threadId)
      if (!t) return fail(-32600, 'no such thread')
      if (t._archived) return fail(-32600, `thread/resume: session ${t.id} is archived. Run \`codex unarchive ${t.id}\` to unarchive it first.`)
      return reply({ thread: t })
    }
    case 'turn/start': {
      const t = threads.get(p.threadId)
      if (!t) return fail(-32600, 'no such thread')
      if (mode === 'turnfail') return fail(-32603, 'boom')
      const turnId = `turn_${++turnN}`
      reply({ turn: { id: turnId, items: [], status: 'inProgress', error: null } })
      return runTurn(p.threadId, turnId, p.input)
    }
    case 'turn/interrupt': {
      reply({})
      return out({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id: p.turnId, items: [], status: 'interrupted', error: null } } })
    }
    default: return fail(-32601, `unknown ${msg.method}`)
  }
})
