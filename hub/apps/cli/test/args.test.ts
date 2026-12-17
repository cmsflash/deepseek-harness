import { describe, expect, it } from 'vitest'
import { parseAnswer, parseHubctl, parseModel, UsageError } from '../src/args.ts'
import { parseHubd, toWsUrl } from '../src/hubd.ts'

describe('hubctl args', () => {
  it('help', () => {
    expect(parseHubctl([])).toEqual({ cmd: 'help' })
    expect(parseHubctl(['--help'])).toEqual({ cmd: 'help' })
  })
  it('login / unlock / logout / status / lock / pair-code', () => {
    expect(parseHubctl(['login', 'hub.example.com'])).toEqual({ cmd: 'login', hubUrl: 'hub.example.com', recovery: false, label: undefined })
    expect(parseHubctl(['login', '--recovery', '--label', 'laptop'])).toEqual({ cmd: 'login', hubUrl: undefined, recovery: true, label: 'laptop' })
    expect(() => parseHubctl(['login', '--token', 'tk'])).toThrow(UsageError) // tokens are gone: password sign-in only
    expect(() => parseHubctl(['login', 'a', 'b'])).toThrow(UsageError)
    expect(parseHubctl(['unlock'])).toEqual({ cmd: 'unlock', hubUrl: undefined, recovery: false, label: undefined })
    expect(parseHubctl(['logout'])).toEqual({ cmd: 'logout' })
    expect(() => parseHubctl(['logout', 'x'])).toThrow(UsageError)
    expect(parseHubctl(['status', 'hub.x', '--json'])).toEqual({ cmd: 'status', hubUrl: 'hub.x', json: true })
    expect(parseHubctl(['lock'])).toEqual({ cmd: 'lock' })
    expect(parseHubctl(['pair-code'])).toEqual({ cmd: 'pair-code', json: false })
  })
  it('dsh is a harness', () => {
    expect(parseHubctl(['new', '--harness', 'dsh', '--machine', 'm_mac'])).toMatchObject({ harness: 'dsh', machine: 'm_mac' })
  })
  it('threads with filters and tree', () => {
    expect(parseHubctl(['threads', '--tree', '--machine', 'm_mac'])).toMatchObject({ cmd: 'threads', tree: true, machine: 'm_mac', json: false })
  })
  it('show --follow', () => {
    expect(parseHubctl(['show', 't_1', '-f', '--after', '10'])).toMatchObject({ cmd: 'show', id: 't_1', follow: true, after: 10 })
    expect(() => parseHubctl(['show', 't_1', '--after', '-3'])).toThrow(UsageError)
  })
  it('send joins words', () => {
    expect(parseHubctl(['send', 't_1', 'hello', 'there'])).toEqual({ cmd: 'send', id: 't_1', text: 'hello there', model: undefined })
    expect(() => parseHubctl(['send', 't_1'])).toThrow(UsageError)
  })
  it('new', () => {
    expect(parseHubctl(['new', '--harness', 'claude-code', '--machine', 'm_mac', '--cwd', '/x', 'do', 'it'])).toMatchObject({ cmd: 'new', harness: 'claude-code', machine: 'm_mac', cwd: '/x', text: 'do it' })
    expect(parseHubctl(['new', '--harness', 'server', '--model', 'deepseek/deepseek-chat'])).toMatchObject({ machine: 'm_hub', model: { providerId: 'deepseek', model: 'deepseek-chat' } })
    expect(() => parseHubctl(['new', '--harness', 'bogus', '--machine', 'm'])).toThrow(/harness/)
    expect(() => parseHubctl(['new', '--harness', 'codex'])).toThrow(/machine/)
  })
  it('model keeps slashes after provider and validates effort', () => {
    expect(parseModel('openrouter/anthropic/claude-x')).toEqual({ providerId: 'openrouter', model: 'anthropic/claude-x' })
    expect(parseHubctl(['model', 't_1', 'openai/gpt-5', '--effort', 'high'])).toEqual({ cmd: 'model', id: 't_1', model: { providerId: 'openai', model: 'gpt-5', effort: 'high' } })
    expect(() => parseModel('nomodel')).toThrow(UsageError)
    expect(() => parseModel('a/b', 'ultra')).toThrow(UsageError)
  })
  it('migrate', () => {
    expect(parseHubctl(['migrate', 't_1', '--to-machine', 'm_hub', '--to-harness', 'server', '--to-model', 'anthropic/claude-sonnet'])).toMatchObject({
      cmd: 'migrate', id: 't_1', toMachine: 'm_hub', toHarness: 'server', toModel: { providerId: 'anthropic', model: 'claude-sonnet' },
    })
    expect(() => parseHubctl(['migrate', 't_1', '--to-harness', 'codex'])).toThrow(/to-machine/)
  })
  it('call parses JSON input', () => {
    expect(parseHubctl(['call', 'm_mac/shell.exec', '{"cmd":"ls"}'])).toEqual({ cmd: 'call', tool: 'm_mac/shell.exec', input: { cmd: 'ls' } })
    expect(parseHubctl(['call', 'm_mac/mcp.chrome-agent.list_tabs'])).toMatchObject({ input: {} })
    expect(() => parseHubctl(['call', 'shell.exec', '{}'])).toThrow(/machine/)
    expect(() => parseHubctl(['call', 'm/x', '{bad'])).toThrow(/JSON/)
  })
  it('answer forms', () => {
    expect(parseHubctl(['answer', 't_1', 'D3', 'A'])).toEqual({ cmd: 'answer', id: 't_1', number: 3, answer: 'A' })
    expect(parseAnswer(['D3:', 'A,', 'because', 'cheaper'])).toEqual({ number: 3, answer: 'A, because cheaper' })
    expect(parseAnswer(['d12:B'])).toEqual({ number: 12, answer: 'B' })
    expect(parseAnswer(['4', 'C'])).toEqual({ number: 4, answer: 'C' })
    expect(() => parseAnswer(['D3'])).toThrow(UsageError)
  })
  it('rejects unknown command and flags', () => {
    expect(() => parseHubctl(['nope'])).toThrow(UsageError)
    expect(() => parseHubctl(['machines', '--bogus'])).toThrow(UsageError)
  })
})

