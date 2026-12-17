# @hub/cli

Two bins: `hubctl` (client for the hub REST/WS API in `@hub/protocol` and the round-4 auth API) and `hubd` (machine
daemon entry). Both run the TypeScript source with `node --experimental-strip-types` (Node >= 24); no build step.
The bins register tsx's loader when it is installed (root devDependency), because `@hub/daemon`, `@hub/tail` and the
claude/codex/acp drivers use TypeScript that strip-only mode rejects (`./x.js` specifiers for `x.ts`, parameter
properties); this package itself and `@hub/driver-dsh` load without it. Arg parsing uses only `node:util` `parseArgs`.

## Sign-in (password model, contract [B])
- `hubctl login [hubUrl] [--recovery] [--label L]`: reads `GET /api/auth/state`, asks for the password without echo
  (raw-mode TTY; a piped line otherwise), asks for a TOTP code when `totp` is on (or when the hub answers 401 about a
  code), and posts `POST /api/auth/login {password | recoveryKey, totp?, deviceLabel}` with `X-Hub-Client: cli`, so the
  body carries `sessionId`. That id is saved to `~/.config/agent-hub/cli.json` (`{hubUrl, sessionId}`, mode 0600) and
  sent as `Authorization: Bearer <sessionId>` (plus `X-Hub-Client: cli`) on every request and on `/ws`. Signing in to a
  locked hub unlocks it. A new login logs out the session this CLI held before. `--recovery` uses the recovery key.
