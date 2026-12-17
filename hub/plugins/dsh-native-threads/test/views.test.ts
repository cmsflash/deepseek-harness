import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { groupTitle, sessionIdFor, startNativeViews, type NativeViews } from '../src/views.ts'

// A fake hub (threads, machines, events, create thread, post message) and a fake harness thread store.
function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nv-')))
  const threads: any[] = []
  const events = new Map<string, any[]>()
  const calls: string[] = []
  const decisions: { threadId: string; requestId: string; allow: boolean }[] = []
  const add = (threadId: string, body: any, at = new Date().toISOString()) => {
    const list = events.get(threadId)!
    list.push({ seq: list.length + 1, at, body })
    threads.find((t) => t.id === threadId).lastSeq = list.length
  }
  const thread = (id: string, over: any = {}) => {
    const t = { id, title: `title of ${id}`, harness: 'claude-code', machineId: 'm1', state: 'idle', lastSeq: 0, createdAt: '2026-11-27T11:00:00.000Z', updatedAt: '2026-11-27T12:00:00.000Z', native: { cwd: '/Users/x/proj' }, ...over }
    threads.push(t)
    events.set(id, [])
    return t
  }
  const hub = async (method: string, path: string, body?: any) => {
    calls.push(`${method} ${path}`)
    if (method === 'GET' && path.startsWith('/api/threads?')) return threads.map((t) => ({ ...t }))
    if (method === 'GET' && path === '/api/machines') return [{ id: 'm1', name: 'mac', online: true }]
    const ev = /^\/api\/threads\/([^/]+)\/events\?after=(\d+)/.exec(path)
    if (method === 'GET' && ev) return events.get(ev[1]!)!.filter((e) => e.seq > Number(ev[2]))
    if (method === 'POST' && path === '/api/threads') return thread(`t_new${threads.length}`, { harness: body.harness, machineId: body.machineId, native: undefined, title: 'New thread', posted: body })
    const msg = /^\/api\/threads\/([^/]+)\/messages$/.exec(path)
    if (method === 'POST' && msg) { add(msg[1]!, { kind: 'message', role: 'user', content: [{ type: 'text', text: body.content }] }); return {} }
    const perm = /^\/api\/threads\/([^/]+)\/permissions\/([^/]+)$/.exec(path)
    if (method === 'POST' && perm) { decisions.push({ threadId: perm[1]!, requestId: perm[2]!, allow: body.allow }); add(perm[1]!, { kind: 'permission_response', requestId: perm[2], allow: body.allow }); return { ok: true } }
    throw new Error(`unexpected hub call ${method} ${path}`)
  }
  const sessions = new Map<string, any>()
  const attached: string[] = []
  const announced: string[] = []
  const ownedWhenAnnounced: boolean[] = []
  const scoped = {
    sessions: {
      prepare: (id: string, options: any) => {
        if (sessions.has(id)) throw new Error(`session "${id}" already exists`)
        return { id, options, log: [...(options.seed ?? [])] as any[], append(type: string, data: any, o?: any) { this.log.push({ type, data, ...(o ?? {}) }) } }
      },
      enter: (s: any) => { sessions.set(s.id, s); return () => { if (sessions.get(s.id) === s) sessions.delete(s.id) } },
      announce: (s: any) => { announced.push(s.id); ownedWhenAnnounced.push(views?.owns(s.id) ?? asked?.(s.id) ?? false) },
    },
    effect: (run: () => () => void) => run(),
    workspaceRegistry: {
      create: async (path: string, title: string) => ({ detachSession: async () => {}, attachSession: async (id: string) => { attached.push(`${title} <- ${id}`) }, path }),
    },
  }
  return { home, threads, thread, add, hub, calls, decisions, sessions, attached, announced, ownedWhenAnnounced, scoped }
}

let views: NativeViews | undefined
const asked: ((id: string) => boolean) | undefined = undefined
const start = (w: ReturnType<typeof world>, over: Partial<Parameters<typeof startNativeViews>[0]> = {}) =>
  (views = startNativeViews({ scoped: w.scoped, hub: w.hub, home: w.home, harnesses: ['claude-code', 'codex'], maxThreads: 30, maxListed: 100, maxEvents: 3000, listedEvents: 2, pollMs: 1e9, quietMs: 20_000, settleMs: 0, log: (m) => { throw new Error(m) }, ...over }))
