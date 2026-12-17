import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
const s = new McpServer({ name: 'echo', version: '0.0.1' })
s.registerTool('echo', { description: 'echo text', inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }))
await s.connect(new StdioServerTransport())
