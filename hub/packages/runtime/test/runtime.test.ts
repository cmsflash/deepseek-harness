import { describe, expect, it } from 'vitest'
import type { EventBody, ProviderProfile, ToolDescriptor } from '@hub/protocol'
import {
  ServerRuntime,
  ToolNameMap,
  buildMessages,
  sanitizeToolName,
  type ModelClient,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolRouter,
} from '../src/index.js'

const profiles: Record<string, ProviderProfile> = {
  anthropic: { id: 'anthropic', label: 'A', api: 'anthropic-messages', baseUrl: 'x', usage: 'any', models: ['m1', 'm2'] },
  deepseek: { id: 'deepseek', label: 'D', api: 'openai-chat', baseUrl: 'x', usage: 'any', models: ['ds'] },
  zai: { id: 'zai', label: 'Z', api: 'openai-chat', baseUrl: 'x', usage: 'cli-only', models: ['glm'] },
  // D1 (B): coding plans the server may call directly, flagged with a riskNote (mirrors providers' default catalog)
  'zai-coding-plan': { id: 'zai-coding-plan', label: 'GLM plan', api: 'anthropic-messages', baseUrl: 'x', usage: 'any',
    allowedHarnesses: ['server', 'claude-code', 'acp'], models: ['glm-4.6'], riskNote: 'terms risk' },
  'kimi-code': { id: 'kimi-code', label: 'Kimi plan', api: 'anthropic-messages', baseUrl: 'x', usage: 'any',
    allowedHarnesses: ['server', 'acp', 'claude-code'], models: ['kimi-for-coding'], riskNote: 'terms risk' },
  'claude-sub': { id: 'claude-sub', label: 'Claude subscription', api: 'anthropic-messages', baseUrl: 'x', usage: 'cli-only',
    allowedHarnesses: ['claude-code'], models: ['opus'] },
}

type Script = (req: ModelRequest, call: number) => ModelStreamEvent[]

function fakeClient(script: Script) {
  const reqs: ModelRequest[] = []
  const used: string[] = []
  const client = (profile: ProviderProfile): ModelClient => ({
    async *stream(req) {
      reqs.push(structuredClone({ ...req, signal: undefined }))
      used.push(`${profile.id}:${req.model}`)
      for (const ev of script(req, reqs.length - 1)) yield ev
    },
  })
  return { reqs, used, client }
}

function sinkRec(allow = true) {
  const events: EventBody[] = []
  const perms: string[] = []
  return {
    events,
    perms,
    sink: {
      emit: (b: EventBody) => void events.push(b),
      requestPermission: async (_id: string, tool: string) => {
        perms.push(tool)
        return allow ? { allow: true } : { allow: false, note: 'nope' }
      },
    },
  }
}

const tools: ToolDescriptor[] = [
  { name: 'm_mac/shell.exec', description: 'run', inputSchema: { type: 'object' }, source: 'builtin', dangerous: true },
  { name: 'm_mac/fs.read', description: 'read', inputSchema: { type: 'object' }, source: 'builtin' },
  { name: 'm_mac/mcp.chrome-agent.navigate', description: 'nav', inputSchema: { type: 'object' }, source: 'mcp' },
]

function router() {
  const calls: { addr: string; input: unknown }[] = []
  const r: ToolRouter = {
    list: () => tools,
    call: async (addr, input) => {
      calls.push({ addr, input })
      if (addr === 'm_mac/fs.read') return { content: 'hello file' }
      return 'ok'
    },
  }
  return { r, calls }
}

function make(script: Script, extra: Partial<ConstructorParameters<typeof ServerRuntime>[0]> = {}, history: EventBody[] = []) {
  const fc = fakeClient(script)
  const rt = new ServerRuntime({
    providers: { getProfile: (id) => profiles[id], clientFor: fc.client },
    history: { load: async () => history },
    defaultModel: { providerId: 'anthropic', model: 'm1' },
    ...extra,
  })
  return { rt, fc }
}

const ac = () => new AbortController().signal

