import { describe, expect, it } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ThreadEvent } from '@hub/protocol'
import { EventSequencer, HubClient, type WsLike } from '../src/client.ts'
import { main } from '../src/hubctl.ts'
import { saveCliConfig } from '../src/config.ts'
import { daemonOptions } from '../src/hubd.ts'

const E = (seq: number): ThreadEvent => ({ threadId: 't_a', seq, at: '', body: { kind: 'state', state: 'idle' } })
const seqs = (evs: ThreadEvent[]) => evs.map((e) => e.seq)

describe('EventSequencer', () => {
  it('drops replay duplicates and keeps order', async () => {
    const got: number[] = []
    const s = new EventSequencer(2, (ev) => got.push(...seqs(ev)), async () => [])
    s.push([E(1), E(2), E(3)]); s.push([E(3), E(4)])
    await s.idle()
    expect(got).toEqual([3, 4])
  })
  it('backfills a gap when live fanout races the subscribe replay', async () => {
    const store = [1, 2, 3, 4, 5, 6, 7].map(E)
    const got: number[] = []
    const s = new EventSequencer(5, (ev) => got.push(...seqs(ev)), async (after, limit) => store.filter((e) => e.seq > after).slice(0, limit))
    s.push([E(7)]) // live event arrives before the replay of 6
    s.push([E(6), E(7)])
    await s.idle()
    expect(got).toEqual([6, 7])
  })
  it('does not skip past a gap the hub cannot fill', async () => {
    const got: number[] = []
    const s = new EventSequencer(1, (ev) => got.push(...seqs(ev)), async () => [])
    s.push([E(4)])
    await s.idle()
    expect(got).toEqual([])
    expect(s.last).toBe(1)
  })
})

function fakeWs(script: (ws: FakeWs) => void) {
  const sent: string[] = []
  let ws!: FakeWs
  const factory = async (url: string, headers: Record<string, string>) => {
    ws = new FakeWs(url, headers, sent)
    setTimeout(() => { ws.fire('open'); script(ws) }, 0)
    return ws as WsLike
  }
  return { factory, sent, get ws() { return ws } }
}
class FakeWs {
  h: Record<string, ((...a: any[]) => void)[]> = {}
  constructor(public url: string, public headers: Record<string, string>, public sent: string[]) {}
  on(ev: string, fn: (...a: any[]) => void) { (this.h[ev] ??= []).push(fn); return this }
  fire(ev: string, ...a: any[]) { for (const f of this.h[ev] ?? []) f(...a) }
  send(s: string) { this.sent.push(s) }
  close() { this.fire('close') }
}

describe('follow', () => {
  it('subscribes with bearer auth and backfills gaps over REST', async () => {
    const store = [1, 2, 3, 4].map(E)
    const fetch = async (url: string) => {
      const u = new URL(url)
      const after = Number(u.searchParams.get('after'))
      return new Response(JSON.stringify(store.filter((e) => e.seq > after)), { status: 200 })
    }
    const f = fakeWs((ws) => {
      ws.fire('message', JSON.stringify({ t: 'events', threadId: 't_a', events: [E(4)] }))
      ws.fire('message', JSON.stringify({ t: 'events', threadId: 't_other', events: [E(9)] }))
      setTimeout(() => ws.close(), 10)
    })
    const h = new HubClient({ hubUrl: 'https://hub.example', sessionId: 'tok' }, fetch)
    const got: number[] = []
    const r = await h.follow('t_a', 1, (ev) => got.push(...seqs(ev)), undefined, f.factory)
    await r.done
    expect(f.ws.url).toBe('wss://hub.example/ws')
    expect(f.ws.headers.authorization).toBe('Bearer tok')
    expect(f.ws.headers['x-hub-client']).toBe('cli')
    expect(JSON.parse(f.sent[0]!)).toEqual({ t: 'subscribe', threadId: 't_a', afterSeq: 1 })
    expect(got).toEqual([2, 3, 4])
  })
  it('reports hub_state from a locked hub', async () => {
    const f = fakeWs((ws) => { ws.fire('message', JSON.stringify({ t: 'hub_state', locked: true })); setTimeout(() => ws.close(), 5) })
    const states: boolean[] = []
    const h = new HubClient({ hubUrl: 'https://hub.example', sessionId: 'tok' }, async () => new Response('[]'))
    await (await h.follow('t_a', 0, () => {}, undefined, f.factory, (l) => states.push(l))).done
    expect(states).toEqual([true])
  })
})

