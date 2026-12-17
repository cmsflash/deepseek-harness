# @hub/runtime

Server-thread agent loop: `ServerRuntime` implements `HarnessDriver` with `kind: 'server'`.

## What works (tested, `test/runtime.test.ts`, fake ModelClient)
- `runTurn({ threadId, input, model?, cwd?, sink, signal })`: loads prior events via `ThreadHistory`, builds chat
  messages, calls the model, executes `tool_use`s, loops until a reply has no tool calls (cap `maxIterations`, default 40).
- Emits protocol events through `TurnSink`: `turn_start`, the user `message` (disable with `emitUserMessage:false`
  if the hub already appended it), one assistant `message` per model call (thinking + text + tool_use, tool_use `name`
  is the hub address, `machineId` set), a user `message` with `tool_result`s, `model_changed`, `report_spawned`,
  `decision`, `qa`, and `turn_end` (`completed | interrupted | error`, summed `usage`).
- Per-turn model swap: `args.model` ?? last model in history (`turn_start`/`model_changed`/message.model) ?? `defaultModel`.
- Refuses providers with `usage: 'cli-only'` (Claude/ChatGPT subscriptions) or `allowedHarnesses` without `'server'` (turn_end error, no model call).
  Per D1 (B) the Z.ai GLM Coding Plan and Kimi Code plan profiles are `usage: 'any'` with a `riskNote` and run normally (tested);
  the runtime does not display `riskNote`, the UI should.
- Tool names sanitized for providers (`m_mac/shell.exec` <-> `m_mac__shell_exec`), collision-safe and <= 64 chars (`ToolNameMap`).
- Permission gate: tools with `dangerous: true` (or `needsPermission()` true) go through `sink.requestPermission`;
  denial becomes an error `tool_result`. The runtime does NOT emit `permission_request/response` events itself; the sink (hub) records them.
- Built-in hub tools (offered only when the dependency is configured): `hub/dispatch_report`, `hub/message_report`
  (`ReportDispatcher`), `hub/raise_decision`, `hub/ask_qa` (`DecisionSink`, which assigns D/Q numbers). Decisions are non-blocking.
- History repair: merges same-role messages, synthesizes error results for dangling tool_use (interrupted turns),
  drops orphan tool_results, surfaces `report_update` and answered decisions/Q&A as user notes, system messages appended to the system prompt.
- Interrupt via `signal`; model `error` events and thrown errors end the turn with `status: 'error'`.

## Interfaces defined here (exported from `src/interfaces.ts`)
`ModelClient` / `ModelRequest` / `ModelStreamEvent` (should match @hub/providers: `text_delta | thinking_delta | tool_use | done | error`),
`ProviderRegistry { getProfile(id); clientFor(profile) }`, `ThreadHistory { load(threadId) }`,
`ToolRouter { list(); call(addr, input, ctx) }`, `ReportDispatcher { dispatch(); message() }`, `DecisionSink { raiseDecision(); askQa() }`.

## Stubbed / not done
- Compaction is a stub (`compactMessages`: drops oldest messages past a char budget, no summarization).
- No live token streaming event in protocol; use the `onDelta` option hook.
- `discover()` returns []; `materialize()` throws (server threads have no native files).
- Protocol's `NativeRef.harness` excludes `'server'`, so `runTurn` returns a cast `{harness:'server', nativeId: threadId}`;
  threadId comes from the extra `args.threadId` (falls back to `native.nativeId`). Lead may want `threadId` in `HarnessDriver.runTurn`.
- Image blocks are passed through as-is (blob `dataRef` resolution is the provider adapter's job).
- Thinking signatures from providers are not kept (Anthropic extended-thinking replay may need them).

## Needs install
Nothing new. `node_modules/@hub/protocol` is a local symlink to `../protocol` (what `pnpm install` would create).

## QA review (21:40)
Fixed: provider stream `error` events from @hub/providers (`{message}`) were ignored, so failed calls ended as `completed`;
a refused turn (cli-only / unknown provider / no model) dropped the user's input — it is now emitted right after `turn_start`;
history-load or `tools.list()` failures no longer leave a turn without `turn_end`; remote tools named `hub/...` can no longer
shadow built-ins; compaction inside a tool loop no longer drops the current prompt or orphans tool_results; tool_results are
moved to the front of their user message when a note (report_update) lands between tool_use and result. 8 regression tests.
Still open: no retry on `retryable` errors; permission_request/response events are left to the TurnSink implementation;
thinking signatures are not preserved; compaction is a drop-oldest stub.
