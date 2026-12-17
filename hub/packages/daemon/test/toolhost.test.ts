import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolHost, type McpConnector } from '../src/toolhost.js'

describe('ToolHost builtins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-'))
  it('lists builtins with dangerous flags', () => {
    const h = new ToolHost({})
    const names = h.list().map((t) => t.name)
    expect(names).toEqual(['shell.exec', 'fs.read', 'fs.write', 'fs.list'])
    expect(h.list().find((t) => t.name === 'shell.exec')!.dangerous).toBe(true)
  })
  it('shell.exec runs with cwd, caps output, times out', async () => {
    const h = new ToolHost({ shell: { maxOutputBytes: 10 } })
    const r: any = await h.call('shell.exec', { command: 'pwd; echo hello-world-long', cwd: dir })
    expect(r.exitCode).toBe(0)
    expect(r.truncated).toBe(true)
    expect(r.stdout.length).toBe(10)
    const t: any = await h.call('shell.exec', { command: 'sleep 5', timeoutMs: 100 })
    expect(t.timedOut).toBe(true)
    const e: any = await h.call('shell.exec', { command: 'echo err >&2; exit 3' })
    expect(e.exitCode).toBe(3)
    expect(e.stderr.trim()).toBe('err')
  })
  it('fs.write/read/list', async () => {
    const h = new ToolHost({})
    const p = join(dir, 'a', 'b.txt')
    await h.call('fs.write', { path: p, content: 'hello' })
    await h.call('fs.write', { path: p, content: ' world', append: true })
    const r: any = await h.call('fs.read', { path: p })
    expect(r.content).toBe('hello world')
    const part: any = await h.call('fs.read', { path: p, offset: 6, length: 3 })
    expect(part.content).toBe('wor')
    expect(part.truncated).toBe(true)
    const l: any = await h.call('fs.list', { path: join(dir, 'a') })
    expect(l).toEqual([{ name: 'b.txt', type: 'file', size: 11 }])
    await expect(h.call('nope', {})).rejects.toThrow(/unknown tool/)
  })
})

describe('ToolHost MCP', () => {
  it('exposes mcp.<server>.<tool> and proxies calls; records failures', async () => {
    const calls: any[] = []
    const connector: McpConnector = async (name) => {
      if (name === 'bad') throw new Error('spawn failed')
      return {
        listTools: async () => ({ tools: [{ name: 'navigate', description: 'go', inputSchema: { type: 'object' } }] }),
        callTool: async (req) => { calls.push(req); return { content: [{ type: 'text', text: 'ok' }] } },
        close: async () => {},
      }
    }
    const h = new ToolHost({ mcpServers: { 'chrome-agent': { command: 'x' }, bad: { command: 'y' } } }, connector)
    await h.start()
    const d = h.list().find((t) => t.name === 'mcp.chrome-agent.navigate')!
    expect(d.source).toBe('mcp')
    expect(d.mcpServer).toBe('chrome-agent')
    expect(h.errors.bad).toMatch(/spawn failed/)
    const out = await h.call('mcp.chrome-agent.navigate', { url: 'about:blank' })
    expect(out).toEqual({ content: [{ type: 'text', text: 'ok' }] })
    expect(calls).toEqual([{ name: 'navigate', arguments: { url: 'about:blank' } }])
    await h.stop()
  })
})
