// @hub/driver-claude — HarnessDriver 'claude-code' backed by @anthropic-ai/claude-agent-sdk.
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, normalize, resolve, sep } from 'node:path'
import type { ContentBlock, DiscoveredSession, EventBody, HarnessDriver, ModelSelection, NativeRef, TurnSink, Usage } from '@hub/protocol'

/** Non-empty `*.jsonl` files under `<sessionDir>/subagents/` (any depth), named relative to the session dir with '/'. */
export async function subagentFiles(sessionDir: string): Promise<{ path: string; file: string }[]> {
  const out: { path: string; file: string }[] = []
  const walk = async (dir: string, rel: string, depth: number) => {
    if (depth > 6) return
    let ents
    try { ents = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const p = join(dir, e.name), r = `${rel}/${e.name}`
      if (e.isDirectory()) await walk(p, r, depth + 1)
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { if ((await stat(p)).size > 0) out.push({ path: p, file: r }) } catch { /* gone */ }
      }
    }
  }
  await walk(join(sessionDir, 'subagents'), 'subagents', 0)
  return out.sort((a, b) => (a.file < b.file ? -1 : 1))
}

// ---------- minimal local view of the SDK surface we use (keeps tests free of the real SDK) ----------
export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto'
export interface ClaudeQueryOptions {
  resume?: string
  sessionId?: string
  cwd?: string
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  pathToClaudeCodeExecutable?: string
  systemPrompt?: { type: 'preset'; preset: 'claude_code' }
  permissionMode?: ClaudePermissionMode
  allowDangerouslySkipPermissions?: boolean
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal; toolUseID?: string },
  ) => Promise<{ behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }>
  abortController?: AbortController
  env?: Record<string, string | undefined>
}
export type QueryFn = (params: { prompt: string; options?: ClaudeQueryOptions }) => AsyncIterable<any>

export interface ClaudeDriverOptions {
  /** Injected query() (tests). Defaults to the SDK's query, loaded lazily. */
  queryFn?: QueryFn
  /** Claude config dir; defaults to $CLAUDE_CONFIG_DIR or ~/.claude. */
  configDir?: string
  /** Path to the installed `claude` binary; defaults to resolveClaudeBinary(). */
  claudePath?: string
  /** Extra env passed to the CLI (CLAUDE_CONFIG_DIR is added when configDir is set). */
  env?: Record<string, string | undefined>
  /**
   * Permission mode for every turn (daemon.json driverOptions["claude-code"].permissionMode). Unset (the default,
   * owner decision D9 A): the CLI picks the mode as `claude -p` does on that machine, from the settings'
   * permissions.defaultMode, else Claude Code's own default ('auto' where available). Whatever that mode would ask
   * goes through canUseTool -> sink.requestPermission. 'default' asks for every call the settings do not allow.
   * 'bypassPermissions' also sets allowDangerouslySkipPermissions.
   */
  permissionMode?: ClaudePermissionMode
}

// ---------- paths ----------
/** Claude Code caps project-dir names at 200 chars, then appends '-' + base36 of a 32-bit string hash. */
const MAX_PROJECT_DIR_NAME = 200
function stringHash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0
  return h
}

/**
 * Claude Code's project-dir name for a cwd (2.1.x): every non-alphanumeric char becomes '-'; a name longer than 200
 * chars is cut to 200 and suffixed with '-' + base36(|hash(cwd)|) (same 31-multiplier hash as the CLI).
 * Pass the real path (see realCwd), which is what the CLI encodes.
 */
export function encodeCwd(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  if (name.length <= MAX_PROJECT_DIR_NAME) return name
  return `${name.slice(0, MAX_PROJECT_DIR_NAME)}-${Math.abs(stringHash(cwd)).toString(36)}`
}

/**
 * The cwd as Claude Code records it. The CLI runs with the OS working directory, which has symlinks resolved
 * (macOS /tmp -> /private/tmp, a symlinked ~/drive, ...), so its project dir and the JSONL `cwd` fields use the real
 * path. Falls back to the given path when it does not exist on this machine.
 */
export function realCwd(cwd: string): string {
  try { return realpathSync.native(cwd) } catch { return cwd }
}

/**
 * Variables that a running Claude Code session (or the app hosting it) sets for its own child processes. A daemon
 * started from inside such a session must not hand them to the CLI it spawns: the new session would present itself
 * as that session's child, inherit its effort level (CLAUDE_EFFORT), report the desktop entrypoint, expect the
 * host to refresh its login, and receive the host's messaging socket and token.
 */