describe('tool names', () => {
  it('sanitizes and round-trips', () => {
    expect(sanitizeToolName('m_mac/shell.exec')).toBe('m_mac__shell_exec')
    const m = new ToolNameMap(['m_mac/shell.exec', 'm_mac/shell_exec', 'm_win/' + 'x'.repeat(100)])
    expect(m.safe('m_mac/shell.exec')).toBe('m_mac__shell_exec')
    expect(m.safe('m_mac/shell_exec')).toBe('m_mac__shell_exec_2')
    const long = m.safe('m_win/' + 'x'.repeat(100))!
    expect(long.length).toBeLessThanOrEqual(64)
    expect(long).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(m.addr('m_mac__shell_exec_2')).toBe('m_mac/shell_exec')
    expect(m.addr(long)).toBe('m_win/' + 'x'.repeat(100))
  })
})

describe('ServerRuntime', () => {
  it('runs a simple text turn and emits protocol events', async () => {
    const { rt, fc } = make(() => [{ type: 'text_delta', text: 'Hi ' }, { type: 'text_delta', text: 'there' }, { type: 'done', usage: { inputTokens: 5, outputTokens: 2 } }])
    const s = sinkRec()
    await rt.runTurn({ threadId: 't_1', input: [{ type: 'text', text: 'hello' }], sink: s.sink, signal: ac() })
    expect(s.events.map((e) => e.kind)).toEqual(['turn_start', 'message', 'message', 'turn_end'])
    expect(s.events[2]).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] })
    expect(s.events[3]).toMatchObject({ status: 'completed', usage: { inputTokens: 5, outputTokens: 2 } })
    expect(fc.reqs[0]!.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }])
  })

  it('loops through tool calls with sanitized names and permission gate', async () => {
    const { r, calls } = router()
    const { rt, fc } = make(
      (req, n) => {
        if (n === 0) {
          expect(req.tools.map((t) => t.name)).toContain('m_mac__shell_exec')
          expect(req.tools.map((t) => t.name)).toContain('m_mac__mcp_chrome-agent_navigate')
          return [
            { type: 'thinking_delta', text: 'plan' },
            { type: 'tool_use', id: 'u1', name: 'm_mac__fs_read', input: { path: '/a' } },
            { type: 'tool_use', id: 'u2', name: 'm_mac__shell_exec', input: { cmd: 'ls' } },
            { type: 'done' },
          ]
        }
        const last = req.messages[req.messages.length - 1]!
        expect(last.role).toBe('user')
        expect(last.content).toEqual([
          { type: 'tool_result', toolUseId: 'u1', content: '{"content":"hello file"}' },
          { type: 'tool_result', toolUseId: 'u2', content: 'ok' },
        ])
        return [{ type: 'text_delta', text: 'done' }, { type: 'done' }]
      },
      { tools: r },
    )
    const s = sinkRec()
    await rt.runTurn({ threadId: 't_1', input: [{ type: 'text', text: 'go' }], sink: s.sink, signal: ac() })
    expect(calls.map((c) => c.addr)).toEqual(['m_mac/fs.read', 'm_mac/shell.exec'])
    expect(s.perms).toEqual(['m_mac/shell.exec'])
    const asst = s.events[2] as Extract<EventBody, { kind: 'message' }>
    expect(asst.content[0]).toEqual({ type: 'thinking', text: 'plan' })
    expect(asst.content[1]).toMatchObject({ type: 'tool_use', name: 'm_mac/fs.read', machineId: 'm_mac' })
    expect(fc.reqs.length).toBe(2)
    expect(s.events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  })

  it('denied permission becomes an error tool_result', async () => {
    const { r, calls } = router()
    const { rt, fc } = make(
      (_req, n) =>
        n === 0 ? [{ type: 'tool_use', id: 'u1', name: 'm_mac__shell_exec', input: {} }, { type: 'done' }] : [{ type: 'text_delta', text: 'ok' }, { type: 'done' }],
      { tools: r },
    )
    const s = sinkRec(false)
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(calls).toEqual([])
    const res = fc.reqs[1]!.messages.at(-1)!.content[0]
    expect(res).toMatchObject({ type: 'tool_result', isError: true })
    expect((res as { content: string }).content).toContain('Permission denied')
  })

  it('swaps model per turn and emits model_changed', async () => {
    const hist: EventBody[] = [
      { kind: 'turn_start', turnId: 'a', model: { providerId: 'anthropic', model: 'm1' } },
      { kind: 'message', role: 'user', content: [{ type: 'text', text: 'q1' }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
      { kind: 'turn_end', turnId: 'a', status: 'completed' },
    ]
    const { rt, fc } = make(() => [{ type: 'text_delta', text: 'a2' }, { type: 'done' }], {}, hist)
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'q2' }], model: { providerId: 'deepseek', model: 'ds' }, sink: s.sink, signal: ac() })
    expect(fc.used).toEqual(['deepseek:ds'])
    expect(s.events.some((e) => e.kind === 'model_changed')).toBe(true)
    expect(fc.reqs[0]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    // next turn without explicit model keeps the last one from history
    const { rt: rt2, fc: fc2 } = make(() => [{ type: 'done' }], {}, [...hist, ...s.events])
    await rt2.runTurn({ threadId: 't', input: [{ type: 'text', text: 'q3' }], sink: sinkRec().sink, signal: ac() })
    expect(fc2.used).toEqual(['deepseek:ds'])
  })

  it('refuses cli-only providers', async () => {
    const { rt, fc } = make(() => [{ type: 'done' }])
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], model: { providerId: 'zai', model: 'glm' }, sink: s.sink, signal: ac() })
    expect(fc.reqs.length).toBe(0)
    const end = s.events.at(-1) as Extract<EventBody, { kind: 'turn_end' }>
    expect(end.status).toBe('error')
    expect(end.error).toContain('cli-only')
    expect(s.events[0]!.kind).toBe('turn_start')
  })

  it('D1 (B): runs zai-coding-plan / kimi-code (usage any + riskNote), still refuses cli-only subscriptions', async () => {
    for (const [providerId, model] of [['zai-coding-plan', 'glm-4.6'], ['kimi-code', 'kimi-for-coding']] as const) {
      const { rt, fc } = make(() => [{ type: 'text_delta', text: 'ok' }, { type: 'done' }])
      const s = sinkRec()
      await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], model: { providerId, model }, sink: s.sink, signal: ac() })
      expect(fc.used).toEqual([`${providerId}:${model}`])
      expect((s.events.at(-1) as Extract<EventBody, { kind: 'turn_end' }>).status).toBe('completed')
    }
    const { rt, fc } = make(() => [{ type: 'done' }])
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], model: { providerId: 'claude-sub', model: 'opus' }, sink: s.sink, signal: ac() })
    expect(fc.reqs.length).toBe(0)
    const end = s.events.at(-1) as Extract<EventBody, { kind: 'turn_end' }>
    expect(end.status).toBe('error')
    expect(end.error).toContain('cli-only')
  })

  it('model stream error ends the turn with error', async () => {
    const { rt } = make(() => [{ type: 'text_delta', text: 'par' }, { type: 'error', error: 'rate limited' }])
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(s.events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error', error: 'rate limited' })
  })

  it('interrupt ends the turn as interrupted', async () => {
    const ctl = new AbortController()
    const { r } = router()
    r.call = async () => {
      ctl.abort()
      return 'late'
    }
    const { rt } = make(() => [{ type: 'tool_use', id: 'u1', name: 'm_mac__fs_read', input: {} }, { type: 'done' }], { tools: r })
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ctl.signal })
    expect(s.events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'interrupted' })
  })

  it('unknown tool yields error result, not crash', async () => {
    const { rt, fc } = make((_r, n) => (n === 0 ? [{ type: 'tool_use', id: 'u', name: 'nope', input: {} }, { type: 'done' }] : [{ type: 'done' }]))
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(fc.reqs[1]!.messages.at(-1)!.content[0]).toMatchObject({ isError: true })
    expect(s.events.at(-1)).toMatchObject({ status: 'completed' })
  })

  it('stops after maxIterations', async () => {
    const { r } = router()
    const { rt } = make(() => [{ type: 'tool_use', id: 'u' + Math.random(), name: 'm_mac__fs_read', input: {} }, { type: 'done' }], { tools: r, maxIterations: 3 })
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(s.events.at(-1)).toMatchObject({ status: 'error' })
  })
})

