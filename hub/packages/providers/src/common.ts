import type { StreamEvent } from './types.js'

/** Hub version sent in the User-Agent. Keep in sync with package.json. */
export const HUB_VERSION = '0.1.0'
/** Honest client identity. Never imitate claude-code, KimiCLI or any other client (owner decision D1 (B)). */
export const USER_AGENT = `agent-hub/${HUB_VERSION}`

/** Drop any caller/profile-supplied User-Agent (any case) and set the honest one. */
export function withHonestUserAgent(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() !== 'user-agent') out[k] = v
  out['user-agent'] = USER_AGENT
  return out
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
}

export function safeJson(s: string): unknown {
  if (!s.trim()) return {}
  try { return JSON.parse(s) } catch { return { _raw: s } }
}

export function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted || (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError'))
}

export function errorEvent(e: unknown, signal?: AbortSignal): StreamEvent {
  if (isAbort(e, signal)) return { type: 'error', message: 'aborted', retryable: false, aborted: true }
  return { type: 'error', message: e instanceof Error ? e.message : String(e), retryable: true }
}

/** POST JSON, expecting an SSE body. Returns Response or an error event. */
export async function postStream(
  f: typeof fetch, url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal,
): Promise<Response | StreamEvent> {
  let res: Response
  try {
    res = await f(url, {
      method: 'POST',
      headers: withHonestUserAgent({ 'content-type': 'application/json', accept: 'text/event-stream', ...headers }),
      body: JSON.stringify(body),
      signal,
    })
  } catch (e) {
    return errorEvent(e, signal)
  }
  if (!res.ok || !res.body) {
    let text = ''
    try { text = await res.text() } catch {}
    let msg = text
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
      msg = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? text
    } catch {}
    const retryable = res.status === 429 || res.status === 408 || res.status === 529 || res.status >= 500
    return { type: 'error', status: res.status, message: `HTTP ${res.status}: ${msg.slice(0, 500)}`, retryable }
  }
  return res
}

/** Map protocol effort to OpenAI's reasoning effort set. */
export function openaiEffort(e?: string): string | undefined {
  if (!e) return undefined
  if (e === 'xhigh' || e === 'max') return 'high' // TODO: some models accept 'xhigh'
  return e
}
