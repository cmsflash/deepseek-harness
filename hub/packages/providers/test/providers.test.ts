import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ProviderProfile } from '@hub/protocol'
import { createClient, collect, defaultProfiles, parseSse, CliOnlyProfileError, type StreamEvent, type StreamRequest } from '../src/index.js'

type Route = { status?: number; chunks: string[]; delayMs?: number; hang?: boolean }
const routes = new Map<string, Route>()
const seen: { path: string; headers: http.IncomingHttpHeaders; body: any }[] = []
let server: http.Server
let base = ''

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', async () => {
      seen.push({ path: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined })
      const r = routes.get(req.url!)
      if (!r) { res.writeHead(404); res.end('{"error":{"message":"no route"}}'); return }
      res.writeHead(r.status ?? 200, { 'content-type': r.status && r.status >= 400 ? 'application/json' : 'text/event-stream' })
      for (const c of r.chunks) { res.write(c); await new Promise((ok) => setTimeout(ok, r.delayMs ?? 1)) }
      if (!r.hang) res.end()
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.closeAllConnections(); server.close() })

const sse = (events: [string | null, unknown][]) => events.map(([e, d]) => (e ? `event: ${e}\n` : '') + `data: ${typeof d === 'string' ? d : JSON.stringify(d)}\n\n`).join('')
/** split a string into small pieces to exercise partial-chunk parsing */
const shred = (s: string, n = 7) => { const out: string[] = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out }
const prof = (api: ProviderProfile['api'], baseUrl: string, extra: Partial<ProviderProfile> = {}): ProviderProfile => ({ id: 'p_' + api, label: api, api, baseUrl, usage: 'any', models: ['m'], ...extra })
async function all(it: AsyncIterable<StreamEvent>) { const out: StreamEvent[] = []; for await (const e of it) out.push(e); return out }

const req: StreamRequest = {
  model: 'm1', system: 'be brief',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'list files' }] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text: 'ok' }, { type: 'tool_use', id: 'tu1', name: 'shell', input: { cmd: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu1', content: 'a.txt' }, { type: 'text', text: 'and?' }] },
  ],
  tools: [{ name: 'shell', description: 'run', inputSchema: { type: 'object', properties: { cmd: { type: 'string' } } } }],
  maxTokens: 1000,
}

describe('parseSse', () => {
  it('handles CRLF, comments, multi-line data, split chunks', async () => {
    const text = ': hi\r\nevent: a\r\ndata: x\r\ndata: y\r\n\r\ndata: z\n\n'
    const body = new ReadableStream<Uint8Array>({ start(c) { for (const p of shred(text, 3)) c.enqueue(new TextEncoder().encode(p)); c.close() } })
    const out = []; for await (const m of parseSse(body)) out.push(m)
    expect(out).toEqual([{ event: 'a', data: 'x\ny' }, { event: undefined, data: 'z' }])
  })
})

