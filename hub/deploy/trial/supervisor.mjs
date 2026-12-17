#!/usr/bin/env node
// Standing trial on one Mac (owner decision D15 A): starts the hub, a daemon for this machine and a second DeepSeek
// Harness with the native-threads plugin, keeps them running, and unlocks the hub by itself.
//
// Everything it writes is under one folder (default ~/.agent-hub-trial). It changes nothing in ~/.claude, ~/.codex,
// the owner's own harness or its fork. The hub's owner password and recovery key are generated on first run and kept
// in the login Keychain (service "agent-hub-trial"); they are never written to a file or a log.
//
// Plain Node, no dependencies. Run by launchd (see install.sh); also runs by hand: node supervisor.mjs
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOME = process.env.AGENT_HUB_TRIAL_HOME ?? join(homedir(), '.agent-hub-trial')
const FORK = process.env.AGENT_HUB_TRIAL_HARNESS ?? join(homedir(), 'programs', 'dsh-fork-threads')
const PLUGIN = join(REPO, 'plugins', 'dsh-native-threads')
const HUB_PORT = Number(process.env.AGENT_HUB_TRIAL_HUB_PORT ?? 18500)
const HARNESS_PORT = Number(process.env.AGENT_HUB_TRIAL_HARNESS_PORT ?? 3090)
const MACHINE_NAME = process.env.AGENT_HUB_TRIAL_MACHINE ?? 'mac'
const KEYCHAIN_SERVICE = 'agent-hub-trial'
const HUB = `http://127.0.0.1:${HUB_PORT}`
const RENEW_SESSION_MS = 12 * 3600 * 1000 // hub sessions last 30 days
const RESTART_AFTER_MS = 5000

const dirs = { hub: join(HOME, 'hub-data'), daemon: join(HOME, 'daemon'), dsh: join(HOME, 'dsh-home'), logs: join(HOME, 'logs'), run: join(HOME, 'run') }
const SESSION_FILE = join(dirs.run, 'hub-session')
const DAEMON_JSON = join(dirs.daemon, 'daemon.json')

const log = (...a) => console.log(new Date().toISOString(), ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- Keychain ----------
const secret = (account) => {
  try { return execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined } catch { return undefined }
}
const storeSecret = (account, value, comment) => {
  execFileSync('/usr/bin/security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-j', comment, '-w', value], { stdio: 'ignore' })
}

