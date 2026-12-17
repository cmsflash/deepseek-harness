import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HarnessDriver, HubToClient, HubToDaemon } from '@hub/protocol'
import { FakeDaemon, Harness, startHarness, until, upgradeStatus } from './harness.ts'

let h: Harness, MAC: string, WIN: string
const api = (method: string, p: string, body?: unknown, token?: string | null) => h.api(method, p, body, token === undefined ? h.token : token)

async function start(serverDriver?: HarnessDriver) {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubstatic-'))
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<h1>pwa</h1>')
  h = await startHarness(serverDriver ? { serverDriver } : {}, { staticDir })
  MAC = (await h.pair('mac')).key
  WIN = (await h.pair('win')).key
}
afterEach(async () => { await h?.close() })

describe('hub', () => {
  beforeEach(() => start())

  it('auth: rejects missing/machine credentials on user API, serves static', async () => {
    expect((await api('GET', '/api/threads', undefined, 'nope')).status).toBe(401)
    expect((await api('GET', '/api/threads', undefined, null)).status).toBe(401)
    expect((await api('GET', '/api/threads', undefined, MAC)).status).toBe(403)
    expect((await api('GET', '/api/threads')).status).toBe(200)
    const r = await fetch(h.base + '/some/route'); expect(await r.text()).toContain('pwa')
    expect(await upgradeStatus(`${h.wsBase}/daemon`, { authorization: `Bearer ${h.token}` })).toBe(401) // a session is not a machine key
    expect(await upgradeStatus(`${h.wsBase}/ws`, { authorization: `Bearer ${MAC}` })).toBe(401) // a machine key is not a session
    expect(await upgradeStatus(`${h.wsBase}/ws?token=${h.token}`)).toBe(401) // query-string tokens are not accepted
  })

  it('discovery, events, raw ack/dup/gap, client subscription fan-out', async () => {
    const d = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await d.connect()
    d.send({ t: 'native_discovered', native: { harness: 'claude-code', nativeId: 'sess1', cwd: '/w' }, title: 'Hello', updatedAt: new Date().toISOString() })
    const bind = await d.next(m => m.t === 'thread_bind') as Extract<HubToDaemon, { t: 'thread_bind' }>
    const tid = bind.threadId
    const threads = (await api('GET', '/api/threads')).body
    expect(threads).toHaveLength(1); expect(threads[0].origin).toBe('mirrored'); expect(threads[0].machineId).toBe('m_mac')
    // rediscovery does not duplicate
    d.send({ t: 'native_discovered', native: { harness: 'claude-code', nativeId: 'sess1' }, title: 'Hello2', updatedAt: new Date().toISOString() })
    await until(async () => (await api('GET', `/api/threads/${tid}`)).body.title === 'Hello2')
    expect((await api('GET', '/api/threads')).body).toHaveLength(1)

    const c = new WebSocket(`${h.wsBase}/ws`, { headers: { authorization: `Bearer ${h.token}` } })
    const got: HubToClient[] = []; c.on('message', m => got.push(JSON.parse(String(m))))
    await new Promise(r => c.on('open', r))
    await until(() => got.some(m => m.t === 'hub_state'))
    expect(got[0]).toEqual({ t: 'hub_state', locked: false })
    c.send(JSON.stringify({ t: 'subscribe', threadId: tid, afterSeq: 0 }))
    await new Promise(r => setTimeout(r, 50))
    const ev = { at: new Date().toISOString(), body: { kind: 'message' as const, role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }, nativeOffset: 0, key: 'sess1.jsonl@0#0' }
    d.send({ t: 'events', threadId: tid, events: [ev] })
    d.send({ t: 'events', threadId: tid, events: [ev] }) // resent after a reconnect: same key -> dropped
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'sess1.jsonl', startOffset: 0, data: '{"a":1}\n' } })
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'sess1.jsonl', startOffset: 8, data: '{"b":2}\n' } })
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'sess1.jsonl', startOffset: 0, data: '{"a":1}\n' } }) // duplicate
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'sess1.jsonl', startOffset: 40, data: 'x\n' } }) // gap
    await until(() => d.inbox.filter(m => m.t === 'raw_ack').length === 3 && d.inbox.some(m => m.t === 'raw_nack'))
    expect(d.inbox.filter(m => m.t === 'raw_ack').map(m => (m as any).endOffset)).toEqual([8, 16, 8])
    expect(d.inbox.find(m => m.t === 'raw_nack')).toEqual({ t: 'raw_nack', threadId: tid, file: 'sess1.jsonl', expected: 16, error: 'raw_gap' })
    await until(() => got.some(m => m.t === 'events'))
    await new Promise(r => setTimeout(r, 50))
    const evFrames = got.filter(m => m.t === 'events') as Extract<HubToClient, { t: 'events' }>[]
    expect(evFrames.flatMap(f => f.events).filter(e => e.body.kind === 'message')).toHaveLength(1)
    expect(h.store.listEvents(tid).filter(e => e.body.kind === 'message')).toHaveLength(1)
    expect(evFrames[0]!.events[0]!.seq).toBe(1)
    expect((await api('GET', `/api/threads/${tid}/raw?file=sess1.jsonl`)).body).toBe('{"a":1}\n{"b":2}\n')
    const raw = await fetch(`${h.base}/api/threads/${tid}/raw?file=sess1.jsonl&from=8`, { headers: { authorization: `Bearer ${MAC}` } })
    expect(raw.headers.get('x-raw-end')).toBe('16')
    expect(await raw.text()).toBe('{"b":2}\n')
    // another machine's key may not read this thread's raw transcript
    expect((await fetch(`${h.base}/api/threads/${tid}/raw?file=sess1.jsonl`, { headers: { authorization: `Bearer ${WIN}` } })).status).toBe(403)
    // offline: still readable
    await d.close()
    await until(async () => (await api('GET', '/api/machines')).body.find((m: any) => m.id === 'm_mac').online === false)
    const offEvs = (await api('GET', `/api/threads/${tid}/events`)).body
    expect(offEvs.filter((e: any) => e.body.kind === 'message')).toHaveLength(1)
    await until(async () => (await api('GET', `/api/threads/${tid}`)).body.state === 'offline')
    // back online: welcome carries the stored raw ends, state restored to idle
    const d2 = new FakeDaemon(h.wsBase, MAC, 'm_mac')
    const welcome = await d2.connect()
    expect(welcome.rawEnds).toEqual({ [tid]: { 'sess1.jsonl': 16 } })
    await until(async () => (await api('GET', `/api/threads/${tid}`)).body.state === 'idle')
    await d2.close()
    c.close()
  })

  it('a native file that now differs from the hub copy is nacked (raw_overlap); the hub keeps its copy', async () => {
    const d = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await d.connect()
    d.send({ t: 'native_discovered', native: { harness: 'codex', nativeId: 'r1' }, title: 'R', updatedAt: '' })
    const tid = ((await d.next(m => m.t === 'thread_bind')) as any).threadId
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'r.jsonl', startOffset: 0, data: 'aaaa\nbbbb\n' } })
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'r.jsonl', startOffset: 5, data: 'cccc\n' } })
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'r.jsonl', startOffset: 0, data: 'zz\n' } }) // rewritten from the start
    d.send({ t: 'raw', chunk: { threadId: tid, file: 'r.jsonl', startOffset: 5, data: 'bbbb\ndddd\n' } }) // replay + new tail
    await until(() => d.inbox.filter(m => m.t === 'raw_nack').length === 2 && d.inbox.filter(m => m.t === 'raw_ack').length === 2)
    expect(d.inbox.filter(m => m.t === 'raw_nack')).toEqual([
      { t: 'raw_nack', threadId: tid, file: 'r.jsonl', expected: 10, error: 'raw_overlap' },
      { t: 'raw_nack', threadId: tid, file: 'r.jsonl', expected: 10, error: 'raw_overlap' },
    ])
    expect(d.inbox.filter(m => m.t === 'raw_ack').map(m => (m as any).endOffset)).toEqual([10, 15])
    expect(h.store.readRaw(tid, 'r.jsonl')).toBe('aaaa\nbbbb\ndddd\n')
    await d.close()
  })

  it('queues run_turn while offline and replays on hello; dsh threads route to daemons', async () => {
    const d = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await d.connect(); await d.close()
    const t = (await api('POST', '/api/threads', { harness: 'claude-code', machineId: 'm_mac', title: 'x', cwd: '/proj' })).body
    const r = (await api('POST', `/api/threads/${t.id}/messages`, { content: 'do it' })).body
    expect(r.queued).toBe(true)
    expect((await api('GET', `/api/threads/${t.id}`)).body.state).toBe('queued')
    const d2 = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await d2.connect()
    const rt = await d2.next(m => m.t === 'run_turn') as Extract<HubToDaemon, { t: 'run_turn' }>
    expect(rt.reqId).toBe(r.reqId); expect(rt.createNative).toBe(true); expect(rt.cwd).toBe('/proj')
    await until(async () => (await api('GET', `/api/threads/${t.id}`)).body.state === 'running')
    // online: sent directly
    const r2 = (await api('POST', `/api/threads/${t.id}/messages`, { content: [{ type: 'text', text: 'again' }] })).body
    expect(r2.queued).toBe(false)
    await d2.next(m => m.t === 'run_turn' && m.reqId === r2.reqId)
    // harness 'dsh' (DeepSeek Harness) is a native harness like the others
    const ds = (await api('POST', '/api/threads', { harness: 'dsh', machineId: 'm_mac', title: 'deepseek' })).body
    expect(ds.harness).toBe('dsh')
    const r3 = (await api('POST', `/api/threads/${ds.id}/messages`, { content: 'hi dsh' })).body
    const rt3 = await d2.next(m => m.t === 'run_turn' && m.reqId === r3.reqId) as Extract<HubToDaemon, { t: 'run_turn' }>
    expect(rt3.harness).toBe('dsh')
    d2.send({ t: 'native_discovered', native: { harness: 'dsh', nativeId: 'dsh-1' }, title: 'found', updatedAt: '' })
    await until(async () => (await api('GET', '/api/threads')).body.some((x: any) => x.native?.nativeId === 'dsh-1' && x.harness === 'dsh'))
    expect((await api('POST', '/api/threads', { harness: 'nope', machineId: 'm_mac' })).status).toBe(400)
    await d2.close()
  })

  it('sessions archived in Codex (D12 B): marked from discovery, listed apart, ordered by native activity', async () => {
    const d = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await d.connect()
    const disc = (nativeId: string, updatedAt: string, archived?: boolean, path = `/c/sessions/${nativeId}.jsonl`) =>
      d.send({ t: 'native_discovered', native: { harness: 'codex', nativeId, cwd: '/w', path }, title: nativeId, updatedAt, ...(archived === undefined ? {} : { archived }) })
    disc('active', '2026-11-25T10:00:00Z', false)
    disc('old', '2026-07-01T10:00:00Z', true, '/c/archived_sessions/old.jsonl')
    disc('older', '2026-06-01T10:00:00Z', true, '/c/archived_sessions/older.jsonl')
    await until(async () => (await api('GET', '/api/threads')).body.length === 3)
    const ids = async (q = '') => (await api('GET', `/api/threads${q}`)).body.map((t: any) => t.title)
    expect(await ids()).toEqual(['active', 'old', 'older'])
    expect(await ids('?archived=1')).toEqual(['old', 'older'])
    expect(await ids('?archived=0')).toEqual(['active'])
    expect(await ids('?archived=1&limit=1')).toEqual(['old'])
    expect((await api('GET', '/api/threads?archived=maybe')).status).toBe(400)
    expect((await api('GET', '/api/threads?limit=0')).status).toBe(400)
    const old = (await api('GET', '/api/threads?archived=1')).body[0]
    expect(old).toMatchObject({ archived: true, activityAt: '2026-07-01T10:00:00.000Z', native: { path: '/c/archived_sessions/old.jsonl' } })
    // uploading its history does not make it today's thread
    d.send({ t: 'events', threadId: old.id, events: [{ at: new Date().toISOString(), body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }, key: 'k#0' }] })
    await until(async () => (await api('GET', `/api/threads/${old.id}`)).body.lastSeq === 1)
    expect(await ids()).toEqual(['active', 'old', 'older'])
    // unarchived in Codex: the mark clears; an older time never moves it back; an older daemon (no field) changes nothing
    disc('old', '2026-11-26T09:00:00Z', false, '/c/sessions/old.jsonl')
    await until(async () => (await api('GET', `/api/threads/${old.id}`)).body.archived === undefined)
    disc('old', '2026-01-01T00:00:00Z')
    await new Promise(r => setTimeout(r, 50))
    expect((await api('GET', `/api/threads/${old.id}`)).body).toMatchObject({ activityAt: '2026-11-26T09:00:00.000Z', native: { path: '/c/sessions/old.jsonl' } })
    expect(await ids()).toEqual(['old', 'active', 'older'])
    // a message sent from the hub moves the thread up at once
    const before = Date.now()
    await api('POST', `/api/threads/${(await api('GET', '/api/threads?archived=1')).body[0].id}/messages`, { content: 'continue' })
    await d.next(m => m.t === 'run_turn')
    expect(await ids()).toEqual(['older', 'old', 'active'])
    expect(Date.parse((await api('GET', '/api/threads?limit=1')).body[0].activityAt)).toBeGreaterThanOrEqual(before - 5)
    await d.close()
  })

  it('the native session a turn created is recorded from the :done ack, so the next turn resumes it', async () => {
    const d = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await d.connect()
    const w = new FakeDaemon(h.wsBase, WIN, 'm_win'); await w.connect()
    const t = (await api('POST', '/api/threads', { harness: 'claude-code', machineId: 'm_mac', title: 'resume', cwd: '/proj' })).body
    const r1 = (await api('POST', `/api/threads/${t.id}/messages`, { content: 'one' })).body
    const rt1 = await d.next(m => m.t === 'run_turn' && m.reqId === r1.reqId) as Extract<HubToDaemon, { t: 'run_turn' }>
    expect(rt1.createNative).toBe(true); expect(rt1.native).toBeUndefined()
    // another machine cannot set it, nor a ref of another harness
    w.send({ t: 'ack', reqId: `${r1.reqId}:done`, ok: true, data: { threadId: t.id, native: { harness: 'claude-code', nativeId: 'evil' } } })
    d.send({ t: 'ack', reqId: `${r1.reqId}:done`, ok: true, data: { threadId: t.id, native: { harness: 'codex', nativeId: 'wrong' } } })
    // the owner's ack without threadId still resolves through the reqId (older daemons)
    d.send({ t: 'ack', reqId: `${r1.reqId}:done`, ok: true, data: { native: { harness: 'claude-code', nativeId: 'sess-1', cwd: '/proj', path: '/p/sess-1.jsonl' } } })
    await until(async () => (await api('GET', `/api/threads/${t.id}`)).body.native?.nativeId === 'sess-1')
    const r2 = (await api('POST', `/api/threads/${t.id}/messages`, { content: 'two' })).body
    const rt2 = await d.next(m => m.t === 'run_turn' && m.reqId === r2.reqId) as Extract<HubToDaemon, { t: 'run_turn' }>
    expect(rt2.createNative).toBeUndefined()
    expect(rt2.native).toMatchObject({ harness: 'claude-code', nativeId: 'sess-1' })
    expect(rt2.cwd).toBe('/proj')
    // a failed turn does not change it
    d.send({ t: 'ack', reqId: `${r2.reqId}:done`, ok: false, error: 'boom', data: { threadId: t.id, native: { harness: 'claude-code', nativeId: 'other' } } })
    await new Promise(r => setTimeout(r, 100))
    expect((await api('GET', `/api/threads/${t.id}`)).body.native.nativeId).toBe('sess-1')
    await d.close(); await w.close()
  })

  it('tools: aggregate with prefixes, call forwards and times out; /mcp', async () => {
    const d = new FakeDaemon(h.wsBase, MAC, 'm_mac', (dd, m) => {
      if (m.t === 'tool_call' && m.tool === 'shell.exec') dd.send({ t: 'tool_result', callId: m.callId, ok: true, output: { stdout: `ran ${(m.input as any).cmd}` } })
    })
    await d.connect([
      { name: 'shell.exec', description: 'run', inputSchema: { type: 'object' }, source: 'builtin' },
      { name: 'mcp.chrome-agent.navigate', description: 'nav', inputSchema: { type: 'object' }, source: 'mcp' },
    ])
    const tools = (await api('GET', '/api/tools')).body
    expect(tools.map((t: any) => t.name)).toEqual(['m_mac/shell.exec', 'm_mac/mcp.chrome-agent.navigate'])
    const out = await api('POST', '/api/tools/call', { tool: 'm_mac/shell.exec', input: { cmd: 'ls' } })
    expect(out.body.output.stdout).toBe('ran ls')
    const to = await api('POST', '/api/tools/call', { tool: 'm_mac/mcp.chrome-agent.navigate', input: {} })
    expect(to.status).toBe(502)
    expect((await api('POST', '/api/tools/call', { tool: 'm_off/x', input: {} })).status).toBe(502)

    for (const tok of [h.token, WIN]) { // the owner's session and another machine's key both reach /mcp
      const client = new Client({ name: 't', version: '0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(h.base + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }))
      const list = await client.listTools()
      expect(list.tools.map(t => t.name)).toEqual(['m_mac__shell_exec', 'm_mac__mcp_chrome-agent_navigate'])
      const res = await client.callTool({ name: 'm_mac__shell_exec', arguments: { cmd: 'pwd' } })
      expect(JSON.stringify(res.content)).toContain('ran pwd')
      await client.close()
    }
    await d.close()
  })

  it('migrate same harness: release, materialize (relative raw URL), lock moves', async () => {
    const mac = new FakeDaemon(h.wsBase, MAC, 'm_mac', (dd, m) => { if (m.t === 'release') dd.send({ t: 'ack', reqId: m.reqId, ok: true }) })
    await mac.connect()
    let fetched = ''
    const win = new FakeDaemon(h.wsBase, WIN, 'm_win', (dd, m) => {
      if (m.t === 'materialize') {
        void fetch(new URL(m.files[0]!.fromSeqRawUrl, h.base), { headers: { authorization: `Bearer ${WIN}` } }).then(r => r.text()).then(txt => {
          fetched = txt
          dd.send({ t: 'materialized', reqId: m.reqId, native: { ...m.native, cwd: m.cwd, path: 'C:/x.jsonl' } })
        })
      }
    })
    await win.connect()
    mac.send({ t: 'native_discovered', native: { harness: 'claude-code', nativeId: 's9', cwd: '/w' }, title: 'T', updatedAt: '' })
    const tid = ((await mac.next(m => m.t === 'thread_bind')) as any).threadId
    mac.send({ t: 'raw', chunk: { threadId: tid, file: 's9.jsonl', startOffset: 0, data: 'line1\n' } })
    await until(() => h.store.readRaw(tid, 's9.jsonl').length > 0)
    const r = await api('POST', `/api/threads/${tid}/migrate`, { toMachineId: 'm_win', toHarness: 'claude-code', cwd: 'C:/w' })
    expect(r.body.newThreadId).toBe(tid)
    expect(mac.inbox.some(m => m.t === 'release')).toBe(true)
    expect(fetched).toBe('line1\n')
    const mat = win.inbox.find(m => m.t === 'materialize') as Extract<HubToDaemon, { t: 'materialize' }>
    expect(mat.files[0]!.fromSeqRawUrl.startsWith('/api/threads/')).toBe(true)
    const t = (await api('GET', `/api/threads/${tid}`)).body
    expect(t.machineId).toBe('m_win'); expect(t.native.path).toBe('C:/x.jsonl'); expect(t.migratedFrom[0].machineId).toBe('m_mac')
    expect(h.store.getLock(tid)).toBe('m_win')
    // old writer's events are now ignored, and it may no longer read the raw transcript
    const before = t.lastSeq
    mac.send({ t: 'events', threadId: tid, events: [{ at: '', body: { kind: 'state', state: 'idle' } }] })
    await new Promise(r => setTimeout(r, 50))
    expect((await api('GET', `/api/threads/${tid}`)).body.lastSeq).toBe(before)
    expect((await fetch(`${h.base}/api/threads/${tid}/raw?file=s9.jsonl`, { headers: { authorization: `Bearer ${MAC}` } })).status).toBe(403)
    await mac.close(); await win.close()
  })

  it('migrate moves queued turns off the old machine; old raw rejected; subscribe has no dupes', async () => {
    const mac = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await mac.connect()
    mac.send({ t: 'native_discovered', native: { harness: 'claude-code', nativeId: 's7', cwd: '/w' }, title: 'Q', updatedAt: '' })
    const tid = ((await mac.next(m => m.t === 'thread_bind')) as any).threadId
    mac.send({ t: 'raw', chunk: { threadId: tid, file: 's7.jsonl', startOffset: 0, data: 'a\n' } })
    mac.send({ t: 'events', threadId: tid, events: [{ at: '', body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'h' }] } }] })
    await until(() => h.store.listEvents(tid).length >= 1)
    await mac.close()
    const r = (await api('POST', `/api/threads/${tid}/messages`, { content: 'later' })).body
    expect(r.queued).toBe(true)
    const win = new FakeDaemon(h.wsBase, WIN, 'm_win', (dd, m) => {
      if (m.t === 'materialize') dd.send({ t: 'materialized', reqId: m.reqId, native: { ...m.native, cwd: m.cwd } })
    })
    await win.connect()
    await api('POST', `/api/threads/${tid}/migrate`, { toMachineId: 'm_win', toHarness: 'claude-code' })
    const rt = await win.next(m => m.t === 'run_turn') as Extract<HubToDaemon, { t: 'run_turn' }>
    expect(JSON.stringify(rt.input)).toContain('later')
    // old machine returns: nothing replayed to it, its raw chunks no longer land (and get no ack/nack)
    const mac2 = new FakeDaemon(h.wsBase, MAC, 'm_mac')
    const welcome = await mac2.connect()
    expect(welcome.rawEnds?.[tid]).toBeUndefined()
    mac2.send({ t: 'raw', chunk: { threadId: tid, file: 's7.jsonl', startOffset: 0, data: 'zzz\n' } })
    await new Promise(r => setTimeout(r, 50))
    expect(mac2.inbox.some(m => m.t === 'run_turn' || m.t === 'raw_ack' || m.t === 'raw_nack')).toBe(false)
    expect(h.store.readRaw(tid, 's7.jsonl')).toBe('a\n')
    mac2.send({ t: 'native_discovered', native: { harness: 'claude-code', nativeId: 's7', cwd: '/w', path: '/mac/s7.jsonl' }, title: 'Q', updatedAt: '' })
    await new Promise(r => setTimeout(r, 50))
    expect(h.store.getThread(tid)!.native?.path).not.toBe('/mac/s7.jsonl')
    expect(h.store.getThread(tid)!.machineId).toBe('m_win')
    // client subscribe: history + live, strictly increasing seqs
    const c = new WebSocket(`${h.wsBase}/ws`, { headers: { authorization: `Bearer ${h.token}` } })
    const seqs: number[] = []
    c.on('message', d => { const m = JSON.parse(String(d)) as HubToClient; if (m.t === 'events') seqs.push(...m.events.map(e => e.seq)) })
    await new Promise(r => c.on('open', r))
    c.send(JSON.stringify({ t: 'subscribe', threadId: tid, afterSeq: 0 }))
    win.send({ t: 'events', threadId: tid, events: [{ at: '', body: { kind: 'turn_start', turnId: 'x' } }, { at: '', body: { kind: 'turn_end', turnId: 'x', status: 'completed' } }] })
    const last = () => h.store.getThread(tid)!.lastSeq
    await until(() => seqs.length > 0 && seqs[seqs.length - 1] === last())
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(seqs.length)
    expect(seqs[0]).toBe(1)
    expect((await api('GET', `/api/threads/${tid}`)).body.state).toBe('idle')
    c.close(); await mac2.close(); await win.close()
  })

  it('migrate cross-harness: new seeded thread, migrated event, seed in first run_turn', async () => {
    const mac = new FakeDaemon(h.wsBase, MAC, 'm_mac'); await mac.connect()
    mac.send({ t: 'native_discovered', native: { harness: 'claude-code', nativeId: 's1' }, title: 'T', updatedAt: '' })
    const tid = ((await mac.next(m => m.t === 'thread_bind')) as any).threadId
    mac.send({ t: 'events', threadId: tid, events: [{ at: '', body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'build X' }] } }] })
    await until(() => h.store.getThread(tid)!.lastSeq === 1)
    const r = await api('POST', `/api/threads/${tid}/migrate`, { toMachineId: 'm_mac', toHarness: 'codex', cwd: '/w' })
    const nid = r.body.newThreadId
    expect(nid).not.toBe(tid)
    const old = (await api('GET', `/api/threads/${tid}/events`)).body
    expect(old.some((e: any) => e.body.kind === 'migrated' && e.body.to.threadId === nid)).toBe(true)
    await api('POST', `/api/threads/${nid}/messages`, { content: 'continue' })
    const rt = await mac.next(m => m.t === 'run_turn' && m.threadId === nid) as any
    expect(rt.harness).toBe('codex'); expect(rt.input[0].text).toContain('build X'); expect(rt.cwd).toBe('/w')
    expect((await api('POST', `/api/threads/${nid}/migrate`, { toMachineId: 'm_mac', toHarness: 'bogus' })).status).toBe(400)
    await mac.close()
  })
})

