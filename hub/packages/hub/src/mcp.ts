// /mcp: stateless Streamable HTTP MCP server exposing every online machine's tools ("<machine>/<tool>").
import type http from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ToolDescriptor } from '@hub/protocol'

export interface ToolHost {
  listTools(): Promise<ToolDescriptor[]>
  callTool(addr: string, input: unknown): Promise<unknown>
}

// Model APIs (Anthropic, OpenAI) require tool names matching ^[a-zA-Z0-9_-]{1,64}$, so "." in
// "m_mac/mcp.chrome-agent.navigate" is not allowed: encode "/" as "__" and any other invalid char as "_".
// Decoding resolves against the live tool list (lossy encoding), falling back to the first "__" -> "/".
export const mcpName = (addr: string) => addr.replace('/', '__').replace(/[^a-zA-Z0-9_-]/g, '_')
export const fromMcpName = (n: string, known: string[] = []) => known.find(a => mcpName(a) === n) ?? n.replace('__', '/')

export function buildMcpServer(host: ToolHost): Server {
  const server = new Server({ name: 'agent-hub', version: '0.1.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await host.listTools()).map(t => ({
      name: mcpName(t.name),
      description: t.description,
      inputSchema: (t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object' }) as { type: 'object' },
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async req => {
    try {
      const known = (await host.listTools()).map(t => t.name)
      const out = await host.callTool(fromMcpName(req.params.name, known), req.params.arguments ?? {})
      return { content: [{ type: 'text' as const, text: typeof out === 'string' ? out : JSON.stringify(out) }] }
    } catch (e: any) {
      return { isError: true, content: [{ type: 'text' as const, text: String(e?.message ?? e) }] }
    }
  })
  return server
}

export const MCP_MAX_BODY = 8 * 1024 * 1024

export async function handleMcp(host: ToolHost, req: http.IncomingMessage, res: http.ServerResponse) {
  let body: unknown
  if (req.method === 'POST') {
    const chunks: Buffer[] = []
    let n = 0
    for await (const c of req) {
      n += (c as Buffer).length
      if (n > MCP_MAX_BODY) { res.writeHead(413, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'request body too large' })); return }
      chunks.push(c as Buffer)
    }
    const s = Buffer.concat(chunks).toString('utf8')
    try { body = s ? JSON.parse(s) : undefined } catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid json' })); return }
  }
  const server = buildMcpServer(host)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => { void transport.close(); void server.close() })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}