export const PARENT_SESSION_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_PID', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT',
  'CLAUDE_CODE_INVOKED_SKILLS', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH', 'CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH', 'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_AGENT_SDK_VERSION',
] as const

/** Env for a spawned CLI: `base` minus PARENT_SESSION_ENV, then `extra` (explicit values win, undefined deletes). */
export function cliEnv(base: NodeJS.ProcessEnv, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...base }
  for (const k of PARENT_SESSION_ENV) delete out[k]
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k]
    else out[k] = v
  }
  return out
}

export const defaultConfigDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')

export function resolveClaudeBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CLAUDE_CODE_PATH && existsSync(env.CLAUDE_CODE_PATH)) return env.CLAUDE_CODE_PATH
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']
  for (const d of (env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const n of names) {
      const p = join(d, n)
      if (existsSync(p)) return p
    }
  }
  const home = homedir()
  for (const p of [join(home, '.claude', 'local', 'claude'), join(home, '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']) {
    if (existsSync(p)) return p
  }
  return undefined
}

/** Best-effort desktop interop: open this session in the Claude desktop app. */
export const desktopOpenCommand = (id: string): string[] => ['claude', '--desktop', '--resume', id]
/** CLI interop: resume in a terminal. */
export const cliResumeCommand = (id: string): string[] => ['claude', '--resume', id]

// ---------- cheap metadata from a session JSONL (head + tail bytes only) ----------
const HEAD = 64 * 1024
const TAIL = 64 * 1024

async function readHeadTail(path: string, size: number): Promise<{ head: string; tail: string }> {
  const fh = await open(path, 'r')
  try {
    const hn = Math.min(HEAD, size)
    const hb = Buffer.alloc(hn)
    await fh.read(hb, 0, hn, 0)
    let tail = ''
    if (size > HEAD) {
      const tn = Math.min(TAIL, size - HEAD)
      const tb = Buffer.alloc(tn)
      await fh.read(tb, 0, tn, size - tn)
      tail = tb.toString('utf8')
    }
    return { head: hb.toString('utf8'), tail }
  } finally {
    await fh.close()
  }
}

function parseLines(text: string, dropFirstPartial: boolean): any[] {
  const lines = text.split('\n')
  if (dropFirstPartial) lines.shift()
  const out: any[] = []
  for (const l of lines) {
    if (!l.trim()) continue
    try { out.push(JSON.parse(l)) } catch { /* partial line at a cut */ }
  }
  return out
}

function userText(o: any): string | undefined {
  if (o?.type !== 'user' || o.isMeta || o.isSidechain) return undefined
  const c = o.message?.content
  let t: string | undefined
  if (typeof c === 'string') t = c
  else if (Array.isArray(c)) {
    if (c.some((b: any) => b?.type === 'tool_result')) return undefined
    t = c.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join(' ')
  }
  t = t?.trim()
  if (!t || t.startsWith('<command-') || t.startsWith('<local-command') || t.startsWith('Caveat:')) return undefined
  return t
}

export interface SessionMeta { title: string; cwd?: string }
export function sessionMetaFromText(head: string, tail: string): SessionMeta {
  const all = [...parseLines(head, false), ...parseLines(tail, true)]
  let custom: string | undefined
  let summary: string | undefined
  let first: string | undefined
  let cwd: string | undefined
  for (const o of all) {
    if (o?.type === 'custom-title' && typeof o.customTitle === 'string') custom = o.customTitle
    else if (o?.type === 'summary' && typeof o.summary === 'string') summary = o.summary
    if (!cwd && typeof o?.cwd === 'string') cwd = o.cwd
    if (!first) first = userText(o)
  }
  const title = (custom || summary || first || 'Untitled').replace(/\s+/g, ' ').slice(0, 120)
  return { title, cwd }
}

// ---------- saved session cost ----------
const COST_STATE_MARK = Buffer.from('"type":"cost-state"')

/**
 * The running session cost the transcript saved: `totalCostUSD` of its last `cost-state` line. The CLI restores its
 * cost counter from it on resume, so a resumed query's `total_cost_usd` includes every earlier turn. Scans backwards
 * from the end (at most `maxBytes`); undefined when the file or the line is absent.
 */