- `hubctl unlock [hubUrl] [--recovery]`: sign in only when the hub is locked (after a restart); otherwise says so.
- `hubctl status [hubUrl] [--json]`: setup / locked / signed in (this CLI's session) / TOTP / passkey count. Works while locked.
- `hubctl logout`: `POST /api/auth/logout`, then forgets the session (keeps the hub URL). An expired session still logs out locally.
- `hubctl lock`: `POST /api/auth/lock`.
- `hubctl pair-code [--json]`: `POST /api/pairing-codes` -> prints the code, its expiry and the `hubd pair` command.
- Errors: 423 -> "the hub is locked ... run `hubctl unlock`"; 401 -> "run `hubctl login`"; 429 -> "try again in N s" (Retry-After).
- Env: `AGENT_HUB_URL`, `AGENT_HUB_SESSION` override cli.json (`AGENT_HUB_TOKEN` and a round-3 `token` field are read as
  legacy aliases for the session id). `AGENT_HUB_CONFIG_DIR` (or `XDG_CONFIG_HOME`) moves the config dir. No password env var.

## Other hubctl commands
`machines`, `threads [--tree] [--state --machine --q]`, `show <id> [--follow] [--after N] [--limit N]` (pages history;
`--follow` subscribes on `/ws`, drops repeated seqs, backfills gaps, reports a locked hub), `send <id> <text...> [--model p/m]`,
`new --harness H --machine M [--model p/m] [--title --cwd --parent] [text]` (harnesses: server, claude-code, codex, acp, dsh;
`--machine` defaults to `m_hub` for `server`), `model <id> <provider/model> [--effort E]`, `migrate <id> --to-machine M
--to-harness H [--to-model p/m] [--cwd]`, `interrupt <id>`, `tools [--machine M]`, `call <machine/tool> '<json>'`,
`decisions <id> [--all]`, `answer <id> D3 A`, `qa <id> [question]`. Most take `--json`. Exit codes: 0 ok, 1 hub/config error, 2 usage.

## hubd
- `hubd pair <code> [--hub URL] [--name N] [--config PATH]`: `POST /api/pair {code, machineName}` -> `{machineId, key}`;
  saves `token` (the machine key) and `machineId` into daemon.json (0600), keeping every other setting. The hub URL
  defaults to daemon.json's, then cli.json's; a missing code is prompted for; `123 456` / `123-456` are accepted. The key is never printed.
- `hubd [run] [-c daemon.json]` loads `~/.config/agent-hub/daemon.json` (the machine key may come from env `AGENT_HUB_TOKEN`):
```json
{ "hubUrl": "https://hub.example.com", "token": "<machine key from hubd pair>", "machineId": "m_mac", "name": "mac",
  "drivers": ["claude-code", "codex", "acp", "dsh"],
  "driverOptions": { "dsh": { "forkRoot": "/Users/me/programs/deepseek-harness" },
                     "claude-code": { "permissionMode": "default" }, "codex": { "approvalPolicy": "untrusted" } },
  "mcpServers": { "chrome-agent": { "command": "node", "args": ["/path/server.js"] } } }
```
  The mirror keeps its checkpoints in `mirror-offsets.json` and short-lived decompressed copies of compressed Codex
  sessions in `cache/`, both next to daemon.json. A `"mirror"` object in daemon.json passes options through, for example
  `{ "maxBacklogBytes": 33554432 }` (bytes the hub socket may hold unsent before the mirror waits; default 16 MiB).
  The `claude-code` and `codex` entries above are optional: without them hub-started turns follow that machine's own
  Claude settings and Codex config.toml (D9 A); with them the machine asks before commands and edits.
  Without `drivers`, it loads claude-code, codex and acp, plus dsh when `driverOptions.dsh` exists or env
  `DSH_FORK_ROOT` / `DSH_SDK_MODULE` / `DSH_JSONRPC_AGENT` is set. Drivers come from `@hub/driver-claude|codex|acp|dsh`
  by dynamic import (falls back to `packages/<name>/src/index.ts`); a missing module, no usable export, or
  `available() === false` skips it with a log line (driver-dsh's line says what is missing). Lookup order: a
  `create*Driver(opts)` factory, then a `default` driver object, then any `*Driver` class.
- `hubd install [--platform darwin|linux|win32] [--user U]` prints a launchd plist, systemd unit or `schtasks` commands; writes nothing.
- `hubd config-path` prints where daemon.json is read from.

## Public API (`src/index.ts`)
`parseHubctl`, `parseModel`, `parseAnswer`, `parseHubd`, `HubClient` (+ `authState`, `login`, `logout`, `lock`,
`pairingCode`), config IO, `pairMachine`, `readLine` / `readSecret`, formatters, install generators, `loadDrivers`,
`instantiateDriver`, `dshConfigured`, `DRIVER_MODULES`, `DEFAULT_DRIVERS`, `runDaemon`.

## Tests
`npx vitest run apps/cli` (65 tests); `npx tsc --noEmit -p apps/cli`. `test/fake-hub.ts` is a real `node:http` server
implementing contract [B] (password, recovery key, TOTP, `X-Hub-Client: cli` session ids, lock state with 423, 429 +
Retry-After, pairing codes, `/api/pair`); `auth.test.ts` and `pair.test.ts` run hubctl/hubd against it with real
`fetch`. Also: arg parsing, config IO (0600, legacy fields), the hidden-input prompt (fake TTY), commands against a
fake fetch, follow/backfill, unit generators, driver loading (incl. the real driver-dsh source).
Manually run (2026-11-26): the real bins against the fake hub (status, login with piped password + TOTP, pair-code,
`hubd pair`, lock, locked error, unlock, logout, wrong password), and `hubd run` with dsh + codex registered
("driver dsh ready"), connecting to a closed port.

## Not done / gaps
- Not run against the real hub server (its auth routes were being built in parallel); written to contract [B].
- No passkey sign-in in the CLI (WebAuthn needs a browser); no TOTP setup, password change or session list/revoke commands.
- `hubd run` under plain strip-only Node (no tsx installed) still fails to load `@hub/daemon` and three drivers (see top).
- `show --follow` does not reconnect after a drop (e.g. the 4001 close on unlock); run it again.
- The generated service units assume the repo checkout path stays fixed.
- tsconfig maps `@hub/protocol` by `paths` because workspace links are not installed. `@hub/driver-dsh` was added to
  `optionalDependencies`; pnpm-lock.yaml is not updated (run `pnpm install`; no external package was added).
