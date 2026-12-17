// hubctl entry. main(argv) returns an exit code; I/O is injectable for tests.
import { hostname } from 'node:os'
import { parseHubctl, UsageError, USAGE, type Command } from './args.ts'
import { HubClient, HubError, type AuthState, type FetchLike, type LoginBody, type WsFactory } from './client.ts'
import type { ThreadEvent } from '@hub/protocol'
import { cliConfigPath, loadCliConfig, normalizeHubUrl, saveCliConfig, type CliConfig } from './config.ts'
import { decisionBlock, eventLine, machineLine, qaLine, threadLine, threadTree, toolLine } from './format.ts'
import { readLine as ttyReadLine, readSecret as ttyReadSecret } from './prompt.ts'

export interface Io {
  out: (s: string) => void
  err: (s: string) => void
  fetch?: FetchLike
  configPath?: string
  env?: NodeJS.ProcessEnv
  /** Read a secret without echo (password, recovery key). */
  readSecret?: (prompt: string) => Promise<string>
  /** Read a short visible answer (TOTP code). */
  readLine?: (prompt: string) => Promise<string>
  ws?: WsFactory
}

const defaultIo: Io = {
  out: (s) => process.stdout.write(s + '\n'),
  err: (s) => process.stderr.write(s + '\n'),
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let c: Command
  try { c = parseHubctl(argv) } catch (e) {
    if (e instanceof UsageError) { io.err(`error: ${e.message}\n\n${USAGE}`); return 2 }
    throw e
  }
  try { return await run(c, io) } catch (e: any) {
    io.err(`error: ${e?.message ?? e}`)
    return 1
  }
}

/** Hub URL for commands that may run without a session: the argument, else cli.json / AGENT_HUB_URL. */
async function hubFor(arg: string | undefined, path: string, env: NodeJS.ProcessEnv): Promise<{ hubUrl: string; saved?: CliConfig }> {
  const saved = await loadCliConfig(path, env)
  if (arg) {
    const hubUrl = normalizeHubUrl(arg)
    return { hubUrl, saved: saved?.hubUrl === hubUrl ? saved : undefined }
  }
  if (!saved) throw new Error(`no hub configured; run: hubctl login <hubUrl>  (looked in ${path})`)
  return { hubUrl: saved.hubUrl, saved }
}

/**
 * Password (or recovery-key) sign-in per contract [B]: POST /api/auth/login with X-Hub-Client: cli, so the body
 * carries the session id, which is saved to cli.json (0600) and sent as Authorization: Bearer from then on.
 * Signing in to a locked hub also unlocks it.
 */
async function signIn(hubUrl: string, c: { recovery: boolean; label?: string }, state: AuthState, io: Io, path: string, previous?: string): Promise<number> {
  const h = new HubClient({ hubUrl }, io.fetch)
  const secretFn = io.readSecret ?? ((p: string) => ttyReadSecret(p))
  const lineFn = io.readLine ?? ((p: string) => ttyReadLine(p))
  const secret = await secretFn(c.recovery ? `recovery key for ${hubUrl}: ` : `password for ${hubUrl}: `)
  if (!secret) throw new Error(c.recovery ? 'no recovery key given' : 'no password given')
  const body: LoginBody = { ...(c.recovery ? { recoveryKey: secret.trim() } : { password: secret }), deviceLabel: c.label ?? `hubctl on ${hostname()}` }
  const askTotp = async () => (await lineFn('TOTP code: ')).replace(/\s+/g, '')
  if (state.totp) { const t = await askTotp(); if (t) body.totp = t }
  let r: { ok: boolean; sessionId?: string }
  try {
    r = await h.login(body)
  } catch (e) {
    if (!(e instanceof HubError) || e.status !== 401) throw e
    // The hub may require a TOTP code that state did not announce: ask once and retry.
    if (!body.totp && /totp|code|2fa|otp/i.test(`${e.code ?? ''} ${e.message}`)) {
      const t = await askTotp()
      if (!t) throw new Error('sign-in failed: a TOTP code is required')
      body.totp = t
      try { r = await h.login(body) } catch (e2) {
        if (e2 instanceof HubError && e2.status === 401) throw new Error('sign-in failed: wrong password, recovery key or TOTP code')
        throw e2
      }
    } else throw new Error(`sign-in failed: wrong ${c.recovery ? 'recovery key' : 'password'}${state.totp ? ' or TOTP code' : ''}`)
  }
  if (!r?.sessionId) throw new Error('the hub signed in but returned no session id (it must honor the X-Hub-Client: cli header)')
  await saveCliConfig({ hubUrl, sessionId: r.sessionId }, path)
  // Replace, not accumulate: end the session this CLI held before (best effort; it may already be expired).
  if (previous && previous !== r.sessionId) await new HubClient({ hubUrl, sessionId: previous }, io.fetch).logout().catch(() => {})
  io.out(`signed in to ${hubUrl}${state.locked ? '; hub unlocked' : ''}; session saved to ${path}`)
  return 0
}

