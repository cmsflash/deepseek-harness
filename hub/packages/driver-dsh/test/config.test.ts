import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  PLUGIN_PACKAGES, checkSetup, childEnv, dshConfigured, generateCordisYaml, hubConfigDir, resolvePluginUrls, resolveSetup, writeIfChanged, type PluginUrls,
} from '../src/index.ts'

const F = '/opt/dsh'
describe('resolveSetup', () => {
  it('derives everything from forkRoot', () => {
    const s = resolveSetup({ forkRoot: F }, { HOME: '/h' })
    expect(s).toMatchObject({
      forkRoot: F,
      sdkModule: `${F}/packages/sdk/client/lib/index.js`,
      command: process.execPath,
      binPath: `${F}/packages/examples/jsonrpc-demo/lib/bin.js`,
      cordisConfig: '/h/.config/agent-hub/dsh/cordis.yml',
      generated: true, protocol: 'bridge',
      sessionRoot: '/h/.dsh/sessions', compression: 'zstd', stateDir: '/h/.config/agent-hub/dsh',
    })
    expect(s.args).toEqual([`${F}/packages/examples/jsonrpc-demo/lib/bin.js`, '/h/.config/agent-hub/dsh/cordis.yml'])
  })
  it('env DSH_SDK_MODULE / DSH_JSONRPC_AGENT win over options; the fork is derived from them', () => {
    const s = resolveSetup({ sdkModule: '/x/sdk.js', command: '/x/bin.js' }, {
      HOME: '/h', DSH_SDK_MODULE: pathToFileURL(`${F}/packages/sdk/client/lib/index.js`).href, DSH_JSONRPC_AGENT: '/usr/local/bin/dsh-jsonrpc-agent',
      DSH_HOME: '/dh', AGENT_HUB_CONFIG_DIR: '/cfg',
    })
    expect(s).toMatchObject({ forkRoot: F, sdkModule: `${F}/packages/sdk/client/lib/index.js`, command: '/usr/local/bin/dsh-jsonrpc-agent', sessionRoot: '/dh/sessions', stateDir: '/cfg/dsh' })
    expect(s.binPath).toBeUndefined()
    expect(s.args).toEqual(['/cfg/dsh/cordis.yml'])
    expect(resolveSetup({}, { HOME: '/h', DSH_JSONRPC_AGENT: `${F}/packages/examples/jsonrpc-demo/lib/bin.js` }).forkRoot).toBe(F)
  })
  it('an explicit cordis config means the stock protocol unless told otherwise; args verbatim', () => {
    expect(resolveSetup({ forkRoot: F, cordisConfig: '/c.yml' }, { HOME: '/h' })).toMatchObject({ cordisConfig: '/c.yml', generated: false, protocol: 'sdk' })
    expect(resolveSetup({ forkRoot: F }, { HOME: '/h', DSH_CORDIS_CONFIG: '/e.yml' })).toMatchObject({ cordisConfig: '/e.yml', protocol: 'sdk' })
    expect(resolveSetup({ forkRoot: F, cordisConfig: '/c.yml', protocol: 'bridge' }, { HOME: '/h' }).protocol).toBe('bridge')
    expect(resolveSetup({ forkRoot: F, args: ['a', 'b'] }, { HOME: '/h' }).args).toEqual(['a', 'b'])
    expect(resolveSetup({ forkRoot: F, sessionRoot: 'rel', compression: 'none' }, { HOME: '/h', DSH_SESSION_ROOT: '/ignored' })).toMatchObject({ compression: 'none', sessionRoot: join(process.cwd(), 'rel') })
  })
  it('configured detection and config dir', () => {
    expect(dshConfigured(undefined, {})).toBe(false)
    expect(dshConfigured({}, {})).toBe(true)
    expect(dshConfigured(undefined, { DSH_FORK_ROOT: '/f' })).toBe(true)
    expect(hubConfigDir({ XDG_CONFIG_HOME: '/x' })).toBe('/x/agent-hub')
  })
  it('checkSetup lists what is missing', () => {
    expect(checkSetup(resolveSetup({}, { HOME: '/h' })).join('\n')).toMatch(/sdkModule/)
    expect(checkSetup(resolveSetup({ forkRoot: '/nope' }, { HOME: '/h' })).join('\n')).toMatch(/SDK client module \/nope/)
  })
})

