// @hub/protocol — the one shared contract between hub, daemons, runtimes and clients.
// Every other package imports types from here. Change it only with the SPEC.

// ---------- identities ----------
export type MachineId = string // "m_<slug>"; the hub server itself is machine "m_hub"
export type ThreadId = string // hub id "t_<ulid>"
export type EventSeq = number // per-thread, starts at 1, gapless

export const HUB_MACHINE_ID: MachineId = 'm_hub'

// Which agent runs the thread.
export type HarnessKind =
  | 'server' // hub-owned agent loop (packages/runtime), model swappable per turn
  | 'claude-code' // native Claude Code session (JSONL under ~/.claude/projects)
  | 'codex' // native Codex thread (rollout JSONL under ~/.codex/sessions)
  | 'acp' // any ACP agent (Kimi CLI, OpenCode, Gemini CLI, ...)
  | 'dsh' // DeepSeek Harness (Zhuoran's fork) via its TS SDK / JSON-RPC child; also used for raw-API server threads

export interface NativeRef {
  harness: Exclude<HarnessKind, 'server'>
  nativeId: string // Claude session uuid / Codex thread id / ACP session id
  cwd?: string
  path?: string // absolute transcript path on the owning machine
  agent?: string // for acp: agent command name, e.g. "kimi", "opencode"
}

export type ThreadState = 'idle' | 'running' | 'waiting_input' | 'queued' | 'offline' | 'archived' | 'error'

export interface Thread {
  id: ThreadId
  title: string
  harness: HarnessKind
  machineId: MachineId // where it runs now ("m_hub" for server threads or server-hosted natives)
  native?: NativeRef
  model?: ModelSelection // current model (server threads: swappable per turn)
  parentId?: ThreadId // Manager thread when this is a Report (thread-organization style)
  reportsTo?: ThreadId | 'HUMAN'
  state: ThreadState
  origin: 'hub' | 'mirrored' // mirrored = discovered from an official app/CLI
  lastSeq: EventSeq
  createdAt: string // ISO
  updatedAt: string // when the hub last changed the thread (for a mirrored thread, also when its history was uploaded)
  migratedFrom?: { threadId: ThreadId; harness: HarnessKind; machineId: MachineId; atSeq: EventSeq }[]
  // Archived in its native app (Codex keeps such sessions in ~/.codex/archived_sessions). Mirrored like the others and
  // listed apart (owner decision D12 B). Not the same as state 'archived' (a thread that migrated away).
  archived?: boolean
  // Last activity in the native session (mirrored threads: reported by discovery; also set when a message is posted
  // from the hub). Lists are ordered by `activityAt ?? updatedAt`.
  activityAt?: string
}

// ---------- models & providers ----------
export type ApiFlavor = 'anthropic-messages' | 'openai-responses' | 'openai-chat' | 'claude-managed-agents' | 'openai-agents'

export interface ProviderProfile {
  id: string // "anthropic", "openai", "zai-coding", "kimi-code", "opencode-go", "deepseek", ...
  label: string
  api: ApiFlavor
  baseUrl: string
  apiKeyEnv?: string // name of env var / secret holding the key on whichever host uses it
  // How the plan may be used. 'any' = direct API pricing; 'cli-only' = only inside the
  // listed official CLIs on a machine (subscription terms), never called by the hub loop.
  usage: 'any' | 'cli-only'
  allowedHarnesses?: HarnessKind[]
  models: string[]
  headers?: Record<string, string>
  riskNote?: string // shown in the UI, e.g. plan terms that do not list this client (owner chose D1 (B))
}

export interface ModelSelection {
  providerId: string
  model: string
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
}

// ---------- normalized events (the hub's per-thread append-only log) ----------
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'image'; mediaType: string; dataRef: string } // dataRef = blob id
  | { type: 'tool_use'; id: string; name: string; input: unknown; machineId?: MachineId }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean }

export type EventBody =
  | { kind: 'message'; role: 'user' | 'assistant' | 'system'; content: ContentBlock[]; model?: ModelSelection }
  | { kind: 'turn_start'; turnId: string; model?: ModelSelection }
  | { kind: 'turn_end'; turnId: string; status: 'completed' | 'interrupted' | 'error'; error?: string; usage?: Usage }
  | { kind: 'state'; state: ThreadState; detail?: string }
  | { kind: 'model_changed'; model: ModelSelection }
  | { kind: 'permission_request'; requestId: string; tool: string; input: unknown }
  | { kind: 'permission_response'; requestId: string; allow: boolean; note?: string }
  | { kind: 'decision'; decision: Decision } // upsert of a D-item
  | { kind: 'qa'; qa: QAItem } // upsert of a Q-item
  | { kind: 'report_spawned'; childId: ThreadId; brief: string }
  | { kind: 'report_update'; childId: ThreadId; text: string; done: boolean }
  | { kind: 'migrated'; to: { threadId: ThreadId; harness: HarnessKind; machineId: MachineId } }
  | { kind: 'native_raw'; lines: number } // marker: N raw native lines were mirrored (see RawChunk)

