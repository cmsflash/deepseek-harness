// Config file IO for hubctl (cli.json) and hubd (daemon.json).
// Directory: $AGENT_HUB_CONFIG_DIR, else $XDG_CONFIG_HOME/agent-hub, else ~/.config/agent-hub.
import { mkdir, readFile, writeFile, chmod, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** cli.json: the hub and this CLI's sign-in session (30-day per-device session from POST /api/auth/login). */
export interface CliConfig { hubUrl: string; sessionId?: string }

// Shape of daemon.json. Unknown keys are passed through to the Daemon constructor untouched.
export interface DaemonConfig {
  hubUrl: string
  token: string // machine key from `hubd pair` (sent as Authorization: Bearer on /daemon)
  machineId?: string
  name?: string
  drivers?: string[] // subset of 'claude-code' | 'codex' | 'acp' | 'dsh'; default the first three, plus dsh when configured
  driverOptions?: Record<string, unknown>
  mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>
  acpAgents?: Record<string, { command: string; args?: string[] }>
  stateDir?: string
  [k: string]: unknown
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_HUB_CONFIG_DIR) return env.AGENT_HUB_CONFIG_DIR
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config')
  return join(base, 'agent-hub')
}
export const cliConfigPath = (env: NodeJS.ProcessEnv = process.env) => join(configDir(env), 'cli.json')
export const daemonConfigPath = (env: NodeJS.ProcessEnv = process.env) => join(configDir(env), 'daemon.json')

export function normalizeHubUrl(u: string): string {
  let s = u.trim()
  if (!/^https?:\/\//i.test(s)) s = (/^(localhost|127\.|\[::1\])/.test(s) ? 'http://' : 'https://') + s
  const url = new URL(s)
  return url.toString().replace(/\/+$/, '')
}

async function writeSecretJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, path)
  await chmod(path, 0o600).catch(() => {}) // no-op semantics on Windows
}

export async function readJson(path: string): Promise<unknown | undefined> {
  let text: string
  try { text = await readFile(path, 'utf8') } catch (e: any) { if (e?.code === 'ENOENT') return undefined; throw e }
  try { return JSON.parse(text) } catch { throw new Error(`invalid JSON in ${path}`) }
}

export async function saveCliConfig(cfg: CliConfig, path = cliConfigPath()): Promise<void> {
  await writeSecretJson(path, { hubUrl: normalizeHubUrl(cfg.hubUrl), ...(cfg.sessionId ? { sessionId: cfg.sessionId } : {}) })
}

/**
 * cli.json plus env overrides: AGENT_HUB_URL, AGENT_HUB_SESSION (AGENT_HUB_TOKEN is read as a legacy alias,
 * as is a round-3 `token` field in the file). Undefined when no hub URL is known.
 */
export async function loadCliConfig(path = cliConfigPath(), env: NodeJS.ProcessEnv = process.env): Promise<CliConfig | undefined> {
  const raw = (await readJson(path)) as { hubUrl?: string; sessionId?: string; token?: string } | undefined
  const hubUrl = env.AGENT_HUB_URL || raw?.hubUrl
  if (!hubUrl) return undefined
  const sessionId = env.AGENT_HUB_SESSION || env.AGENT_HUB_TOKEN || raw?.sessionId || raw?.token
  return { hubUrl: normalizeHubUrl(hubUrl), ...(sessionId ? { sessionId } : {}) }
}

/** daemon.json; the machine key may come from env AGENT_HUB_TOKEN instead of the file. */
export async function loadDaemonConfig(path = daemonConfigPath(), env: NodeJS.ProcessEnv = process.env): Promise<DaemonConfig> {
  const raw = (await readJson(path)) as DaemonConfig | undefined
  if (!raw) throw new Error(`no daemon config at ${path}; pair this machine first: hubd pair <code> --hub <url>`)
  if (typeof raw.hubUrl !== 'string' || !raw.hubUrl) throw new Error(`${path}: hubUrl missing`)
  const token = env.AGENT_HUB_TOKEN || raw.token
  if (typeof token !== 'string' || !token) throw new Error(`${path}: no machine key; pair this machine: hubd pair <code> --hub ${raw.hubUrl}`)
  return { ...raw, token, hubUrl: normalizeHubUrl(raw.hubUrl) }
}

export async function saveDaemonConfig(cfg: DaemonConfig, path = daemonConfigPath()): Promise<void> {
  await writeSecretJson(path, cfg)
}
