// HarnessDriver 'dsh': DeepSeek Harness through its TypeScript SDK client (HarnessClient) and a jsonrpc child.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ContentBlock, HarnessDriver, ModelSelection, NativeRef, TurnSink, Usage } from '@hub/protocol'
import {
  checkSetup, childEnv, generateCordisYaml, resolvePluginUrls, resolveSetup, writeIfChanged,
  type DshDriverOptions, type DshSetup,
} from './config.ts'
import { addUsage, intervalStatus, isInboxReceipt, mapDshEvent, toDshBlocks, type TurnOutcome } from './mapper.ts'
import { SessionScanner } from './sessions.ts'

/** One server notification, as HarnessClient delivers it. */
export interface DshNotification { method: string; params: Record<string, any> }
export interface DshSubscription { next(): Promise<DshNotification>; close(): void }
/** The part of the SDK's HarnessClient this driver uses (structural, so tests can fake it). */
export interface DshClientLike {
  start(): void
  request(method: string, params?: object, timeoutMs?: number): Promise<unknown>
  subscribe(filter?: (n: DshNotification) => boolean): DshSubscription
  close(): Promise<void>
}
/** HarnessClientOptions subset passed to the client constructor / factory. */
export interface DshLaunch { command: string; args: string[]; cwd: string; env: Record<string, string> }
export type DshClientFactory = (launch: DshLaunch) => DshClientLike | Promise<DshClientLike>

export interface DshDriverDeps {
  /** Replaces `new HarnessClient(launch)` from the SDK module (tests). */
  clientFactory?: DshClientFactory
  env?: NodeJS.ProcessEnv
}

export const BRIDGE_SERVER_NAME = 'agent-hub-dsh-bridge'
export const SDK_SERVER_NAME = 'deepseek-harness-sdk-runtime'
const DEFAULT_MODEL: ModelSelection = { providerId: 'deepseek', model: 'deepseek-v4-flash' }
const DEFAULT_PROVIDER_MAP: Record<string, string> = { deepseek: 'deepseek-official' }

export interface DshRoute { provider: string; model: string; maxTokens?: number }

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** One running jsonrpc child. Bridge children serve every session for one tool cwd; sdk children serve one session. */
// No TS parameter properties in this package: hubd loads it from source under Node's strip-only type mode.
class DshChild {
  turns = 0
  dead = false
  idleTimer?: NodeJS.Timeout
  readonly key: string
  readonly client: DshClientLike
  readonly bridge: boolean
  constructor(key: string, client: DshClientLike, bridge: boolean) { this.key = key; this.client = client; this.bridge = bridge }
}

export class DshDriver implements HarnessDriver {
  readonly kind = 'dsh' as const
  readonly setup: DshSetup
  /** Why available() was false (empty when it was true). */
  missing: string[] = []
  private children = new Map<string, Promise<DshChild>>()
  private scanner = new SessionScanner()
  private sdk?: Promise<{ HarnessClient: new (o: DshLaunch) => DshClientLike }>
  private opts: DshDriverOptions
  private deps: DshDriverDeps

  constructor(opts: DshDriverOptions = {}, deps: DshDriverDeps = {}) {
    this.opts = opts
    this.deps = deps
    this.setup = resolveSetup(opts, deps.env ?? process.env)
  }

  async available(): Promise<boolean> {
    if (this.deps.clientFactory) { this.missing = []; return true }
    this.missing = checkSetup(this.setup)
    if (!this.missing.length && this.setup.generated) {
      try { resolvePluginUrls(this.setup.forkRoot!) } catch (e) { this.missing.push(errText(e)) }
    }
    return this.missing.length === 0
  }

