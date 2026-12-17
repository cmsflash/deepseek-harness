// HarnessDriver 'acp': runs any Agent Client Protocol agent over stdio.
import { spawn, type ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { access, constants } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'
import type { ContentBlock, EventBody, HarnessDriver, ModelSelection, NativeRef, TurnSink } from '@hub/protocol'
import { readTextFile, TerminalManager, writeTextFile } from './local-client.ts'
import { toAcpPrompt, UpdateMapper } from './map.ts'

export interface AcpAgentConfig {
  /** short name stored in NativeRef.agent, e.g. "kimi" */
  name: string
  command: string
  args?: string[]
  env?: Record<string, string>
}

export const DEFAULT_ACP_AGENTS: AcpAgentConfig[] = [
  { name: 'kimi', command: 'kimi', args: ['acp'] },
  { name: 'opencode', command: 'opencode', args: ['acp'] },
  { name: 'gemini', command: 'gemini', args: ['--experimental-acp'] },
  { name: 'codex-acp', command: 'codex-acp' },
  { name: 'claude-agent-acp', command: 'claude-agent-acp' },
]

export interface AcpDriverOptions {
  agents?: AcpAgentConfig[]
  /** agent used when NativeRef.agent is missing (new sessions); defaults to agents[0] */
  defaultAgent?: string
  /** cwd for new sessions when the turn gives none */
  defaultCwd?: string
  /** ms to wait for initialize / session/list in discover() (per agent) */
  discoverTimeoutMs?: number
  /** ms to wait for the agent to answer session/cancel before the process is killed (default 10000) */
  cancelGraceMs?: number
  /** forwarded agent stderr (debugging) */
  onStderr?: (agent: string, chunk: string) => void
  /** env overrides for every spawned agent (tests use this to point HOME at a temp dir) */
  env?: Record<string, string>
  /** MCP servers handed to every session (e.g. the hub's /mcp endpoint, so ACP agents see all machines' tools) */
  mcpServers?: acp.McpServer[]
}

interface Conn {
  child: ChildProcess
  conn: acp.ClientConnection
  init: acp.InitializeResponse
  terms: TerminalManager
  /** race a request against agent process death (otherwise a crashed agent hangs the turn forever) */
  guard<T>(p: Promise<T>): Promise<T>
  close(): void
}

interface Handlers {
  /** aborting kills the agent process (also while initialize is pending) */
  signal?: AbortSignal
  onUpdate?: (n: acp.SessionNotification) => void
  onPermission?: (r: acp.RequestPermissionRequest, signal: AbortSignal) => Promise<acp.RequestPermissionResponse>
  cwd?: string
}

export class AcpDriver implements HarnessDriver {
  readonly kind = 'acp' as const
  private agents: AcpAgentConfig[]
  constructor(private opts: AcpDriverOptions = {}) {
    this.agents = opts.agents ?? DEFAULT_ACP_AGENTS
  }

  agentConfig(name?: string): AcpAgentConfig {
    const n = name ?? this.opts.defaultAgent ?? this.agents[0]?.name
    const a = this.agents.find((x) => x.name === n)
    if (!a) throw new Error(`acp: unknown agent "${n}" (configured: ${this.agents.map((x) => x.name).join(', ') || 'none'})`)
    return a
  }

  async available(): Promise<boolean> {
    for (const a of this.agents) if (await onPath(a.command)) return true
    return false
  }

  /** Agents whose command is found on PATH. */
  async installedAgents(): Promise<AcpAgentConfig[]> {
    const out: AcpAgentConfig[] = []
    for (const a of this.agents) if (await onPath(a.command)) out.push(a)
    return out
  }

  private async connect(agent: AcpAgentConfig, h: Handlers): Promise<Conn> {
    const child = spawn(agent.command, agent.args ?? [], {
      env: { ...process.env, ...this.opts.env, ...agent.env },
      cwd: h.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const spawnError = new Promise<never>((_, rej) => child.once('error', (e) => rej(new Error(`acp: failed to spawn ${agent.command}: ${e.message}`))))
    spawnError.catch(() => {})
    let stderrTail = ''
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (d: string) => {
      stderrTail = (stderrTail + d).slice(-2000)
      this.opts.onStderr?.(agent.name, d)
    })
    let closing = false
    const exited = new Promise<never>((_, rej) =>
      child.once('exit', (code, sig) => {
        const why = closing ? 'connection closed' : `agent ${agent.name} exited (code ${code}, signal ${sig})`
        rej(new Error(`acp: ${why}${stderrTail.trim() ? `: ${stderrTail.trim().slice(-500)}` : ''}`))
      }),
    )
    exited.catch(() => {})
    const failed = Promise.race([spawnError, exited])
    failed.catch(() => {})
    // When the stream drops, the SDK rejects with a bare "connection closed"; prefer the exit code + stderr tail.
    const guard = <T,>(p: Promise<T>): Promise<T> =>
      Promise.race([p, failed]).catch(async (e) => {
        const better = await Promise.race([failed.then(() => null, (x: Error) => x), new Promise<null>((r) => setTimeout(() => r(null), 300).unref())])
        throw better && !closing ? better : e
      })
    const terms = new TerminalManager()
    const app = acp
      .client({ name: 'agent-hub' })
      .onNotification('session/update', ({ params }) => h.onUpdate?.(params))
      .onRequest('session/request_permission', async ({ params, signal }) =>
        h.onPermission ? h.onPermission(params, signal) : { outcome: { outcome: 'cancelled' } },
      )
      .onRequest('fs/read_text_file', async ({ params }) => ({ content: await readTextFile(params.path, params.line, params.limit, h.cwd) }))
      .onRequest('fs/write_text_file', async ({ params }) => {
        await writeTextFile(params.path, params.content, h.cwd)
        return {}
      })
      .onRequest('terminal/create', async ({ params }) => ({ terminalId: terms.create(params, h.cwd) }))
      .onRequest('terminal/output', async ({ params }) => terms.output(params.terminalId))
      .onRequest('terminal/wait_for_exit', async ({ params }) => terms.waitForExit(params.terminalId))
      .onRequest('terminal/kill', async ({ params }) => {
        terms.kill(params.terminalId)
        return {}
      })
      .onRequest('terminal/release', async ({ params }) => {
        terms.release(params.terminalId)
        return {}
      })
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    )
    const conn = app.connect(stream)
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      closing = true
      terms.disposeAll()
      try {
        conn.close()
      } catch {}
      try {
        child.stdin?.end()
      } catch {}
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        const t = setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 2000)
        t.unref()
      }
    }
    if (h.signal) {
      if (h.signal.aborted) close()
      else h.signal.addEventListener('abort', close, { once: true })
    }
    try {
      const init = await Promise.race([
        conn.agent.request('initialize', {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
          clientInfo: { name: 'agent-hub', version: '0.1.0' },
        }),
        failed,
      ])
      return { child, conn, init, terms, guard, close }
    } catch (e) {
      close()
      throw e
    }
  }

  async discover(): Promise<{ native: NativeRef; title: string; updatedAt: string }[]> {
    const out: { native: NativeRef; title: string; updatedAt: string }[] = []
    for (const agent of await this.installedAgents()) {
      try {
        const ac = new AbortController()
        try {
          out.push(...(await withTimeout(this.discoverAgent(agent, ac.signal), this.opts.discoverTimeoutMs ?? 15000, `acp discover ${agent.name}`)))
        } finally {
          ac.abort() // kills the agent process if discovery timed out mid-way
        }
      } catch (e) {
        this.opts.onStderr?.(agent.name, `discover failed: ${(e as Error).message}\n`)
      }
    }
    return out
  }

  /** session/list for one agent; [] when the agent does not advertise sessionCapabilities.list. */
  async discoverAgent(agent: AcpAgentConfig, signal?: AbortSignal): Promise<{ native: NativeRef; title: string; updatedAt: string }[]> {
    const c = await this.connect(agent, { cwd: this.opts.defaultCwd, signal })
    try {
      if (!c.init.agentCapabilities?.sessionCapabilities?.list) return []
      const out: { native: NativeRef; title: string; updatedAt: string }[] = []
      let cursor: string | null | undefined
      for (let page = 0; page < 100; page++) {
        const res = await c.guard(c.conn.agent.request('session/list', cursor ? { cursor } : {}))
        for (const s of res.sessions) {
          out.push({
            native: { harness: 'acp', nativeId: s.sessionId, cwd: s.cwd, agent: agent.name },
            title: s.title ?? `${agent.name} ${s.sessionId.slice(0, 8)}`,
            updatedAt: s.updatedAt ?? new Date(0).toISOString(),
          })
        }
        cursor = res.nextCursor
        if (!cursor) break
      }
      return out
    } finally {
      c.close()
    }
  }

  async runTurn(args: {
    native?: NativeRef
    input: ContentBlock[]
    model?: ModelSelection
    cwd?: string
    createNative?: boolean
    sink: TurnSink
    signal: AbortSignal
  }): Promise<{ native: NativeRef }> {
    const { sink, signal } = args
    const agent = this.agentConfig(args.native?.agent)
    const cwd = args.cwd ?? args.native?.cwd ?? this.opts.defaultCwd ?? process.cwd()
    const turnId = 'turn_' + randomUUID()
    sink.emit({ kind: 'turn_start', turnId, model: args.model })
    const emit = (b: EventBody) => sink.emit(b)
    const mapper = new UpdateMapper(emit)
    let sessionId: string | undefined
    let live = false // ignore replayed history from session/load
    let native: NativeRef | undefined = args.native
    let c: Conn | undefined
    let cleanupAbort = () => {}
    try {
      if (signal.aborted) throw new AbortError()
      // abort during setup kills the agent; once the prompt is live, abort means session/cancel instead
      const setupAc = new AbortController()
      const onSetupAbort = () => !live && setupAc.abort()
      signal.addEventListener('abort', onSetupAbort, { once: true })
      cleanupAbort = () => signal.removeEventListener('abort', onSetupAbort)
      c = await this.connect(agent, {
        cwd,
        signal: setupAc.signal,
        onUpdate: (n) => {
          if (!live || n.sessionId !== sessionId) return
          mapper.handle(n.update)
        },
        onPermission: async (req, reqSignal) => {
          mapper.flush()
          const requestId = 'perm_' + randomUUID()
          const tool = req.toolCall.name ?? req.toolCall.title ?? mapper.toolName(req.toolCall.toolCallId) ?? 'tool'
          const input = req.toolCall.rawInput ?? { title: req.toolCall.title, toolCallId: req.toolCall.toolCallId }
          const cancelled = new Promise<null>((res) => {
            if (signal.aborted || reqSignal.aborted) return res(null)
            signal.addEventListener('abort', () => res(null), { once: true })
            reqSignal.addEventListener('abort', () => res(null), { once: true })
          })
          const answer = await Promise.race([sink.requestPermission(requestId, tool, input), cancelled])
          if (!answer) return { outcome: { outcome: 'cancelled' } }
          const opt = pickOption(req.options, answer.allow)
          if (!opt) return { outcome: { outcome: 'cancelled' } }
          return { outcome: { outcome: 'selected', optionId: opt.optionId } }
        },
      })
      const conn = c
      const caps = conn.init.agentCapabilities
      if (args.native?.nativeId && !args.createNative) {
        sessionId = args.native.nativeId
        if (caps?.loadSession) {
          await conn.guard(conn.conn.agent.request('session/load', { sessionId, cwd, mcpServers: this.opts.mcpServers ?? [] }))
        } else if (caps?.sessionCapabilities?.resume) {
          await conn.guard(conn.conn.agent.request('session/resume', { sessionId, cwd, mcpServers: this.opts.mcpServers ?? [] } as acp.ResumeSessionRequest))
        } else {
          throw new Error(`acp: agent "${agent.name}" supports neither session/load nor session/resume; cannot continue session ${sessionId}`)
        }
      } else {
        const res = await conn.guard(conn.conn.agent.request('session/new', { cwd, mcpServers: this.opts.mcpServers ?? [] }))
        sessionId = res.sessionId
      }
      native = { harness: 'acp', nativeId: sessionId, cwd, agent: agent.name }
      if (args.model?.model) await conn.guard(trySetModel(conn, sessionId, args.model.model)).catch(() => {})
      // aborted while connecting / loading: do not send the prompt at all
      if (signal.aborted) throw new AbortError()
      live = true
      let graceTimer: NodeJS.Timeout | undefined
      const forced = new Promise<never>((_, rej) => {
        const onAbort = () => {
          conn.conn.agent.notify('session/cancel', { sessionId: sessionId! }).catch(() => {})
          // an agent that ignores session/cancel must not hang the turn: kill it after a grace period
          graceTimer = setTimeout(() => rej(new AbortError()), this.opts.cancelGraceMs ?? 10000)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        const prev = cleanupAbort
        cleanupAbort = () => {
          prev()
          signal.removeEventListener('abort', onAbort)
          if (graceTimer) clearTimeout(graceTimer)
        }
      })
      forced.catch(() => {})
      let res: acp.PromptResponse
      try {
        res = await conn.guard(Promise.race([conn.conn.agent.request('session/prompt', { sessionId, prompt: toAcpPrompt(args.input) }), forced]))
      } finally {
        cleanupAbort()
      }
      // let queued notifications that arrived just before the response drain
      await new Promise((r) => setImmediate(r))
      mapper.flush()
      const status = res.stopReason === 'cancelled' ? 'interrupted' : 'completed'
      const error = res.stopReason === 'refusal' || res.stopReason === 'max_tokens' || res.stopReason === 'max_turn_requests' ? `stopReason: ${res.stopReason}` : undefined
      sink.emit({ kind: 'turn_end', turnId, status, ...(error ? { error } : {}) })
      return { native }
    } catch (e) {
      mapper.flush()
      if (signal.aborted || e instanceof AbortError) {
        sink.emit({ kind: 'turn_end', turnId, status: 'interrupted' })
        return { native: native ?? { harness: 'acp', nativeId: sessionId ?? '', cwd, agent: agent.name } }
      }
      sink.emit({ kind: 'turn_end', turnId, status: 'error', error: (e as Error).message ?? String(e) })
      throw e
    } finally {
      cleanupAbort()
      c?.close()
    }
  }

  async materialize(_args: { native: NativeRef; files: { file: string; data: string }[]; cwd: string }): Promise<NativeRef> {
    throw new Error(
      'acp: materialize is not supported. ACP agents keep their own private session stores, so an ACP session cannot be ' +
        'recreated from raw files on another machine. Migrate to another harness (seeded from normalized history) instead.',
    )
  }
}

class AbortError extends Error {
  constructor() {
    super('aborted')
  }
}

function pickOption(options: acp.PermissionOption[], allow: boolean): acp.PermissionOption | undefined {
  const order: acp.PermissionOptionKind[] = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  for (const k of order) {
    const o = options.find((x) => x.kind === k)
    if (o) return o
  }
  return undefined
}

/** Best effort: set a "model" config option if the agent exposes one. */
async function trySetModel(c: Conn, sessionId: string, model: string) {
  await c.conn.agent.request('session/set_config_option', { sessionId, configId: 'model', value: model } as unknown as acp.SetSessionConfigOptionRequest)
}

async function onPath(cmd: string): Promise<boolean> {
  const cands = isAbsolute(cmd) || cmd.includes('/') ? [cmd] : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, cmd))
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const c of cands)
    for (const e of exts) {
      try {
        await access(c + e, constants.X_OK)
        return true
      } catch {}
    }
  return false
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms)
    p.then(
      (v) => (clearTimeout(t), res(v)),
      (e) => (clearTimeout(t), rej(e)),
    )
  })
}
