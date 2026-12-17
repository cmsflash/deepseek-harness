import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { ToolHost } from '../src/toolhost.js'

describe('real stdio MCP via SDK (local fixture, no network)', () => {
  it('lists and calls mcp.echo.echo', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/echo-mcp.mjs', import.meta.url))
    const h = new ToolHost({ mcpServers: { echo: { command: process.execPath, args: [fixture] } } })
    await h.start()
    expect(h.errors).toEqual({})
    expect(h.list().map((t) => t.name)).toContain('mcp.echo.echo')
    const out: any = await h.call('mcp.echo.echo', { text: 'hi' })
    expect(out.content[0].text).toBe('echo:hi')
    await h.stop()
  })
})
