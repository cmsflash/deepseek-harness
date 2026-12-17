// Entry: `tsx apps/server/src/main.ts [--print-state] [--help]`.
// Env: HUB_DATA_DIR (./data), HUB_PORT (8787), HUB_HOST (0.0.0.0), HUB_STATIC_DIR (default apps/web/dist),
// HUB_ORIGIN (public origin for passkeys/cookies; default HUB_PUBLIC_URL, else http://localhost:<port>),
// HUB_TRUST_PROXY=1 (behind Caddy), HUB_DB / HUB_BLOB_DIR (override <dataDir>/hub.db and <dataDir>/blobs).
// Lock notices (Web Push, <dataDir>/push.json): HUB_PUSH_SUBJECT (VAPID contact, https: or mailto:; default HUB_ORIGIN
// when it is https), HUB_PUSH_HOSTS (comma-separated extra push services beyond FCM, Apple, Mozilla and WNS),
// HUB_PUSH=0 turns them off.
// The hub starts LOCKED (or uninitialized on a fresh data dir); open the web app to set the password or sign in.
import { startServer, describeDataDir } from './index.ts'

const env = process.env
const dataDir = env.HUB_DATA_DIR ?? 'data'
const paths = { dataDir, ...(env.HUB_DB ? { dbPath: env.HUB_DB } : {}), ...(env.HUB_BLOB_DIR ? { blobDir: env.HUB_BLOB_DIR } : {}) }
const args = process.argv.slice(2)

if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: main.ts [--print-state]\n  --print-state  print whether the data dir is initialized (no secrets) and exit')
} else if (args.includes('--print-state')) {
  console.log(JSON.stringify(describeDataDir(paths), null, 2))
} else {
  for (const old of ['HUB_OWNER_TOKEN', 'HUB_USER_TOKEN', 'HUB_ADMIN_TOKEN', 'HUB_MACHINE_TOKENS', 'HUB_MACHINE_TOKEN']) {
    if (env[old]) console.warn(`[hub] ${old} is ignored: people sign in with the owner password, machines pair with a 6-digit code`)
  }
  const origin = env.HUB_ORIGIN ?? env.HUB_PUBLIC_URL
  const s = await startServer({
    ...paths, port: Number(env.HUB_PORT ?? 8787), host: env.HUB_HOST ?? '0.0.0.0',
    ...(env.HUB_STATIC_DIR ? { staticDir: env.HUB_STATIC_DIR } : {}),
    ...(origin ? { origin } : {}),
    ...(env.HUB_TRUST_PROXY === '1' || env.HUB_TRUST_PROXY === 'true' ? { trustProxy: true } : {}),
    push: env.HUB_PUSH === '0' || env.HUB_PUSH === 'false' ? false : {
      ...(env.HUB_PUSH_SUBJECT ? { subject: env.HUB_PUSH_SUBJECT } : {}),
      extraHosts: (env.HUB_PUSH_HOSTS ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean),
    },
  })
  const phase = s.server.phase
  console.log(`[hub] listening on :${s.port} data=${dataDir} (${phase})`)
  if (phase === 'uninitialized') console.log('[hub] new data dir: open the web app and set the owner password (POST /api/auth/setup)')
  else console.log('[hub] locked until the owner signs in with the password')
  const stop = async () => { await s.close(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}