const types = (s: any) => s.log.map((e: any) => e.type)
afterEach(() => { views?.stop(); views = undefined; vi.useRealTimers() })

describe('native views', () => {
  it('puts a hub thread into the thread store as one seeded thread in its group, and appends what comes later', async () => {
    const w = world()
    const t = w.thread('t1')
    w.add('t1', { kind: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }, '2026-11-20T08:00:00.000Z')
    w.add('t1', { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'hello' }] }, '2026-11-20T08:00:02.000Z')
    w.add('t1', { kind: 'native_raw', lines: 1 }) // the hub's own marker, stamped now
    const v = start(w)
    await v.tick(); await v.tick()

    const s = w.sessions.get(sessionIdFor('t1'))
    expect(types(s)).toEqual(['session/title', 'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    expect(s.log[6].time).toBe(Date.parse('2026-11-20T08:00:02.000Z')) // the turn ended with its last message, not at the marker
    expect(s.log.map((e: any) => e.seq)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(s.log[0].data.title).toBe('title of t1')
    expect(s.options.meta.createdAt).toBe(Date.parse('2026-11-20T08:00:00.000Z')) // the transcript's start, not the hub's
    expect(s.options.meta.cwd).toBe(join(w.home, 'native-threads', 'mac', 'claude-code', 'Users-x-proj'))
    expect(w.attached).toEqual([`mac: ~/proj (Claude Code) <- ${sessionIdFor('t1')}`])
    expect(v.owns(sessionIdFor('t1'))).toBe(true)
    expect(v.label(sessionIdFor('t1'))).toBe('Claude Code on mac')
    expect(v.label('native-unknown')).toBeUndefined()

    w.add('t1', { kind: 'message', role: 'user', content: [{ type: 'text', text: 'more' }] })
    t.title = 'renamed'
    await v.tick()
    expect(types(s).slice(7)).toEqual(['turn/start', 'user/message', 'session/title'])
    expect(w.sessions.size).toBe(1)
  })

  it('starts a thread in a group: the first message creates the hub thread, and the same harness thread follows it', async () => {
    const w = world()
    w.thread('t1')
    const v = start(w)
    await v.tick(); await v.tick()
    const dir = w.sessions.get(sessionIdFor('t1')).options.meta.cwd

    expect(v.create(join(w.home, 'elsewhere'))).toBeUndefined()
    expect(v.create(w.home)).toBeUndefined()
    const id = v.create(dir)!
    expect(v.create(dir)).toBe(id) // the still-empty thread is reused
    const s = w.sessions.get(id)
    expect(s.log).toEqual([])
    expect(s.options.meta.cwd).toBe(dir)

    await v.send(id, 'req-1', 'first')
    await v.send(id, 'req-1', 'first') // a retry of the same request is not sent again
    const made = w.threads.find((t) => t.id !== 't1')
    expect(made.posted).toEqual({ harness: 'claude-code', machineId: 'm1', cwd: '/Users/x/proj' })
    expect(w.calls.filter((c) => c === 'POST /api/threads')).toHaveLength(1)
    expect(w.calls.filter((c) => c.endsWith('/messages'))).toHaveLength(1)

    await v.tick(); await v.tick()
    expect(w.sessions.size).toBe(2) // no second harness thread for the new hub thread
    expect(types(s)).toEqual(['turn/start', 'user/message', 'session/title'])
    expect(s.log[1].data.source).toEqual({ kind: 'user', rpcId: 'req-1' }) // lets the harness drop its own copy of the sent message
    expect(v.create(dir)).not.toBe(id) // the next New Session gets a fresh thread
    // The harness marks a thread as ours when it is announced, so each one must be known to us by then.
    expect(w.ownedWhenAnnounced.slice(1)).toEqual([true, true])
  })

  it('keeps the request retryable when the hub refuses the message', async () => {
    const w = world()
    w.thread('t1')
    let refuse = false
    const inner = w.hub
    w.hub = async (method, path, body) => {
      if (refuse && method === 'POST') throw new Error('hub answered 503')
      return inner(method, path, body)
    }
    const v = start(w)
    await v.tick(); await v.tick()
    const id = sessionIdFor('t1')

    refuse = true
    await expect(v.send(id, 'req-9', 'again')).rejects.toThrow('503')
    refuse = false
    await v.send(id, 'req-9', 'again')
    expect(w.calls.filter((c) => c.endsWith('/messages'))).toHaveLength(1)
    await expect(v.send('native-unknown', 'req-1', 'x')).rejects.toThrow('no longer loaded')
  })

  it('lists an older thread with the end of its transcript and loads all of it, under the same id, when opened', async () => {
    const w = world()
    w.thread('t_old', { updatedAt: '2026-11-01T00:00:00.000Z' })
    w.thread('t_new', { updatedAt: '2026-11-27T00:00:00.000Z' })
    for (const id of ['t_old', 't_new']) {
      for (let n = 1; n <= 3; n++) {
        w.add(id, { kind: 'message', role: 'user', content: [{ type: 'text', text: `question ${n}` }] }, `2026-10-0${n}T08:00:00.000Z`)
        w.add(id, { kind: 'message', role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }] }, `2026-10-0${n}T08:00:05.000Z`)
      }
    }
    const v = start(w, { maxThreads: 1 })
    await v.tick(); await v.tick()

    const id = sessionIdFor('t_old')
    const turns = (s: any) => s.log.filter((e: any) => e.type === 'turn/start').length
    expect(turns(w.sessions.get(sessionIdFor('t_new')))).toBe(3) // the most recent thread is loaded in full
    const listed = w.sessions.get(id)
    expect(turns(listed)).toBe(1) // only its last two hub events
    expect(listed.log.find((e: any) => e.type === 'user/message').data.content[0].text).toBe('question 3')

    await Promise.all([v.prepare(id), v.prepare(id)])
    const whole = w.sessions.get(id)
    expect(whole).not.toBe(listed)
    expect(turns(whole)).toBe(3)
    expect(whole.options.meta.cwd).toBe(listed.options.meta.cwd)
    expect(w.calls.filter((c) => c.includes('/t_old/events?after=0'))).toHaveLength(1) // loaded once for both callers
    expect(w.announced.filter((x) => x === id)).toHaveLength(2)

    w.add('t_old', { kind: 'message', role: 'user', content: [{ type: 'text', text: 'question 4' }] })
    await v.tick()
    expect(turns(w.sessions.get(id))).toBe(4) // later entries go to the replacing thread
    await v.prepare(id)
    expect(w.sessions.get(id)).toBe(whole) // nothing more to load
    await v.prepare('native-unknown')
  })

  it('puts an approval request to the harness, asks again when the thread is opened, and carries the decision to the hub', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    const w = world()
    const t = w.thread('t1')
    const asked: { sessionId: string; toolName: string; reason?: string; signal: AbortSignal }[] = []
    let answer: (outcome: string) => void = () => {}
    const v = start(w, { askApproval: (sessionId, request) => { asked.push({ sessionId, ...request }); return new Promise((resolve) => { answer = resolve }) } })
    await v.tick(); await v.tick()
    const id = sessionIdFor('t1')

    w.add('t1', { kind: 'message', role: 'user', content: [{ type: 'text', text: 'run it' }] })
    w.add('t1', { kind: 'permission_request', requestId: 'p1', tool: 'Bash', input: { command: 'echo hi' } })
    t.state = 'waiting_input'
    await v.tick()
    expect(asked).toMatchObject([{ sessionId: id, toolName: 'Bash', reason: 'echo hi' }])

    answer('unavailable') // nobody had the thread open
    await vi.advanceTimersByTimeAsync(0)
    expect(w.decisions).toEqual([])
    await v.tick()
    expect(asked).toHaveLength(1) // not asked again on every pass

    await v.prepare(id) // someone opens the thread
    await vi.advanceTimersByTimeAsync(1500)
    expect(asked).toHaveLength(2)
    answer('allowed-once')
    await vi.advanceTimersByTimeAsync(0)
    expect(w.decisions).toEqual([{ threadId: 't1', requestId: 'p1', allow: true }])

    await v.tick()
    await v.prepare(id)
    await vi.advanceTimersByTimeAsync(1500)
    expect(asked).toHaveLength(2) // answered: nothing left to ask
  })

  it('withdraws a question that was answered elsewhere, and maps a rejection', async () => {
    const w = world()
    const t = w.thread('t1')
    const asked: { toolName: string; reason?: string; signal: AbortSignal }[] = []
    let answer: (outcome: string) => void = () => {}
    const v = start(w, { askApproval: (_sessionId, request) => { asked.push(request); return new Promise((resolve) => { answer = resolve }) } })
    await v.tick(); await v.tick()

    w.add('t1', { kind: 'permission_request', requestId: 'p1', tool: 'Write', input: { file_path: '/tmp/a.txt', content: 'x' } })
    t.state = 'waiting_input'
    await v.tick()
    expect(asked[0]).toMatchObject({ toolName: 'Write', reason: '/tmp/a.txt' })
    w.add('t1', { kind: 'permission_response', requestId: 'p1', allow: true }) // answered in the hub's own app
    await v.tick()
    expect(asked[0]!.signal.aborted).toBe(true)
    answer('cancelled')

    w.add('t1', { kind: 'permission_request', requestId: 'p2', tool: 'mcp__x__y', input: { a: 1 } })
    await v.tick()
    expect(asked[1]).toMatchObject({ toolName: 'mcp__x__y', reason: '{"a":1}' })
    answer('rejected')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(w.decisions).toEqual([{ threadId: 't1', requestId: 'p2', allow: false }])
  })

  it('rebuilds a thread whose history arrives late instead of appending it with the present time', async () => {
    const w = world()
    w.thread('t1')
    w.add('t1', { kind: 'message', role: 'user', content: [{ type: 'text', text: 'first' }] }, '2026-10-01T08:00:00.000Z')
    const v = start(w)
    await v.tick(); await v.tick()
    const id = sessionIdFor('t1')
    const early = w.sessions.get(id)
    expect(types(early)).toEqual(['session/title', 'turn/start', 'user/message', 'turn/end'])

    // The rest of the upload reaches the hub after the thread was opened.
    w.add('t1', { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'reply' }] }, '2026-10-01T08:00:05.000Z')
    w.add('t1', { kind: 'message', role: 'user', content: [{ type: 'text', text: 'second' }] }, '2026-10-02T09:00:00.000Z')
    await v.tick()
    expect(w.sessions.get(id)).toBe(early)
    expect(early.log).toHaveLength(4) // nothing appended
    w.add('t1', { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] }, '2026-10-02T09:00:03.000Z')
    await v.tick() // still arriving: wait
    expect(w.sessions.get(id)).toBe(early)

    await v.tick() // nothing new since the last pass: rebuild
    const rebuilt = w.sessions.get(id)
    expect(rebuilt).not.toBe(early)
    expect(rebuilt.log.filter((e: any) => e.type === 'turn/start')).toHaveLength(2)
    expect(rebuilt.log.find((e: any) => e.type === 'assistant/message').time).toBe(Date.parse('2026-10-01T08:00:05.000Z'))

    // What happens now is appended as before.
    w.add('t1', { kind: 'message', role: 'user', content: [{ type: 'text', text: 'third' }] })
    await v.tick()
    expect(w.sessions.get(id)).toBe(rebuilt)
    expect(rebuilt.log.filter((e: any) => e.type === 'turn/start')).toHaveLength(3)
  })

  it('titles a group by machine, folder and harness', () => {
    expect(groupTitle({ machineId: 'm', machineName: 'box', harness: 'codex', cwd: '/home/z/work/a' })).toBe('box: ~/work/a (Codex)')
    expect(groupTitle({ machineId: 'm', machineName: 'box', harness: 'claude-code', cwd: '' })).toBe('box: no folder (Claude Code)')
    expect(groupTitle({ machineId: 'm', machineName: 'mac', harness: 'codex', cwd: '/users/z/drive' })).toBe('mac: ~/drive (Codex)')
  })
})
