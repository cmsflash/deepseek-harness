import { spawn } from 'node:child_process'
import { promises as fsp, readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ToolDescriptor } from '@hub/protocol'

export interface McpServerConfig { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
export interface ToolsConfig {
  mcpServers?: Record<string, McpServerConfig>
  shell?: { defaultTimeoutMs?: number; maxOutputBytes?: number; disabled?: boolean }
  fs?: { disabled?: boolean; maxReadBytes?: number }
}

export const defaultConfigPath = () => join(process.env.AGENT_HUB_CONFIG_DIR ?? join(homedir(), '.config', 'agent-hub'), 'daemon.json')

export function loadToolsConfig(path = defaultConfigPath()): ToolsConfig {
  if (!existsSync(path)) return {}
  return JSON.parse(readFileSync(path, 'utf8')) as ToolsConfig
}

/** Minimal client surface we use from @modelcontextprotocol/sdk (injectable for tests). */
export interface McpClientLike {
  listTools(): Promise<{ tools: { name: string; description?: string; inputSchema: unknown }[] }>
  callTool(req: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>
  close(): Promise<void>
}
export type McpConnector = (name: string, cfg: McpServerConfig) => Promise<McpClientLike>

export const sdkMcpConnector: McpConnector = async (name, cfg) => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const transport = new StdioClientTransport({
    command: cfg.command,
    args: cfg.args ?? [],
    env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) },
    cwd: cfg.cwd,
    stderr: 'ignore',
  })
  const client = new Client({ name: `agent-hub-daemon:${name}`, version: '0.1.0' })
  await client.connect(transport)
  return client as unknown as McpClientLike
}

type Handler = (input: any) => Promise<unknown>

const BUILTIN: ToolDescriptor[] = [
  {
    name: 'shell.exec', source: 'builtin', dangerous: true,
    description: 'Run a shell command on this machine. Returns {exitCode, stdout, stderr, timedOut, truncated}.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeoutMs: { type: 'number' }, stdin: { type: 'string' } }, required: ['command'] },
  },
  {
    name: 'fs.read', source: 'builtin',
    description: 'Read a UTF-8 file (optionally a byte range).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number' }, length: { type: 'number' } }, required: ['path'] },
  },
  {
    name: 'fs.write', source: 'builtin', dangerous: true,
    description: 'Write (or append to) a UTF-8 file, creating parent dirs.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, append: { type: 'boolean' } }, required: ['path', 'content'] },
  },
  {
    name: 'fs.list', source: 'builtin',
    description: 'List a directory: [{name, type, size}].',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
]

export class ToolHost {
  private handlers = new Map<string, Handler>()
  private descriptors: ToolDescriptor[] = []
  private clients = new Map<string, McpClientLike>()
  readonly errors: Record<string, string> = {}

  constructor(private config: ToolsConfig = {}, private connector: McpConnector = sdkMcpConnector) {
    this.installBuiltins()
  }

