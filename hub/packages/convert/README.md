# @hub/convert

Native transcript <-> normalized `EventBody` conversion. Pure functions, no I/O except `node:crypto`.
Only `import type` from `@hub/protocol`, so there is no runtime dependency on it.

## Public API
Claude Code JSONL (`~/.claude/projects/<dir>/<session>.jsonl`):
- `parseClaudeLine(line, offset?) -> EventBody[]` stateless, one record. Handles user (text, image, tool_result,
  `isMeta`/`isCompactSummary` -> system), assistant (text, thinking, tool_use, server_tool_use), summary, system
  (compact_boundary, api_error, informational), attachment `queued_command` (mid-turn user input). Ignores
  file-history-snapshot, queue-operation, custom-title (meta only), other attachments, bad/partial lines.
- `parseClaudeLineDetailed(line, offset)` -> `{events: ParsedEvent[], meta, record}`; `ParsedEvent = {body, at, nativeOffset, uuid}`.
- `buildClaudeChain(records, {acrossCompaction=true, includeSidechains=false})` active branch: last chain record is the
  leaf, walk `parentUuid` back (through `logicalParentUuid` at compact boundaries). Rewound/edited branches drop out.
- `claudeTranscriptToEvents(text)` -> `{events, meta: {title, sessionId, cwd, model, version}}` (chain applied).
- `parseClaudeFile(text)`, `claudeMeta(rec)`, `claudeProjectDirName(cwd)`.

Codex rollout JSONL (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`):
- `parseCodexLine(line, offset?)` stateless. `createCodexParser()` stateful (`.line(line, offset)`, `.meta`): tracks model
  from turn_context (emits `model_changed` on change, attaches model to assistant messages), usage from token_count
  onto `turn_end`. Maps task_started/task_complete/turn_aborted -> turn_start/turn_end; message (developer skipped,
  environment_context-like user text -> system), reasoning summary -> thinking, function_call/custom_tool_call/
  local_shell_call/web_search_call -> tool_use, *_output -> tool_result (exit_code / success:false -> isError),
  compaction -> system note. event_msg user_message/agent_message are skipped (duplicates).
- `codexTranscriptToEvents(text)`, `codexMeta(rec)`.

Writers / migration:
- `toClaudeJsonl(events, {sessionId, cwd, version?, gitBranch?, title?, startTime?, uuid?, toolMode?, defaultModel?})`
  minimal Claude transcript: uuid chain, sessionId, cwd, version, monotonic timestamps, custom-title record.
  Guarantees every structured tool_use is followed by a tool_result (synthetic error result if missing); sanitizes ids.
  `toolMode: 'auto'` keeps Claude Code tool names and `mcp__*` structured and renders foreign tools as text.
  Thinking is dropped (no valid signature). Images become `[image <type>]` text.
- `toCodexRolloutJsonl(events, {threadId, cwd, ...})`, `codexRolloutPath(id, date)` best-effort Codex rollout.
- `seedPrompt(events, maxChars=24000, {title?, fromHarness?, ...})` handoff text: recent turns verbatim (~70% of
  budget), older turns one line each (user ask, final answer, tool counts), tool calls condensed, thinking omitted,
  open decisions and dispatched reports listed. Always <= maxChars.

## Tests
`npx vitest run packages/convert` (14 tests, synthetic fixtures in test/fixtures). `npx tsc --noEmit -p packages/convert`.

## Not done / next
- Not verified against the real CLIs: `claude --resume` on `toClaudeJsonl` output and `codex resume` on
  `toCodexRolloutJsonl` output need a live test (gate behind `HUB_LIVE_CLAUDE=1` / `HUB_LIVE_CODEX=1`).
- Image data is not extracted to blobs: `dataRef` is `sha256:<hash>` of the base64 (Claude) or the image URL (Codex);
  the daemon/store should map that to a real blob id.
- Subagent sidechain files (`subagents/agent-*.jsonl`) are parsed by the same functions but not linked to parent threads.
- Claude turn boundaries are not inferred (drivers emit turn_start/turn_end live). ACP transcripts not handled.
- tsconfig maps `@hub/protocol` via `paths` because workspace links were not installed yet.

## QA review (2026-11-25)
Fixed in `toClaudeJsonl`: split tool results (one event per output, as Codex writes them) no longer lose all but the first real result; duplicate/colliding tool ids are made unique and results remapped; history starting with an assistant gets a leading meta user record; `at` timestamps are normalized to ISO UTC before the monotonic check; consecutive tool-only assistant records share a `message.id` so Claude Code merges them into one API turn. `claudeMeta`: a custom-title now wins over a later auto summary. Tests in `test/qa.test.ts`.
Still unverified: output has never been loaded by a real `claude --resume` / `codex resume`.
