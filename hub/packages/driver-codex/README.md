# @hub/driver-codex

HarnessDriver `'codex'` backed by `codex app-server` (stdio, newline-delimited JSON-RPC 2.0 without the `jsonrpc` header).
Shapes checked against codex-cli 0.146.0 (`codex app-server generate-ts`), and live against the installed 0.146.0
with a ChatGPT login (2026-11-26, see Tests).

## Public API
- `AppServerClient` — spawn (`AppServerClient.spawn({command,args,env})`) or wrap any stdio pair; `initialize(clientInfo)` (sends `initialized`), `request(method, params)`, `notify`, `onNotification`, `setServerRequestHandler` (server->client requests), `close()`. RPC errors reject with `AppServerError`.
- `CodexDriver(opts)` / `createCodexDriver(opts)` (the factory hubd looks for first) implements `HarnessDriver` from `@hub/protocol`:
  - `available()` — spawns + initializes the app-server.
  - `discover()` — `thread/list` with every `sourceKinds` value (cli, vscode, exec, appServer, subAgent*...), paged by `nextCursor`, sorted by `updated_at`; ephemeral threads skipped.
    Then the threads archived in Codex (`archived: true`, D12 B), each reported with `archived: true` after the active
    ones; a thread in both listings counts as active. Archived threads are listed with the full rollout scan at most every
    `archivedScanEveryMs` (default 10 min); in between, Codex's index (`useStateDbOnly`) is merged with the last scan.
    `includeArchived: false` turns this off.
    One entry per thread id: Codex keeps some threads in several rollout files (a continuation starts a new file whose
    `session_meta.history_base` points into the old one; one archived thread here has 3) and lists each. The newest is
    the thread's file; the others come as `extraFiles` (mirrored raw only). The same file name under two folders is one
    file being moved, not a second file.
    Then rollout files on disk that no listed entry points to (`scanFiles`, default on): `sessions/YYYY/MM/DD/` and
    `archived_sessions/` are read for `rollout-*.jsonl[.zst]`, and each unlisted file is described with `thread/read` of
    the id in its name (cached for `archivedScanEveryMs`). On this Mac that found 24 thread-spawn subagent rollouts from
    Codex Desktop that `thread/list` returns under no `sourceKinds` (Nov 26).
  - `runTurn()` — `thread/start` (createNative / no native) or `thread/resume` (once per connection), then `turn/start`.
    A thread archived in Codex is unarchived first when `thread/resume` refuses it (the rollout moves back to
    `sessions/`; the daemon mirror follows it). The PWA says so above the message box.
    Emits `turn_start`, the user message, item events, `turn_end` (same order as the other drivers) with the usage of
    the whole turn. Abort -> `turn/interrupt`. Connection loss -> `turn_end` error. If thread/start gave no rollout path,
    it is read back with `thread/read` after the turn.
  - Approvals: `item/commandExecution/requestApproval` (tool `shell`), `item/fileChange/requestApproval` (`apply_patch`), `item/permissions/requestApproval` (`request_permissions`), legacy `execCommandApproval`/`applyPatchApproval` -> `sink.requestPermission`. The driver does not emit `permission_request`/`permission_response` itself: the daemon's sink emits the request and the hub records the answer (as for every other driver). No `approvalPolicy` by default (D9 A): the machine's config.toml decides.
  - `materialize()` — writes rollout files to `CODEX_HOME/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDThh-mm-ss-<id>.jsonl` (keeps canonical names; otherwise derives the stamp from the `session_meta` timestamp, local time — matches codex's own names on this machine).
  - Extras: `listThreads(params)`, `readThread(id, includeTurns)`, `readEvents(id)` (thread/read -> normalized events), `close()`.
- `appServerEnv(base, extra)` / `PARENT_AGENT_SESSION_ENV`: the app-server gets `process.env` minus a parent Claude Code
  session's variables (`CLAUDECODE`, `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_EFFORT`, ...), then `spawn.env` and `CODEX_HOME`.
  codex writes its shell environment to `CODEX_HOME/shell_snapshots/<thread>.*.sh` (mode 0644); in the live run, started
  from a Claude Code session, those files ended up with lines naming the messaging token and API-key variables.
- Mapping helpers: `mapItemStarted`, `mapItemCompleted`, `threadToEvents`, `toUserInput`, `mapUsage`, `mapTurnUsage`, `mapTurnStatus`, `turnErrorText`, `rolloutTargetPath`.
  `turnErrorText` turns the raw API error JSON that codex puts in `TurnError.message` into `"<message> (<code>)"` for
  `turn_end.error` and the `state` event's detail.

Mapping: agentMessage/plan -> assistant text (falls back to accumulated `item/agentMessage/delta` text); reasoning -> thinking; commandExecution/fileChange/mcpToolCall (`mcp.<server>.<tool>`)/dynamicToolCall/webSearch -> `tool_use` on `item/started`, `tool_result` (role user) on `item/completed`. Deltas are not streamed as events (protocol has no delta kind).
Usage: `inputTokens` includes cached input (OpenAI convention, same as @hub/providers), `cacheReadTokens` = cached part.
A turn's usage = latest `total` − (first `total` − first `last`) over its `thread/tokenUsage/updated` notifications
(`last` alone counted only the final model call; rollout token_count data confirms total[n] − total[n−1] = last[n]).

## Approvals and the user's config
`approvalPolicy` and `sandbox` are passed only when set (daemon.json `driverOptions.codex`); otherwise everything comes from
`CODEX_HOME/config.toml` (owner decision D9 A, Nov 26: hub turns behave as the CLI does on that machine; with
`approval_policy = "never"` they never ask).
With `on-request` the model decides when to ask, so with a config such as `sandbox_mode = "danger-full-access"` commands
run without reaching the hub (inferred from codex semantics, not run live). `'untrusted'` asks for every command codex does
not consider known-safe; the live test uses it with `echo hi > hub-live.txt` (asked, as expected; plain `echo hi` is
probably known-safe and was not tried). The command in the request is the full shell invocation, e.g.
`/bin/zsh -lc 'echo hi > hub-live.txt'`.

## Tests
- `npx vitest run packages/driver-codex` — fake app-server (`test/fake-app-server.mjs`) covers handshake, pagination, new/resumed turns, deltas, approvals allow/deny, interrupt, turn/start failure, multi-call usage, materialize.
- `HUB_LIVE_CODEX=1 HUB_LIVE_TMP=<dir> npx vitest run packages/driver-codex/test/live.test.ts`:
  1. no model calls: initialize + `thread/list` in an empty temp CODEX_HOME;
  2. six model turns with the real CODEX_HOME (it holds the login), each in a fresh temp cwd under `HUB_LIVE_TMP`,
     model `HUB_LIVE_CODEX_MODEL` (default `gpt-5.6-luna`, effort low): new thread ("pong"), resume on a new app-server
     (remembers a word), approval declined (file not written), approval accepted (`echo hi > hub-live.txt` written),
     interrupt of a running 45 s command, `discover()`, then `materialize()` of the rollout under a fresh thread id
     (a machine that never saw it) and `codex exec resume <id>` (answers with the word). Deletes the rollout files of
     its threads afterwards.
- Result 2026-11-26: 8/8 passed in 34 s. The first attempt used `gpt-6-luna`, which the account refused
  (`model_not_in_accessible_catalog`, HTTP 400, no generation); `model/list` on 0.146.0 offers gpt-5.6-sol (default),
  gpt-5.6-terra, gpt-5.6-luna only, while this machine's config.toml sets `model = "gpt-6-astra"` — so a turn without a
  model selection would probably be refused the same way (not run). Interrupt: `turn_end` `interrupted` about 15 ms
  after the abort. The materialized rollout under an id codex had never seen was found and appended to by `codex exec resume`.

## Found live (not fixable here)
- codex compresses idle rollouts to `<name>.jsonl.zst`; `thread/list` still reports the `.jsonl` path. On this machine
  71 of 74 discovered threads had no file at the reported path (the `.zst` sibling exists; codex-cli 0.172.0, Nov 26).
  The daemon mirror reads those through a decompressed copy (packages/daemon README, "Compressed transcripts").
- `thread/list` leaves out archived threads unless asked (`archived: true` returns only those). Listing them with Codex's full
  rollout scan took about 7 s for 1,743 threads on this machine; `useStateDbOnly: true` (Codex's index) about 40 ms, but
  the index lacked 2 of them. `thread/resume` refuses an archived thread ("is archived. Run `codex unarchive`...");
  `thread/unarchive` moves the rollout from `archived_sessions/` back to `sessions/YYYY/MM/DD/` (still `.jsonl.zst`, same
  name) and `thread/archive` moves it back (checked in a scratch CODEX_HOME, Nov 26).
- Threads started through app-server are recorded with source `vscode`, so they show up in the official Codex UIs.
- A codex run refreshes `CODEX_HOME/models_cache.json` and writes `CODEX_HOME/shell_snapshots/<threadId>.*.sh` (left in place by the live test).

## Not done / next
- `ModelSelection.providerId` is not mapped to codex `modelProvider` (only `model`, `effort`; `max` -> `xhigh`). No `model/list` passthrough for the hub's model picker yet.
- No streaming of partial text to the hub (needs a protocol delta event).
- `mcpServer/elicitation/request`, `item/tool/requestUserInput`, `item/tool/call` (dynamic tools) are answered with an error.
- Desktop-app interop via the Codex app's unix socket (`codex app-server proxy`) not wired; `AppServerClient` can wrap any stream so it is a small addition.
- Image `dataRef` blob ids must be resolved by the daemon to a local path or data URL before `runTurn`.
- A `cwd` passed for a later turn on a thread already loaded on this connection is not re-applied (`turn/start` accepts `cwd`; not wired).
- tsconfig maps `@hub/protocol` via `paths` (type-only imports) since workspace links are not installed.

## QA notes
- 2026-11-26 (live round): event order fixed (user message was emitted before `turn_start`); the driver no longer emits
  `permission_request`/`permission_response` (with the daemon's sink every approval appeared twice, and the web UI marked
  only the second one answered); turn usage now covers all model calls; API errors are reported as readable text instead
  of the raw JSON body; the app-server env drops a parent Claude Code session's variables. The order and permission
  fixes ran live; the usage, error-text and env fixes came after the live run and are covered by unit tests (the usage
  formula was also checked against real rollout token_count data).
- 2026-11-25: legacy `execCommandApproval` / `applyPatchApproval` carry `conversationId`, not `threadId`; they are resolved
  by `conversationId`. Legacy deny uses `{ denied: { rejection } }` (or `"abort"` on hub abort). Aborting while an approval
  is pending answers `cancel` (v2) / `abort` (v1). A throwing `sink.requestPermission` becomes a decline. `materialize()`
  does not truncate a local rollout that already contains the sent data plus newer lines.
- Known gap: notifications for spawned subagent threads (different threadId) are not forwarded to the parent turn's sink.
