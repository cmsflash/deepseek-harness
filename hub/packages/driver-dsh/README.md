# @hub/driver-dsh

`HarnessDriver` with `kind: 'dsh'` for DeepSeek Harness (DSH), Zhuoran's fork at `~/programs/deepseek-harness`.
It runs DSH's stdio JSON-RPC runtime (`packages/examples/jsonrpc-demo/lib/bin.js`) through the fork's own TypeScript
SDK client (`HarnessClient` from `packages/sdk/client/lib/index.js`). Native refs are `{harness: 'dsh', nativeId: <DSH session id>, cwd, path?}`.

## Setup (daemon.json)
```json
{ "driverOptions": { "dsh": { "forkRoot": "/Users/me/programs/deepseek-harness" } } }
```
hubd registers the driver when `driverOptions.dsh` exists (even `{}`) or env `DSH_FORK_ROOT` / `DSH_SDK_MODULE` /
`DSH_JSONRPC_AGENT` is set. The fork must be built (`pnpm run build` there; `lib/` outputs exist today).
`createDshDriver(opts)` / `new DshDriver(opts)`. Options (all optional):

| option | default | meaning |
|---|---|---|
| `forkRoot` | env `DSH_FORK_ROOT`, else derived from `sdkModule` or the agent bin path | the fork checkout |
| `sdkModule` | `<fork>/packages/sdk/client/lib/index.js` | env `DSH_SDK_MODULE` wins |
| `command` | `<fork>/packages/examples/jsonrpc-demo/lib/bin.js` | env `DSH_JSONRPC_AGENT` wins; a `.js` path runs under this node, anything else is executed |
| `args` | `[bin, cordis.yml]` | full argv, used verbatim |
| `cordisConfig` | generated `<stateDir>/cordis.yml` | env `DSH_CORDIS_CONFIG`; your own file implies `protocol: 'sdk'` |
| `protocol` | `'bridge'` | `'sdk'` = the stock `dsh-sdk-jsonrpc-server` (see limits below) |
| `sessionRoot` | env `DSH_SESSION_ROOT`, else `$DSH_HOME/sessions` = `~/.dsh/sessions` | the same root the `dsh` product CLI writes, so sessions are shared both ways |
| `compression` | `'zstd'` (what the product CLI writes) | `'none'` = line-readable `.jsonl`; then `native.path` is reported so the daemon mirror can tail it |
| `stateDir` | `<agent-hub config dir>/dsh` | holds the generated cordis.yml and is the child's working dir (a `.env` there is loaded by the child; a project's `.env` never is) |
| `env`, `inheritEnv` | inherit | child env = daemon env minus `AGENT_HUB_*` (the machine key must not reach DSH's bash tool), plus `env`, plus `DSH_CWD` |
| `providerMap` | `{deepseek: 'deepseek-official'}` | hub `providerId` -> DSH route; unmapped ids pass through |
| `piAiProviders` | none | mounts `dsh-llm-pi-ai` with these routes, e.g. `{"openrouter": {"apiKeyEnv": "OPENROUTER_API_KEY"}}` |
| `askTools` | `["bash","write","edit"]` | tools that wait for the hub user's approval; `[]` never asks, `"all"` |
| `persona`, `maxTokens`, `defaultModel` (`deepseek/deepseek-v4-flash`), `defaultCwd` (home), `idleMs` (30 min), `cancelGraceMs` (10 s) | | |

`available()` checks files only (SDK module, bin, fork plugins resolvable) and leaves the reasons in `driver.missing`, which hubd logs.

## How it runs
- One child per tool working directory (DSH configures bash/fs cwd per process via `DSH_CWD`); every session in that
  cwd shares it. Children close after `idleMs` without turns; sessions stay on disk and resume later.
- The generated cordis.yml mirrors the fork's `examples/jsonrpc-agent/cordis.yml` (unattended coding agent: bash,
  read/write/edit, subagent, todo_write, JSONL persistence, compaction) with three changes: `bridge/hub-bridge.js`
  replaces `dsh-sdk-jsonrpc-server`, `dsh-user-approval` is mounted, and the session root/encoding come from options.
  Plugins are named by absolute file URLs resolved inside the fork's `examples/` workspace, so the file lives outside
  the fork and nothing in the fork is written.
