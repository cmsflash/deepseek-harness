# @hub/providers

Model adapters with one streaming interface, fetch only (no SDKs).

## Public API
- `createClient(profile: ProviderProfile, apiKey: string, opts?: ClientOptions): ModelClient`
  — throws `CliOnlyProfileError` for `usage: 'cli-only'` profiles (SPEC subscription rule) and for
  unimplemented flavors (`claude-managed-agents`, `openai-agents`).
- `ModelClient.stream(req: StreamRequest): AsyncIterable<StreamEvent>`
  - `StreamRequest { model, system?, messages: ChatMessage[] (role + protocol ContentBlock[]), tools?: {name,description,inputSchema}[], maxTokens?, effort?, temperature?, signal? }`
  - `StreamEvent = text_delta | thinking_delta | tool_use{id,name,input} | done{usage, stopReason, rawStopReason?} | error{message,status?,retryable,aborted?}`
  - Never throws: HTTP errors, stream `error` events, truncated streams and aborts become one final `error` event.
- `collect(stream, onEvent?)` -> `{ content: ContentBlock[] (thinking, text, tool_use...), usage, stopReason, error? }`
- `defaultProfiles()`, `findProfile(id)`, `apiKeyFromEnv(profile, env)`
- `parseSse(body)`, and per-flavor `build*Body` request builders (exported for tests/debugging).
- `ClientOptions { fetch?, resolveImage?(dataRef, mediaType) -> base64, headers?, echoReasoning? }`
  — `resolveImage` is the cross-package hook for blob ids (store); without it images become `[image <id>]` text.

## Flavors
- `anthropic-messages`: POST `{baseUrl}/v1/messages` (or `/messages` if baseUrl ends in `/v1`); text, thinking, tool_use
  via `input_json_delta`; effort -> `thinking.budget_tokens`; consecutive same-role messages merged.
- `openai-responses`: POST `{baseUrl}/responses`, `store:false`, `instructions`, function_call / function_call_output items,
  reasoning summaries as thinking.
- `openai-chat`: POST `{baseUrl}/chat/completions`, `stream_options.include_usage`, tool_calls deltas assembled by index,
  `reasoning_content`/`reasoning` as thinking, tool results as `role:'tool'` messages. Covers DeepSeek, Z.ai API, Kimi API,
  OpenCode Zen/Go, OpenRouter, Ollama.

## Catalog (defaultProfiles)
anthropic, openai, deepseek, zai-api, zai-coding-plan, kimi-api, kimi-code, opencode-zen,
opencode-go, openrouter, ollama-local. Base URLs and model ids carry TODO markers: verify before relying on them.
- Owner decision D1 (B): `zai-coding-plan` and `kimi-code` are `usage: 'any'` with `'server'` in `allowedHarnesses`, and
  carry `riskNote` (exported as `ZAI_CODING_RISK`, `KIMI_CODE_RISK`) for the UI: Z.ai terms list supported tools only and
  name "directly invoking model APIs from your own applications" out of scope (freeze; ban after 3 violations); Kimi Code
  is for coding agents only, 403/429 reported for unlisted clients. No default profile is `cli-only` any more; Claude/ChatGPT
  subscriptions, if added as profiles, must be `cli-only` and stay refused.
- Honest identity: every request sends `user-agent: agent-hub/<HUB_VERSION>` (`USER_AGENT`, set in `postStream`); any
  `User-Agent` in profile or client headers is dropped. Never imitate claude-code, KimiCLI or other clients.
  `HUB_VERSION` must match package.json (a test checks it).

## Not done / next
- Thinking signatures are not in protocol ContentBlock, so Anthropic thinking blocks are dropped on replay (breaks
  interleaved thinking + tool use on Claude with thinking enabled; needs a `signature` field in protocol).
- Anthropic adaptive thinking / `output_config.effort` for newer models; prompt caching (`cache_control`).
- Provider-specific knobs: Z.ai `thinking`, DeepSeek reasoner switch, OpenRouter routing, Zen per-model flavor
  (Zen serves GPT via /responses and Claude via /messages; profile currently openai-chat only).
- Retries/backoff (caller decides via `retryable`), model listing endpoints, cost computation.
- No live tests; unit tests use a local HTTP server with canned SSE (`test/providers.test.ts`).
- tsconfig maps `@hub/protocol` via `paths` because the workspace link is not installed yet.

## QA review fixes (2026-11-25)
- Anthropic: thinking is turned off while a tool loop is in progress (thinking blocks are dropped for lack of a signature, and the API rejects a tool loop whose assistant turn has no thinking block). tool_result blocks are moved to the front of user messages.
- Every adapter: a failure while building the body (such as `resolveImage` throwing) now yields an `error` event instead of throwing. An abort reports `aborted: true` even when a custom fetch ignores the signal.
- openai-chat: tool_call deltas that have no `index` are matched by id. `finish_reason: stop` together with tool calls maps to `tool_use`. Assistant turns that hold only thinking are skipped.
- openai-responses: function calls that never got `output_item.done` are emitted at `response.completed`.
- Still open: thinking signatures need a protocol field to keep thinking on across tool loops.