export interface Usage { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; costUsd?: number }

export interface ThreadEvent {
  threadId: ThreadId
  seq: EventSeq
  at: string // ISO
  body: EventBody
  nativeOffset?: number // byte offset in the native file this event came from (mirrored threads)
}

// Raw native lines, stored verbatim so a native file can be re-materialized anywhere.
export interface RawChunk {
  threadId: ThreadId
  file: string // relative name: "<session>.jsonl" or "subagents/agent-x.jsonl" or rollout name
  startOffset: number // byte offset of the first byte of `data` in the native file
  data: string // complete lines only, utf8, each ending with "\n"
}

// ---------- decisions & Q&A (from Zhuoran's decisions-md convention) ----------
export interface DecisionOption { key: string; text: string; draftReply?: string } // key "A","B",...
export interface Decision {
  threadId: ThreadId
  number: number // D<n>, per thread, never reused
  title: string
  context: string // markdown
  options: DecisionOption[] // at least two
  recommendation?: string // option key + one sentence
  status: 'open' | 'decided' | 'dropped' | 'moot'
  answer?: string // his words verbatim
  followUps?: { q: string; a?: string; at: string }[]
  createdAt: string
  decidedAt?: string
}
export interface QAItem {
  threadId: ThreadId
  number: string // "3" or "3.1"
  question: string // verbatim
  answer?: string
  dispatchedTo?: ThreadId // "Dispatched to <thread>" placeholder
  at: string
  dropped?: boolean
}

// ---------- machines, tools ----------
export interface MachineInfo {
  id: MachineId
  name: string
  os: 'darwin' | 'linux' | 'win32' | 'other'
  online: boolean
  lastSeen: string
  harnesses: HarnessKind[] // which native harnesses are installed
  tools: ToolDescriptor[] // local tools this machine offers to any thread
  daemonVersion: string
}

export interface ToolDescriptor {
  name: string // globally addressed as "<machineId>/<name>", e.g. "m_mac/shell.exec", "m_mac/mcp.chrome-agent.navigate"
  description: string
  inputSchema: unknown // JSON Schema
  source: 'builtin' | 'mcp'
  mcpServer?: string
  dangerous?: boolean // needs a permission grant
}

// ---------- wire: daemon <-> hub (one WebSocket per daemon, JSON frames) ----------
// The daemon connects OUT to wss://hub/daemon with header Authorization: Bearer <machine token>.
export type DaemonToHub =
  | { t: 'hello'; machine: Omit<MachineInfo, 'online' | 'lastSeen'>; resume?: { [threadId: string]: EventSeq } }
  // archived: the session is archived in its native app (Codex); sent as a boolean by daemons from D12 on
  | { t: 'native_discovered'; native: NativeRef; title: string; updatedAt: string; archived?: boolean; threadId?: ThreadId }
  | { t: 'raw'; chunk: RawChunk }
  // hub assigns seq. `key` (round 4) is an idempotency key unique within the thread, e.g. "<file>@<byteOffset>#<n>"
  // for mirrored lines or "<reqId>#<n>" for turn events; the hub drops events whose key it already stored.
  | { t: 'events'; threadId: ThreadId; events: (Omit<ThreadEvent, 'seq' | 'threadId'> & { key?: string })[] }
  | { t: 'tool_result'; callId: string; ok: boolean; output?: unknown; error?: string }
  | { t: 'ack'; reqId: string; ok: boolean; error?: string; data?: unknown }
  | { t: 'materialized'; reqId: string; native: NativeRef }
  | { t: 'pong' }

export type HubToDaemon =
  // rawEnds (round 4): the hub's stored end offset per bound thread and file, so the daemon resumes tailing there.
  | { t: 'welcome'; machineId: MachineId; hubVersion: string; rawEnds?: { [threadId: string]: { [file: string]: number } } }
  // raw_ack (round 4): sent after a `raw` chunk is stored (or found duplicate). The daemon checkpoints a file's
  // offset only up to the highest acked endOffset; unacked chunks are resent after reconnect.
  | { t: 'raw_ack'; threadId: ThreadId; file: string; endOffset: number }
  // raw_nack (round 4): chunk rejected (e.g. raw_gap); `expected` is the hub's stored end, the daemon re-sends from there.
  | { t: 'raw_nack'; threadId: ThreadId; file: string; expected: number; error: string }
  | { t: 'thread_bind'; threadId: ThreadId; native: NativeRef } // hub tells daemon the id it assigned
  | { t: 'run_turn'; reqId: string; threadId: ThreadId; native?: NativeRef; harness: HarnessKind; input: ContentBlock[]; model?: ModelSelection; cwd?: string; createNative?: boolean }
  | { t: 'interrupt'; reqId: string; threadId: ThreadId }
  | { t: 'permission_response'; threadId: ThreadId; requestId: string; allow: boolean; note?: string }
  | { t: 'tool_call'; callId: string; tool: string; input: unknown; threadId?: ThreadId } // tool = local name (no machine prefix)
  | { t: 'materialize'; reqId: string; threadId: ThreadId; harness: Exclude<HarnessKind, 'server'>; native: NativeRef; files: { file: string; fromSeqRawUrl: string }[]; cwd: string }
  | { t: 'release'; reqId: string; threadId: ThreadId } // stop writing; another machine takes the writer lock
  | { t: 'ping' }

