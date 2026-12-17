// hubd pair against a real local HTTP server implementing POST /api/pairing-codes and POST /api/pair.
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pairMachine, normalizePairCode } from '../src/pair.ts'
import { loadDaemonConfig, saveCliConfig } from '../src/config.ts'
import { startFakeHub } from './fake-hub.ts'

let dir: string
let hub: Awaited<ReturnType<typeof startFakeHub>>
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hubpair-'))
  hub = await startFakeHub({ pairing: { code: '654321', used: false } })
})
afterEach(async () => { await hub.close() })

describe('hubd pair', () => {
  it('redeems the code with POST /api/pair, saves the key 0600, keeps other settings, never logs the key', async () => {
    const p = join(dir, 'daemon.json')
    await writeFile(p, JSON.stringify({ hubUrl: 'https://old.example', token: 'old', drivers: ['codex'], driverOptions: { dsh: { forkRoot: '/f' } } }))
    const logs: string[] = []
    const cfg = await pairMachine({ code: '654 321', hub: hub.url, name: 'Box', configPath: p }, { log: (s) => logs.push(s) })
    const call = hub.calls.find((c) => c.path === '/api/pair')!
    expect(call).toMatchObject({ method: 'POST', body: { code: '654321', machineName: 'Box' } })
    expect(call.headers.authorization).toBeUndefined() // no session needed
    expect(cfg).toMatchObject({ hubUrl: hub.url, token: 'mk_secret_m_box', machineId: 'm_box', name: 'Box', drivers: ['codex'] })
    if (process.platform !== 'win32') expect((await stat(p)).mode & 0o777).toBe(0o600)
    expect(await loadDaemonConfig(p, {})).toMatchObject({ token: 'mk_secret_m_box', machineId: 'm_box', driverOptions: { dsh: { forkRoot: '/f' } } })
    expect(logs.join('\n')).toMatch(/paired m_box with http:\/\/127\.0\.0\.1:\d+; machine key saved to .*daemon\.json/)
    expect(logs.join('\n')).not.toContain('mk_secret')
  })

  it('--name updates whichever name key daemon.json uses', async () => {
    const p = join(dir, 'daemon.json')
    await writeFile(p, JSON.stringify({ hubUrl: hub.url, machineName: 'old' }))
    const cfg = await pairMachine({ code: '654321', name: 'new', configPath: p })
    expect(cfg).toMatchObject({ machineName: 'new', hubUrl: hub.url })
    expect(cfg.name).toBeUndefined()
  })

  it('takes the hub from daemon.json, else cli.json; prompts for a missing code', async () => {
    const p = join(dir, 'daemon.json')
    const cliPath = join(dir, 'cli.json')
    await saveCliConfig({ hubUrl: hub.url, sessionId: 's' }, cliPath)
    const asked: string[] = []
    const cfg = await pairMachine({ configPath: p, cliConfigPath: cliPath, name: 'mac' }, { prompt: async (q) => { asked.push(q); return '654321' }, env: {} })
    expect(asked[0]).toMatch(/pairing code/)
    expect(cfg.hubUrl).toBe(hub.url)
    await expect(pairMachine({ configPath: join(dir, 'other.json'), cliConfigPath: join(dir, 'none.json'), code: '111111' }, { env: {} })).rejects.toThrow(/which hub\? pass --hub/)
  })

  it('rejects bad, used and wrong codes and a locked hub without writing', async () => {
    const p = join(dir, 'daemon.json')
    await expect(pairMachine({ code: '12a', hub: hub.url, configPath: p })).rejects.toThrow(/6 digits/)
    await expect(pairMachine({ code: '000000', hub: hub.url, configPath: p })).rejects.toThrow(/wrong, used or expired .*hubctl pair-code/)
    hub.state.locked = true
    await expect(pairMachine({ code: '654321', hub: hub.url, configPath: p })).rejects.toThrow(/locked/)
    await expect(readFile(p)).rejects.toThrow()
    expect(normalizePairCode(' 123-456 ')).toBe('123456')
  })

  it('end to end: hubctl pair-code then hubd pair', async () => {
    hub.state.pairing = undefined
    const { main } = await import('../src/hubctl.ts')
    const cli = join(dir, 'cli.json')
    const out: string[] = []
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), configPath: cli, env: {}, readSecret: async () => 'correct horse', readLine: async () => '' }
    expect(await main(['login', hub.url], io)).toBe(0)
    expect(await main(['pair-code'], io)).toBe(0)
    const code = /pairing code: (\d{6})/.exec(out.join('\n'))![1]!
    const cfg = await pairMachine({ code, configPath: join(dir, 'daemon.json'), cliConfigPath: cli, name: 'vps' }, { env: {} })
    expect(cfg).toMatchObject({ hubUrl: hub.url, machineId: 'm_vps' })
    await expect(pairMachine({ code, configPath: join(dir, 'd2.json'), hub: hub.url })).rejects.toThrow(/used or expired/)
  })
})
