// `hubd pair <code> [--hub URL] [--name N]`: redeem a one-time 6-digit pairing code (from `hubctl pair-code` or the
// web app) with POST /api/pair {code, machineName} -> {machineId, key}, then save the machine key to daemon.json
// (0600) as `token`, keeping every other setting already there. The key is never printed.
import { hostname } from 'node:os'
import { cliConfigPath, loadCliConfig, normalizeHubUrl, readJson, saveDaemonConfig, type DaemonConfig } from './config.ts'

export interface PairOptions {
  code?: string // prompted for when absent
  hub?: string // default: daemon.json hubUrl, else cli.json hubUrl
  name?: string // machine name; default daemon.json name/machineName, else hostname()
  configPath: string // daemon.json
  cliConfigPath?: string
}
export interface PairDeps {
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>
  prompt?: (q: string) => Promise<string>
  log?: (s: string) => void
  env?: NodeJS.ProcessEnv
}

/** Accepts "123456", "123 456", "123-456". */
export const normalizePairCode = (s: string) => s.replace(/[\s-]+/g, '')
export const isPairCode = (s: string) => /^\d{6}$/.test(s)

export async function pairMachine(o: PairOptions, deps: PairDeps = {}): Promise<DaemonConfig> {
  const existing = ((await readJson(o.configPath).catch(() => undefined)) ?? {}) as Partial<DaemonConfig> & { machineName?: string }
  const fromCli = o.hub || existing.hubUrl ? undefined : (await loadCliConfig(o.cliConfigPath ?? cliConfigPath(deps.env), deps.env ?? process.env).catch(() => undefined))?.hubUrl
  const hub = o.hub ?? existing.hubUrl ?? fromCli
  if (!hub) throw new Error('which hub? pass --hub <url> (or sign in first with: hubctl login <url>)')
  const hubUrl = normalizeHubUrl(hub)
  let code = o.code
  if (code === undefined) {
    if (!deps.prompt) throw new Error('missing pairing code: hubd pair <code> --hub <url>')
    code = await deps.prompt('pairing code (6 digits, from `hubctl pair-code` or the web app): ')
  }
  code = normalizePairCode(code)
  if (!isPairCode(code)) throw new Error('pairing code must be 6 digits')
  const machineName = o.name ?? existing.machineName ?? existing.name ?? hostname()
  const f = deps.fetch ?? fetch
  let res: Response
  try {
    res = await f(new URL('/api/pair', hubUrl + '/'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, machineName }) })
  } catch (e) { throw new Error(`cannot reach ${hubUrl}: ${(e as Error).message}`) }
  if (!res.ok) {
    let msg = ''
    try { const j = (await res.json()) as any; msg = j?.message ?? j?.error ?? '' } catch {}
    if (res.status === 423) throw new Error('the hub is locked (it restarted): sign in first (hubctl unlock or the web app), then pair again')
    if (res.status === 429) throw new Error(`too many pairing attempts; try again${res.headers.get('retry-after') ? ` in ${res.headers.get('retry-after')} s` : ' later'}`)
    if ([400, 401, 403, 404, 410].includes(res.status)) throw new Error(`pairing failed: the code is wrong, used or expired${msg ? ` (${msg})` : ''}; get a new one with: hubctl pair-code`)
    throw new Error(`pairing failed: HTTP ${res.status}${msg ? ` (${msg})` : ''}`)
  }
  const body = (await res.json()) as { machineId?: string; key?: string }
  if (!body?.key) throw new Error('pairing failed: the hub returned no machine key')
  const cfg: DaemonConfig = {
    ...existing,
    hubUrl, token: body.key,
    // daemon.json may use either key (apps/cli `name`, @hub/daemon `machineName`): update the one in use.
    ...(existing.machineName !== undefined ? { machineName } : { name: machineName }),
    ...(body.machineId ? { machineId: body.machineId } : {}),
  }
  await saveDaemonConfig(cfg, o.configPath)
  deps.log?.(`paired ${body.machineId ?? machineName} with ${hubUrl}; machine key saved to ${o.configPath} (mode 0600). Start the daemon with: hubd run`)
  return cfg
}