describe('childEnv', () => {
  it('drops agent-hub secrets and config overrides, adds extras and DSH_CWD', () => {
    const env = childEnv('/work', { env: { DEEPSEEK_BASE_URL: 'http://x' } }, { generated: true }, {
      PATH: '/bin', AGENT_HUB_TOKEN: 'mk', AGENT_HUB_SESSION: 's', DSH_CORDIS_CONFIG: '/c', DSH_SNAPSHOT: 'replay', DEEPSEEK_API_KEY: 'k',
    })
    expect(env).toEqual({ PATH: '/bin', DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: 'http://x', DSH_CWD: '/work' })
    expect(childEnv('/w', { inheritEnv: false }, { generated: false }, { PATH: '/bin', SECRET: 'x', DSH_CORDIS_CONFIG: '/c' })).toEqual({ PATH: '/bin', DSH_CWD: '/w' })
  })
})

describe('generated cordis.yml', () => {
  const urls = Object.fromEntries(PLUGIN_PACKAGES.map((p) => [p, `file:///fork/${p}/lib/index.js`])) as PluginUrls
  it('loads the bridge instead of the stock server, approval, and the configured session root', () => {
    const y = generateCordisYaml({ sessionRoot: '/s r', compression: 'zstd' }, urls, { bridgeUrl: 'file:///hub/bridge.js' })
    expect(y.indexOf('id: hub-bridge')).toBeLessThan(y.indexOf('id: llm-deepseek'))
    expect(y).toContain('name: "file:///hub/bridge.js"')
    expect(y).toContain('config: {"askTools":["bash","write","edit"],"llmModule":"file:///fork/@deepseek-ai/dsh-llm/lib/index.js"}')
    expect(y).toContain('id: user-approval')
    expect(y).toContain('config: {"root":"/s r","compression":"zstd"}')
    expect(y).toContain('cwd: !!js process.env.DSH_CWD ?? process.cwd()')
    expect(y).not.toContain('sdk-jsonrpc-server')
    expect(y).not.toContain('llm-pi-ai')
    expect(y).not.toMatch(/name: .*logger/) // stdout is the protocol
  })
  it('optional pi-ai routes, askTools and persona', () => {
    const y = generateCordisYaml({ sessionRoot: '/s', compression: 'none' }, urls, { piAiProviders: { openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY' } }, askTools: 'all', persona: 'Be "brief".' })
    expect(y).toContain('config: {"providers":{"openrouter":{"apiKeyEnv":"OPENROUTER_API_KEY"}}}')
    expect(y).toContain('"askTools":"all"')
    expect(y).toContain('"persona":"Be \\"brief\\"."')
  })
  it('resolvePluginUrls names the first package it cannot find', async () => {
    const fork = await mkdtemp(join(tmpdir(), 'fake-fork-'))
    await writeFile(join(fork, 'package.json'), '{}')
    await import('node:fs/promises').then((f) => f.mkdir(join(fork, 'examples'))).then(() => writeFile(join(fork, 'examples', 'package.json'), '{"name":"x"}'))
    expect(() => resolvePluginUrls(fork)).toThrow(/cannot resolve @deepseek-ai\/dsh-user-approval/)
  })
  it('writeIfChanged writes 0600 and skips identical content', async () => {
    const p = join(await mkdtemp(join(tmpdir(), 'wic-')), 'a', 'cordis.yml')
    await writeIfChanged(p, 'x\n')
    const s1 = await stat(p)
    if (process.platform !== 'win32') expect(s1.mode & 0o777).toBe(0o600)
    await new Promise((r) => setTimeout(r, 15))
    await writeIfChanged(p, 'x\n')
    expect((await stat(p)).mtimeMs).toBe(s1.mtimeMs)
    await writeIfChanged(p, 'y\n')
    expect(await readFile(p, 'utf8')).toBe('y\n')
  })
})
