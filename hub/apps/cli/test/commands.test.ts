import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Thread } from '@hub/protocol'
import { main } from '../src/hubctl.ts'
import { saveCliConfig } from '../src/config.ts'
import { threadTree, eventLine, decisionBlock } from '../src/format.ts'
import { installInstructions, launchdPlist, systemdUnit, windowsCommands } from '../src/install.ts'
import { dshConfigured, instantiateDriver, loadDrivers } from '../src/hubd.ts'

const T = (id: string, parentId?: string): Thread => ({ id, title: id, harness: 'server', machineId: 'm_hub', state: 'idle', origin: 'hub', lastSeq: 0, createdAt: '', updatedAt: '', parentId })

function fakeHub(routes: Record<string, (body: any) => unknown>) {
  const calls: { method: string; path: string; body: any; auth: string | null }[] = []
  const fetch = async (url: string, init?: RequestInit) => {
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path: u.pathname + u.search, body, auth: new Headers(init?.headers).get('authorization') })
    const h = routes[`${method} ${u.pathname}`]
    if (!h) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
    return new Response(JSON.stringify(h(body)), { status: 200 })
  }
  return { fetch, calls }
}

async function setup(routes: Record<string, (b: any) => unknown>) {
  const dir = await mkdtemp(join(tmpdir(), 'hubctl-'))
  const configPath = join(dir, 'cli.json')
  await saveCliConfig({ hubUrl: 'http://localhost:9', sessionId: 'tok' }, configPath)
  const hub = fakeHub(routes)
  const out: string[] = []; const err: string[] = []
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), fetch: hub.fetch, configPath, env: {} }
  return { io, out, err, hub, configPath }
}

describe('hubctl commands against a fake hub', () => {
  it('sends the session as a bearer and X-Hub-Client: cli', async () => {
    const s = await setup({ 'GET /api/machines': () => [] })
    expect(await main(['machines'], s.io)).toBe(0)
    expect(s.hub.calls[0]!.auth).toBe('Bearer tok')
  })
  it('not logged in -> exit 1; hub known but no session -> exit 1', async () => {
    const s = await setup({})
    expect(await main(['machines'], { ...s.io, configPath: '/nonexistent/x.json' })).toBe(1)
    expect(s.err.join()).toMatch(/not logged in/)
    await saveCliConfig({ hubUrl: 'http://localhost:9' }, s.configPath)
    expect(await main(['threads'], s.io)).toBe(1)
    expect(s.err.at(-1)).toMatch(/not signed in to http:\/\/localhost:9; run: hubctl login/)
    expect(await readFile(s.configPath, 'utf8')).not.toContain('tok')
  })
  it('usage error -> exit 2', async () => {
    const s = await setup({})
    expect(await main(['frob'], s.io)).toBe(2)
  })
  it('threads --tree', async () => {
    const s = await setup({ 'GET /api/threads': () => [T('t_a'), T('t_b', 't_a'), T('t_c', 't_b'), T('t_d', 't_missing')] })
    expect(await main(['threads', '--tree', '--state', 'idle'], s.io)).toBe(0)
    expect(s.hub.calls[0]!.path).toBe('/api/threads?state=idle')
    const lines = s.out[0]!.split('\n')
    expect(lines[0]).toMatch(/^t_a/)
    expect(lines[1]).toMatch(/^└─ t_b/)
    expect(lines[2]).toMatch(/^   └─ t_c/)
    expect(lines[3]).toMatch(/^t_d/)
  })
  it('send, model, migrate, call, answer hit the right endpoints', async () => {
    const s = await setup({
      'POST /api/threads/t_1/messages': () => ({ queued: true, reqId: 'r1' }),
      'POST /api/threads/t_1/model': () => ({}),
      'POST /api/threads/t_1/migrate': () => ({ newThreadId: 't_2' }),
      'POST /api/tools/call': () => ({ output: { stdout: 'hi' } }),
      'POST /api/threads/t_1/decisions/3/answer': () => ({}),
    })
    expect(await main(['send', 't_1', 'hello'], s.io)).toBe(0)
    expect(await main(['model', 't_1', 'deepseek/deepseek-chat'], s.io)).toBe(0)
    expect(await main(['migrate', 't_1', '--to-machine', 'm_hub', '--to-harness', 'claude-code'], s.io)).toBe(0)
    expect(await main(['call', 'm_mac/shell.exec', '{"cmd":"echo hi"}'], s.io)).toBe(0)
    expect(await main(['answer', 't_1', 'D3:', 'A'], s.io)).toBe(0)
    const b = s.hub.calls.map((c) => c.body)
    expect(b[0]).toEqual({ content: [{ type: 'text', text: 'hello' }] })
    expect(b[1]).toEqual({ model: { providerId: 'deepseek', model: 'deepseek-chat' } })
    expect(b[2]).toEqual({ toMachineId: 'm_hub', toHarness: 'claude-code' })
    expect(b[3]).toEqual({ tool: 'm_mac/shell.exec', input: { cmd: 'echo hi' } })
    expect(b[4]).toEqual({ answer: 'A' })
    expect(s.out[0]).toMatch(/queued/)
    expect(s.out[2]).toMatch(/t_2/)
    expect(s.out[3]).toContain('"stdout": "hi"')
  })
  it('show prints history; hub error surfaces', async () => {
    const s = await setup({
      'GET /api/threads/t_1': () => T('t_1'),
      'GET /api/threads/t_1/events': () => [{ threadId: 't_1', seq: 1, at: '', body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'yo' }] } }],
    })
    expect(await main(['show', 't_1'], s.io)).toBe(0)
    expect(s.out[1]).toBe('#1 user: yo')
    expect(await main(['show', 't_404'], s.io)).toBe(1)
    expect(s.err.at(-1)).toMatch(/404/)
  })
  it('decisions filters open by default', async () => {
    const d = (n: number, status: string) => ({ threadId: 't_1', number: n, title: `t${n}`, context: '', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], status, createdAt: '' })
    const s = await setup({ 'GET /api/threads/t_1/decisions': () => [d(1, 'decided'), d(2, 'open')] })
    await main(['decisions', 't_1'], s.io)
    expect(s.out[0]).toMatch(/^D2 \[open\]/)
    expect(s.out[0]).not.toMatch(/D1/)
  })
})

