# @hub/hub — the Agent Hub server

Plain `node:http` + `ws`. Two layers:

- **`HubServer` (src/gate.ts)** — the front door. Owns the listener, the vault lifecycle and every auth / pairing route
  (contract [B]; owner decisions D4 (C) and D5 (A)), on `packages/crypto` (`KeyVault`) and `packages/auth`.
- **`Hub` (src/server.ts)** — the core: threads, daemon sockets (`/daemon`), client sockets (`/ws`), REST, tools, `/mcp`,
  migration, offline queue. No listener, no auth of its own. One `Hub` exists per unlocked period; locking shuts it down.

Run it through `apps/server` (`npx tsx apps/server/src/main.ts`). `src/main.ts` here only forwards to it (kept for
`deploy/docker/entrypoint.sh`).

## Lifecycle
- `<dataDir>/vault.json` missing → **uninitialized**: only `GET /api/auth/state`, `POST /api/auth/setup` and static files.
- Otherwise every start is **locked**: every other `/api` route → `423 {error:'locked'}` (`not_initialized` before setup),
  `/daemon` upgrades → HTTP 503, a client `/ws` is accepted, sent `{t:'hub_state', locked:true}` and nothing else
  (max 200 parked sockets). Static PWA files are always served.
- Signing in with the password (or recovery key) unlocks: `vault.unlock` → `open({cipher})` (the app builds the encrypted
  store + `Hub`) → parked sockets are closed with **4001** so clients reconnect and authenticate. Signed-in sockets get
  `{t:'hub_state', locked:false}` first.
- `POST /api/auth/lock` (or `HubServer.lock()`): signed-in sockets get `hub_state locked:true` and are parked, daemons are
  closed (4002), server turns are aborted, pending permission prompts resolve "deny", the store is **closed before** the
  data key is wiped (nothing can encrypt with a destroyed cipher).

## HTTP auth API (contract [B])
| route | notes |
|---|---|
| `GET /api/auth/state` | `{initialized, locked, signedIn, totp, passkeys}`; `totp`/`passkeys` come from a plaintext hint file `<dataDir>/auth-state.json` while locked (both are public here anyway) |
| `POST /api/auth/setup {password}` | only when uninitialized; min 8 chars; creates `vault.json`, stores an Argon2id hash in `auth.user`, signs in; returns `{recoveryKey}` once (plus `sessionId` for `X-Hub-Client: cli`) |
| `POST /api/auth/login {password? \| recoveryKey?, totp?, deviceLabel?}` | `{ok:true, sessionId?}` (sessionId only with `X-Hub-Client: cli`). While locked it unlocks the vault. Wrong password/recovery/TOTP → `401 {error:'invalid_credentials'}`; TOTP missing → `401 {error:'totp_required', totp:true}` (answered before any check when TOTP is known to be on, so it is no password oracle); a wrong TOTP after an unlock re-locks. The recovery key skips TOTP |
| `POST /api/auth/logout`, `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id` | list items `{id,label,createdAt,lastSeen,expiresAt,current}`; `id` is sha256(session token), never the token; revoking closes that session's sockets (4003) |
| `POST /api/auth/password {current, next}` | `current` = password or recovery key; re-wraps the vault key, re-hashes, signs out every other session |
| `POST /api/auth/totp/setup` → `{secret, uri}`, `/enable {code}`, `/disable {code \| recoveryKey}` | setup refused (409) while TOTP is on; codes are single-use (last used step stored) |
| `POST /api/auth/passkey/register/options`, `/register/verify {response, label?}` | signed in |
| `POST /api/auth/passkey/login/options`, `/login/verify {response}` | sets the cookie; `423 {error:'locked'}` while locked; 404 when none registered |
| `GET /api/auth/passkeys`, `DELETE /api/auth/passkeys/:id` | `{id,label,createdAt,lastUsedAt?,transports}` |
| `POST /api/auth/lock` | locks now |
| `POST /api/pairing-codes` → `{code, expiresAt}` | signed in; 6 digits, 5 min, one use |
| `POST /api/pair {code, machineName, machineId?}` → `{machineId, key}` | no session; `machineId` = `m_<slug(name)>`, `-2`, `-3`… if that id has an active key (never a silent takeover); an explicit `machineId` must be free (409). The key is shown once; only its SHA-256 is stored |
| `DELETE /api/machines/:id/key` | revokes every active key of that machine id and drops its daemon socket (4003) |

Session auth everywhere else: cookie `hub_session` (HttpOnly, SameSite=Strict, Path=/, 30 days, `Secure` when the request is
https or HUB_ORIGIN is https) or `Authorization: Bearer <sessionId>`. Query-string tokens are not accepted. Machine keys
(`Authorization: Bearer <id>.<secret>`) open `/daemon`, read `GET /api/threads/:id/raw` of threads that machine writes
(materialize), and use `/mcp`; everything else → 403.
Cookie-authenticated non-GET requests and `/ws` upgrades with an `Origin` header must come from HUB_ORIGIN, the same host,
`allowedOrigins`, or (dev) a loopback origin when HUB_ORIGIN is loopback — blocks other sites on the same registrable domain.
Rate limiting (`FailureLimiter`): password, recovery-key, TOTP and pairing attempts, 5 per IP and 20 globally per 15 min
→ `429` + `Retry-After`. An attempt counts from the moment it starts (bounds concurrent Argon2 work) and is erased on
success or on a malformed request; success also clears that IP. Client IP is the socket address, or the right-most
`X-Forwarded-For` entry with `trustProxy` (set behind Caddy). Passkey RP: `origin` option (HUB_ORIGIN, default
`http://localhost:<port>`), rpID = its hostname, rpName "Agent Hub". JSON bodies: 64 KiB on auth routes, 16 MiB elsewhere,
8 MiB on `/mcp`.

