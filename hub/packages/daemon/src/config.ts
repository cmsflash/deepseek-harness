import type { HarnessDriver } from '@hub/protocol'
import { Daemon, type DaemonOptions } from './daemon.js'
import { loadToolsConfig, defaultConfigPath, type ToolsConfig } from './toolhost.js'
import { join, dirname } from 'node:path'

/** ~/.config/agent-hub/daemon.json: ToolsConfig plus connection fields (env overrides win). */
export interface DaemonFileConfig extends ToolsConfig {
  hubUrl?: string
  token?: string // prefer env AGENT_HUB_TOKEN
  machineName?: string
  machineId?: string
}

export function daemonFromConfig(drivers: HarnessDriver[], opts: { configPath?: string; overrides?: Partial<DaemonOptions> } = {}): Daemon {
  const path = opts.configPath ?? defaultConfigPath()
  const cfg = loadToolsConfig(path) as DaemonFileConfig
  const hubUrl = process.env.AGENT_HUB_URL ?? cfg.hubUrl
  const token = process.env.AGENT_HUB_TOKEN ?? cfg.token
  if (!hubUrl || !token) throw new Error(`hubUrl and token required (set AGENT_HUB_URL / AGENT_HUB_TOKEN or ${path})`)
  return new Daemon({
    hubUrl, token,
    machineName: process.env.AGENT_HUB_MACHINE_NAME ?? cfg.machineName,
    machineId: process.env.AGENT_HUB_MACHINE_ID ?? cfg.machineId,
    drivers,
    toolsConfig: cfg,
    mirror: { checkpointPath: join(dirname(path), 'mirror-offsets.json'), cacheDir: join(dirname(path), 'cache') },
    log: (m) => console.error(m),
    ...opts.overrides,
  })
}