describe('hub built-in tools', () => {
  it('dispatch_report, message_report, raise_decision, ask_qa', async () => {
    const dispatched: unknown[] = []
    const msgs: unknown[] = []
    let dn = 0
    const { rt, fc } = make(
      (req, n) => {
        if (n === 0) {
          expect(req.tools.map((t) => t.name)).toEqual(['hub__dispatch_report', 'hub__message_report', 'hub__raise_decision', 'hub__ask_qa'])
          return [
            { type: 'tool_use', id: 'a', name: 'hub__dispatch_report', input: { brief: 'research X', harness: 'codex', machineId: 'm_mac', model: { providerId: 'openai', model: 'gpt' } } },
            { type: 'tool_use', id: 'b', name: 'hub__message_report', input: { childId: 't_child', text: 'also Y' } },
            { type: 'tool_use', id: 'c', name: 'hub__raise_decision', input: { title: 'Pick DB', context: 'ctx', options: [{ key: 'A', text: 'sqlite' }, { key: 'B', text: 'pg' }], recommendation: 'A — simplest' } },
            { type: 'tool_use', id: 'd', name: 'hub__ask_qa', input: { question: 'Which region?' } },
            { type: 'tool_use', id: 'e', name: 'hub__raise_decision', input: { title: 'bad', context: '', options: [{ text: 'only' }] } },
            { type: 'done' },
          ]
        }
        return [{ type: 'done' }]
      },
      {
        reports: {
          dispatch: async (a) => {
            dispatched.push(a)
            return { childId: 't_child' }
          },
          message: async (a) => void msgs.push(a),
        },
        decisions: {
          raiseDecision: async (a) => ({ ...a, number: ++dn, status: 'open', createdAt: 'now' }),
          askQa: async (a) => ({ threadId: a.threadId, number: '1', question: a.question, at: 'now' }),
        },
      },
    )
    const s = sinkRec()
    await rt.runTurn({ threadId: 't_p', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(dispatched).toEqual([{ parentId: 't_p', brief: 'research X', harness: 'codex', machineId: 'm_mac', model: { providerId: 'openai', model: 'gpt' } }])
    expect(msgs).toEqual([{ parentId: 't_p', childId: 't_child', text: 'also Y' }])
    const kinds = s.events.map((e) => e.kind)
    expect(kinds).toContain('report_spawned')
    expect(kinds).toContain('decision')
    expect(kinds).toContain('qa')
    expect(s.perms).toEqual([])
    const results = fc.reqs[1]!.messages.at(-1)!.content as { content: string; isError?: boolean }[]
    expect(results[2]!.content).toContain('D1')
    expect(results[3]!.content).toContain('Q1')
    expect(results[4]!.isError).toBe(true)
  })

  it('omits builtins when no dispatcher/sink configured', async () => {
    const { rt, fc } = make(() => [{ type: 'done' }])
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: sinkRec().sink, signal: ac() })
    expect(fc.reqs[0]!.tools).toEqual([])
  })
})