function statusLines(hubUrl: string, s: AuthState): string[] {
  return [
    `hub        ${hubUrl}`,
    `setup      ${s.initialized ? 'done' : 'not set up (open the hub in a browser to create the owner password)'}`,
    `vault      ${s.locked ? 'LOCKED (run: hubctl unlock)' : 'unlocked'}`,
    `signed in  ${s.signedIn ? 'yes (this CLI session)' : 'no (run: hubctl login)'}`,
    `TOTP       ${s.totp ? 'on' : 'off'}`,
    `passkeys   ${s.passkeys}`,
  ]
}

const fmtExpiry = (v: string | number) => (typeof v === 'number' ? new Date(v).toISOString() : v)

export async function run(c: Command, io: Io): Promise<number> {
  const env = io.env ?? process.env
  const path = io.configPath ?? cliConfigPath(env)
  if (c.cmd === 'help') { io.out(USAGE); return 0 }

  if (c.cmd === 'login' || c.cmd === 'unlock') {
    const { hubUrl, saved } = await hubFor(c.hubUrl, path, env)
    const state = await new HubClient({ hubUrl, sessionId: saved?.sessionId }, io.fetch).authState()
    if (!state.initialized) throw new Error(`${hubUrl} is not set up yet: open it in a browser to create the owner password`)
    if (c.cmd === 'unlock' && !state.locked) {
      io.out(`${hubUrl} is not locked${state.signedIn ? '' : '; to sign this CLI in, run: hubctl login'}`)
      return 0
    }
    return signIn(hubUrl, c, state, io, path, saved?.sessionId)
  }

  if (c.cmd === 'status') {
    const { hubUrl, saved } = await hubFor(c.hubUrl, path, env)
    const s = await new HubClient({ hubUrl, sessionId: saved?.sessionId }, io.fetch).authState()
    if (c.json) io.out(JSON.stringify({ hubUrl, ...s }, null, 2))
    else io.out(statusLines(hubUrl, s).join('\n'))
    return 0
  }

  const cfg = await loadCliConfig(path, env)
  if (!cfg) throw new Error(`not logged in; run: hubctl login <hubUrl>  (looked in ${path})`)

  if (c.cmd === 'logout') {
    if (!cfg.sessionId) { io.out(`not signed in to ${cfg.hubUrl}`); return 0 }
    try { await new HubClient(cfg, io.fetch).logout() } catch (e) {
      // An expired or revoked session, or a locked hub, still means this CLI is signed out once forgotten.
      if (!(e instanceof HubError) || ![401, 423].includes(e.status)) throw e
    }
    await saveCliConfig({ hubUrl: cfg.hubUrl }, path)
    io.out(`signed out of ${cfg.hubUrl}`)
    return 0
  }

  if (!cfg.sessionId) throw new Error(`not signed in to ${cfg.hubUrl}; run: hubctl login`)
  const h = new HubClient(cfg, io.fetch)
  const json = (v: unknown) => io.out(JSON.stringify(v, null, 2))

  switch (c.cmd) {
    case 'lock': await h.lock(); io.out(`${cfg.hubUrl} is locked; sign in with the password to unlock it (hubctl unlock)`); return 0
    case 'pair-code': {
      const r = await h.pairingCode()
      if (c.json) json(r)
      else io.out(`pairing code: ${r.code} (one use, expires ${fmtExpiry(r.expiresAt)})\non the machine to add, run: hubd pair ${r.code} --hub ${cfg.hubUrl}`)
      return 0
    }
    case 'machines': {
      const ms = await h.machines()
      c.json ? json(ms) : ms.forEach((m) => io.out(machineLine(m)))
      return 0
    }
    case 'threads': {
      const ts = await h.threads({ state: c.state, machine: c.machine, q: c.q })
      if (c.json) json(ts)
      else if (c.tree) io.out(threadTree(ts))
      else ts.forEach((t) => io.out(threadLine(t)))
      return 0
    }
    case 'show': {
      const t = await h.thread(c.id)
      if (!c.json) io.out(threadLine(t))
      let last = c.after
      let shown = 0
      const print = (e: ThreadEvent) => io.out(c.json ? JSON.stringify(e) : eventLine(e))
      // Page through history (readable while machine offline). Stop only on an empty page or when --limit
      // is reached: the hub may cap a page below what we asked for, so a short page is not the end.
      for (;;) {
        const want = c.limit !== undefined ? Math.min(500, c.limit - shown) : 500
        if (want <= 0) break
        const evs = (await h.events(c.id, last, want)).filter((e) => e.seq > last).sort((a, b) => a.seq - b.seq)
        if (!evs.length) break
        for (const e of evs.slice(0, want)) { print(e); last = e.seq; shown++ }
      }
      if (c.follow) {
        const f = await h.follow(c.id, last, (evs) => evs.forEach(print), undefined, io.ws, (locked) => {
          if (locked) io.err('hub is locked: run `hubctl unlock`, then follow again')
        })
        const onSig = () => f.stop()
        process.once('SIGINT', onSig)
        try { await f.done } finally { process.off('SIGINT', onSig) }
      }
      return 0
    }
    case 'send': {
      const r = await h.send(c.id, [{ type: 'text', text: c.text }], c.model)
      io.out(r?.queued ? `queued (machine offline) reqId=${r.reqId}` : `sent reqId=${r?.reqId ?? '?'}`)
      return 0
    }
    case 'new': {
      const t = await h.createThread({ title: c.title, harness: c.harness, machineId: c.machine, model: c.model, cwd: c.cwd, parentId: c.parent })
      io.out(threadLine(t))
      if (c.text) {
        const r = await h.send(t.id, [{ type: 'text', text: c.text }], c.model)
        io.out(r?.queued ? `queued reqId=${r.reqId}` : `sent reqId=${r?.reqId ?? '?'}`)
      }
      return 0
    }
    case 'model': await h.setModel(c.id, c.model); io.out(`model -> ${c.model.providerId}/${c.model.model}`); return 0
    case 'migrate': {
      const r = await h.migrate(c.id, { toMachineId: c.toMachine, toHarness: c.toHarness, toModel: c.toModel, cwd: c.cwd })
      io.out(`migrated -> ${r.newThreadId}`)
      return 0
    }
    case 'interrupt': await h.interrupt(c.id); io.out('interrupt sent'); return 0
    case 'tools': {
      let ts = await h.tools()
      if (c.machine) ts = ts.filter((t) => t.name.startsWith(c.machine + '/'))
      c.json ? json(ts) : ts.forEach((t) => io.out(toolLine(t)))
      return 0
    }
    case 'call': {
      const r = await h.call(c.tool, c.input)
      const out = r && typeof r === 'object' && 'output' in r ? r.output : r
      io.out(typeof out === 'string' ? out : JSON.stringify(out, null, 2))
      return 0
    }
    case 'decisions': {
      let ds = await h.decisions(c.id)
      if (!c.all) ds = ds.filter((d) => d.status === 'open')
      if (c.json) json(ds)
      else if (!ds.length) io.out(c.all ? 'no decisions' : 'no open decisions')
      else io.out(ds.map(decisionBlock).join('\n\n'))
      return 0
    }
    case 'answer': await h.answer(c.id, c.number, c.answer); io.out(`D${c.number}: ${c.answer}`); return 0
    case 'qa': {
      if (c.question) { const q = await h.ask(c.id, c.question); io.out(q ? qaLine(q) : 'asked'); return 0 }
      const qs = await h.qa(c.id)
      c.json ? json(qs) : io.out(qs.map(qaLine).join('\n') || 'no Q&A')
      return 0
    }
  }
}
