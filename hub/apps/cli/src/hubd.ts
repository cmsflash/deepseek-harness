// hubd: machine daemon entry. `hubd [run] [--config PATH]` | `hubd install [--platform P] [--user U]`.
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import type { HarnessDriver } from '@hub/protocol'
import { daemonConfigPath, loadDaemonConfig, type DaemonConfig } from './config.ts'
import { installInstructions } from './install.ts'
import { UsageError } from './args.ts'
import { pairMachine } from './pair.ts'
import { readLine } from './prompt.ts'

export const HUBD_USAGE = `hubd — Agent Hub machine daemon
  hubd [run] [--config PATH]                 connect to the hub using daemon.json
  hubd pair <code> [--hub URL] [--name N] [--config PATH]
                                             pair this machine with a one-time code (hubctl pair-code or the web app);
                                             saves the machine key to daemon.json (0600). --hub defaults to daemon.json,
                                             then cli.json; the code is prompted for when omitted
  hubd install [--platform darwin|linux|win32] [--user U]   print a launchd / systemd / Task Scheduler setup
  hubd config-path                           print where daemon.json is read from`

export type HubdCommand =
  | { cmd: 'run'; config: string }
  | { cmd: 'install'; platform: NodeJS.Platform; user?: string }
  | { cmd: 'config-path' }
  | { cmd: 'pair'; code?: string; hub?: string; name?: string; config: string }
  | { cmd: 'help' }

