import type { ContentBlock, ProviderProfile, Usage } from '@hub/protocol'
import type { ClientOptions, ModelClient, StopReason, StreamEvent } from './types.js'
import { AnthropicMessagesClient } from './anthropic.js'
import { OpenAIResponsesClient } from './openai-responses.js'
import { OpenAIChatClient } from './openai-chat.js'

export * from './types.js'
export { parseSse } from './sse.js'
export { USER_AGENT, HUB_VERSION, withHonestUserAgent } from './common.js'
export { defaultProfiles, findProfile, ZAI_CODING_RISK, KIMI_CODE_RISK } from './catalog.js'
export { AnthropicMessagesClient, buildAnthropicBody, anthropicUrl } from './anthropic.js'
export { OpenAIResponsesClient, buildResponsesBody } from './openai-responses.js'
export { OpenAIChatClient, buildChatBody } from './openai-chat.js'

export class CliOnlyProfileError extends Error {
  constructor(id: string) { super(`provider profile ${id} is cli-only (subscription); the server runtime may not call it`) }
}

/** Build a streaming client for a profile. Refuses usage:'cli-only' profiles (SPEC subscription rule). */
export function createClient(profile: ProviderProfile, apiKey: string, opts: ClientOptions = {}): ModelClient {
  if (profile.usage === 'cli-only') throw new CliOnlyProfileError(profile.id)
  switch (profile.api) {
    case 'anthropic-messages': return new AnthropicMessagesClient(profile, apiKey, opts)
    case 'openai-responses': return new OpenAIResponsesClient(profile, apiKey, opts)
    case 'openai-chat': return new OpenAIChatClient(profile, apiKey, opts)
    default: throw new Error(`api flavor ${profile.api} not implemented`) // TODO: claude-managed-agents, openai-agents
  }
}

/** Resolve the key from env by profile.apiKeyEnv (empty string for keyless, e.g. ollama). */
export function apiKeyFromEnv(profile: ProviderProfile, env: Record<string, string | undefined> = process.env): string {
  if (!profile.apiKeyEnv) return ''
  const k = env[profile.apiKeyEnv]
  if (!k) throw new Error(`missing env ${profile.apiKeyEnv} for provider ${profile.id}`)
  return k
}

export interface CollectedTurn {
  content: ContentBlock[] // assistant message blocks: thinking?, text?, tool_use*
  usage: Usage
  stopReason: StopReason
  error?: Extract<StreamEvent, { type: 'error' }>
}

/** Drain a stream into assistant content blocks; optional per-event callback for live UIs. */
export async function collect(stream: AsyncIterable<StreamEvent>, onEvent?: (e: StreamEvent) => void): Promise<CollectedTurn> {
  let thinking = ''
  let text = ''
  const tools: ContentBlock[] = []
  const out: CollectedTurn = { content: [], usage: {}, stopReason: 'other' }
  for await (const e of stream) {
    onEvent?.(e)
    if (e.type === 'text_delta') text += e.text
    else if (e.type === 'thinking_delta') thinking += e.text
    else if (e.type === 'tool_use') tools.push({ type: 'tool_use', id: e.id, name: e.name, input: e.input })
    else if (e.type === 'done') { out.usage = e.usage; out.stopReason = e.stopReason }
    else if (e.type === 'error') { out.error = e; out.stopReason = 'error' }
  }
  if (thinking) out.content.push({ type: 'thinking', text: thinking })
  if (text) out.content.push({ type: 'text', text })
  out.content.push(...tools)
  return out
}
