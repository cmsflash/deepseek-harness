// Where the DSH pieces live and how the child is launched. No I/O except where noted (resolvePluginUrls,
// writeIfChanged, checkSetup).
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ModelSelection } from '@hub/protocol'

export type DshProtocol = 'bridge' | 'sdk'

export interface DshDriverOptions {
  /** DSH fork checkout. Env DSH_FORK_ROOT. Derived from sdkModule / the agent bin path when those point inside a checkout. */
  forkRoot?: string
  /** Absolute path (or file URL) of the fork's packages/sdk/client/lib/index.js. Env DSH_SDK_MODULE wins. */
  sdkModule?: string
  /** Child runtime: a .js bin (run with this node) or an executable. Env DSH_JSONRPC_AGENT wins. Default the fork's jsonrpc-demo lib/bin.js. */
  command?: string
  /** Full child argv. When given it is used verbatim (no config path appended). */
  args?: string[]
  /** An existing cordis.yml for the child. Env DSH_CORDIS_CONFIG. Without it the driver generates one (bridge protocol). */
  cordisConfig?: string
  /** 'bridge' = agent-hub's hub-bridge plugin (resume, cancel, list, approvals); 'sdk' = stock dsh-sdk-jsonrpc-server. */
  protocol?: DshProtocol
  /** DSH session root (dsh-session-persistence-jsonl). Env DSH_SESSION_ROOT. Default $DSH_HOME/sessions or ~/.dsh/sessions (the dsh product CLI's root). */
  sessionRoot?: string
  /** Session log encoding for the generated config. Default 'zstd' (what the dsh product CLI writes). 'none' keeps line-readable .jsonl. */
  compression?: 'zstd' | 'none'
  /** Directory for the generated cordis.yml; also the child's working directory (a .env here is loaded by the child). Default <agent-hub config dir>/dsh. */
  stateDir?: string
  /** Extra child environment (e.g. DEEPSEEK_BASE_URL). Values are passed through, never logged. */
  env?: Record<string, string>
  /** Inherit the daemon's environment (minus AGENT_HUB_* secrets). Default true. */
  inheritEnv?: boolean
  defaultCwd?: string
  defaultModel?: ModelSelection
  /** Hub providerId -> DSH provider route. Default { deepseek: 'deepseek-official' }; unmapped ids pass through. */
  providerMap?: Record<string, string>
  /** llm-pi-ai route profiles (its `providers` config dict) to mount next to llm-deepseek, e.g. { openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY' } }. */
  piAiProviders?: Record<string, unknown>
  /** Tools that need the hub user's approval (bridge only). Default ['bash', 'write', 'edit']; [] = never ask; 'all'. */
  askTools?: string[] | 'all'
  /** System persona for the generated config. Default 'You are a coding agent.' (as in the fork's jsonrpc-agent). */
  persona?: string
  /** Output-token cap per model request (initialize.maxTokens). */
  maxTokens?: number
  /** Close a bridge child after this long without a turn. Default 30 min. Sessions stay resumable. */
  idleMs?: number
  /** After an interrupt, wait this long for DSH to settle before killing the child. Default 10 s. */
  cancelGraceMs?: number
}

export interface DshSetup {
  forkRoot?: string
  sdkModule?: string // absolute path
  command: string
  args: string[]
  binPath?: string
  cordisConfig: string
  generated: boolean
  protocol: DshProtocol
  sessionRoot: string
  compression: 'zstd' | 'none'
  stateDir: string
}

const SDK_REL = ['packages', 'sdk', 'client', 'lib', 'index.js']
const BIN_REL = ['packages', 'examples', 'jsonrpc-demo', 'lib', 'bin.js']
const toPath = (p: string) => (p.startsWith('file:') ? fileURLToPath(p) : resolve(p))

/** `<fork>` when `p` is `<fork>/<rel...>`. */
function forkFrom(p: string | undefined, rel: string[]): string | undefined {
  if (!p) return undefined
  const abs = toPath(p)
  const tail = sep + rel.join(sep)
  return abs.endsWith(tail) ? abs.slice(0, -tail.length) : undefined
}

/** agent-hub config dir: $AGENT_HUB_CONFIG_DIR, $XDG_CONFIG_HOME/agent-hub, ~/.config/agent-hub (same rule as apps/cli). */
export function hubConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_HUB_CONFIG_DIR) return env.AGENT_HUB_CONFIG_DIR
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'agent-hub')
}

/** True when options exist (even `{}`) or env names a DSH location (hubd registers the driver only then). */
export function dshConfigured(opts: DshDriverOptions | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return opts !== undefined || !!(env.DSH_FORK_ROOT || env.DSH_SDK_MODULE || env.DSH_JSONRPC_AGENT)
}