- A turn: subscribe, `session/prompt`, wait for the `agent/inbox/spliced` receipt carrying the returned `messageId`,
  map events until `session.status idle` for that session (the same interval the SDK's `run()` uses).

## Bridge protocol (`bridge/hub-bridge.js`, a plain-JS Cordis plugin)
Same newline JSON-RPC as the stock server, so `HarnessClient` drives it; `initialize` answers
`serverInfo.name = 'agent-hub-dsh-bridge'` (the driver refuses any other name in bridge mode). Added:
- `session/prompt {sessionId, contentBlocks, provider?, model?, maxTokens?, cwd?}` -> `{messageId, mode: created|live|resumed, path?}`.
  Not live but persisted -> `ctx.agents.resume`; another route on a live idle session -> dispose + resume on the new
  route (per-turn model swap). `path` is `sessionPersistence.locate()`.
- `session/cancel` (`agent.cancel({kind:'user'})`), `session/close`, `session/list` (`sessionPersistence.list()` + live ids), `approval/respond {requestId, allow}`.
- Notifications `approval.requested {requestId, sessionId, rootSessionId, toolName, callId?, reason?, input?}` and `approval.withdrawn`.
- `idle` for an owned session is sent only after `ctx.sessions.flush` (bounded 5 s), so a finished turn is on disk.

## Approvals: what DSH has
- The stock SDK JSON-RPC wire has **no approval path**: the server never sends server->client requests, the client
  registers no request handler (`sdk/protocol` and `sdk/client` READMEs say so), and `examples/jsonrpc-agent` does
  not even mount `dsh-user-approval`, so any `ask` decision there is denied ("requires approval (not yet supported)").
- What exists in DSH: the in-process seam `ctx.approval.request()` (`dsh-user-approval`) with the `approval/request`
  waterfall answerers and the log-only `approval/asked` / `approval/decided` audit pair; `tools/pre-execute` can return
  `ask`; the ACP bridge (`dsh-acp`) answers via ACP `session/request_permission` (allow-once / reject-once); the Web
  host (`dsh-host-apiproxy`) answers via `approval/requested` mux frames + `POST /api/respond`.
- This driver uses that seam: the bridge's `tools/pre-execute` gate turns an `allow` for an `askTools` tool into `ask`
  (other policies' decisions are kept), and its `approval/request` answerer forwards to the hub
  (`sink.requestPermission(requestId, toolName, parsedArguments)`); the answer goes back as `approval/respond` and the
  tool runs only on `allowed-once`. A denied tool reaches the model as `the user rejected tool "bash"`. DSH has no
  note channel, so the hub user's note is not shown to the model. Subagent tool calls route to the root session's turn.

## Sessions
- Durable: `dsh-session-persistence-jsonl`, `<root>/--<cwd>--/<id>/session.jsonl.zstd` (or `.jsonl`), header line first.
- Resume across processes works only through the bridge. The stock server calls `ctx.agents.create` for an unknown
  id, which for a persisted id fails: `turn/end {reason: error, "session ... already has a persisted log on disk that
  does not match this live session (id collision)"}` (reproduced against the real child).
- `discover()` scans the session root itself (no child): header frame/line, title = last `session/title` event, else the
  first user prompt; subagent sessions (`parentSession`) are skipped; `updatedAt` = file mtime; results are cached by
  size+mtime. Node's zstd decoder stops after the first frame, so `sessions.ts` splits frames (RFC 8878 headers).
  zstd logs are listed without `path` (not line-tailable); raw `.jsonl` logs carry `path`.

## Event mapping (`mapper.ts`)
`assistant/message` -> assistant message (`reasoning` -> thinking, `text`, `tool-call` -> tool_use with `arguments`
JSON-parsed, raw string kept if invalid); `tool/result` -> user `tool_result` per `tool-result` block (text joined,
`isError` kept). `turn/end` reasons: completed; max-tokens -> completed + error `max-tokens`; aborted/interrupted ->
interrupted; error -> error with `reason.error.message`; blocked -> error. Usage = sum of `assistant/message.data.usage`
(disjoint counts: inputTokens, outputTokens, cacheReadTokens). Turn/step markers, chunks, prompt echoes, titles,
request headers and approval audit events are not mapped. `parseDshLine(line)` maps stored log lines (also user
prompts and turn markers) for a mirror converter; it is exported but not wired into the daemon.

## Credentials
DSH's `llm-deepseek` reads `DEEPSEEK_API_KEY` (optional `DEEPSEEK_BASE_URL`) from the child env; with
`dsh-credentials-local` (product CLI only) also `~/.dsh/.credentials.yaml`, `<cwd>/.env`, `~/.dsh/.env`. On this Mac
(2026-11-26) none of those hold a DeepSeek key; `OPENROUTER_API_KEY` is set in the environment and works through
`piAiProviders: {openrouter: {apiKeyEnv: 'OPENROUTER_API_KEY'}}` with model `openrouter` / `deepseek/deepseek-v4-flash`.
To use DeepSeek directly: export `DEEPSEEK_API_KEY` for hubd, or put it in `<stateDir>/.env`.

## Tests
- `npx vitest run packages/driver-dsh` (unit, no child): mapper with captured real shapes, zstd frames and the session
  scanner, config/env/cordis.yml generation, the driver over a fake `HarnessClient` (route, events, usage, approvals,
  withdrawal, cancel, kill after grace, stock mode, errors, discover), the bridge with a fake Cordis context (create /
  live / resume / route swap, cancel/close/list, gate, answerer, abort, flush ordering, JSON-RPC framing, shutdown).
- `HUB_DSH_E2E=1` (`test/e2e.test.ts`): the real child, generated config and bridge against a local fake
  OpenAI-compatible server, no key: approval allow and deny, live continuation, resume in a new child with history,
  interrupt of a hanging call, model swap, discover, raw `.jsonl` path and durability.
- `HUB_LIVE_DSH=1` (`test/live.test.ts`): one real turn, "Reply with the word pong", via `DEEPSEEK_API_KEY` or else
  `OPENROUTER_API_KEY`.

## Verified vs assumed
- Verified by running (2026-11-26, fork b150a551b8): everything in the e2e list above; the live test once via OpenRouter
  (`status=completed`, text `pong`, 1787 input / 4 output tokens); the stock server's cross-process collision; that
  the idle flush is needed (without it the last message was not on disk at turn end); hubd loading this driver.
- Verified by reading source: wire types, `SessionEventMap`, `ContentBlock`, `TurnEndReason`, the approval seam, persistence layout.
- Not verified: subagent approvals end to end (unit-tested only), images, compaction during a hub turn, Windows.

## Not done / limits
- `materialize()` throws: same-harness migration of a dsh thread needs a bridge import method (write a session log
  through `sessionPersistence`), not done.
- zstd sessions (the default) are not mirrored as raw chunks; with `compression: 'none'` the daemon mirror could tail
  them, but its converter only knows claude/codex lines (see `parseDshLine`).
- Stock `protocol: 'sdk'`: one child per session, no resume after that child exits, abort kills the child, no approvals.
- Reasoning effort is not passed (DSH AgentOptions has only provider/model/maxTokens; effort is per request in DSH).
- A child serves one cwd; a turn whose `cwd` does not exist fails before spawning.
- Two processes writing one session (hub child and a `dsh` web UI with the same session open) is unsafe in DSH; not guarded.
- The bridge depends on DSH internals (`ctx.agents.create/resume`, `sessionPersistence`, `sessions.flush`, waterfall
  names). The fork is pre-release; if those change, the e2e test is the check.
