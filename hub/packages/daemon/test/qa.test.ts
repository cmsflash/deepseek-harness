import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Mirror } from '../src/mirror.js'
import { Daemon } from '../src/daemon.js'
import { runShell } from '../src/toolhost.js'
import type { DaemonToHub, HarnessDriver, NativeRef } from '@hub/protocol'
import { ackAll } from './helpers.js'

const dir = mkdtempSync(join(tmpdir(), 'dqa-'))

describe('QA regressions', () => {
  it('mirror does not tail (or advance offsets) while offline', async () => {
    const p = join(dir, 'off.jsonl')
    writeFileSync(p, '{"a":1}\n')
    let online = false
    const sent: DaemonToHub[] = []
    const m = new Mirror({ drivers: [], send: (x) => sent.push(x), online: () => online, discoverEveryMs: 1e9 })
    m.bind('t_o', { harness: 'claude-code', nativeId: 'off', path: p })
    await m.tick()
    expect(sent.filter((x) => x.t === 'raw')).toHaveLength(0)
    expect(m.getOffset(p)).toBe(0)
    online = true
    await m.tick()
    expect((sent.find((x) => x.t === 'raw') as any).chunk.startOffset).toBe(0)
    expect(m.getOffset(p)).toBe(0) // sent, not yet confirmed
    ackAll(m, sent)
    expect(m.getOffset(p)).toBe(8)
  })

  it('event floor is cleared when the file is truncated/rewritten', async () => {
    const p = join(dir, 'tr.jsonl')
    writeFileSync(p, '{"a":1}\n{"b":2}\n')
    const sent: DaemonToHub[] = []
    const m = new Mirror({ drivers: [], send: (x) => sent.push(x), discoverEveryMs: 1e9 })
    m.bind('t_t', { harness: 'claude-code', nativeId: 'tr', path: p })
    m.setEventFloor(p, 16)
    await m.tick()
    expect(sent.filter((x) => x.t === 'events')).toHaveLength(0)
    ackAll(m, sent) // nothing in flight when the file is rewritten (see mirror-acks.test.ts for the in-flight case)
    writeFileSync(p, '{"c":3}\n')
    sent.length = 0
    await m.tick()
    expect(sent.filter((x) => x.t === 'events')).toHaveLength(1)
  })

  it('release during a running turn does not rebind the thread afterwards', async () => {
    let release!: () => void
    const native: NativeRef = { harness: 'claude-code', nativeId: 'rel', path: join(dir, 'rel.jsonl') }
    const drv: HarnessDriver = {
      kind: 'claude-code', available: async () => true, discover: async () => [],
      materialize: async () => native,
      runTurn: (a) => new Promise((res) => { release = () => res({ native }); a.signal.addEventListener('abort', () => res({ native })) }),
    }
    const d = new Daemon({ hubUrl: 'ws://127.0.0.1:9', token: 't', machineName: 'x', drivers: [drv], mirror: { disabled: true } })
    const sent: DaemonToHub[] = []
    ;(d as any).send = (m: DaemonToHub) => sent.push(m)
    const turn = d.handle({ t: 'run_turn', reqId: 'r', threadId: 't_r', harness: 'claude-code', native, input: [{ type: 'text', text: 'x' }] })
    await d.handle({ t: 'release', reqId: 'rl', threadId: 't_r' })
    await turn
    expect(d.mirror.threadFor(native)).toBeUndefined()
    // a later run_turn on this machine binds again
    const t2 = d.handle({ t: 'run_turn', reqId: 'r2', threadId: 't_r', harness: 'claude-code', native, input: [{ type: 'text', text: 'x' }] })
    release(); await t2
    expect(d.mirror.threadFor(native)).toBe('t_r')
  })

  it('requestPermission after abort resolves deny instead of hanging', async () => {
    const native: NativeRef = { harness: 'claude-code', nativeId: 'pa' }
    let result: any
    const drv: HarnessDriver = {
      kind: 'claude-code', available: async () => true, discover: async () => [], materialize: async () => native,
      runTurn: async (a) => {
        await new Promise((r) => a.signal.addEventListener('abort', r))
        result = await a.sink.requestPermission('p', 'Bash', {})
        return { native }
      },
    }
    const d = new Daemon({ hubUrl: 'ws://127.0.0.1:9', token: 't', machineName: 'x', drivers: [drv], mirror: { disabled: true } })
    ;(d as any).send = () => {}
    const turn = d.handle({ t: 'run_turn', reqId: 'r', threadId: 't_p', harness: 'claude-code', input: [] })
    await d.handle({ t: 'interrupt', reqId: 'i', threadId: 't_p' })
    await turn
    expect(result).toEqual({ allow: false, note: 'interrupted' })
  })

  it('shell timeout kills background grandchildren holding stdout', async () => {
    if (process.platform === 'win32') return
    const t0 = Date.now()
    const r = await runShell('sleep 5 & sleep 5; echo never', { timeoutMs: 200, maxOut: 1000 })
    expect(r.timedOut).toBe(true)
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  it('stdin to a command that ignores it does not crash (EPIPE)', async () => {
    const r = await runShell('true', { timeoutMs: 5000, maxOut: 1000, stdin: 'x'.repeat(2_000_000) })
    expect(r.exitCode).toBe(0)
  })
})
