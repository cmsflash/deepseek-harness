import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliConfigPath, configDir, loadCliConfig, loadDaemonConfig, normalizeHubUrl, saveCliConfig, saveDaemonConfig } from '../src/config.ts'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'hubcli-')) })

describe('config paths', () => {
  it('env override, XDG, HOME', () => {
    expect(configDir({ AGENT_HUB_CONFIG_DIR: '/a' })).toBe('/a')
    expect(configDir({ XDG_CONFIG_HOME: '/x' })).toBe('/x/agent-hub')
    expect(configDir({ HOME: '/h' })).toBe('/h/.config/agent-hub')
    expect(cliConfigPath({ HOME: '/h' })).toBe('/h/.config/agent-hub/cli.json')
  })
  it('normalizes hub urls', () => {
    expect(normalizeHubUrl('hub.example.com/')).toBe('https://hub.example.com')
    expect(normalizeHubUrl('localhost:8787')).toBe('http://localhost:8787')
    expect(normalizeHubUrl('http://1.2.3.4:80/base/')).toBe('http://1.2.3.4/base')
  })
})

describe('cli.json', () => {
  it('round-trips {hubUrl, sessionId} with 0600 perms and creates dirs', async () => {
    const p = join(dir, 'nested', 'cli.json')
    await saveCliConfig({ hubUrl: 'hub.example.com', sessionId: 'sess-1' }, p)
    expect(JSON.parse(await readFile(p, 'utf8'))).toEqual({ hubUrl: 'https://hub.example.com', sessionId: 'sess-1' })
    if (process.platform !== 'win32') expect((await stat(p)).mode & 0o777).toBe(0o600)
    expect(await loadCliConfig(p, {})).toEqual({ hubUrl: 'https://hub.example.com', sessionId: 'sess-1' })
    await saveCliConfig({ hubUrl: 'hub.example.com' }, p) // logout keeps the hub
    expect(await loadCliConfig(p, {})).toEqual({ hubUrl: 'https://hub.example.com' })
  })
  it('missing file -> undefined; env overrides; legacy token field and env alias', async () => {
    const p = join(dir, 'none.json')
    expect(await loadCliConfig(p, {})).toBeUndefined()
    expect(await loadCliConfig(p, { AGENT_HUB_URL: 'http://localhost:1', AGENT_HUB_SESSION: 's' })).toEqual({ hubUrl: 'http://localhost:1', sessionId: 's' })
    expect(await loadCliConfig(p, { AGENT_HUB_URL: 'http://localhost:1', AGENT_HUB_TOKEN: 't' })).toEqual({ hubUrl: 'http://localhost:1', sessionId: 't' })
    const legacy = join(dir, 'legacy.json')
    await writeFile(legacy, JSON.stringify({ hubUrl: 'https://h', token: 'old' }))
    expect(await loadCliConfig(legacy, {})).toEqual({ hubUrl: 'https://h', sessionId: 'old' })
  })
  it('invalid json throws', async () => {
    const p = join(dir, 'bad.json')
    await writeFile(p, '{nope')
    await expect(loadCliConfig(p, {})).rejects.toThrow(/invalid JSON/)
  })
})

describe('daemon.json', () => {
  it('requires hubUrl and a machine key (file or AGENT_HUB_TOKEN), passes extras through', async () => {
    const p = join(dir, 'daemon.json')
    await expect(loadDaemonConfig(p, {})).rejects.toThrow(/hubd pair/)
    await writeFile(p, JSON.stringify({ hubUrl: 'x' }))
    await expect(loadDaemonConfig(p, {})).rejects.toThrow(/no machine key; pair this machine/)
    expect((await loadDaemonConfig(p, { AGENT_HUB_TOKEN: 'from-env' })).token).toBe('from-env')
    await saveDaemonConfig({ hubUrl: 'hub.example.com', token: 'm', name: 'mac', mcpServers: { 'chrome-agent': { command: 'node', args: ['s.js'] } } }, p)
    const c = await loadDaemonConfig(p, {})
    expect(c.hubUrl).toBe('https://hub.example.com')
    expect(c.mcpServers?.['chrome-agent']?.command).toBe('node')
  })
})
