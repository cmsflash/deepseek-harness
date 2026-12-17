// @hub/server: the runnable hub. HubServer (packages/hub gate) keeps the hub LOCKED until the owner signs in; on unlock it
// opens @hub/store encrypted with the vault's data key and builds the Hub core with @hub/runtime (server threads),
// @hub/providers (model clients, keys from env) and @hub/convert (cross-harness migration seed).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProviderProfile } from '@hub/protocol'
import { DEFAULT_PUSH_HOSTS, Hub, HubServer, HubStoreAdapter, type HubServerOptions, type PasskeyApi, type PushFetch, type Seeder, type RateLimitOptions } from '../../../packages/hub/src/index.ts'
import { HubStore } from '../../../packages/store/src/index.ts'
import { ServerRuntime, type ModelClient } from '../../../packages/runtime/src/index.ts'
import { createClient, defaultProfiles, apiKeyFromEnv } from '../../../packages/providers/src/index.ts'
import { seedPrompt } from '../../../packages/convert/src/index.ts'
import type { KdfParams } from '../../../packages/crypto/src/index.ts'
import type { Argon2Params } from '../../../packages/auth/src/index.ts'

export interface ServerOptions {
  dataDir: string
  port?: number
  host?: string
  staticDir?: string
  origin?: string // HUB_ORIGIN (passkey RP + allowed browser origin); default http://localhost:<port>
  allowedOrigins?: string[]
  trustProxy?: boolean // behind Caddy: client IP and https from X-Forwarded-*
  dbPath?: string // default <dataDir>/hub.db
  blobDir?: string // default <dataDir>/blobs
  profiles?: ProviderProfile[]
  clientFor?: (p: ProviderProfile) => ModelClient // override (tests)
  env?: Record<string, string | undefined>
  kdf?: KdfParams // vault KDF; tests pass small params
  argon2?: Argon2Params // password hash; tests pass small params
  passkeys?: PasskeyApi // tests may stub WebAuthn
  rateLimit?: RateLimitOptions
  /** Lock notices by Web Push (D6 A), kept in <dataDir>/push.json; false turns them off */
  push?: false | { subject?: string; extraHosts?: string[]; fetch?: PushFetch }
  now?: () => number
  log?: (msg: string) => void
}

export interface RunningServer {
  server: HubServer
  port: number
  /** The Hub core and the open store exist only while the hub is unlocked. */
  readonly hub: Hub | undefined
  readonly store: HubStore | undefined
  lock(): Promise<void>
  close(): Promise<void>
}

const here = path.dirname(fileURLToPath(import.meta.url))
export const defaultStaticDir = path.resolve(here, '../../web/dist')

export interface DataPaths { dataDir: string; vault: string; hints: string; push: string; db: string; blobs: string }
export function dataPaths(o: { dataDir: string; dbPath?: string; blobDir?: string }): DataPaths {
  const d = path.resolve(o.dataDir)
  return { dataDir: d, vault: path.join(d, 'vault.json'), hints: path.join(d, 'auth-state.json'), push: path.join(d, 'push.json'), db: o.dbPath ? path.resolve(o.dbPath) : path.join(d, 'hub.db'), blobs: o.blobDir ? path.resolve(o.blobDir) : path.join(d, 'blobs') }
}

/** What `main.ts --print-state` shows: nothing secret, readable while locked. */
export function describeDataDir(o: { dataDir: string; dbPath?: string; blobDir?: string }) {
  const p = dataPaths(o)
  let hints: unknown
  try { hints = JSON.parse(fs.readFileSync(p.hints, 'utf8')) } catch { hints = undefined }
  let lockNotices = 0
  try { lockNotices = (JSON.parse(fs.readFileSync(p.push, 'utf8')).subscriptions ?? []).length } catch { /* none yet */ }
  return { dataDir: p.dataDir, initialized: fs.existsSync(p.vault), vault: p.vault, db: p.db, dbExists: fs.existsSync(p.db), blobs: p.blobs, auth: hints ?? { totp: false, passkeys: 0 }, lockNotices }
}