describe('anthropic-messages', () => {
  it('streams text, thinking, tool_use, usage; builds request', async () => {
    routes.set('/v1/messages', { chunks: shred(sse([
      ['message_start', { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 1 } } }],
      ['ping', { type: 'ping' }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lo' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'shell', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"cmd":' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"pwd"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 2 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }],
      ['message_stop', { type: 'message_stop' }],
    ])) })
    const c = createClient(prof('anthropic-messages', base), 'sk-test')
    const turn = await collect(c.stream({ ...req, effort: 'low' }))
    expect(turn.content).toEqual([
      { type: 'thinking', text: 'plan' }, { type: 'text', text: 'Hello' },
      { type: 'tool_use', id: 'toolu_1', name: 'shell', input: { cmd: 'pwd' } },
    ])
    expect(turn.stopReason).toBe('tool_use')
    expect(turn.usage).toEqual({ inputTokens: 10, cacheReadTokens: 4, outputTokens: 42 })
    const s = seen.at(-1)!
    expect(s.headers['x-api-key']).toBe('sk-test')
    expect(s.headers['anthropic-version']).toBe('2023-06-01')
    expect(s.body.system).toBe('be brief')
    expect(s.body.stream).toBe(true)
    expect(s.body.thinking).toBeUndefined() // mid tool loop without signed thinking -> thinking off
    expect(s.body.tools[0].input_schema.type).toBe('object')
    expect(s.body.messages[1].content).toEqual([{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'tu1', name: 'shell', input: { cmd: 'ls' } }])
    expect(s.body.messages[2].content[0]).toEqual({ type: 'tool_result', tool_use_id: 'tu1', content: 'a.txt' })
  })

  it('maps HTTP errors and stream error events', async () => {
    routes.set('/e429/v1/messages', { status: 429, chunks: ['{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}'] })
    const ev = await all(createClient(prof('anthropic-messages', base + '/e429'), 'k').stream(req))
    expect(ev).toEqual([{ type: 'error', status: 429, message: 'HTTP 429: slow down', retryable: true }])
    routes.set('/eov/v1/messages', { chunks: [sse([['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]])] })
    const ev2 = await all(createClient(prof('anthropic-messages', base + '/eov'), 'k').stream(req))
    expect(ev2).toEqual([{ type: 'error', message: 'Overloaded', retryable: true }])
  })

  it('reports abort', async () => {
    routes.set('/hang/v1/messages', { hang: true, chunks: [sse([['message_start', { type: 'message_start', message: { usage: {} } }]])] })
    const ac = new AbortController()
    const it = createClient(prof('anthropic-messages', base + '/hang'), 'k').stream({ ...req, signal: ac.signal })
    setTimeout(() => ac.abort(), 50)
    const ev = await all(it)
    expect(ev.at(-1)).toMatchObject({ type: 'error', aborted: true })
  })
})

describe('openai-responses', () => {
  it('streams text, reasoning, function calls', async () => {
    routes.set('/oa/v1/responses', { chunks: shred(sse([
      [null, { type: 'response.created', response: { id: 'r1' } }],
      [null, { type: 'response.reasoning_summary_text.delta', delta: 'think' }],
      [null, { type: 'response.output_text.delta', delta: 'Hi ' }],
      [null, { type: 'response.output_text.delta', delta: 'there' }],
      [null, { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell', arguments: '' } }],
      [null, { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"cmd"' }],
      [null, { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: ':"ls"}' }],
      [null, { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"ls"}' } }],
      [null, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 7, input_tokens_details: { cached_tokens: 2 } } } }],
    ]), 11) })
    const c = createClient(prof('openai-responses', base + '/oa/v1'), 'sk-oa')
    const turn = await collect(c.stream({ ...req, effort: 'max' }))
    expect(turn.content).toEqual([
      { type: 'thinking', text: 'think' }, { type: 'text', text: 'Hi there' },
      { type: 'tool_use', id: 'call_1', name: 'shell', input: { cmd: 'ls' } },
    ])
    expect(turn.stopReason).toBe('tool_use')
    expect(turn.usage).toEqual({ inputTokens: 5, outputTokens: 7, cacheReadTokens: 2 })
    const s = seen.at(-1)!
    expect(s.headers.authorization).toBe('Bearer sk-oa')
    expect(s.body.instructions).toBe('be brief')
    expect(s.body.reasoning.effort).toBe('high')
    expect(s.body.tools[0]).toMatchObject({ type: 'function', name: 'shell' })
    expect(s.body.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'list files' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { type: 'function_call', call_id: 'tu1', name: 'shell', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'tu1', output: 'a.txt' },
      { role: 'user', content: [{ type: 'input_text', text: 'and?' }] },
    ])
  })

  it('handles incomplete and failed', async () => {
    routes.set('/inc/responses', { chunks: [sse([[null, { type: 'response.output_text.delta', delta: 'x' }], [null, { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' }, usage: {} } }]])] })
    const t = await collect(createClient(prof('openai-responses', base + '/inc'), 'k').stream(req))
    expect(t.stopReason).toBe('max_tokens')
    routes.set('/fail/responses', { chunks: [sse([[null, { type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } }]])] })
    const ev = await all(createClient(prof('openai-responses', base + '/fail'), 'k').stream(req))
    expect(ev).toEqual([{ type: 'error', message: 'boom', retryable: true }])
  })
})

describe('openai-chat', () => {
  it('assembles tool_call deltas, reasoning_content, usage', async () => {
    const ch = (delta: unknown, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
    routes.set('/ds/v1/chat/completions', { chunks: shred(sse([
      [null, ch({ role: 'assistant', reasoning_content: 'mull' })],
      [null, ch({ content: 'Sure' })],
      [null, ch({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'shell', arguments: '' } }] })],
      [null, ch({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"p":' } }] })],
      [null, ch({ tool_calls: [{ index: 0, function: { arguments: '{"cmd":"ls"}' } }] })],
      [null, ch({ tool_calls: [{ index: 1, function: { arguments: '"x"}' } }] })],
      [null, ch({}, 'tool_calls')],
      [null, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3, prompt_cache_hit_tokens: 1 } }],
      [null, '[DONE]'],
    ]), 5) })
    const c = createClient(prof('openai-chat', base + '/ds/v1'), 'sk-ds')
    const turn = await collect(c.stream(req))
    expect(turn.content).toEqual([
      { type: 'thinking', text: 'mull' }, { type: 'text', text: 'Sure' },
      { type: 'tool_use', id: 'call_a', name: 'shell', input: { cmd: 'ls' } },
      { type: 'tool_use', id: 'call_b', name: 'read', input: { p: 'x' } },
    ])
    expect(turn.stopReason).toBe('tool_use')
    expect(turn.usage).toEqual({ inputTokens: 9, outputTokens: 3, cacheReadTokens: 1 })
    const s = seen.at(-1)!
    expect(s.body.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'list files' },
      { role: 'assistant', content: 'ok', tool_calls: [{ id: 'tu1', type: 'function', function: { name: 'shell', arguments: '{"cmd":"ls"}' } }] },
      { role: 'tool', tool_call_id: 'tu1', content: 'a.txt' },
      { role: 'user', content: 'and?' },
    ])
    expect(s.body.stream_options).toEqual({ include_usage: true })
    expect(s.body.tools[0].function.name).toBe('shell')
  })

  it('errors when stream is cut off; no auth header when keyless', async () => {
    routes.set('/cut/chat/completions', { chunks: [sse([[null, { choices: [{ index: 0, delta: { content: 'par' } }] }]])] })
    const ev = await all(createClient(prof('openai-chat', base + '/cut'), '').stream(req))
    expect(ev.at(-1)).toMatchObject({ type: 'error', retryable: true })
    expect(seen.at(-1)!.headers.authorization).toBeUndefined()
  })
})

describe('catalog + createClient', () => {
  it('has the expected profiles and refuses cli-only', () => {
    const ps = defaultProfiles()
    const ids = ps.map((p) => p.id)
    for (const id of ['anthropic', 'openai', 'deepseek', 'zai-api', 'zai-coding-plan', 'kimi-api', 'kimi-code', 'opencode-zen', 'opencode-go', 'openrouter', 'ollama-local']) expect(ids).toContain(id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const p of ps) expect(p.baseUrl).toMatch(/^https?:\/\//)
    // D1 (B): coding plans are callable by server threads; no default profile is cli-only now
    expect(ps.filter((p) => p.usage === 'cli-only')).toEqual([])
    expect(() => createClient({ ...ps.find((p) => p.id === 'kimi-code')!, usage: 'cli-only' }, 'k')).toThrow(CliOnlyProfileError)
    for (const p of ps.filter((p) => p.usage === 'any')) expect(createClient(p, 'k').api).toBe(p.api)
    expect(() => createClient({ ...ps[0]!, api: 'openai-agents' }, 'k')).toThrow(/not implemented/)
  })
})

describe('D1 (B): coding plans direct, honest client identity', () => {
  it('zai-coding-plan and kimi-code are usage any, allow server, and carry riskNote', () => {
    const ps = defaultProfiles()
    const zai = ps.find((p) => p.id === 'zai-coding-plan')!
    const kimi = ps.find((p) => p.id === 'kimi-code')!
    for (const p of [zai, kimi]) {
      expect(p.usage).toBe('any')
      expect(p.allowedHarnesses).toContain('server')
      expect(p.riskNote).toBeTruthy()
      expect(p.headers?.['user-agent'] ?? p.headers?.['User-Agent']).toBeUndefined()
    }
    expect(zai.riskNote).toContain('directly invoking model APIs from your own applications')
    expect(zai.riskNote).toMatch(/frozen/)
    expect(zai.riskNote).toMatch(/3 violations/)
    expect(kimi.riskNote).toMatch(/coding agents only/)
    expect(kimi.riskNote).toMatch(/403\/429/)
    expect(kimi.riskNote).toMatch(/never spoofs/)
    expect(ps.find((p) => p.id === 'anthropic')!.riskNote).toBeUndefined()
  })

  it('sends honest User-Agent agent-hub/<version> on every flavor, overriding spoof attempts', async () => {
    const { USER_AGENT, HUB_VERSION } = await import('../src/index.js')
    const pkg = JSON.parse((await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(HUB_VERSION).toBe(pkg.version)
    expect(USER_AGENT).toBe(`agent-hub/${pkg.version}`)
    const done = sse([[null, { choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] }]]) + 'data: [DONE]\n\n'
    routes.set('/ua/chat/completions', { chunks: [done] })
    routes.set('/ua/responses', { chunks: [done] })
    routes.set('/ua/v1/messages', { chunks: [done] })
    for (const api of ['openai-chat', 'openai-responses', 'anthropic-messages'] as const) {
      const p = { ...prof(api, base + '/ua'), headers: { 'User-Agent': 'claude-cli/2.0.0 (external, cli)' } }
      await all(createClient(p, 'k', { headers: { 'user-agent': 'KimiCLI/1.0' } }).stream(req))
      const h = seen.at(-1)!.headers['user-agent']
      expect(h).toBe(USER_AGENT)
      expect(h).not.toMatch(/claude|kimi/i)
    }
  })
})

describe('QA regressions', () => {
  it('anthropic: tool_result first, thinking disabled mid tool loop, enabled otherwise', async () => {
    const { buildAnthropicBody } = await import('../src/index.js')
    const loop = await buildAnthropicBody({ ...req, effort: 'high', messages: [
      ...req.messages.slice(0, 2),
      { role: 'user', content: [{ type: 'text', text: 'note' }, { type: 'tool_result', toolUseId: 'tu1', content: 'a.txt' }] },
    ] })
    expect(loop.thinking).toBeUndefined()
    const last = (loop.messages as any[]).at(-1)
    expect(last.content.map((b: any) => b.type)).toEqual(['tool_result', 'text'])
    const fresh = await buildAnthropicBody({ ...req, effort: 'high', messages: [req.messages[0]!] })
    expect(fresh.thinking).toMatchObject({ type: 'enabled', budget_tokens: 16384 })
    expect(fresh.max_tokens as number).toBeGreaterThan(16384)
  })

  it('never throws when resolveImage fails', async () => {
    const c = createClient(prof('openai-chat', base + '/nope'), 'k', { resolveImage: async () => { throw new Error('blob gone') } })
    const ev = await all(c.stream({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', dataRef: 'b1' }] }] }))
    expect(ev).toEqual([{ type: 'error', message: 'blob gone', retryable: true }])
  })

  it('abort is reported even if fetch ignores the signal', async () => {
    routes.set('/hang2/chat/completions', { hang: true, chunks: [sse([[null, { choices: [{ index: 0, delta: { content: 'x' } }] }]])] })
    const ac = new AbortController()
    const noSignalFetch: typeof fetch = (u, init) => fetch(u, { ...init, signal: undefined })
    const it = createClient(prof('openai-chat', base + '/hang2'), 'k', { fetch: noSignalFetch }).stream({ ...req, signal: ac.signal })
    setTimeout(() => ac.abort(), 50)
    expect((await all(it)).at(-1)).toMatchObject({ type: 'error', aborted: true })
  })

  it('openai-chat: missing tool_call index, finish=stop with tool calls', async () => {
    const ch = (delta: unknown, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })
    routes.set('/noidx/chat/completions', { chunks: shred(sse([
      [null, ch({ tool_calls: [{ id: 'c1', function: { name: 'a', arguments: '{"x":1}' } }, { id: 'c2', function: { name: 'b', arguments: '{"y":' } }] })],
      [null, ch({ tool_calls: [{ function: { arguments: '2}' } }] })],
      [null, ch({}, 'stop')],
      [null, '[DONE]'],
    ])) })
    const turn = await collect(createClient(prof('openai-chat', base + '/noidx'), 'k').stream(req))
    expect(turn.content).toEqual([
      { type: 'tool_use', id: 'c1', name: 'a', input: { x: 1 } },
      { type: 'tool_use', id: 'c2', name: 'b', input: { y: 2 } },
    ])
    expect(turn.stopReason).toBe('tool_use')
  })

  it('openai-responses: function call without output_item.done is still emitted', async () => {
    routes.set('/r2/responses', { chunks: shred(sse([
      [null, { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'shell', arguments: '' } }],
      [null, { type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: '{"cmd":"ls"}' }],
      [null, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } }],
    ])) })
    const turn = await collect(createClient(prof('openai-responses', base + '/r2'), 'k').stream(req))
    expect(turn.content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'shell', input: { cmd: 'ls' } }])
    expect(turn.stopReason).toBe('tool_use')
  })
})