export async function savedCostUsd(path: string, maxBytes = 32 * 1024 * 1024): Promise<number | undefined> {
  let fh: Awaited<ReturnType<typeof open>>
  try { fh = await open(path, 'r') } catch { return undefined }
  try {
    const size = (await fh.stat()).size
    const CHUNK = 256 * 1024
    let end = size
    let carry = Buffer.alloc(0) // start of a line cut by the previous (later) chunk
    while (end > 0 && size - end < maxBytes) {
      const start = Math.max(0, end - CHUNK)
      const buf = Buffer.alloc(end - start)
      await fh.read(buf, 0, buf.length, start)
      const text = Buffer.concat([buf, carry])
      let lineEnd = text.length
      for (let i = text.length - 1; i >= -1; i--) {
        if (i >= 0 && text[i] !== 0x0a) continue
        if (i < 0 && start > 0) break // first piece may be partial: carry it into the next chunk
        const line = text.subarray(i + 1, lineEnd)
        lineEnd = i
        if (line.indexOf(COST_STATE_MARK) < 0) continue
        try {
          const o = JSON.parse(line.toString('utf8'))
          if (o?.type === 'cost-state' && typeof o.totalCostUSD === 'number') return o.totalCostUSD
        } catch { /* not a whole line */ }
      }
      carry = text.subarray(0, Math.max(0, lineEnd))
      end = start
    }
    return undefined
  } finally { await fh.close() }
}

// ---------- event mapping ----------
function mapBlocks(content: any): ContentBlock[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const out: ContentBlock[] = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && b.text) out.push({ type: 'text', text: b.text })
    else if (b.type === 'thinking' && b.thinking) out.push({ type: 'thinking', text: b.thinking })
    else if (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'mcp_tool_use')
      out.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input })
    else if (b.type === 'tool_result') {
      const c = typeof b.content === 'string' ? b.content
        : Array.isArray(b.content) ? b.content.map((x: any) => (x?.type === 'text' ? x.text : `[${x?.type}]`)).join('\n') : ''
      out.push({ type: 'tool_result', toolUseId: b.tool_use_id, content: c, ...(b.is_error ? { isError: true } : {}) })
    }
  }
  return out
}

export interface MapState { sessionId?: string; result?: { status: 'completed' | 'error'; error?: string; usage?: Usage } }

/** Map one SDK message to protocol event bodies; updates state (session id, result). */
export function mapSdkMessage(msg: any, state: MapState, model?: ModelSelection): EventBody[] {
  if (!msg || typeof msg !== 'object') return []
  if (typeof msg.session_id === 'string' && msg.session_id) state.sessionId = msg.session_id
  switch (msg.type) {
    case 'system':
      return []
    case 'assistant': {
      if (msg.parent_tool_use_id) return [] // subagent traffic stays in the native transcript
      const content = mapBlocks(msg.message?.content)
      return content.length ? [{ kind: 'message', role: 'assistant', content, ...(model ? { model } : {}) }] : []
    }
    case 'user': {
      if (msg.parent_tool_use_id || msg.isReplay) return []
      const content = mapBlocks(msg.message?.content).filter((b) => b.type === 'tool_result')
      return content.length ? [{ kind: 'message', role: 'user', content }] : []
    }
    case 'result': {
      const u = msg.usage || {}
      const usage: Usage = {
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens,
        costUsd: msg.total_cost_usd,
      }
      const failed = msg.subtype !== 'success' || msg.is_error
      state.result = failed
        ? { status: 'error', error: (Array.isArray(msg.errors) && msg.errors.join('; ')) || (typeof msg.result === 'string' ? msg.result : msg.subtype), usage }
        : { status: 'completed', usage }
      return []
    }
    default:
      return []
  }
}

function promptFromInput(input: ContentBlock[]): string {
  return input
    .map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? `[image ${b.dataRef}]` : b.type === 'tool_result' ? b.content : ''))
    .filter(Boolean)
    .join('\n\n')
}

// ---------- driver ----------
export class ClaudeCodeDriver implements HarnessDriver {
  readonly kind = 'claude-code' as const
  constructor(private opts: ClaudeDriverOptions = {}) {}

  get configDir() { return this.opts.configDir || defaultConfigDir() }
  get projectsDir() { return join(this.configDir, 'projects') }

  async available(): Promise<boolean> {
    return !!(this.opts.claudePath || resolveClaudeBinary())
  }

  private async query(): Promise<QueryFn> {
    if (this.opts.queryFn) return this.opts.queryFn
    const sdk: any = await import('@anthropic-ai/claude-agent-sdk')
    return sdk.query as QueryFn
  }

