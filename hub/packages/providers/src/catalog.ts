import type { ProviderProfile } from '@hub/protocol'

// Risk notes for coding plans the hub calls directly (owner chose D1 (B)). Requests always carry the honest
// User-Agent agent-hub/<version>; the hub never spoofs another client's identity.
export const ZAI_CODING_RISK =
  'Z.ai GLM Coding Plan terms list supported coding tools only and name "directly invoking model APIs from your own ' +
  'applications" as out of scope. Risk: the plan can be frozen, and banned after 3 violations. Agent Hub is not a listed tool.'
export const KIMI_CODE_RISK =
  'Kimi Code plan is for coding agents only; 403/429 errors have been reported for unlisted clients. Agent Hub sends its ' +
  'own honest User-Agent and never spoofs client identity (e.g. KimiCLI or claude-code), so requests may be refused.'

// Default provider catalog. Base URLs as of 2026-11; verify before relying on them (TODO markers).
// Convention: openai-* baseUrl includes the version path (".../v1"); client appends /responses or /chat/completions.
// anthropic-messages baseUrl is the host root; client appends /v1/messages (or /messages if baseUrl ends in /v1).
export function defaultProfiles(): ProviderProfile[] {
  return [
    {
      id: 'anthropic', label: 'Anthropic API', api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY', usage: 'any',
      models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], // verified 2026-11-26
    },
    {
      id: 'openai', label: 'OpenAI API', api: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', usage: 'any',
      models: ['gpt-5', 'gpt-5-mini', 'gpt-5-codex'], // TODO: refresh model ids
    },
    {
      id: 'deepseek', label: 'DeepSeek API', api: 'openai-chat',
      baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY', usage: 'any',
      models: ['deepseek-chat', 'deepseek-reasoner'],
    },
    {
      id: 'zai-api', label: 'Z.ai API (pay as you go)', api: 'openai-chat',
      baseUrl: 'https://api.z.ai/api/paas/v4', apiKeyEnv: 'ZAI_API_KEY', usage: 'any',
      models: ['glm-4.6', 'glm-4.5-air'], // TODO: refresh (glm-5?)
    },
    {
      // GLM Coding Plan: owner decision D1 (B) allows direct use by server threads, with the risk below shown in the UI.
      id: 'zai-coding-plan', label: 'Z.ai GLM Coding Plan', api: 'anthropic-messages',
      baseUrl: 'https://api.z.ai/api/anthropic', apiKeyEnv: 'ZAI_CODING_API_KEY', usage: 'any',
      allowedHarnesses: ['server', 'claude-code', 'acp'], models: ['glm-4.6'], // TODO: verify endpoint + models
      riskNote: ZAI_CODING_RISK,
    },
    {
      id: 'kimi-api', label: 'Moonshot Kimi API', api: 'openai-chat',
      baseUrl: 'https://api.moonshot.ai/v1', apiKeyEnv: 'MOONSHOT_API_KEY', usage: 'any',
      models: ['kimi-k2-0905-preview', 'kimi-k2-thinking'], // TODO: refresh model ids
    },
    {
      // Kimi Code plan: owner decision D1 (B) allows direct use by server threads, with the risk below shown in the UI.
      id: 'kimi-code', label: 'Kimi Code plan', api: 'anthropic-messages',
      baseUrl: 'https://api.kimi.com/coding', apiKeyEnv: 'KIMI_CODE_API_KEY', usage: 'any',
      allowedHarnesses: ['server', 'acp', 'claude-code'], models: ['kimi-for-coding'], // TODO: verify endpoint + model id
      riskNote: KIMI_CODE_RISK,
    },
    {
      id: 'opencode-zen', label: 'OpenCode Zen', api: 'openai-chat',
      baseUrl: 'https://opencode.ai/zen/v1', apiKeyEnv: 'OPENCODE_API_KEY', usage: 'any',
      models: ['qwen3-coder', 'kimi-k2', 'glm-4.6', 'grok-code'], // TODO: Zen also serves GPT via /responses and Claude via /messages
    },
    {
      id: 'opencode-go', label: 'OpenCode Go', api: 'openai-chat',
      baseUrl: 'https://opencode.ai/zen/go/v1', apiKeyEnv: 'OPENCODE_API_KEY', usage: 'any',
      models: ['glm-4.6', 'kimi-k2'], // TODO: verify base URL, models and whether terms restrict to the OpenCode CLI
    },
    {
      id: 'openrouter', label: 'OpenRouter', api: 'openai-chat',
      baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY', usage: 'any',
      models: ['anthropic/claude-sonnet-4.5', 'openai/gpt-5', 'deepseek/deepseek-chat', 'moonshotai/kimi-k2', 'z-ai/glm-4.6'],
      headers: { 'X-Title': 'Agent Hub' },
    },
    {
      id: 'ollama-local', label: 'Ollama (local)', api: 'openai-chat',
      baseUrl: 'http://localhost:11434/v1', usage: 'any', // no key needed
      models: ['qwen3-coder', 'llama3.3'],
    },
  ]
}

export function findProfile(id: string, profiles: ProviderProfile[] = defaultProfiles()): ProviderProfile | undefined {
  return profiles.find((p) => p.id === id)
}
