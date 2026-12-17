/**
 * Native threads (Claude Code, Codex) as first-class threads in the DeepSeek Harness, with nothing wrapped around
 * them. Each native session the hub knows is put straight into the harness's thread store (`views.ts`), so it sits in
 * the normal list and opens in the normal conversation view; a message sent there goes to the hub, which runs a real
 * turn in that session on its machine. The harness runs no agent for these threads and stores no copy of them.
 *
 * No Harness imports on purpose: the running Harness supplies `ctx`, and a linked plugin outside its workspace has no
 * node_modules of its own to resolve Harness packages from.
 */

import { readFileSync } from 'node:fs'
import { startNativeViews, type NativeViews } from './views.ts'

export const name = 'native-threads'
export const inject = ['sessions']

export interface Config {
  /** Hub base URL. */
  hubUrl?: string
  /** Environment variable that holds a hub session id. */
  sessionEnv?: string
  /**
   * File that holds a hub session id; read on every request, so whoever starts the harness can renew the session
   * (hub sessions last 30 days) without restarting it. Takes precedence over `sessionEnv`.
   */
  sessionFile?: string
  /** Native harness kinds whose threads are shown (default: both). */
  harnesses?: string[]
  /** How many native threads to load in full at start, newest activity first (default 30). */
  maxThreads?: number
  /** How many further threads to list with only the end of their transcript; each loads in full when opened (default 5000). */
  maxListed?: number
  /** At most this many of a thread's latest hub events are loaded in full (default 3000). */
  maxEvents?: number
  /** How many of a thread's latest hub events a listed-only thread holds (default 40). */
  listedEvents?: number
  /** How often the hub is asked for changes, in ms (default 2000). */
  pollMs?: number
  /** A turn with no end mark is shown as finished after this long without new entries, in ms (default 20000). */
  quietMs?: number
}

export function apply(ctx: any, config: Config = {}): void {
  const hubUrl = (config.hubUrl ?? 'http://127.0.0.1:18470').replace(/\/$/, '')
  const sessionEnv = config.sessionEnv ?? 'HUB_SESSION'

  const hub = async (method: string, path: string, body?: unknown): Promise<any> => {
    const session = config.sessionFile ? readFileSync(config.sessionFile, 'utf8').trim() : process.env[sessionEnv]
    if (!session) throw new Error(config.sessionFile ? `${config.sessionFile} holds no hub session` : `${sessionEnv} is not set for the harness process`)
    const r = await fetch(hubUrl + path, {
      method, headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await r.text()
    if (!r.ok) throw new Error(`hub answered ${r.status}: ${text.slice(0, 200)}`)
    return text ? JSON.parse(text) : undefined
  }

  let views: NativeViews | undefined
  // Set once the harness's session controller is there and can show approval prompts for our threads (the fork's
  // fifth change); until then, and on an older build, approval requests wait for an answer in the hub.
  let askApproval: ((sessionId: string, request: { toolName: string; reason?: string; signal: AbortSignal }) => Promise<string>) | undefined
  ctx.inject(['sessions', 'workspaceRegistry'], (scoped: any) => {
    scoped.effect(() => {
      views = startNativeViews({
        scoped, hub,
        harnesses: config.harnesses ?? ['claude-code', 'codex'],
        home: process.env.DSH_HOME ?? process.cwd(),
        maxThreads: config.maxThreads ?? 30,
        maxListed: config.maxListed ?? 5000,
        maxEvents: config.maxEvents ?? 3000,
        listedEvents: config.listedEvents ?? 40,
        pollMs: config.pollMs ?? 2000,
        quietMs: config.quietMs ?? 20_000,
        settleMs: 6000,
        log: (m) => scoped.logger?.info?.(`native-threads: ${m}`),
        askApproval: (sessionId, request) => askApproval ? askApproval(sessionId, request) : Promise.resolve('unavailable'),
      })
      return () => { views?.stop(); views = undefined }
    }, 'native-threads: views')
  })

  // Send, stop and start. The harness runs no agent for a native thread, so its session controller has to hand these
  // calls over; that needs `registerExternalThreads` (two small changes on the fork's `native-threads` branch; the
  // patches are in `fork-patch/`). On a harness without it native threads can be read but not written to.
  ctx.inject(['sessionController'], (scoped: any) => {
    const controller = scoped.sessionController
    if (typeof controller?.registerExternalThreads !== 'function') {
      scoped.logger?.warn?.('native-threads: this harness build cannot hand send and stop to a plugin; native threads are read-only')
      return
    }
    if (typeof controller.requestExternalApproval === 'function') {
      scoped.effect(() => {
        askApproval = (sessionId, request) => controller.requestExternalApproval(sessionId, request)
        return () => { askApproval = undefined }
      }, 'native-threads: approvals')
    }
    scoped.effect(() => {
      const dispose = controller.registerExternalThreads({
        owns: (sessionId: string) => views?.owns(sessionId) === true,
        // Shown in the message box where a harness thread shows its model picker (the fork's fourth change).
        label: (sessionId: string) => views?.label(sessionId),
        prompt: async (request: any) => {
          if (!views) throw new Error('native threads are not loaded')
          const parts: any[] = Array.isArray(request.content) ? request.content : []
          if (parts.some((part) => part?.type !== 'text')) throw new Error('only text can be sent to a native thread for now')
          await views.send(request.sessionId, String(request.requestId), parts.map((part) => String(part.text ?? '')).join('\n'))
        },
        cancel: (sessionId: string) => {
          void views?.interrupt(sessionId).catch((e) => scoped.logger?.warn?.(`native-threads: stop failed: ${String(e?.message ?? e)}`))
        },
        // New Session in a native group starts a native thread there (needs the fork's second change; an older
        // build never calls this and makes a harness thread in the group's stand-in folder instead).
        create: async (request: any) => views?.create(String(request.cwd)),
        // A thread listed with only the end of its transcript is loaded in full when a client opens it (the fork's
        // third change; an older build never calls this and shows only that end).
        prepare: async (sessionId: string) => { await views?.prepare(sessionId) },
      })
      return () => void dispose()
    }, 'native-threads: send, stop and start')
  })
}
