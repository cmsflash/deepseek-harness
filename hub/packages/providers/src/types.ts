import type { ContentBlock, ModelSelection, Usage } from '@hub/protocol'

export type Effort = NonNullable<ModelSelection['effort']>

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: ContentBlock[]
}

export interface ToolSpec {
  name: string
  description: string
  inputSchema: unknown // JSON Schema object
}

export interface StreamRequest {
  model: string
  system?: string
  messages: ChatMessage[]
  tools?: ToolSpec[]
  maxTokens?: number
  effort?: Effort
  temperature?: number
  signal?: AbortSignal
}

/** Normalized stop reason across providers. */
export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'refusal' | 'error' | 'other'

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'done'; usage: Usage; stopReason: StopReason; rawStopReason?: string }
  | { type: 'error'; message: string; status?: number; retryable: boolean; aborted?: boolean }

export interface ModelClient {
  readonly profileId: string
  readonly api: string
  stream(req: StreamRequest): AsyncIterable<StreamEvent>
}

export interface ClientOptions {
  /** Override fetch (tests, proxies). Defaults to global fetch. */
  fetch?: typeof fetch
  /** Turn an image blob id into base64 bytes. Without it images become a text placeholder. */
  resolveImage?: (dataRef: string, mediaType: string) => Promise<string>
  /** Extra headers merged after profile.headers. */
  headers?: Record<string, string>
  /** openai-chat: echo assistant thinking back as reasoning_content (DeepSeek/Kimi tool loops). */
  echoReasoning?: boolean
}