// ---------- hub API ----------
async function api(method, path, body, session) {
  const r = await fetch(HUB + path, {
    method,
    headers: { 'content-type': 'application/json', ...(session ? { authorization: `Bearer ${session}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text.slice(0, 160)}`)
  const cookie = /hub_session=([^;]*)/.exec(r.headers.get('set-cookie') ?? '')?.[1]
  return { json: text ? JSON.parse(text) : undefined, cookie }
}

async function waitFor(what, probe, tries = 240) {
  for (let i = 0; i < tries; i++) { try { const v = await probe(); if (v !== undefined) return v } catch {} await sleep(500) }
  throw new Error(`${what} did not come up`)
}

/** Unlock the hub (first run: set it up) and return a fresh session id, also written to SESSION_FILE. */
async function signIn() {
  const state = (await waitFor('the hub', async () => (await api('GET', '/api/auth/state')).json)).initialized
  let password = secret('owner')
  let session
  if (!state) {
    if (!password) { password = randomBytes(24).toString('base64url'); storeSecret('owner', password, 'Owner password of the Agent Hub trial on this Mac') }
    const r = await api('POST', '/api/auth/setup', { password, deviceLabel: 'trial supervisor' })
    if (r.json?.recoveryKey) storeSecret('recovery', String(r.json.recoveryKey), 'Recovery key of the Agent Hub trial on this Mac')
    session = r.cookie ?? r.json?.sessionId
    log('hub: set up (owner password and recovery key are in the login Keychain, service "agent-hub-trial")')
  } else {
    if (!password) throw new Error('the hub has data but its owner password is not in the login Keychain (service "agent-hub-trial", account "owner")')
    const r = await api('POST', '/api/auth/login', { password, deviceLabel: 'trial supervisor' })
    session = r.cookie ?? r.json?.sessionId
  }
  if (!session) throw new Error('the hub gave no session')
  writeFileSync(SESSION_FILE, session, { mode: 0o600 })
  chmodSync(SESSION_FILE, 0o600)
  return session
}

/** Pair this machine once; its key stays in daemon.json (0600). */
async function ensurePaired(session) {
  const cfg = existsSync(DAEMON_JSON) ? JSON.parse(readFileSync(DAEMON_JSON, 'utf8')) : {}
  if (cfg.token) return
  const code = (await api('POST', '/api/pairing-codes', {}, session)).json.code
  const paired = (await api('POST', '/api/pair', { code, machineName: MACHINE_NAME })).json
  const next = { hubUrl: HUB, ...cfg, token: paired.key, ...(paired.machineId ? { machineId: paired.machineId } : {}), name: MACHINE_NAME, drivers: ['claude-code', 'codex'] }
  writeFileSync(DAEMON_JSON, JSON.stringify(next, null, 1), { mode: 0o600 })
  chmodSync(DAEMON_JSON, 0o600)
  log(`daemon: paired as "${MACHINE_NAME}"`)
}

/** The trial harness's data folder: the plugin linked in, and its settings written fresh on every start. */
function prepareHarness() {
  const node = HARNESS_NODE
  const profile = join(dirs.dsh, 'profiles', 'web')
  if (!existsSync(join(profile, 'node_modules', '@dsh-external', 'dsh-native-threads'))) {
    execFileSync(node, ['apps/cli/lib/bin.js', 'plugin', '--profile', 'web', 'add', `link:${PLUGIN}`], { cwd: FORK, env: { ...process.env, DSH_HOME: dirs.dsh }, stdio: 'ignore' })
    log('harness: plugin linked')
  }
  writeFileSync(join(profile, 'cordis.patch.yml'), [
    '# Written by the Agent Hub trial supervisor on every start; edits here are lost.',
    '# Native threads come from the trial hub. No model is set up for harness threads in the trial.',
    '- id: llm-deepseek-account',
    '  disabled: true',
    '- id: native-threads',
    '  config:',
    `    hubUrl: ${HUB}`,
    `    sessionFile: ${SESSION_FILE}`,
    '',
  ].join('\n'), { mode: 0o600 })
}

// ---------- children ----------
const children = new Map() // name -> { proc, wanted }
let stopping = false

function start(name, cmd, args, opts, onExit) {
  const out = openSync(join(dirs.logs, `${name}.log`), 'a', 0o600)
  const proc = spawn(cmd, args, { ...opts, stdio: ['ignore', out, out] })
  children.set(name, proc)
  log(`${name}: started (pid ${proc.pid})`)
  proc.on('exit', (code, signal) => {
    children.delete(name)
    if (stopping) return
    log(`${name}: exited (${signal ?? code}); restarting in ${RESTART_AFTER_MS / 1000} s`)
    setTimeout(() => { if (!stopping) onExit().catch((e) => log(`${name}: restart failed: ${e.message}`)) }, RESTART_AFTER_MS)
  })
}

const NODE = process.execPath
// The harness is run with the Node the owner's own harness uses, when it is there.
const HARNESS_NODE = process.env.AGENT_HUB_TRIAL_HARNESS_NODE ?? (existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : NODE)
const startHub = async () => {
  start('hub', join(REPO, 'node_modules', '.bin', 'tsx'), ['apps/server/src/main.ts'], {
    cwd: REPO,
    env: { ...process.env, HUB_DATA_DIR: dirs.hub, HUB_PORT: String(HUB_PORT), HUB_HOST: '127.0.0.1', HUB_ORIGIN: HUB, HUB_PUSH: '0' },
  }, async () => { await startHub(); await ensurePaired(await signIn()) })
}
const startDaemon = async () => {
  start('daemon', NODE, ['--experimental-strip-types', '--no-warnings', 'apps/cli/bin/hubd.js', 'run', '--config', DAEMON_JSON], { cwd: REPO, env: process.env }, startDaemon)
}
const startHarness = async () => {
  prepareHarness()
  start('harness', HARNESS_NODE, ['apps/cli/lib/bin.js', '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', String(HARNESS_PORT)], { cwd: FORK, env: { ...process.env, DSH_HOME: dirs.dsh } }, startHarness)
}

function stop() {
  if (stopping) return
  stopping = true
  log('stopping')
  for (const proc of children.values()) proc.kill('SIGTERM')
  setTimeout(() => process.exit(0), 4000)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

// ---------- main ----------
mkdirSync(HOME, { recursive: true, mode: 0o700 })
chmodSync(HOME, 0o700)
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 })
for (const need of [join(REPO, 'node_modules', '.bin', 'tsx'), join(FORK, 'apps', 'cli', 'lib', 'bin.js'), join(PLUGIN, 'lib', 'index.js')]) {
  if (!existsSync(need)) { log(`missing ${need}`); process.exit(1) }
}
log(`trial home ${HOME}; hub ${HUB}; harness http://127.0.0.1:${HARNESS_PORT}`)
// Something already answering on the hub's port means an earlier run is still up: leave it alone and let launchd retry.
if (await fetch(`${HUB}/api/auth/state`).then(() => true, () => false)) { log(`port ${HUB_PORT} is already in use`); process.exit(1) }
await startHub()
const session = await signIn()
await ensurePaired(session)
await startDaemon()
await startHarness()
setInterval(() => { signIn().catch((e) => log(`session renewal failed: ${e.message}`)) }, RENEW_SESSION_MS)