// ---------- wire: client <-> hub ----------
// REST (all JSON, Authorization: Bearer <user token>):
//   GET  /api/threads?state=&machine=&q=&archived=0|1&limit= -> Thread[] (newest activity first; limit 1000, at most 10000)
//   POST /api/threads {title?, harness, machineId, model?, cwd?, parentId?} -> Thread
//   GET  /api/threads/:id                            -> Thread
//   GET  /api/threads/:id/events?after=<seq>&limit=  -> ThreadEvent[]   (readable while machine offline)
//   GET  /api/threads/:id/raw?file=&from=<offset>    -> text/plain raw native bytes
//   POST /api/threads/:id/messages {content, model?} -> {queued: boolean, reqId}
//   POST /api/threads/:id/interrupt
//   POST /api/threads/:id/model {model}              (server threads: swap model)
//   POST /api/threads/:id/migrate MigrateRequest     -> {newThreadId}
//   POST /api/threads/:id/permissions/:requestId {allow, note?}
//   GET  /api/threads/:id/decisions  | POST /api/threads/:id/decisions/:n/answer {answer}
//   GET  /api/threads/:id/qa         | POST /api/threads/:id/qa {question}
//   GET  /api/machines                               -> MachineInfo[]
//   GET  /api/tools                                  -> ToolDescriptor[] (machine-prefixed)
//   POST /api/tools/call {tool: "<machine>/<name>", input} -> {output}
//   GET  /api/providers | PUT /api/providers/:id
//   GET  /mcp  (Streamable HTTP MCP endpoint exposing every machine's tools: the hub as a remote tool server)
// WebSocket /ws (client): subscribe to live events.
export type ClientToHub =
  | { t: 'subscribe'; threadId: ThreadId; afterSeq: EventSeq }
  | { t: 'unsubscribe'; threadId: ThreadId }
  | { t: 'subscribe_index' } // thread list + machine presence changes
export type HubToClient =
  | { t: 'events'; threadId: ThreadId; events: ThreadEvent[] }
  | { t: 'thread'; thread: Thread }
  | { t: 'machine'; machine: MachineInfo }
  | { t: 'hub_state'; locked: boolean } // D4 (C): hub locked after restart until the owner unlocks

// ---------- migration ----------
export interface MigrateRequest {
  // Same harness to another machine (incl. m_hub): native file is re-materialized there, same native id.
  // Different harness (e.g. claude-code -> codex, native -> server): a new thread is seeded from the
  // normalized history (see packages/convert), and the old one gets a 'migrated' event.
  toMachineId: MachineId
  toHarness: HarnessKind
  toModel?: ModelSelection
  cwd?: string
}

// ---------- harness driver contract (implemented in daemon drivers and the server runtime) ----------
export interface TurnSink {
  emit(body: EventBody, nativeOffset?: number): void
  requestPermission(requestId: string, tool: string, input: unknown): Promise<{ allow: boolean; note?: string }>
}
export interface DiscoveredSession {
  native: NativeRef
  title: string
  updatedAt: string
  archived?: boolean
  extraFiles?: { path: string; file: string }[]
}
export interface HarnessDriver {
  kind: HarnessKind
  available(): Promise<boolean>
  // list native sessions on this machine (for mirroring/discovery); archived = archived in the native app;
  // extraFiles = the session's other transcript files (Claude subagents, Codex continuation rollouts), mirrored raw only
  // under `file` (a name relative to the session, e.g. "subagents/agent-x.jsonl")
  discover(): Promise<DiscoveredSession[]>
  // run one turn; must emit turn_start ... turn_end. createNative: start a new native session.
  runTurn(args: { native?: NativeRef; input: ContentBlock[]; model?: ModelSelection; cwd?: string; createNative?: boolean; sink: TurnSink; signal: AbortSignal }): Promise<{ native: NativeRef }>
  // write raw native files so the official CLI can resume this session on this machine
  materialize(args: { native: NativeRef; files: { file: string; data: string }[]; cwd: string }): Promise<NativeRef>
}

// helpers
export const toolAddress = (machineId: MachineId, name: string) => `${machineId}/${name}`
export function parseToolAddress(addr: string): { machineId: MachineId; name: string } {
  const i = addr.indexOf('/')
  if (i < 0) throw new Error(`bad tool address ${addr}`)
  return { machineId: addr.slice(0, i), name: addr.slice(i + 1) }
}
