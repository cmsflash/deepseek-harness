# @hub/driver-claude

HarnessDriver `claude-code` for the daemon. Runs native Claude Code sessions through
`@anthropic-ai/claude-agent-sdk` `query()` using the installed `claude` binary, so turns are billed to
whatever that CLI is logged into (subscription or API key) and the session JSONL is the official one.
Checked live against Claude Code 2.1.332 + Agent SDK 0.3.332 (2026-11-26, see Tests).

## Public API
- `new ClaudeCodeDriver({ queryFn?, configDir?, claudePath?, env?, permissionMode? })` / `createClaudeDriver()` — implements `HarnessDriver`.
  - `runTurn`: `resume: nativeId` (existing) or `sessionId: <uuid>` (new / `createNative`), `cwd`, `model`, `effort`,
    `pathToClaudeCodeExecutable`, `systemPrompt: {type:'preset', preset:'claude_code'}`, default settingSources,
    `permissionMode` (unset by default: the machine's settings decide, see below), `canUseTool` -> `sink.requestPermission(toolUseID, tool, input)`
    (the sink emits permission_request; the hub records permission_response), `abortController` tied to `signal`.
    Emits turn_start, the user message, assistant messages (text/thinking/tool_use), tool_result user messages,
    turn_end with usage/cost. Subagent (sidechain) traffic is not emitted; it stays in the native transcript.
    Returns `native.cwd` = the real path the CLI ran in and `native.path` = the transcript the CLI wrote.
    `usage.costUsd` is this turn's cost: a resumed query's `total_cost_usd` is the session's running total (the CLI
    restores it from the transcript's last `cost-state` line), so the saved total read before the turn is subtracted.
- `savedCostUsd(path)`: `totalCostUSD` of the last `cost-state` line (backward scan, matches a full parse on 8 real
  transcripts up to 277 MB).
  - `discover()`: scans `<configDir>/projects/*/*.jsonl` (configDir = `CLAUDE_CONFIG_DIR` or `~/.claude`), reading only
    64 KB head + 64 KB tail. Title = last `custom-title`, else `summary`, else first real user line. updatedAt = mtime.
    Each session's subagent transcripts (`<id>/subagents/**/*.jsonl`: `agent-*.jsonl` and workflow `journal.jsonl`) come
    as `extraFiles` named `subagents/...`, the names `materialize()` writes back (467 files, 590 MB on the owner's Mac,
    Nov 26). The daemon mirrors them raw only. The `.meta.json` / `.prefix.json` / `custom-title.json` files next to
    them are not JSONL and are not mirrored.
  - `materialize()`: writes `<configDir>/projects/<encodeCwd(realCwd(cwd))>/<id>.jsonl`; files named `subagents/...` go to
    `<id>/subagents/...` (matches the real layout). Rewrites the `cwd` field when the target cwd differs. Rejects traversal.
  - `projectDirFor(cwd)`: the project dir the CLI uses for `cwd`.
- `encodeCwd(cwd)`: Claude Code's project-dir name: every non-alphanumeric char -> `-`; a name over 200 chars is cut to
  200 and suffixed `-<base36 of |31-hash(cwd)|>` (read from the 2.1.332 CLI, confirmed by the live test).
- `realCwd(cwd)`: symlink-resolved path (what the CLI records: `/tmp/x` is `/private/tmp/x` on macOS); unknown paths unchanged.
- `cliEnv(base, extra)` and `PARENT_SESSION_ENV`: the env handed to the CLI is `process.env` minus the variables a running
  Claude Code session sets for its children (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`,
  `CLAUDE_EFFORT`, `CLAUDE_CODE_MESSAGING_SOCKET`/`_TOKEN`, `CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH`, ...), then `opts.env`
  and `CLAUDE_CONFIG_DIR`. Matters when the daemon is started from inside a Claude Code session.
- `resolveClaudeBinary()`, `desktopOpenCommand(id)` -> `['claude','--desktop','--resume',id]`, `cliResumeCommand(id)`,
  `mapSdkMessage(msg, state, model)`, `sessionMetaFromText(head, tail)`, `rewriteCwd()`.
- Local interface `QueryFn` / `ClaudeQueryOptions` / `ClaudePermissionMode`: minimal view of SDK `query()` so tests inject a fake.

### Permission mode
`permissionMode` is unset by default (owner decision D9 A, Nov 26): the CLI chooses as `claude -p` does on that machine,
from the settings' `permissions.defaultMode`, else Claude Code's own default (`'auto'` where available, in which a
classifier approves or asks). Whatever the chosen mode asks goes to `sink.requestPermission`. Set
`driverOptions["claude-code"].permissionMode` in daemon.json (e.g. `"default"`) to make that machine ask for every call its
settings do not allow. On this machine the CLI picked `'default'` for every model when unset (probe of the initialize
response, no model call). `'bypassPermissions'` also sets
`allowDangerouslySkipPermissions`. The live test asks for `echo hi > hub-live.txt` rather than plain `echo hi` because the
CLI may auto-allow read-only commands without asking (assumed, not run live); the redirect did reach the sink.

## Tests
- `npx vitest run packages/driver-claude` — unit tests with a fake `query()` (no CLI, no network).
- `HUB_LIVE_CLAUDE=1 HUB_LIVE_TMP=<dir> npx vitest run packages/driver-claude/test/live.test.ts` — the real CLI with the
  real config dir (it holds the login), every turn in a fresh temp cwd under `HUB_LIVE_TMP` (default `os.tmpdir()`), model
  `HUB_LIVE_CLAUDE_MODEL` (default `haiku`, effort low). Six turns: new session ("pong"), resume (remembers a word), Bash
  denied (not run), Bash allowed (`echo hi > hub-live.txt` written), interrupt of a running 45 s command, then
  `discover()` and `materialize()` into another cwd followed by `claude -p --resume <id>` (answers with the word).
  The temp cwds are > 200 chars (hashed project dirs) and turn 1 is given the `/tmp/...` symlink form.
  Afterwards it deletes the two temp project dirs it created; other per-session files are listed, not deleted.
- Result 2026-11-26: 7/7 passed in 26 s (the CLI's running total after turn 4 was $0.013 API-equivalent, billed to the
  subscription; turn 5 and the CLI resume report none). Observed: init `permissionMode` `default`, model
  `claude-haiku-5-5`, `cwd` the real `/private/tmp/...` path although `/tmp/...` was passed; interrupt ended the turn
  about 2 s after the abort (the SDK ends stdin, then SIGTERMs the CLI after 2 s); the transcript left by the interrupted
  turn (tool_use without tool_result) was resumed by the official CLI without error.

## Behaviour seen in 2.1.332 transcripts
- Line types in an SDK session: `session-owner`, `queue-operation`, `attachment`, `user`, `last-prompt`,
  `file-history-snapshot`, `atis-latch`, `api-request-shape`, `api-request-blob`, `api-request`, `assistant`, `cost-state`,
  `mode`, `tools-used`. No `summary` / `custom-title` line was written, so titles come from the first user line.
- The CLI also creates `projects/<dir>/memory/` and `~/.claude/session-env/<sessionId>/` (SessionStart hook output) per session.
- `usage.inputTokens` is the API's `input_tokens` (excludes cache reads and cache writes); `costUsd` covers everything.

## Not done
- Image input blocks become a `[image <blobId>]` text placeholder (no blob fetch).
- No partial/streaming deltas (`includePartialMessages`) — whole assistant messages only.
- Interrupt aborts the SDK query (process kill after 2 s), not the SDK's graceful `interrupt()` control request.
- Desktop interop is only the command; no live attach to a running desktop session.
- Typecheck uses a `paths` mapping to `../protocol/src` because `@hub/protocol` is not linked in node_modules.

## QA notes
- 2026-11-26 (live round): fixed `encodeCwd` for paths whose name exceeds 200 chars (the CLI hashes them; the old
  encoding pointed at a dir that does not exist); `runTurn` / `materialize` now use the real path of the cwd (a symlinked
  cwd such as `/tmp/...` or a linked Drive folder gave a transcript path the CLI never wrote, so the daemon could not
  stat or tail it); the permission mode is left to the machine's settings unless configured (D9 A); the parent-session env is scrubbed; `turn_end`
  cost is per turn (it was the session's running total on every resumed turn: 0.0045, 0.0084, 0.0107, 0.0128 live).
  The per-turn cost fix was made after the live run and is covered by unit tests, not re-run live.
- 2026-11-25: a non-UUID `native.nativeId` with `createNative` falls back to a fresh UUID; an interrupt while
  `sink.requestPermission` is pending resolves to deny; `materialize` keeps a diverged local transcript as
  `<id>.jsonl.bak-<ms>` (pure appends overwrite in place); legacy top-level `agent-*.jsonl` sidechains are not discovered.
- Caller contract: when `native.cwd` differs from the target cwd, `rewriteCwd` changes line lengths, so byte offsets of the
  written file differ from the hub's RawChunk offsets. After materialize the daemon must restart tailing at the new file size.
- Gaps: `system` init messages emit no event; titles are lost when the first user line is longer than 64 KB;
  `exports.default` points at `dist/` (same as protocol), so runtime import needs a build or a source-resolving loader.