export function parseHubd(argv: string[], env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): HubdCommand {
  let r
  try {
    r = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { config: { type: 'string', short: 'c' }, platform: { type: 'string' }, hub: { type: 'string' }, name: { type: 'string' }, user: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  } catch (e: any) { throw new UsageError(e.message) }
  const v = r.values
  const sub = r.positionals[0] ?? 'run'
  if (v.help || sub === 'help') return { cmd: 'help' }
  if (sub === 'run') return { cmd: 'run', config: v.config ?? daemonConfigPath(env) }
  if (sub === 'config-path') return { cmd: 'config-path' }
  if (sub === 'pair') {
    if (r.positionals.length > 2) throw new UsageError('hubd pair takes one code')
    const code = r.positionals[1]
    return { cmd: 'pair', ...(code !== undefined ? { code } : {}), hub: v.hub, name: v.name, config: v.config ?? daemonConfigPath(env) }
  }
  if (sub === 'install') {
    const p = v.platform ?? platform
    if (!['darwin', 'linux', 'win32'].includes(p)) throw new UsageError(`--platform must be darwin, linux or win32`)
    return { cmd: 'install', platform: p as NodeJS.Platform, user: v.user }
  }
  throw new UsageError(`unknown hubd command "${sub}"`)
}

// The daemon expects ws(s)://; daemon.json may hold the same http(s) URL hubctl uses.
export const toWsUrl = (u: string) => u.replace(/^http(s?):\/\//i, 'ws$1://')

export const DRIVER_MODULES: Record<string, string> = {
  'claude-code': '@hub/driver-claude',
  codex: '@hub/driver-codex',
  acp: '@hub/driver-acp',
  dsh: '@hub/driver-dsh',
}
/** Loaded when daemon.json has no `drivers` list. dsh joins only when configured (see dshConfigured). */
export const DEFAULT_DRIVERS = ['claude-code', 'codex', 'acp']

/** DSH is registered when daemon.json has driverOptions.dsh (even {}) or env names a DSH location. */
export function dshConfigured(cfg: Pick<DaemonConfig, 'driverOptions'>, env: NodeJS.ProcessEnv = process.env): boolean {
  return (cfg.driverOptions !== undefined && 'dsh' in cfg.driverOptions) || !!(env.DSH_FORK_ROOT || env.DSH_SDK_MODULE || env.DSH_JSONRPC_AGENT)
}

const here = dirname(fileURLToPath(import.meta.url))
// Fallback when workspace packages are not linked into node_modules: load sibling source directly.
const sourcePath = (pkg: string) => resolve(here, '..', '..', '..', 'packages', pkg.replace('@hub/', ''), 'src', 'index.ts')

export type Importer = (spec: string) => Promise<any>
const defaultImporter: Importer = (spec) => import(spec)

export async function importSibling(pkg: string, imp: Importer = defaultImporter): Promise<any | undefined> {
  try { return await imp(pkg) } catch (e1) {
    try { return await imp(pathToFileURL(sourcePath(pkg)).href) } catch { return undefined }
  }
}

// Pick a driver out of a module: create*Driver() factory, then default, then any *Driver class.
export function instantiateDriver(mod: any, opts: unknown): HarnessDriver | undefined {
  if (!mod) return undefined
  const isDriver = (d: any): d is HarnessDriver => d && typeof d.runTurn === 'function' && typeof d.kind === 'string'
  for (const [k, v] of Object.entries(mod)) {
    if (/^create\w*Driver$/.test(k) && typeof v === 'function') {
      const d = (v as (o: unknown) => unknown)(opts)
      if (isDriver(d)) return d
    }
  }
  if (isDriver(mod.default)) return mod.default
  for (const [k, v] of Object.entries(mod)) {
    if (/Driver$/.test(k) && typeof v === 'function') {
      try { const d = new (v as new (o: unknown) => unknown)(opts); if (isDriver(d)) return d } catch {}
    }
  }
  return undefined
}

export async function loadDrivers(cfg: DaemonConfig, log: (s: string) => void, imp: Importer = defaultImporter, env: NodeJS.ProcessEnv = process.env): Promise<HarnessDriver[]> {
  const wanted = cfg.drivers ?? [...DEFAULT_DRIVERS, ...(dshConfigured(cfg, env) ? ['dsh'] : [])]
  const opts = (cfg.driverOptions ?? {}) as Record<string, unknown>
  const out: HarnessDriver[] = []
  for (const name of wanted) {
    const pkg = DRIVER_MODULES[name]
    if (!pkg) { log(`hubd: unknown driver "${name}", skipped`); continue }
    const mod = await importSibling(pkg, imp)
    if (!mod) { log(`hubd: ${pkg} not installed, skipped`); continue }
    const d = instantiateDriver(mod, { ...(name === 'acp' && cfg.acpAgents ? { agents: cfg.acpAgents } : {}), ...((opts[name] as object) ?? {}) })
    if (!d) { log(`hubd: ${pkg} has no usable driver export, skipped`); continue }
    let ok = false
    try { ok = await d.available() } catch {}
    if (!ok) {
      const why = (d as { missing?: unknown }).missing // driver-dsh explains what is missing
      log(`hubd: ${name} not available on this machine${Array.isArray(why) && why.length ? ` (missing: ${why.join('; ')})` : ''}, skipped`)
      continue
    }
    out.push(d)
    log(`hubd: driver ${name} ready`)
  }
  return out
}

// Options for @hub/daemon's Daemon constructor, built from daemon.json (+ env overrides, as @hub/daemon's own
// daemonFromConfig does). The mirror checkpoint defaults to mirror-offsets.json next to daemon.json: without it,
// tail offsets are lost on restart and every native file is re-mirrored from byte 0.
export function daemonOptions(cfg: DaemonConfig, configPath: string, drivers: HarnessDriver[], log: (s: string) => void, env: NodeJS.ProcessEnv = process.env) {
  const c = cfg as DaemonConfig & { machineName?: string; shell?: unknown; fs?: unknown; tools?: object; mirror?: Record<string, unknown> }
  return {
    hubUrl: toWsUrl(env.AGENT_HUB_URL || cfg.hubUrl),
    token: env.AGENT_HUB_TOKEN || cfg.token,
    machineId: env.AGENT_HUB_MACHINE_ID || cfg.machineId,
    machineName: env.AGENT_HUB_MACHINE_NAME || c.machineName || cfg.name,
    drivers,
    // daemon.json may hold shell/fs at top level (the @hub/daemon format) or under "tools".
    toolsConfig: { mcpServers: cfg.mcpServers, ...(c.shell ? { shell: c.shell } : {}), ...(c.fs ? { fs: c.fs } : {}), ...(c.tools ?? {}) },
    mirror: { checkpointPath: join(dirname(configPath), 'mirror-offsets.json'), cacheDir: join(dirname(configPath), 'cache'), ...(c.mirror ?? {}) },
    log,
  }
}

export async function runDaemon(configPath: string, log: (s: string) => void = (s) => console.error(s), imp: Importer = defaultImporter) {
  const cfg = await loadDaemonConfig(configPath)
  const mod = await importSibling('@hub/daemon', imp)
  if (!mod?.Daemon) throw new Error('@hub/daemon is not installed (run pnpm install at the workspace root)')
  const drivers = await loadDrivers(cfg, log, imp)
  const daemon = new mod.Daemon(daemonOptions(cfg, configPath, drivers, log))
  await daemon.start()
  log(`hubd: ${daemon.machineId ?? cfg.machineId ?? ''} started with ${drivers.length} driver(s); connecting to ${cfg.hubUrl}`)
  const stop = async () => { log('hubd: stopping'); try { await daemon.stop() } finally { process.exit(0) } }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return daemon
}

export async function main(argv: string[]): Promise<number> {
  let c: HubdCommand
  try { c = parseHubd(argv) } catch (e) {
    if (e instanceof UsageError) { console.error(`error: ${e.message}\n\n${HUBD_USAGE}`); return 2 }
    throw e
  }
  switch (c.cmd) {
    case 'help': console.log(HUBD_USAGE); return 0
    case 'config-path': console.log(daemonConfigPath()); return 0
    case 'install':
      console.log(installInstructions({ platform: c.platform, node: process.execPath, hubdPath: resolve(here, '..', 'bin', 'hubd.js'), user: c.user }))
      return 0
    case 'pair': {
      try {
        await pairMachine({ code: c.code, hub: c.hub, name: c.name, configPath: c.config }, { prompt: (q) => readLine(q), log: (s) => console.log(s) })
      } catch (e) { console.error(`error: ${(e as Error).message}`); return 1 }
      return 0
    }
    case 'run':
      await runDaemon(c.config)
      await new Promise(() => {}) // keep alive; the Daemon owns its sockets/timers
      return 0
  }
}