export async function startServer(o: ServerOptions): Promise<RunningServer> {
  const paths = dataPaths(o)
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 })
  const profiles = o.profiles ?? defaultProfiles()
  const byId = new Map(profiles.map(p => [p.id, p]))
  const env = o.env ?? process.env
  let current: HubStore | undefined

  const open: HubServerOptions['open'] = async ({ cipher }) => {
    const raw = new HubStore({ dbPath: paths.db, blobDir: paths.blobs, cipher })
    try { return build(raw) } catch (e) { raw.close(); throw e }
  }
  const build = (raw: HubStore) => {
    try { fs.chmodSync(paths.db, 0o600) } catch { /* best effort */ }
    raw.markAllOffline()
    const store = new HubStoreAdapter(raw)
    store.kvList('auth.user') // fail fast (and keep the hub locked) if this store has no kv API
    const hubRef: { hub?: Hub } = {}
    const runtime = new ServerRuntime({
      providers: {
        getProfile: id => byId.get(id),
        clientFor: p => (o.clientFor ? o.clientFor(p) : (createClient(p, apiKeyFromEnv(p, env)) as unknown as ModelClient)),
      },
      history: { load: async id => store.listEvents(id, 0, 1_000_000) },
      tools: {
        list: () => hubRef.hub!.listTools(),
        call: (addr, input, ctx) => hubRef.hub!.callTool(addr, input, ctx.threadId),
      },
      reports: {
        dispatch: async a => {
          const t = await hubRef.hub!.createThread({ title: a.title ?? a.brief.slice(0, 60), harness: a.harness, machineId: a.machineId, model: a.model, parentId: a.parentId, reportsTo: a.parentId } as any)
          await hubRef.hub!.postMessage(t, [{ type: 'text', text: a.brief }])
          return { childId: t.id }
        },
        message: async a => { const t = await store.getThread(a.childId); if (t) await hubRef.hub!.postMessage(t, [{ type: 'text', text: a.text }]) },
      },
      decisions: {
        raiseDecision: async (a: any) => {
          const n = (await store.listDecisions(a.threadId)).reduce((m, d) => Math.max(m, d.number), 0) + 1
          const d: any = { ...a, number: n, status: 'open', createdAt: new Date().toISOString() }
          await store.upsertDecision(d); return d
        },
        askQa: async (a: any) => {
          const ex = await store.listQA(a.threadId)
          const sib = ex.filter(q => a.parent ? q.number.startsWith(a.parent + '.') : !q.number.includes('.')).length + 1
          const q: any = { threadId: a.threadId, number: a.parent ? `${a.parent}.${sib}` : String(sib), question: a.question, at: new Date().toISOString() }
          await store.upsertQA(q); return q
        },
      } as any,
    })
    const seeder: Seeder = { seed: ({ events }) => seedPrompt(events as any) }
    // The runtime emits the user message itself (ServerRuntime emitUserMessage default), so the hub must not append it too.
    const hub = new Hub({ store, kv: store, providers: profiles, serverDriver: runtime as any, seeder, appendUserMessage: false, ...(o.log ? { log: o.log } : {}) })
    hubRef.hub = hub
    current = raw
    return { hub, kv: store, close: () => { if (current === raw) current = undefined; raw.close() } }
  }

  const staticDir = o.staticDir ?? (fs.existsSync(defaultStaticDir) ? defaultStaticDir : undefined)
  const server = new HubServer({
    vaultPath: paths.vault, hintsPath: paths.hints, open,
    ...(o.kdf ? { kdf: o.kdf } : {}), ...(o.argon2 ? { argon2: o.argon2 } : {}), ...(staticDir ? { staticDir } : {}),
    ...(o.origin ? { origin: o.origin } : {}), ...(o.allowedOrigins ? { allowedOrigins: o.allowedOrigins } : {}),
    ...(o.trustProxy ? { trustProxy: true } : {}), ...(o.passkeys ? { passkeys: o.passkeys } : {}),
    ...(o.rateLimit ? { rateLimit: o.rateLimit } : {}), ...(o.now ? { now: o.now } : {}), ...(o.log ? { log: o.log } : {}),
    ...(o.push === false ? {} : {
      push: {
        path: paths.push,
        ...(o.push?.subject ? { subject: o.push.subject } : {}),
        ...(o.push?.extraHosts?.length ? { hosts: [...DEFAULT_PUSH_HOSTS, ...o.push.extraHosts] } : {}),
        ...(o.push?.fetch ? { fetch: o.push.fetch } : {}),
      },
    }),
  })
  const port = await server.listen(o.port ?? 8787, o.host ?? '0.0.0.0')
  return {
    server, port,
    get hub() { return server.core },
    get store() { return current },
    lock: () => server.lock(),
    close: () => server.close(),
  }
}