describe('hubd args', () => {
  const env = { AGENT_HUB_CONFIG_DIR: '/cfg' }
  it('defaults to run with default config', () => {
    expect(parseHubd([], env)).toEqual({ cmd: 'run', config: '/cfg/daemon.json' })
    expect(parseHubd(['run', '-c', '/x.json'], env)).toEqual({ cmd: 'run', config: '/x.json' })
  })
  it('install picks platform', () => {
    expect(parseHubd(['install'], env, 'linux')).toEqual({ cmd: 'install', platform: 'linux', user: undefined })
    expect(parseHubd(['install', '--platform', 'win32'], env, 'darwin')).toMatchObject({ platform: 'win32' })
    expect(() => parseHubd(['install', '--platform', 'aix'], env)).toThrow(UsageError)
  })
  it('pair takes the code positionally; --hub and the code are optional', () => {
    expect(parseHubd(['pair', '123456', '--hub', 'hub.x', '--name', 'box'], env)).toEqual({ cmd: 'pair', code: '123456', hub: 'hub.x', name: 'box', config: '/cfg/daemon.json' })
    expect(parseHubd(['pair'], env)).toEqual({ cmd: 'pair', hub: undefined, name: undefined, config: '/cfg/daemon.json' })
    expect(() => parseHubd(['pair', '1', '2'], env)).toThrow(UsageError)
  })
  it('ws url', () => {
    expect(toWsUrl('https://hub.x')).toBe('wss://hub.x')
    expect(toWsUrl('http://localhost:8787')).toBe('ws://localhost:8787')
    expect(toWsUrl('wss://a')).toBe('wss://a')
  })
})