  /** DSH sessions under the session root (top-level only; subagent child sessions are skipped). */
  async discover(): Promise<{ native: NativeRef; title: string; updatedAt: string }[]> {
    const infos = await this.scanner.scan(this.setup.sessionRoot)
    return infos
      .filter((i) => i.parentSession === undefined && !(i.delegationDepth && i.delegationDepth > 0))
      .map((i) => ({
        // Only raw .jsonl is line-tailable by the daemon mirror; zstd logs are listed without a path.
        native: { harness: 'dsh' as const, nativeId: i.id, ...(i.cwd ? { cwd: i.cwd } : {}), ...(!i.compressed ? { path: i.path } : {}) },
        title: i.title,
        updatedAt: new Date(i.mtimeMs).toISOString(),
      }))
  }

  /** Hub ModelSelection -> DSH provider route (providerMap, default deepseek -> deepseek-official). */
  route(sel: ModelSelection): DshRoute {
    const map = { ...DEFAULT_PROVIDER_MAP, ...(this.opts.providerMap ?? {}) }
    return { provider: map[sel.providerId] ?? sel.providerId, model: sel.model, ...(this.opts.maxTokens ? { maxTokens: this.opts.maxTokens } : {}) }
  }

  async runTurn(args: { native?: NativeRef; input: ContentBlock[]; model?: ModelSelection; cwd?: string; createNative?: boolean; sink: TurnSink; signal: AbortSignal }): Promise<{ native: NativeRef }> {
    const { sink, signal } = args
    const sel = args.model ?? this.opts.defaultModel ?? DEFAULT_MODEL
    const route = this.route(sel)
    const continuing = !args.createNative && !!args.native?.nativeId
    // A continued session keeps the cwd it was created in (its tools and its persisted header use it).
    const cwd = resolve((continuing ? args.native?.cwd : undefined) ?? args.cwd ?? args.native?.cwd ?? this.opts.defaultCwd ?? homedir())
    const sessionId = continuing ? args.native!.nativeId : `session-${randomUUID().replaceAll('-', '')}`
    let native: NativeRef = { harness: 'dsh', nativeId: sessionId, cwd }
    const turnId = randomUUID()
    sink.emit({ kind: 'turn_start', turnId, model: sel })
    const end = (o: TurnOutcome, usage?: Usage) => sink.emit({
      kind: 'turn_end', turnId, status: o.status, ...(o.error ? { error: o.error } : {}), ...(usage && Object.keys(usage).length ? { usage } : {}),
    })
    if (signal.aborted) { end({ status: 'interrupted' }); return { native } }
    let child: DshChild | undefined
    try {
      if (!existsSync(cwd)) throw new Error(`working directory does not exist: ${cwd}`) // DSH tools would fail with ENOENT
      const bridge = this.setup.protocol === 'bridge'
      if (!bridge && continuing && !this.children.has(`sdk:${sessionId}`)) {
        throw new Error(`DSH session ${sessionId} is not live in this daemon, and the stock SDK server cannot resume a persisted session (protocol 'bridge' can)`)
      }
      child = await this.child(bridge ? `bridge:${cwd}` : `sdk:${sessionId}`, cwd, route, bridge)
      child.turns++
      if (child.idleTimer) { clearTimeout(child.idleTimer); child.idleTimer = undefined }
      const r = await this.interval(child, sessionId, route, cwd, args.input, sel, sink, signal)
      if (r.path && this.setup.compression === 'none') native = { ...native, path: r.path }
      end(r.outcome, r.usage)
    } catch (e) {
      end(signal.aborted ? { status: 'interrupted' } : { status: 'error', error: errText(e) })
    } finally {
      if (child) { child.turns--; this.scheduleIdle(child) }
    }
    return { native }
  }