  /** Sessions `<project>/<id>.jsonl`, newest first. Each session's subagent transcripts (`<id>/subagents/**.jsonl`,
   *  workflow journals included) come as `extraFiles` named `subagents/...`, the names materialize() writes back. */
  async discover(): Promise<DiscoveredSession[]> {
    const out: DiscoveredSession[] = []
    let dirs: string[]
    try { dirs = await readdir(this.projectsDir) } catch { return out }
    for (const d of dirs) {
      const pdir = join(this.projectsDir, d)
      let files: string[]
      try { files = await readdir(pdir) } catch { continue }
      for (const f of files) {
        if (!f.endsWith('.jsonl') || f.startsWith('agent-')) continue // agent-*.jsonl = legacy sidechain files
        const path = join(pdir, f)
        try {
          const st = await stat(path)
          if (!st.isFile() || st.size === 0) continue
          const { head, tail } = await readHeadTail(path, st.size)
          const meta = sessionMetaFromText(head, tail)
          const id = f.slice(0, -'.jsonl'.length)
          const extraFiles = await subagentFiles(join(pdir, id))
          out.push({
            native: { harness: 'claude-code', nativeId: id, path, ...(meta.cwd ? { cwd: meta.cwd } : {}) },
            title: meta.title,
            updatedAt: st.mtime.toISOString(),
            ...(extraFiles.length ? { extraFiles } : {}),
          })
        } catch { /* unreadable file: skip */ }
      }
    }
    out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    return out
  }

  /** Where the CLI keeps transcripts for sessions run in `cwd`. */
  projectDirFor(cwd: string): string { return join(this.projectsDir, encodeCwd(realCwd(cwd))) }

