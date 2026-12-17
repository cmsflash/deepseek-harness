# @hub/server — the runnable hub

`startServer()` builds packages/hub's `HubServer` (vault, sign-in, pairing, lock state; contract [B]). The hub boots
**locked** (or **uninitialized** on a fresh data dir). On every unlock its `open({cipher})` opens `@hub/store` encrypted
with the vault's data key and builds the `Hub` core with `@hub/runtime` `ServerRuntime` (server threads on `m_hub`),
`@hub/providers` (`createClient`, `defaultProfiles()`, keys from env by `apiKeyEnv`) and `@hub/convert` `seedPrompt`
(cross-harness seed). Siblings are imported by relative path to their `src/index.ts`.

## Run
`HUB_DATA_DIR=./data HUB_PORT=8787 npx tsx apps/server/src/main.ts`, then open the web app: set the owner password on a new
data dir (`POST /api/auth/setup`, the recovery key is shown once) or sign in to unlock.
- Env: `HUB_DATA_DIR` (./data), `HUB_PORT` (8787), `HUB_HOST` (0.0.0.0), `HUB_STATIC_DIR` (default apps/web/dist if built),
  `HUB_ORIGIN` (public origin for passkeys, Secure cookies and the allowed browser Origin; falls back to `HUB_PUBLIC_URL`,
  else `http://localhost:<port>`), `HUB_TRUST_PROXY=1` behind Caddy (client IP for rate limits, https detection),
  `HUB_DB` / `HUB_BLOB_DIR` (override `<dataDir>/hub.db`, `<dataDir>/blobs`), and for lock notices by Web Push (D6 A)
  `HUB_PUSH_SUBJECT` (VAPID contact, https: or mailto:; default `HUB_ORIGIN` when https), `HUB_PUSH_HOSTS` (comma-separated
  push services beyond FCM, Apple, Mozilla and WNS) and `HUB_PUSH=0` (off).
- `HUB_OWNER_TOKEN`, `HUB_USER_TOKEN`, `HUB_ADMIN_TOKEN`, `HUB_MACHINE_TOKEN(S)` are ignored with a warning: people sign in
  with the password (+ passkeys / TOTP), machines pair with a 6-digit code (`POST /api/pairing-codes`, `POST /api/pair`).
- `--print-state` prints the data dir state (initialized?, paths, TOTP/passkey hints, number of devices with lock notices;
  nothing secret) and exits. `--help`.
- Data dir layout (created 0700): `vault.json` (wrapped data key, 0600), `hub.db` (0600), `blobs/`, `auth-state.json`
  (public hints: `{totp, passkeys}`).

## API (`src/index.ts`)
`startServer(opts) → {server, port, hub?, store?, lock(), close()}` (`hub`/`store` exist only while unlocked);
`dataPaths(opts)`, `describeDataDir(opts)`. Options: `dataDir, port, host, staticDir, origin, allowedOrigins, trustProxy,
dbPath, blobDir, profiles, clientFor (tests: fake ModelClient), env, kdf, argon2 (tests: small params), passkeys, rateLimit,
now, log`. The hub core runs with `appendUserMessage: false` (the runtime records the user's message itself).

## Tests
`npx vitest run apps/server` (5 tests, temp dirs, small KDF params). `test/daemon-integration.test.ts` runs the real
`@hub/daemon` against this hub: a paired daemon mirrors a transcript, is dropped and refused (503) while the hub is locked,
then resumes from `welcome.rawEnds` after the owner signs in; the hub copy equals the file, mirrored events are not
duplicated. `test/e2e.test.ts` (4 tests):
1. setup → recovery key once (second setup 409 without it, keyfile mode 0600) → pair `m_mac` with a code →
   server thread whose fake model calls the daemon's tool, events on a cookie `/ws` → native thread raw ack/dup/gap and keyed
   events deduped → logout → restart: locked (state, 423, daemon 503, parked `/ws` gets `hub_state locked`) → wrong
   password 401 → login unlocks (parked socket closed 4001) → daemon reconnects with `welcome.rawEnds` → events, title and
   raw intact → DB bytes scanned: no plaintext title, messages, tool output, raw lines, password, recovery key, password
   hash or machine secret; thread titles are `enc:`.
2. CLI bearer session: message queued for an offline machine is delivered on its daemon's hello; bearer `/ws` works.
3. Queued message text and a migration seed are not plaintext in the DB, survive a restart, and replay with the same reqId.
4. `POST /api/auth/lock` closes the store; the recovery key unlocks.
Typecheck: `npx tsc --noEmit -p apps/server`.

## Gaps
- Columns `@hub/store` keeps in plaintext by design remain readable on disk: thread native refs (cwd, transcript path),
  model selection, machine names and tool lists, ids, timestamps, raw file names. The store's own `queue.content_json` is
  plaintext, so the hub no longer uses that table (queued frames live in the encrypted kv).
- TLS is Caddy's job (deploy).
- Lock notices (D6 A): `<dataDir>/push.json` (0600) holds the VAPID key pair and each device's push subscription. It is
  not encrypted with the data key, because the notice goes out while the hub is locked; it holds no thread data. One
  notice per lock episode (a locked start, or a lock from another device); restarts while still locked do not repeat it.
  Checked live against Mozilla's push service; FCM (Chrome, Android), Apple (Safari, iPhone) and WNS (Edge) not yet.
