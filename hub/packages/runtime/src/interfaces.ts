// Cross-package interfaces owned by @hub/runtime. Siblings (hub, providers, store) implement these.
import type {
  ContentBlock,
  Decision,
  DecisionOption,
  EventBody,
  HarnessKind,
  MachineId,
  ModelSelection,
  ProviderProfile,
  QAItem,
  ThreadEvent,
  ThreadId,
  ToolDescriptor,
  Usage,
} from '@hub/protocol'

// ---------- model client (mirrors @hub/providers' streaming interface) ----------
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: ContentBlock[]
}

export interface ModelTool {
  name: string // provider-safe name (sanitized)
  description: string
  inputSchema: unknown
}

export interface ModelRequest {
  model: string
  effort?: ModelSelection['effort']
  system?: string
  messages: ChatMessage[]
  tools: ModelTool[]
  maxTokens?: number
  signal?: AbortSignal
}

export type ModelStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string; signature?: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'done'; stopReason?: string; usage?: Usage }
  // @hub/providers emits { message, retryable, status?, aborted? }; `error` kept for older/simple clients.
  | { type: 'error'; message?: string; error?: string; status?: number; retryable?: boolean; aborted?: boolean }

export interface ModelClient {
  stream(req: ModelRequest): AsyncIterable<ModelStreamEvent>
}

export interface ProviderRegistry {
  getProfile(providerId: string): ProviderProfile | undefined
  clientFor(profile: ProviderProfile): ModelClient
}

// ---------- thread history ----------
export interface ThreadHistory {
  // all prior events of the thread, in seq order (bodies are enough)
  load(threadId: ThreadId): Promise<Array<ThreadEvent | EventBody>>
}

// ---------- tools ----------
export interface ToolCallContext {
  threadId: ThreadId
  turnId: string
  toolUseId: string
  signal: AbortSignal
}

export interface ToolRouter {
  // machine-prefixed names, e.g. "m_mac/shell.exec"
  list(): ToolDescriptor[] | Promise<ToolDescriptor[]>
  call(addr: string, input: unknown, ctx: ToolCallContext): Promise<unknown>
}

// ---------- reports (child threads) ----------
export interface DispatchReportArgs {
  parentId: ThreadId
  brief: string
  title?: string
  harness: HarnessKind
  machineId: MachineId
  model?: ModelSelection
}

export interface ReportDispatcher {
  dispatch(args: DispatchReportArgs): Promise<{ childId: ThreadId }>
  message(args: { parentId: ThreadId; childId: ThreadId; text: string }): Promise<void>
}

// ---------- decisions & Q&A ----------
export interface DecisionSink {
  // sink assigns the D-number (never reused per thread) and stores it
  raiseDecision(args: {
    threadId: ThreadId
    title: string
    context: string
    options: DecisionOption[]
    recommendation?: string
  }): Promise<Decision>
  // sink assigns the Q-number ("3" or, with parent, "3.1")
  askQa(args: { threadId: ThreadId; question: string; parent?: string }): Promise<QAItem>
}
