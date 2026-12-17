# @hub/driver-acp

`HarnessDriver` with `kind: 'acp'`. It runs any Agent Client Protocol agent over stdio, for example Kimi CLI, OpenCode, Gemini CLI, codex-acp or claude-agent-acp. It uses `@agentclientprotocol/sdk` 2.12 (the `client()` app API).

## Public API
- `new AcpDriver({ agents?, defaultAgent?, defaultCwd?, env?, mcpServers?, discoverTimeoutMs?, onStderr? })`
  - `agents: AcpAgentConfig[]` holds `{ name, command, args?, env? }`. The default is `DEFAULT_ACP_AGENTS`: `kimi acp`, `opencode acp`, `gemini --experimental-acp`, `codex-acp` and `claude-agent-acp`.
  - `NativeRef.agent` names the agent config that a session belongs to.
  - `mcpServers` is passed to every `session/new` and `session/load`. Point it at the hub `/mcp` so ACP agents get every machine's tools.
- `available()` returns true if any configured command is on PATH. `installedAgents()` lists those agents.
- `discover()` initializes each installed agent and calls `session/list` with cursor paging, but only when the agent advertises `sessionCapabilities.list`. Otherwise it returns `[]`.
- `runTurn()` does the following:
  1. Spawns the agent and runs `initialize`, advertising the fs read/write and terminal capabilities.
  2. Opens the session. It calls `session/new` when there is no native id or `createNative` is set. Otherwise it calls `session/load`, or `session/resume` when only resume is supported. If the agent supports neither, it reports a clear error. Updates replayed during load are ignored.
  3. Tries `session/set_config_option` with `configId: 'model'` (best effort), then sends `session/prompt`.
  4. When the signal aborts, sends `session/cancel` and answers pending permission requests with `cancelled`.
  5. Emits `turn_start` first and `turn_end` last. `turn_end` is `completed`, `interrupted` (cancel) or `error`. The stop reasons `refusal` and `max_*` give `completed` with an `error` note.
- `materialize()` always throws. ACP agents keep private session stores, so to move a session, migrate it cross-harness.
- Helpers: `UpdateMapper` (`session/update` to `EventBody`), `toAcpPrompt`, `TerminalManager`, `readTextFile` and `writeTextFile`.

## Event mapping
- Consecutive `agent_message_chunk`, `agent_thought_chunk` and `user_message_chunk` updates are merged into one `message` event, with `text` or `thinking` content.
- `tool_call` produces an assistant `tool_use`, with `name` set to the update's `name ?? title` and `input` set to `rawInput`.
- A `tool_call` or `tool_call_update` with status `completed` or `failed` produces a user `tool_result`, built from the content text, diffs or `rawOutput`. Only one result is emitted per call.
- `plan` and `notice` produce system text messages. All other updates, such as usage, modes, commands and config, are dropped.
- Permission requests call `sink.requestPermission(requestId, tool, input)` and map `allow` to `allow_once`/`allow_always` and deny to `reject_once`/`reject_always`. The driver does not emit `permission_request` or `permission_response` events itself; the sink or daemon is expected to do that.
- The fs and terminal client capabilities are backed by the local fs and `child_process`. Terminal output is truncated from the start to `outputByteLimit`, and terminals are killed when the turn ends.

## Not done / next
- The agent process is spawned per turn and loads the session each time. A long-lived connection pool per session would avoid the replay cost.
- `session/request_permission` cancels an in-flight permission prompt only on abort. There is no timeout.
- Prompt images are sent as text placeholders, because blob resolution is not wired. `usage_update` and cost are not mapped to `turn_end.usage`.
- Model selection depends on the agent exposing a `model` config option. Mode setting, authentication (`authenticate`) and elicitation are not implemented.
- No raw mirroring: ACP has no transcript file, so mirrored ACP threads are only discoverable, not tailed. A `session/load` replay could be used to backfill history.
- Live tests against real agents are not written; gate any future ones behind `HUB_LIVE_ACP=1`.

## Needs install
Nothing new. It uses `@agentclientprotocol/sdk` from the workspace root. `tsconfig.json` maps `@hub/protocol` through `paths` until the workspace links it.

## QA review fixes (2026-11-25)
- Agent process death mid-request now fails the turn with exit code + stderr tail (turn_end status error) instead of a bare "connection closed"; all requests are raced against process exit.
- Abort while connecting / creating / loading the session kills the agent and never sends session/prompt (previously the prompt was sent right after session/cancel).
- Abort during a prompt sends session/cancel; if the agent does not answer within `cancelGraceMs` (default 10000) the process is killed and the turn ends `interrupted`.
- discover() timeouts now kill the hung agent process (previously leaked).
- Known gap: a turn aborted before any session exists returns `native.nativeId === ''`; callers should ignore it.