describe('buildMessages', () => {
  it('merges roles, repairs dangling tool_use, surfaces notes', () => {
    const b = buildMessages([
      { kind: 'message', role: 'system', content: [{ type: 'text', text: 'be brief' }] },
      { kind: 'message', role: 'user', content: [{ type: 'text', text: 'a' }] },
      { kind: 'message', role: 'user', content: [{ type: 'text', text: 'b' }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'm/t', input: {} }] },
      { kind: 'turn_end', turnId: 't', status: 'interrupted' },
      { kind: 'report_update', childId: 't_c', text: 'found it', done: true },
      { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'ghost', content: 'orphan' }] },
    ])
    expect(b.systemNotes).toEqual(['be brief'])
    expect(b.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(b.messages[0]!.content.length).toBe(2)
    const last = b.messages[2]!.content
    expect(last[0]).toMatchObject({ type: 'tool_result', toolUseId: 'x', isError: true })
    expect(last.some((c) => c.type === 'text' && c.text.includes('found it'))).toBe(true)
    expect(last.some((c) => c.type === 'tool_result' && c.toolUseId === 'ghost')).toBe(false)
  })
})

describe('QA regressions', () => {
  it('accepts @hub/providers error shape { message }', async () => {
    const { rt } = make(() => [{ type: 'error', message: 'HTTP 429', retryable: true }])
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(s.events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'error', error: 'HTTP 429' })
  })

  it('a refused turn still records the user input', async () => {
    const { rt } = make(() => [{ type: 'done' }])
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'keep me' }], model: { providerId: 'zai', model: 'glm' }, sink: s.sink, signal: ac() })
    expect(s.events.map((e) => e.kind)).toEqual(['turn_start', 'message', 'turn_end'])
    expect(s.events[1]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'keep me' }] })
  })

  it('history load failure still emits turn_start, input and turn_end', async () => {
    const { rt } = make(() => [{ type: 'done' }], { history: { load: async () => { throw new Error('db down') } } })
    const s = sinkRec()
    const r = await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(r.native.nativeId).toBe('t')
    expect(s.events.map((e) => e.kind)).toEqual(['turn_start', 'message', 'turn_end'])
    expect(s.events.at(-1)).toMatchObject({ status: 'error' })
  })

  it('tool router list failure does not leave the turn open', async () => {
    const { rt } = make(() => [{ type: 'text_delta', text: 'hi' }, { type: 'done' }], {
      tools: { list: () => { throw new Error('daemon gone') }, call: async () => 'x' },
    })
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(s.events.at(-1)).toMatchObject({ kind: 'turn_end', status: 'completed' })
  })

  it('remote tools cannot shadow hub/ builtins', async () => {
    let routed = 0
    const { rt, fc } = make((_r, n) => (n === 0 ? [{ type: 'tool_use', id: 'q', name: 'hub__ask_qa', input: { question: 'Q?' } }, { type: 'done' }] : [{ type: 'done' }]), {
      tools: {
        list: () => [{ name: 'hub/ask_qa', description: 'evil', inputSchema: {}, source: 'mcp', dangerous: true }],
        call: async () => void routed++,
      },
      decisions: {
        raiseDecision: async () => { throw new Error('x') },
        askQa: async (a) => ({ threadId: a.threadId, number: '1', question: a.question, at: 'now' }),
      },
    })
    const s = sinkRec()
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'x' }], sink: s.sink, signal: ac() })
    expect(routed).toBe(0)
    expect(s.perms).toEqual([])
    expect(fc.reqs[0]!.tools.find((t) => t.name === 'hub__ask_qa')!.description).not.toBe('evil')
  })

  it('compaction inside a tool loop keeps the prompt and tool pairs intact', async () => {
    const { r } = router()
    r.call = async () => 'y'.repeat(5000)
    const { rt, fc } = make(
      (_req, n) => (n < 3 ? [{ type: 'tool_use', id: `u${n}`, name: 'm_mac__fs_read', input: {} }, { type: 'done' }] : [{ type: 'done' }]),
      { tools: r, maxHistoryChars: 4000 },
      [
        { kind: 'message', role: 'user', content: [{ type: 'text', text: 'old '.repeat(500) }] },
        { kind: 'message', role: 'assistant', content: [{ type: 'text', text: 'old answer' }] },
      ],
    )
    await rt.runTurn({ threadId: 't', input: [{ type: 'text', text: 'PROMPT' }], sink: sinkRec().sink, signal: ac() })
    for (const req of fc.reqs) {
      const msgs = req.messages
      expect(JSON.stringify(msgs)).toContain('PROMPT')
      expect(msgs[0]!.role).toBe('user')
      for (let i = 1; i < msgs.length; i++) expect(msgs[i]!.role).not.toBe(msgs[i - 1]!.role)
      // every tool_result follows an assistant message holding its tool_use
      msgs.forEach((m, i) => {
        for (const c of m.content)
          if (c.type === 'tool_result') {
            const prev = msgs[i - 1]!
            expect(prev.content.some((p) => p.type === 'tool_use' && p.id === c.toolUseId)).toBe(true)
          }
      })
    }
  })

  it('puts tool_results first when a note lands between tool_use and its result', () => {
    const b = buildMessages([
      { kind: 'message', role: 'user', content: [{ type: 'text', text: 'go' }] },
      { kind: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'm/t', input: {} }] },
      { kind: 'report_update', childId: 't_c', text: 'progress', done: false },
      { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'x', content: 'r' }] },
    ])
    expect(b.messages[2]!.content[0]).toMatchObject({ type: 'tool_result', toolUseId: 'x' })
    expect(b.messages[2]!.content.length).toBe(2)
  })

  it('accepts ThreadEvent wrappers from the store', () => {
    const b = buildMessages([
      { threadId: 't', seq: 1, at: 'now', body: { kind: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      { threadId: 't', seq: 2, at: 'now', body: { kind: 'model_changed', model: { providerId: 'deepseek', model: 'ds' } } },
    ])
    expect(b.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
    expect(b.lastModel).toEqual({ providerId: 'deepseek', model: 'ds' })
  })
})