  /** One prompt: queue it, then map the session's events until the agent is idle again. */
  private async interval(child: DshChild, sessionId: string, route: DshRoute, cwd: string, input: ContentBlock[], sel: ModelSelection, sink: TurnSink, signal: AbortSignal) {
    const tree = new Set([sessionId]) // root session + subagents discovered from subagent.started (for approvals)
    const sub = child.client.subscribe((n) => {
      const p = n.params ?? {}
      switch (n.method) {
        case 'session.event': case 'session.status': return p.sessionId === sessionId
        case 'subagent.started': if (tree.has(p.parentSessionId)) tree.add(p.childSessionId); return false
        case 'approval.requested': return tree.has(p.sessionId) || tree.has(p.rootSessionId)
        case 'approval.withdrawn': return tree.has(p.sessionId)
        default: return false
      }
    })
    let onAbort: (() => void) | undefined
    let killTimer: NodeJS.Timeout | undefined
    let cancelled = false
    const pendingApprovals = new Set<string>()
    try {
      const res = (await child.client.request('session/prompt', {
        sessionId, contentBlocks: toDshBlocks(input),
        ...(child.bridge ? { provider: route.provider, model: route.model, cwd, ...(route.maxTokens ? { maxTokens: route.maxTokens } : {}) } : {}),
      })) as { messageId?: unknown; path?: unknown } | undefined
      const messageId = res?.messageId
      if (typeof messageId !== 'string') throw new Error('session/prompt returned no messageId')
      onAbort = () => {
        cancelled = true
        if (child.bridge) child.client.request('session/cancel', { sessionId }).catch(() => {})
        // The stock server has no cancel: closing the (per-session) child is the only way out.
        killTimer = setTimeout(() => { void this.kill(child) }, child.bridge ? (this.opts.cancelGraceMs ?? 10_000) : 0)
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      let received = false
      const reasons: unknown[] = []
      const usage: Usage = {}
      for (;;) {
        let n: DshNotification
        try { n = await sub.next() } catch (e) { if (cancelled) break; throw e }
        const p = n.params ?? {}
        if (n.method === 'session.event') {
          const ev = p.event
          if (!received) { received = isInboxReceipt(ev, messageId); continue } // earlier activity is not ours
          if (ev?.type === 'turn/end') { reasons.push(ev.data?.reason); continue }
          if (ev?.type === 'assistant/message') addUsage(usage, ev.data?.usage)
          for (const b of mapDshEvent(ev, sel)) sink.emit(b)
        } else if (n.method === 'session.status') {
          if (received && p.status === 'idle') break
        } else if (n.method === 'approval.requested') {
          pendingApprovals.add(String(p.requestId))
          void this.approve(child, sink, p, pendingApprovals)
        } else if (n.method === 'approval.withdrawn') {
          if (pendingApprovals.delete(String(p.requestId))) {
            sink.emit({ kind: 'permission_response', requestId: String(p.requestId), allow: false, note: 'withdrawn by DSH (turn cancelled)' })
          }
        }
      }
      return { outcome: intervalStatus(reasons, cancelled), usage, path: typeof res?.path === 'string' ? res.path : undefined }
    } finally {
      sub.close()
      if (onAbort) signal.removeEventListener('abort', onAbort)
      if (killTimer) clearTimeout(killTimer)
    }
  }

  /** Forward one approval.requested to the hub user and send the answer back as approval/respond. */
  private async approve(child: DshChild, sink: TurnSink, p: Record<string, any>, pending: Set<string>) {
    const requestId = String(p.requestId)
    let r: { allow: boolean; note?: string }
    try {
      r = await sink.requestPermission(requestId, String(p.toolName ?? 'tool'), p.input !== undefined ? p.input : { reason: p.reason })
    } catch (e) { r = { allow: false, note: errText(e) } }
    if (!pending.delete(requestId)) return // withdrawn meanwhile
    await child.client.request('approval/respond', { requestId, allow: r.allow === true, ...(r.note ? { note: r.note } : {}) }).catch(() => {})
  }

  private async child(key: string, cwd: string, route: DshRoute, bridge: boolean): Promise<DshChild> {
    const existing = this.children.get(key)
    if (existing) {
      const c = await existing.catch(() => undefined)
      if (c && !c.dead) return c
      if (this.children.get(key) === existing) this.children.delete(key)
    }
    const p = this.spawn(key, cwd, route, bridge)
    this.children.set(key, p)
    p.catch(() => { if (this.children.get(key) === p) this.children.delete(key) })
    return p
  }

  private async newClient(launch: DshLaunch): Promise<DshClientLike> {
    if (this.deps.clientFactory) return this.deps.clientFactory(launch)
    this.sdk ??= import(pathToFileURL(this.setup.sdkModule!).href).then((m) => {
      if (typeof m.HarnessClient !== 'function') throw new Error(`${this.setup.sdkModule} exports no HarnessClient`)
      return m
    })
    this.sdk.catch(() => { this.sdk = undefined })
    const { HarnessClient } = await this.sdk
    return new HarnessClient(launch)
  }

  private async spawn(key: string, cwd: string, route: DshRoute, bridge: boolean): Promise<DshChild> {
    if (!this.deps.clientFactory) {
      const missing = checkSetup(this.setup)
      if (missing.length) throw new Error(`driver-dsh is not runnable: missing ${missing.join('; ')}`)
    }
    await mkdir(this.setup.stateDir, { recursive: true, mode: 0o700 }) // the child's cwd (no project .env is loaded)
    if (this.setup.generated && !this.deps.clientFactory) {
      const text = generateCordisYaml(this.setup, resolvePluginUrls(this.setup.forkRoot!), { askTools: this.opts.askTools, persona: this.opts.persona, piAiProviders: this.opts.piAiProviders })
      await writeIfChanged(this.setup.cordisConfig, text)
    }
    const launch: DshLaunch = { command: this.setup.command, args: this.setup.args, cwd: this.setup.stateDir, env: childEnv(cwd, this.opts, this.setup, this.deps.env ?? process.env) }
    const client = await this.newClient(launch)
    const child = new DshChild(key, client, bridge)
    try {
      client.start()
      const init = (await client.request('initialize', {
        cwd, provider: route.provider, model: route.model, ...(this.opts.maxTokens ? { maxTokens: this.opts.maxTokens } : {}),
      }, 120_000)) as { serverInfo?: { name?: string } } | undefined
      const name = init?.serverInfo?.name
      if (bridge && name !== BRIDGE_SERVER_NAME) {
        throw new Error(`the DSH child answered as "${String(name)}", not "${BRIDGE_SERVER_NAME}": its cordis config does not load agent-hub's bridge (use protocol 'sdk' for the stock server)`)
      }
    } catch (e) {
      child.dead = true
      await client.close().catch(() => {})
      throw e
    }
    // A subscription that matches nothing settles only when the runtime exits: mark the child dead then.
    client.subscribe(() => false).next().catch(() => { child.dead = true; this.forget(child) })
    return child
  }

  private forget(child: DshChild) {
    if (child.idleTimer) clearTimeout(child.idleTimer)
    void this.children.get(child.key)?.then((c) => { if (c === child) this.children.delete(child.key) }, () => {})
  }

  private async kill(child: DshChild) {
    child.dead = true
    this.forget(child)
    await child.client.close().catch(() => {})
  }

  private scheduleIdle(child: DshChild) {
    if (child.turns > 0 || child.dead || !child.bridge) return // sdk children hold the only copy of their session
    const ms = this.opts.idleMs ?? 30 * 60_000
    if (child.idleTimer) clearTimeout(child.idleTimer)
    child.idleTimer = setTimeout(() => { if (child.turns === 0) void this.kill(child) }, ms)
    child.idleTimer.unref?.()
  }

  /** Close every child (sessions stay on disk). */
  async close(): Promise<void> {
    const all = [...this.children.values()]
    this.children.clear()
    await Promise.allSettled(all.map(async (p) => { const c = await p; if (c.idleTimer) clearTimeout(c.idleTimer); c.dead = true; await c.client.close() }))
  }

  async materialize(): Promise<NativeRef> {
    throw new Error('driver-dsh: materialize is not supported yet (DSH session logs are written by DSH persistence; same-harness migration of a dsh thread needs a bridge import method)')
  }
}

export function createDshDriver(opts: DshDriverOptions = {}): DshDriver {
  return new DshDriver(opts)
}