export function resolveSetup(opts: DshDriverOptions = {}, env: NodeJS.ProcessEnv = process.env): DshSetup {
  const agentEnv = env.DSH_JSONRPC_AGENT || undefined
  const sdkIn = env.DSH_SDK_MODULE || opts.sdkModule
  const forkRoot = opts.forkRoot ?? (env.DSH_FORK_ROOT || undefined) ?? forkFrom(sdkIn, SDK_REL) ?? forkFrom(agentEnv ?? opts.command, BIN_REL)
  const fork = forkRoot ? resolve(forkRoot) : undefined
  const sdkModule = sdkIn ? toPath(sdkIn) : fork ? join(fork, ...SDK_REL) : undefined
  const stateDir = resolve(opts.stateDir ?? join(hubConfigDir(env), 'dsh'))
  const explicitConfig = opts.cordisConfig ?? (env.DSH_CORDIS_CONFIG || undefined)
  const cordisConfig = explicitConfig ? resolve(explicitConfig) : join(stateDir, 'cordis.yml')
  const generated = !explicitConfig
  const protocol: DshProtocol = opts.protocol ?? (generated ? 'bridge' : 'sdk')
  const agent = agentEnv ?? opts.command ?? (fork ? join(fork, ...BIN_REL) : 'dsh-jsonrpc-agent')
  const isScript = ['.js', '.mjs', '.cjs'].includes(extname(agent))
  const binPath = isScript ? toPath(agent) : undefined
  const command = isScript ? process.execPath : agent
  const args = opts.args ?? (isScript ? [binPath!, cordisConfig] : [cordisConfig])
  const dshHome = env.DSH_HOME || join(env.HOME || homedir(), '.dsh')
  const sessionRoot = resolve(opts.sessionRoot ?? (env.DSH_SESSION_ROOT || join(dshHome, 'sessions')))
  return { forkRoot: fork, sdkModule, command, args, binPath, cordisConfig, generated, protocol, sessionRoot, compression: opts.compression ?? 'zstd', stateDir }
}

/** What is missing for this setup to run (empty = runnable). Checks files only; spawns nothing. */
export function checkSetup(s: DshSetup): string[] {
  const missing: string[] = []
  if (!s.sdkModule) missing.push('sdkModule (set driverOptions.dsh.forkRoot, sdkModule, or env DSH_FORK_ROOT / DSH_SDK_MODULE)')
  else if (!existsSync(s.sdkModule)) missing.push(`SDK client module ${s.sdkModule} (build the fork: pnpm run build)`)
  if (s.binPath && !existsSync(s.binPath)) missing.push(`agent bin ${s.binPath}`)
  if (!s.generated && !existsSync(s.cordisConfig)) missing.push(`cordis config ${s.cordisConfig}`)
  if (s.generated && (!s.forkRoot || !existsSync(join(s.forkRoot, 'examples', 'package.json')))) {
    missing.push('forkRoot with examples/package.json (needed to resolve the DSH plugins for the generated config)')
  }
  return missing
}

/** DSH plugin packages the generated config loads, resolved inside the fork's examples workspace. */
export const PLUGIN_PACKAGES = [
  '@deepseek-ai/dsh-user-approval', '@deepseek-ai/dsh-llm-deepseek', '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/dsh-subprocess-local', '@deepseek-ai/dsh-bash-local', '@deepseek-ai/dsh-agent-spine-demo',
  '@deepseek-ai/dsh-session-persistence-jsonl', '@deepseek-ai/dsh-session-checkpoint-policy', '@deepseek-ai/dsh-subagent',
  '@deepseek-ai/dsh-subagent-spawn-in-process', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-todo',
  '@deepseek-ai/dsh-fs-local', '@deepseek-ai/dsh-fs-observation-policy', '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-token-meter', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-llm',
] as const
export type PluginUrls = Record<(typeof PLUGIN_PACKAGES)[number], string>

/** Resolve every plugin package to a file URL (through each package's `exports`). Throws naming the first missing one. */
export function resolvePluginUrls(forkRoot: string): PluginUrls {
  const req = createRequire(join(forkRoot, 'examples', 'package.json'))
  const out: Partial<PluginUrls> = {}
  for (const name of PLUGIN_PACKAGES) {
    try { out[name] = pathToFileURL(req.resolve(name)).href } catch (e) {
      throw new Error(`driver-dsh: cannot resolve ${name} from ${join(forkRoot, 'examples')} (${(e as Error).message.split('\n')[0]})`)
    }
  }
  return out as PluginUrls
}

/** file URL of the bridge plugin shipped with this package. */
export const bridgePluginUrl = (): string => new URL('../bridge/hub-bridge.js', import.meta.url).href

const q = (v: unknown) => JSON.stringify(v) // JSON is valid YAML flow syntax

export interface GenerateOptions {
  askTools?: string[] | 'all'
  persona?: string
  piAiProviders?: Record<string, unknown>
  bridgeUrl?: string
}

/**
 * The child's cordis.yml. Mirrors the fork's examples/jsonrpc-agent/cordis.yml (unattended coding agent: bash,
 * read/write/edit, subagent, todo_write, JSONL persistence, compaction) with three changes: hub-bridge replaces
 * dsh-sdk-jsonrpc-server, dsh-user-approval is mounted so tool calls can ask, and the session root/encoding come
 * from the driver. Plugins are named by absolute file URL, so the file can live outside the fork.
 */