describe('show paging', () => {
  async function run(argv: string[], pageCap: number, ws?: ReturnType<typeof fakeWs>) {
    const dir = await mkdtemp(join(tmpdir(), 'hubctl-show-'))
    const configPath = join(dir, 'cli.json')
    await saveCliConfig({ hubUrl: 'http://localhost:9', sessionId: 'tok' }, configPath)
    const store = Array.from({ length: 7 }, (_, i) => E(i + 1))
    const fetch = async (url: string) => {
      const u = new URL(url)
      if (u.pathname === '/api/threads/t_a') return new Response(JSON.stringify({ id: 't_a', title: 'a', harness: 'server', machineId: 'm_hub', state: 'idle', origin: 'hub', lastSeq: 7, createdAt: '', updatedAt: '' }))
      const after = Number(u.searchParams.get('after')); const limit = Number(u.searchParams.get('limit') || 1000)
      return new Response(JSON.stringify(store.filter((e) => e.seq > after).slice(0, Math.min(limit, pageCap))))
    }
    const out: string[] = []
    const code = await main(argv, { out: (s) => out.push(s), err: () => {}, fetch, configPath, ws: ws?.factory })
    return { code, out: out.map((l) => JSON.parse(l).seq) }
  }
  it('keeps paging when the hub caps pages below 500', async () => {
    const r = await run(['show', 't_a', '--json'], 3)
    expect(r.code).toBe(0)
    expect(r.out).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
  it('--limit and --after bound the output', async () => {
    expect((await run(['show', 't_a', '--json', '--after', '2', '--limit', '4'], 3)).out).toEqual([3, 4, 5, 6])
  })
  it('--follow continues from the last shown seq', async () => {
    const ws = fakeWs((w) => { w.fire('message', JSON.stringify({ t: 'events', threadId: 't_a', events: [E(7), E(8)] })); setTimeout(() => w.close(), 5) })
    const r = await run(['show', 't_a', '--json', '--follow'], 500, ws)
    expect(JSON.parse(ws.sent[0]!).afterSeq).toBe(7)
    expect(r.out).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })
})

describe('daemonOptions', () => {
  it('maps daemon.json to Daemon options with a persistent mirror checkpoint', () => {
    const o = daemonOptions({ hubUrl: 'https://hub.example', token: 't', machineName: 'mac', shell: { disabled: true }, mcpServers: { c: { command: 'x' } } } as any, '/cfg/daemon.json', [], () => {}, {})
    expect(o.hubUrl).toBe('wss://hub.example')
    expect(o.machineName).toBe('mac')
    expect(o.toolsConfig).toEqual({ mcpServers: { c: { command: 'x' } }, shell: { disabled: true } })
    expect(o.mirror.checkpointPath).toBe('/cfg/mirror-offsets.json')
    expect(o.mirror.cacheDir).toBe('/cfg/cache') // decompressed copies of compressed Codex sessions
  })
  it('env overrides win; explicit mirror config is kept', () => {
    const o = daemonOptions({ hubUrl: 'https://a', token: 't', name: 'n', mirror: { checkpointPath: '/x.json', intervalMs: 5 } } as any, '/cfg/daemon.json', [], () => {}, { AGENT_HUB_URL: 'http://b:1', AGENT_HUB_TOKEN: 'e' })
    expect(o.hubUrl).toBe('ws://b:1')
    expect(o.token).toBe('e')
    expect(o.machineName).toBe('n')
    expect(o.mirror).toEqual({ checkpointPath: '/x.json', intervalMs: 5, cacheDir: '/cfg/cache' })
  })
})