  async materialize(args: { native: NativeRef; files: { file: string; data: string }[]; cwd: string }): Promise<NativeRef> {
    const id = args.native.nativeId
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`bad session id ${id}`)
    // The CLI looks the session up under the project dir of its real working directory.
    const cwd = realCwd(args.cwd)
    const pdir = join(this.projectsDir, encodeCwd(cwd))
    const oldCwd = args.native.cwd
    const mainPath = join(pdir, `${id}.jsonl`)
    for (const { file, data } of args.files) {
      const rel = normalize(file).replace(/^[\\/]+/, '')
      if (rel.split(/[\\/]/).includes('..')) throw new Error(`bad file ${file}`)
      // "<id>.jsonl" is the main transcript; "subagents/x.jsonl" lives under "<id>/subagents/".
      const target = rel === `${id}.jsonl` || rel === 'session.jsonl' ? mainPath
        : rel.startsWith(`subagents${sep}`) || rel.startsWith('subagents/') ? join(pdir, id, rel)
        : join(pdir, rel)
      if (!resolve(target).startsWith(resolve(pdir) + sep)) throw new Error(`bad file ${file}`)
      await mkdir(dirname(target), { recursive: true })
      const out = oldCwd && oldCwd !== cwd ? rewriteCwd(data, oldCwd, cwd) : data
      // Never silently clobber a local transcript that has content the hub copy lacks.
      let existing: string | undefined
      try { existing = await readFile(target, 'utf8') } catch { /* absent */ }
      if (existing !== undefined && existing !== out && !out.startsWith(existing)) {
        await rename(target, `${target}.bak-${Date.now()}`)
      }
      await writeFile(target, out)
    }
    return { harness: 'claude-code', nativeId: id, cwd, path: mainPath }
  }

  async runTurn(args: {
    native?: NativeRef; input: ContentBlock[]; model?: ModelSelection; cwd?: string; createNative?: boolean; sink: TurnSink; signal: AbortSignal
  }): Promise<{ native: NativeRef }> {
    const { sink, signal } = args
    const turnId = randomUUID()
    const cwd = args.cwd || args.native?.cwd || process.cwd()
    const resumeId = !args.createNative && args.native?.nativeId ? args.native.nativeId : undefined
    const state: MapState = { sessionId: resumeId }
    // The SDK requires sessionId to be a UUID; fall back to a fresh one otherwise.
    const wanted = args.createNative ? args.native?.nativeId : undefined
    const newId = resumeId ? undefined : wanted && UUID_RE.test(wanted) ? wanted : randomUUID()
    if (newId) state.sessionId = newId

    sink.emit({ kind: 'turn_start', turnId, ...(args.model ? { model: args.model } : {}) })
    sink.emit({ kind: 'message', role: 'user', content: args.input })

    const ac = new AbortController()
    const onAbort = () => ac.abort()
    if (signal.aborted) ac.abort()
    else signal.addEventListener('abort', onAbort, { once: true })

    const env = cliEnv(process.env, { ...this.opts.env, ...(this.opts.configDir ? { CLAUDE_CONFIG_DIR: this.opts.configDir } : {}) })
    const permissionMode = this.opts.permissionMode // unset: the machine's settings decide (D9 A)
    const options: ClaudeQueryOptions = {
      ...(resumeId ? { resume: resumeId } : { sessionId: newId }),
      cwd,
      ...(args.model?.model ? { model: args.model.model } : {}),
      ...(args.model?.effort && args.model.effort !== 'minimal' ? { effort: args.model.effort } : {}),
      pathToClaudeCodeExecutable: this.opts.claudePath || resolveClaudeBinary(),
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      ...(permissionMode ? { permissionMode } : {}),
      ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      abortController: ac,
      env,
      canUseTool: async (toolName, input, o) => {
        const requestId = o.toolUseID || randomUUID()
        // A pending human approval must not keep the turn alive after an interrupt.
        const r = await raceAbort(sink.requestPermission(requestId, toolName, input), [ac.signal, o.signal])
        if (!r) return { behavior: 'deny', message: 'Interrupted' }
        return r.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: r.note || 'Denied by user' }
      },
    }
    // A resumed query reports the session's running cost (restored from the transcript's last cost-state line);
    // subtract what was saved before this turn so turn_end carries this turn's cost only.
    let costBefore = 0
    if (resumeId) {
      const prev = args.native?.path && existsSync(args.native.path) ? args.native.path : join(this.projectDirFor(cwd), `${resumeId}.jsonl`)
      costBefore = (await savedCostUsd(prev).catch(() => undefined)) ?? 0
    }
    let status: 'completed' | 'interrupted' | 'error' = 'completed'
    let error: string | undefined
    try {
      const q = await this.query()
      for await (const msg of q({ prompt: promptFromInput(args.input), options })) {
        for (const body of mapSdkMessage(msg, state, args.model)) sink.emit(body)
      }
      if (state.result) { status = state.result.status; error = state.result.error }
      const u = state.result?.usage
      // (A total below the saved one means this CLI did not carry the saved cost over: keep it as is.)
      if (u && typeof u.costUsd === 'number' && costBefore > 0 && u.costUsd >= costBefore) u.costUsd = Math.round((u.costUsd - costBefore) * 1e9) / 1e9
      if (ac.signal.aborted) status = 'interrupted'
    } catch (e: any) {
      if (ac.signal.aborted) status = 'interrupted'
      else { status = 'error'; error = e?.message || String(e) }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
    sink.emit({ kind: 'turn_end', turnId, status, ...(error ? { error } : {}), ...(state.result?.usage ? { usage: state.result.usage } : {}) })
    const nativeId = state.sessionId!
    // Report the cwd and transcript path the CLI actually used (real path; long names hashed), so the daemon can
    // stat and tail it. A resumed session whose file sits elsewhere (e.g. a given native.path) keeps that path.
    const recorded = realCwd(cwd)
    let path = join(this.projectsDir, encodeCwd(recorded), `${nativeId}.jsonl`)
    if (!existsSync(path) && args.native?.path && args.native.nativeId === nativeId && existsSync(args.native.path)) path = args.native.path
    return { native: { harness: 'claude-code', nativeId, cwd: recorded, path } }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function raceAbort<T>(p: Promise<T>, signals: (AbortSignal | undefined)[]): Promise<T | undefined> {
  const live = signals.filter((s): s is AbortSignal => !!s)
  if (live.some((s) => s.aborted)) return Promise.resolve(undefined)
  return new Promise<T | undefined>((res, rej) => {
    const done = () => { for (const s of live) s.removeEventListener('abort', onAbort) }
    const onAbort = () => { done(); res(undefined) }
    for (const s of live) s.addEventListener('abort', onAbort, { once: true })
    p.then((v) => { done(); res(v) }, (e) => { done(); rej(e) })
  })
}

/** Rewrite the "cwd" field of each JSONL line from oldCwd to newCwd (for cross-machine materialize). */
export function rewriteCwd(data: string, oldCwd: string, newCwd: string): string {
  return data.split('\n').map((l) => {
    if (!l.includes('"cwd"')) return l
    try {
      const o = JSON.parse(l)
      if (o && o.cwd === oldCwd) { o.cwd = newCwd; return JSON.stringify(o) }
    } catch { /* keep */ }
    return l
  }).join('\n')
}

export const createClaudeDriver = (opts?: ClaudeDriverOptions) => new ClaudeCodeDriver(opts)
export default createClaudeDriver
