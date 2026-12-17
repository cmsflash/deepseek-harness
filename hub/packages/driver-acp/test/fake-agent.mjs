// Fake ACP agent for tests. State (sessions) persists in $FAKE_STATE (json file).
import * as acp from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const STATE = process.env.FAKE_STATE
const load = () => (STATE && existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { sessions: [] })
const save = (s) => STATE && writeFileSync(STATE, JSON.stringify(s))
const cancelled = new Set()

const app = acp
  .agent({ name: 'fake' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: !process.env.FAKE_NO_LOAD,
      sessionCapabilities: process.env.FAKE_NO_LIST ? {} : { list: {} },
    },
  }))
  .onRequest('session/new', async ({ params }) => {
    if (process.env.FAKE_SLOW_NEW) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_SLOW_NEW)))
    const s = load()
    const id = 'sess_' + (s.sessions.length + 1)
    s.sessions.push({ sessionId: id, cwd: params.cwd, title: 'Fake ' + id, updatedAt: '2026-11-25T00:00:00.000Z', history: [] })
    save(s)
    return { sessionId: id }
  })
  .onRequest('session/load', async ({ params, client }) => {
    const s = load()
    const sess = s.sessions.find((x) => x.sessionId === params.sessionId)
    if (!sess) throw acp.RequestError.resourceNotFound(params.sessionId)
    for (const h of sess.history)
      await client.notify('session/update', { sessionId: sess.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'REPLAY ' + h } } })
    return {}
  })
  .onRequest('session/list', ({ params }) => {
    const all = load().sessions
    // page size 1 to exercise cursors
    const i = params.cursor ? Number(params.cursor) : 0
    const page = all.slice(i, i + 1).map(({ history, ...r }) => r)
    return { sessions: page, nextCursor: i + 1 < all.length ? String(i + 1) : null }
  })
  .onNotification('session/cancel', ({ params }) => {
    cancelled.add(params.sessionId)
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const sid = params.sessionId
    const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('')
    const s = load()
    const sess = s.sessions.find((x) => x.sessionId === sid)
    sess.history.push(text)
    save(s)
    const up = (update) => client.notify('session/update', { sessionId: sid, update })
    if (text === 'crash') {
      await up({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } })
      process.stderr.write('boom\n')
      process.exit(3)
    }
    if (text === 'stubborn') {
      // ignores session/cancel entirely
      await new Promise((r) => setTimeout(r, 60000))
      return { stopReason: 'end_turn' }
    }
    if (text === 'slow') {
      await up({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } })
      for (let i = 0; i < 200 && !cancelled.has(sid); i++) await new Promise((r) => setTimeout(r, 20))
      return { stopReason: 'cancelled' }
    }
    await up({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think ' } })
    await up({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hard' } })
    await up({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } })
    await up({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'you said: ' + text } })
    await up({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read file', kind: 'read', status: 'pending', rawInput: { path: process.env.FAKE_READ } })
    const perm = await client.request('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'tc1', title: 'Read file', rawInput: { path: process.env.FAKE_READ } },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    })
    if (perm.outcome.outcome === 'selected' && perm.outcome.optionId === 'yes') {
      const file = await client.request('fs/read_text_file', { sessionId: sid, path: process.env.FAKE_READ, line: 2, limit: 1 })
      await client.request('fs/write_text_file', { sessionId: sid, path: process.env.FAKE_WRITE, content: 'written:' + file.content })
      const term = await client.request('terminal/create', { sessionId: sid, command: 'node', args: ['-e', 'console.log("term-ok")'] })
      const exit = await client.request('terminal/wait_for_exit', { sessionId: sid, terminalId: term.terminalId })
      const out = await client.request('terminal/output', { sessionId: sid, terminalId: term.terminalId })
      await client.request('terminal/release', { sessionId: sid, terminalId: term.terminalId })
      await up({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `line2=${file.content};exit=${exit.exitCode};out=${out.output.trim()}` } }],
      })
    } else {
      await up({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'denied' } }] })
    }
    await up({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
    return { stopReason: 'end_turn' }
  })

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