describe('format', () => {
  it('tree survives cycles', () => {
    const out = threadTree([T('a', 'b'), T('b', 'a')])
    expect(out.split('\n')).toHaveLength(2)
  })
  it('event lines', () => {
    expect(eventLine({ threadId: 't', seq: 5, at: '', body: { kind: 'migrated', to: { threadId: 't2', harness: 'codex', machineId: 'm_w' } } })).toBe('#5 [migrated -> t2 codex@m_w]')
    expect(decisionBlock({ threadId: 't', number: 1, title: 'X', context: 'c', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], recommendation: 'A, cheap', status: 'open', createdAt: '' })).toContain('Recommendation: A, cheap')
  })
})

describe('install', () => {
  const o = { node: '/usr/bin/node', hubdPath: '/opt/hub/apps/cli/bin/hubd.js', home: '/home/z' }
  it('launchd', () => {
    const p = launchdPlist({ ...o, platform: 'darwin' })
    expect(p).toContain('<string>/opt/hub/apps/cli/bin/hubd.js</string>')
    expect(p).toContain('<key>KeepAlive</key><true/>')
    expect(installInstructions({ ...o, platform: 'darwin' })).toContain('launchctl bootstrap')
  })
  it('systemd user and system', () => {
    expect(systemdUnit({ ...o, platform: 'linux' })).toContain('ExecStart=/usr/bin/node --experimental-strip-types --no-warnings /opt/hub/apps/cli/bin/hubd.js run')
    expect(installInstructions({ ...o, platform: 'linux' })).toContain('systemctl --user')
    expect(installInstructions({ ...o, platform: 'linux', user: 'hub' })).toContain('/etc/systemd/system/hubd.service')
  })
  it('windows', () => {
    expect(windowsCommands({ ...o, platform: 'win32' })).toMatch(/schtasks \/Create \/TN "AgentHubDaemon" \/SC ONLOGON/)
  })
})

describe('driver loading', () => {
  const drv = (kind: string, avail = true) => ({ kind, available: async () => avail, discover: async () => [], runTurn: async () => ({}), materialize: async () => ({}) })
  it('instantiates via factory, default, or class', () => {
    expect(instantiateDriver({ createFooDriver: () => drv('codex') }, {})?.kind).toBe('codex')
    expect(instantiateDriver({ default: drv('acp') }, {})?.kind).toBe('acp')
    class XDriver { kind = 'claude-code'; available = async () => true; runTurn = async () => ({}) }
    expect(instantiateDriver({ XDriver }, {})?.kind).toBe('claude-code')
    expect(instantiateDriver({ nothing: 1 }, {})).toBeUndefined()
  })
  it('skips missing and unavailable drivers', async () => {
    const logs: string[] = []
    const imp = async (spec: string) => {
      if (spec === '@hub/driver-claude') return { createClaudeDriver: () => drv('claude-code') }
      if (spec === '@hub/driver-codex') return { createCodexDriver: () => drv('codex', false) }
      throw new Error('missing')
    }
    const ds = await loadDrivers({ hubUrl: 'x', token: 't' }, (s) => logs.push(s), imp, {})
    expect(ds.map((d) => d.kind)).toEqual(['claude-code'])
    expect(logs.join('\n')).toMatch(/codex not available/)
    expect(logs.join('\n')).toMatch(/driver-acp not installed/)
    expect(logs.join('\n')).not.toMatch(/dsh/) // not configured -> not loaded
  })
  it('registers dsh when configured and passes its options; explains why it is unavailable', async () => {
    const seen: unknown[] = []
    const imp = async (spec: string) => {
      if (spec === '@hub/driver-dsh') return { createDshDriver: (o: unknown) => { seen.push(o); return { ...drv('dsh', false), missing: ['SDK client module /f/x.js'] } } }
      throw new Error('missing')
    }
    const logs: string[] = []
    await loadDrivers({ hubUrl: 'x', token: 't', driverOptions: { dsh: { forkRoot: '/f' } } }, (s) => logs.push(s), imp, {})
    expect(seen).toEqual([{ forkRoot: '/f' }])
    expect(logs.join('\n')).toMatch(/dsh not available on this machine \(missing: SDK client module \/f\/x\.js\)/)
    expect(dshConfigured({}, { DSH_FORK_ROOT: '/f' })).toBe(true)
    expect(dshConfigured({ driverOptions: { acp: {} } }, {})).toBe(false)
    const ok = await loadDrivers({ hubUrl: 'x', token: 't', drivers: ['dsh'] }, () => {}, async () => ({ createDshDriver: () => drv('dsh') }), {})
    expect(ok.map((d) => d.kind)).toEqual(['dsh'])
  })
  it('loads the real driver-dsh source and reports it unconfigured', async () => {
    const logs: string[] = []
    const ds = await loadDrivers({ hubUrl: 'x', token: 't', drivers: ['dsh'], driverOptions: { dsh: { forkRoot: '/nonexistent-fork' } } }, (s) => logs.push(s), undefined, {})
    expect(ds).toEqual([])
    expect(logs.join('\n')).toMatch(/dsh not available on this machine \(missing: SDK client module \/nonexistent-fork/)
  })
})