## Auth records (src/auth-store.ts)
`KvAuthStore` implements packages/auth's `AuthStore` on the store kv (contract [A]); values are encrypted by the store,
keys are plaintext, so no secret is a key: `auth.user/owner` (password hash, TOTP), `auth.sessions/<sha256(token)>`,
`auth.machines/<key id>` (keyHash, `hubMachineId`), `auth.passkeys/<credential id>` (public key base64url, label),
`auth.pairing/<code>`, `auth.challenges/<user>:<kind>`. `MemoryKv` for tests.

## Sync (round 4)
- `raw` → `appendRaw`; stored or duplicate → `raw_ack {threadId, file, endOffset}` (end of that chunk); `raw_gap`,
  `raw_overlap` or `invalid` → `raw_nack {expected: stored end, error}`. The hub never resets its copy on an overlap (the
  native file differs: the daemon stops that file). Chunks from a machine that is not the writer are dropped silently.
- `welcome.rawEnds`: `{threadId: {file: storedEnd}}` for every native thread on that machine it writes (`{}` when nothing
  is stored yet).
- `events[].key` goes to `appendEvents`; only newly appended events update state and fan out.
- `GET /api/threads/:id/raw?file=&from=` streams `readRawIter` with backpressure; `Content-Length` and `X-Raw-End` are the
  stored end at request time; a short read aborts the response. Without `file`: JSON list of file names.
- `materialize` raw URLs are relative (`/api/threads/...`); the daemon resolves them against its hub URL.
- Harness kinds are validated (`HARNESS_KINDS`: server, claude-code, codex, acp, dsh); `dsh` routes like any native harness.

## Archived sessions and activity order (D12 B)
- `native_discovered.archived` (a boolean from current daemons) sets `Thread.archived`, the session being archived in its
  app (Codex); a discovery without the field leaves it as it is. Its `updatedAt`, when it parses, sets
  `Thread.activityAt` (only forward). Posting a message to a thread that has an `activityAt` sets it to now.
- `GET /api/threads?archived=1` lists only archived threads, `archived=0` the others; `limit` (default 1000, at most
  10000). Lists are ordered by `activityAt ?? updatedAt`, newest first, so a session whose history was uploaded today
  still sorts by when it was used.

## Public API (`src/index.ts`)
- `new HubServer({vaultPath, open, kdf?, argon2?, staticDir?, origin?, allowedOrigins?, hintsPath?, trustProxy?, rateLimit?,
  passkeys?, minPasswordLength?, maxLockedSockets?, now?, log?})`: `listen(port, host)`, `close()`, `lock()`, `phase`,
  `core`. `open({cipher}) → {hub, kv, close}` is called on every unlock. `PasskeyApi` / `defaultPasskeys` (tests may stub).
- `new Hub({store, kv?, serverDriver?, seeder?, toolTimeoutMs?, ackTimeoutMs?, appendUserMessage?, pingMs?, providers?,
  maxBodyBytes?, log?})`: `handleApi`, `attachDaemon`, `attachClient`, `shutdown`, `listTools`, `callTool`, `postMessage`,
  `createThread`, `migrate`, `swapModel`, `rawEndsFor`. With `kv`, pending migration seeds and thread cwds persist
  (`hub.seeds`, `hub.cwd`).
- `Store` interface + `MemoryStore` (tests); `HubStoreAdapter` wraps `@hub/store` and also implements `KvLike`; queued frames
  for offline machines live in the encrypted kv (`hub.queue`, whole frames, so a replayed run_turn keeps its reqId).
- `FailureLimiter`, `KvAuthStore`, `MemoryKv`, `matchTotp`, `looksLikeRecoveryKey`, `machineIdFromName`, `buildMcpServer` /
  `handleMcp` (`/mcp` tool names `<machine>__<tool>`).

## Tests
`npx vitest run packages/hub` (46 tests): `test/auth.test.ts` (gate: setup once, cookies, locked 423/503/parked `/ws`/4001,
lock, recovery key, TOTP with replay and re-lock, rate limits, pairing, revoke, password change, origin checks, passkeys
through the real `@simplewebauthn/server` verifier with a software authenticator in `test/webauthn-soft.ts`),
`test/hub.test.ts` (core behaviour on paired keys: discovery, raw ack/dup/gap/overlap, keyed events, rawEnds, queue replay,
dsh, tools, `/mcp`, migration, server threads, lock mid-turn), `test/adapter.test.ts` (real SQLite store with the vault
cipher: kv auth across restart, persisted queue, 2.5 MiB raw streamed, ciphertext in the DB), `test/units.test.ts`.
Typecheck: `npx tsc --noEmit -p packages/hub`.

## Not done / gaps
- `POST /api/auth/password` does not ask for a TOTP code (contract shape `{current, next}`).
- Sockets of a session that merely expires stay open until they reconnect; revoked sessions are closed at once.
- Dangerous tools are not gated on `/mcp` or `/api/tools/call`, and any machine key may call any machine's tools via
  `/mcp` (round-3 design for native agents); a stolen machine key therefore reaches every online machine's tools.
- Per-IP limits use IPv6 addresses as-is (no /64 grouping). The global limit lets an attacker keep password sign-in
  blocked (passkeys still work while unlocked; unlocking needs the password).
- A drained queue frame is lost if the hub dies between drain and send (no delivery ack). Providers PUT is in memory.
- No owner action yet to reset a raw mirror after a native file was legitimately rewritten (store `deleteRaw` exists).
- Setup is open to whoever reaches an uninitialized hub first: run it right after deploying.