  private installBuiltins() {
    const sh = this.config.shell ?? {}
    const maxOut = sh.maxOutputBytes ?? 200_000
    const defTimeout = sh.defaultTimeoutMs ?? 120_000
    const maxRead = this.config.fs?.maxReadBytes ?? 5_000_000
    const add = (d: ToolDescriptor, h: Handler) => { this.descriptors.push(d); this.handlers.set(d.name, h) }
    const desc = (n: string) => BUILTIN.find((b) => b.name === n)!
    if (!sh.disabled) add(desc('shell.exec'), (i) => runShell(String(i.command), { cwd: i.cwd, timeoutMs: i.timeoutMs ?? defTimeout, maxOut, stdin: i.stdin }))
    if (!this.config.fs?.disabled) {
      add(desc('fs.read'), async (i) => {
        const p = resolve(String(i.path))
        const fh = await fsp.open(p, 'r')
        try {
          const st = await fh.stat()
          const off = Number(i.offset ?? 0)
          const len = Math.min(Number(i.length ?? st.size - off), maxRead)
          const buf = Buffer.alloc(Math.max(0, len))
          const { bytesRead } = await fh.read(buf, 0, buf.length, off)
          return { path: p, size: st.size, offset: off, content: buf.subarray(0, bytesRead).toString('utf8'), truncated: off + bytesRead < st.size }
        } finally { await fh.close() }
      })
      add(desc('fs.write'), async (i) => {
        const p = resolve(String(i.path))
        await fsp.mkdir(join(p, '..'), { recursive: true })
        if (i.append) await fsp.appendFile(p, String(i.content))
        else await fsp.writeFile(p, String(i.content))
        return { path: p, bytes: Buffer.byteLength(String(i.content)) }
      })
      add(desc('fs.list'), async (i) => {
        const entries = await fsp.readdir(resolve(String(i.path)), { withFileTypes: true })
        return Promise.all(entries.map(async (e) => {
          const type = e.isDirectory() ? 'dir' : e.isFile() ? 'file' : e.isSymbolicLink() ? 'symlink' : 'other'
          let size: number | undefined
          if (type === 'file') { try { size = (await fsp.stat(join(resolve(String(i.path)), e.name))).size } catch {} }
          return { name: e.name, type, size }
        }))
      })
    }
  }

  /** Connect to every configured MCP server; failures are recorded in `errors`, not thrown. */
  async start(): Promise<void> {
    const servers = this.config.mcpServers ?? {}
    await Promise.all(Object.entries(servers).map(async ([name, cfg]) => {
      try {
        const client = await this.connector(name, cfg)
        const { tools } = await client.listTools()
        this.clients.set(name, client)
        for (const t of tools) {
          const full = `mcp.${name}.${t.name}`
          this.descriptors.push({ name: full, description: t.description ?? '', inputSchema: t.inputSchema, source: 'mcp', mcpServer: name })
          this.handlers.set(full, (input) => client.callTool({ name: t.name, arguments: (input ?? {}) as Record<string, unknown> }))
        }
      } catch (e) {
        this.errors[name] = (e as Error).message
      }
    }))
  }

  list(): ToolDescriptor[] { return [...this.descriptors] }

  async call(name: string, input: unknown): Promise<unknown> {
    const h = this.handlers.get(name)
    if (!h) throw new Error(`unknown tool ${name}`)
    return h(input ?? {})
  }

  async stop(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => {})))
    this.clients.clear()
  }
}

export function runShell(command: string, o: { cwd?: string; timeoutMs: number; maxOut: number; stdin?: string }) {
  return new Promise<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }>((res, rej) => {
    const isWin = process.platform === 'win32'
    const child = spawn(isWin ? 'cmd.exe' : '/bin/sh', isWin ? ['/d', '/s', '/c', command] : ['-c', command], { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: !isWin })
    let out: Buffer = Buffer.alloc(0), err: Buffer = Buffer.alloc(0), truncated = false, timedOut = false
    const cap = (cur: Buffer, d: Buffer): Buffer => {
      if (cur.length >= o.maxOut) { truncated = true; return cur }
      const next = Buffer.concat([cur, d])
      if (next.length > o.maxOut) { truncated = true; return next.subarray(0, o.maxOut) }
      return next
    }
    child.stdout.on('data', (d: Buffer) => { out = cap(out, d) })
    child.stderr.on('data', (d: Buffer) => { err = cap(err, d) })
    // Kill the whole process group so grandchildren holding stdout open cannot outlive the timeout.
    const kill = () => {
      if (!isWin && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); return } catch {} }
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, o.timeoutMs)
    child.stdin.on('error', () => {}) // EPIPE when the command exits without reading stdin
    child.on('error', (e) => { clearTimeout(timer); rej(e) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      res({ exitCode: code, signal, stdout: out.toString('utf8'), stderr: err.toString('utf8'), timedOut, truncated })
    })
    if (o.stdin) child.stdin.write(o.stdin)
    child.stdin.end()
  })
}