describe('server threads', () => {
  it('runs in-process driver, swaps model, permissions, decisions, qa', async () => {
    const seen: any[] = []
    const driver: HarnessDriver = {
      kind: 'server', available: async () => true, discover: async () => [],
      materialize: async a => a.native,
      async runTurn({ input, model, sink }) {
        seen.push({ input, model })
        sink.emit({ kind: 'turn_start', turnId: 't1', ...(model ? { model } : {}) })
        const p = await sink.requestPermission('r1', 'm_mac/shell.exec', {})
        sink.emit({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: p.allow ? 'ok' : 'no' }] })
        sink.emit({ kind: 'decision', decision: { threadId: '', number: 1, title: 'Pick', context: '', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], status: 'open', createdAt: '' } })
        sink.emit({ kind: 'turn_end', turnId: 't1', status: 'completed' })
        return { native: { harness: 'claude-code', nativeId: 'unused' } }
      },
    }
    await start(driver)
    const store = h.store
    const t = (await api('POST', '/api/threads', { harness: 'server', model: { providerId: 'anthropic', model: 'a' } })).body
    expect(t.machineId).toBe('m_hub')
    await api('POST', `/api/threads/${t.id}/messages`, { content: 'hi', model: { providerId: 'deepseek', model: 'v4' } })
    await until(() => store.getThread(t.id)!.state === 'waiting_input')
    await api('POST', `/api/threads/${t.id}/permissions/r1`, { allow: true })
    await until(() => store.getThread(t.id)!.state === 'idle')
    expect(seen[0].model.providerId).toBe('deepseek')
    expect(store.getThread(t.id)!.model!.providerId).toBe('deepseek')
    const evs = (await api('GET', `/api/threads/${t.id}/events`)).body
    expect(evs.map((e: any) => e.body.kind)).toContain('model_changed')
    expect(evs.find((e: any) => e.body.kind === 'message' && e.body.role === 'assistant').body.content[0].text).toBe('ok')
    const ds = (await api('GET', `/api/threads/${t.id}/decisions`)).body
    expect(ds[0].number).toBe(1)
    const ans = (await api('POST', `/api/threads/${t.id}/decisions/1/answer`, { answer: 'D1: A' })).body
    expect(ans.status).toBe('decided')
    await until(() => seen.length === 2)
    expect(seen[1].input[0].text).toContain('D1')
    const q = (await api('POST', `/api/threads/${t.id}/qa`, { question: 'why?' })).body
    expect(q.number).toBe('1')
    expect((await api('GET', `/api/threads/${t.id}/qa`)).body).toHaveLength(1)
    // Report child: parent gets report_spawned and report_update
    const child = (await api('POST', '/api/threads', { harness: 'server', parentId: t.id, title: 'child' })).body
    await api('POST', `/api/threads/${child.id}/messages`, { content: 'go' })
    await until(() => store.getThread(child.id)!.state === 'waiting_input')
    await api('POST', `/api/threads/${child.id}/permissions/r1`, { allow: false })
    await until(() => store.listEvents(t.id).some(e => e.body.kind === 'report_update'))
    const ru = store.listEvents(t.id).find(e => e.body.kind === 'report_update')!.body as any
    expect(ru.childId).toBe(child.id); expect(ru.text).toBe('no')
    expect(store.listEvents(t.id).some(e => e.body.kind === 'report_spawned')).toBe(true)
    const sw = (await api('POST', `/api/threads/${t.id}/model`, { model: { providerId: 'openai', model: 'g' } })).body
    expect(sw.model.providerId).toBe('openai')
  })

  it('locking mid-turn aborts the server turn and resolves pending permission prompts without crashing', async () => {
    let aborted = false
    const driver: HarnessDriver = {
      kind: 'server', available: async () => true, discover: async () => [], materialize: async a => a.native,
      async runTurn({ sink, signal }) {
        sink.emit({ kind: 'turn_start', turnId: 't' })
        signal.addEventListener('abort', () => { aborted = true })
        const p = await sink.requestPermission('r', 'x', {})
        sink.emit({ kind: 'message', role: 'assistant', content: [{ type: 'text', text: String(p.allow) }] })
        sink.emit({ kind: 'turn_end', turnId: 't', status: 'interrupted' })
        return { native: { harness: 'claude-code', nativeId: 'n' } }
      },
    }
    await start(driver)
    const t = (await api('POST', '/api/threads', { harness: 'server' })).body
    await api('POST', `/api/threads/${t.id}/messages`, { content: 'x' })
    await until(() => h.store.getThread(t.id)!.state === 'waiting_input')
    expect((await api('POST', '/api/auth/lock', {})).status).toBe(200)
    await until(() => aborted)
    expect((await api('GET', '/api/threads')).status).toBe(423)
  })
})