export function generateCordisYaml(setup: Pick<DshSetup, 'sessionRoot' | 'compression'>, urls: PluginUrls, o: GenerateOptions = {}): string {
  const u = (n: keyof PluginUrls) => q(urls[n])
  const cwdJs = '!!js process.env.DSH_CWD ?? process.cwd()'
  const lines = [
    '# Generated by @hub/driver-dsh; rewritten when driver options change. Do not edit: set driverOptions.dsh instead,',
    '# or point driverOptions.dsh.cordisConfig at your own file. stdout is JSON-RPC: never add a console logger.',
    `- id: hub-bridge`,
    `  name: ${q(o.bridgeUrl ?? bridgePluginUrl())}`,
    `  config: ${q({ askTools: o.askTools ?? ['bash', 'write', 'edit'], llmModule: urls['@deepseek-ai/dsh-llm'] })}`,
    `- id: user-approval`,
    `  name: ${u('@deepseek-ai/dsh-user-approval')}`,
    `- id: llm-deepseek`,
    `  name: ${u('@deepseek-ai/dsh-llm-deepseek')}`,
    `  config: ${q({ thinking: 'enabled', reasoningEffort: 'max' })}`,
    ...(o.piAiProviders && Object.keys(o.piAiProviders).length
      ? [`- id: llm-pi-ai`, `  name: ${u('@deepseek-ai/dsh-llm-pi-ai')}`, `  config: ${q({ providers: o.piAiProviders })}`]
      : []),
    `- id: subprocess`,
    `  name: ${u('@deepseek-ai/dsh-subprocess-local')}`,
    `- id: bash`,
    `  name: ${u('@deepseek-ai/dsh-bash-local')}`,
    `  config:`,
    `    cwd: ${cwdJs}`,
    `    timeoutMs: 60000`,
    `- id: agent-spine`,
    `  name: ${u('@deepseek-ai/dsh-agent-spine-demo')}`,
    `  config: ${q({ persona: o.persona ?? 'You are a coding agent.', workspaceContext: false, skills: { enabled: false }, toolBash: { enableRunInBackground: false }, toolJobs: false })}`,
    `- id: sessions`,
    `  name: ${u('@deepseek-ai/dsh-session-persistence-jsonl')}`,
    `  config: ${q({ root: setup.sessionRoot, compression: setup.compression })}`,
    `- id: session-checkpoints`,
    `  name: ${u('@deepseek-ai/dsh-session-checkpoint-policy')}`,
    `- id: subagent`,
    `  name: ${u('@deepseek-ai/dsh-subagent')}`,
    `- id: subagent-spawn-in-process`,
    `  name: ${u('@deepseek-ai/dsh-subagent-spawn-in-process')}`,
    `  config: ${q({ providerName: 'spawn' })}`,
    `- id: tool-subagent`,
    `  name: ${u('@deepseek-ai/dsh-tool-subagent')}`,
    `  config: ${q({ provider: 'spawn', toolName: 'subagent', enableRunInBackground: false })}`,
    `- id: tool-todo`,
    `  name: ${u('@deepseek-ai/dsh-tool-todo')}`,
    `  config: ${q({ allowParallelInProgress: true })}`,
    `- id: fs-local`,
    `  name: ${u('@deepseek-ai/dsh-fs-local')}`,
    `  config:`,
    `    cwd: ${cwdJs}`,
    `- id: fs-observation-policy`,
    `  name: ${u('@deepseek-ai/dsh-fs-observation-policy')}`,
    `- id: tool-fs`,
    `  name: ${u('@deepseek-ai/dsh-tool-fs')}`,
    `- id: token-meter`,
    `  name: ${u('@deepseek-ai/dsh-token-meter')}`,
    `- id: compaction-basic`,
    `  name: ${u('@deepseek-ai/dsh-compaction-basic')}`,
    `  config: ${q({ thresholdRatio: 0.8, retainRatio: 0.16, maxTokens: 8192, compactionRetries: 1 })}`,
  ]
  return lines.join('\n') + '\n'
}

/** Write `text` to `path` atomically unless it already holds exactly that. */
export async function writeIfChanged(path: string, text: string): Promise<void> {
  try { if ((await readFile(path, 'utf8')) === text) return } catch {}
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, text, { mode: 0o600 })
  await rename(tmp, path)
}

/** Child environment: the daemon's env without agent-hub secrets, plus extras and DSH_CWD (tool working dir). */
export function childEnv(cwd: string, opts: Pick<DshDriverOptions, 'env' | 'inheritEnv'>, setup: Pick<DshSetup, 'generated'>, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  const inherit = opts.inheritEnv ?? true
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue
    if (!inherit && !['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].includes(k)) continue
    if (k.startsWith('AGENT_HUB_')) continue // machine key / session must not reach the model's bash tool
    if (setup.generated && (k === 'DSH_CORDIS_CONFIG' || k.startsWith('DSH_SNAPSHOT'))) continue // would override our config
    out[k] = v
  }
  Object.assign(out, opts.env ?? {})
  out.DSH_CWD = cwd
  return out
}
