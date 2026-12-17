import type {
  ContentBlock,
  EventBody,
  HarnessDriver,
  HarnessKind,
  ModelSelection,
  NativeRef,
  ThreadId,
  ToolDescriptor,
  TurnSink,
  Usage,
} from '@hub/protocol'
import { builtinsAvailable, callBuiltin, HUB_TOOL_PREFIX } from './builtins.js'
import { buildMessages, compactMessages } from './history.js'
import type {
  ChatMessage,
  DecisionSink,
  ModelTool,
  ProviderRegistry,
  ReportDispatcher,
  ThreadHistory,
  ToolRouter,
} from './interfaces.js'
import { ToolNameMap } from './toolnames.js'

export interface ServerRuntimeOptions {
  providers: ProviderRegistry
  history: ThreadHistory
  tools?: ToolRouter
  reports?: ReportDispatcher
  decisions?: DecisionSink
  system?: string
  defaultModel?: ModelSelection
  maxIterations?: number // model calls per turn (default 40)
  maxToolResultChars?: number // default 100_000
  maxHistoryChars?: number // compaction stub budget (default 2_000_000)
  maxTokens?: number
  emitUserMessage?: boolean // default true: emit the turn's input as a user message event
  // extra policy on top of ToolDescriptor.dangerous; return true to require a permission grant
  needsPermission?: (addr: string, desc: ToolDescriptor | undefined) => boolean
  defaultMachineId?: string // for dispatch_report when the model omits machineId (default m_hub)
  onDelta?: (threadId: ThreadId, delta: { type: 'text' | 'thinking'; text: string }) => void // live streaming hook
  newId?: () => string
}

export interface ServerTurnArgs {
  threadId?: ThreadId // preferred; falls back to native.nativeId
  native?: NativeRef
  input: ContentBlock[]
  model?: ModelSelection
  cwd?: string
  createNative?: boolean
  sink: TurnSink
  signal: AbortSignal
}

export class RuntimeRefusal extends Error {}

let idCounter = 0
const defaultId = () => `${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`

function addUsage(a: Usage, b?: Usage): Usage {
  if (!b) return a
  const r: Usage = { ...a }
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'costUsd'] as const) {
    if (b[k] !== undefined) r[k] = (r[k] ?? 0) + b[k]!
  }
  return r
}

export class ServerRuntime implements HarnessDriver {
  readonly kind: HarnessKind = 'server'
  private o: ServerRuntimeOptions
  private newId: () => string

  constructor(opts: ServerRuntimeOptions) {
    this.o = opts
    this.newId = opts.newId ?? defaultId
  }

  async available(): Promise<boolean> {
    return true
  }

  async discover() {
    return [] // server threads live in the hub store, nothing to discover
  }

  async materialize(): Promise<NativeRef> {
    throw new Error('server threads have no native files to materialize')
  }

  // Validate a model selection for the server loop. Throws RuntimeRefusal.
  checkModel(sel: ModelSelection) {
    const profile = this.o.providers.getProfile(sel.providerId)
    if (!profile) throw new RuntimeRefusal(`unknown provider ${sel.providerId}`)
    if (profile.usage === 'cli-only')
      throw new RuntimeRefusal(
        `provider ${profile.id} is cli-only (subscription plan): run it through its official CLI on a machine, not the server runtime`,
      )
    if (profile.allowedHarnesses && !profile.allowedHarnesses.includes('server'))
      throw new RuntimeRefusal(`provider ${profile.id} does not allow the server harness`)
    return profile
  }

  async runTurn(args: ServerTurnArgs): Promise<{ native: NativeRef }> {
    const threadId = args.threadId ?? args.native?.nativeId
    if (!threadId) throw new Error('ServerRuntime.runTurn needs threadId (or native.nativeId)')
    // NativeRef excludes 'server' in protocol; server threads are identified by their hub id.
    const native = (args.native ?? ({ harness: 'server', nativeId: threadId } as unknown)) as NativeRef
    const { sink, signal } = args
    const turnId = `turn_${this.newId()}`
    const emit = (b: EventBody) => sink.emit(b)

    let built: ReturnType<typeof buildMessages>
    try {
      built = buildMessages(await this.o.history.load(threadId))
    } catch (e) {
      // contract: every turn emits turn_start ... turn_end; never lose the user's input
      emit(args.model ? { kind: 'turn_start', turnId, model: args.model } : { kind: 'turn_start', turnId })
      if (this.o.emitUserMessage !== false && args.input.length) emit({ kind: 'message', role: 'user', content: args.input })
      emit({ kind: 'turn_end', turnId, status: 'error', error: `history load failed: ${(e as Error)?.message ?? String(e)}` })
      return { native }
    }
    const model = args.model ?? built.lastModel ?? this.o.defaultModel

    emit(model ? { kind: 'turn_start', turnId, model } : { kind: 'turn_start', turnId })
    // Record the input before any refusal so a refused turn never drops what the human wrote.
    if (this.o.emitUserMessage !== false && args.input.length)
      emit({ kind: 'message', role: 'user', content: args.input })
    let usage: Usage = {}
    const end = (status: 'completed' | 'interrupted' | 'error', error?: string) => {
      const body: EventBody = { kind: 'turn_end', turnId, status }
      if (error) body.error = error
      if (Object.keys(usage).length) body.usage = usage
      emit(body)
      return { native }
    }

    if (!model) return end('error', 'no model selected for this server thread')
    let client
    try {
      client = this.o.providers.clientFor(this.checkModel(model))
    } catch (e) {
      return end('error', (e as Error).message)
    }
    if (built.lastModel && (built.lastModel.providerId !== model.providerId || built.lastModel.model !== model.model || built.lastModel.effort !== model.effort))
      emit({ kind: 'model_changed', model })

    const messages: ChatMessage[] = [...built.messages]
    if (args.input.length) {
      const last = messages[messages.length - 1]
      if (last?.role === 'user') messages[messages.length - 1] = { role: 'user', content: [...last.content, ...args.input] }
      else messages.push({ role: 'user', content: [...args.input] })
    }

    // tools
    let remote: ToolDescriptor[] = []
    try {
      remote = this.o.tools ? await this.o.tools.list() : []
    } catch (e) {
      // a flaky router must not leave the turn without turn_end; run with builtins only
      emit({ kind: 'state', state: 'running', detail: `tool list failed: ${(e as Error)?.message ?? String(e)}` })
    }
    const builtins = builtinsAvailable(this.o)
    const descs = new Map<string, ToolDescriptor>()
    // remote tools may not shadow hub/ builtins (execTool routes the hub/ prefix to builtins)
    for (const t of remote) if (!t.name.startsWith(HUB_TOOL_PREFIX)) descs.set(t.name, t)
    for (const t of builtins) descs.set(t.name, t)
    const names = new ToolNameMap(descs.keys())
    const modelTools: ModelTool[] = [...descs.values()].map((t) => ({
      name: names.safe(t.name)!,
      description: t.description,
      inputSchema: t.inputSchema ?? { type: 'object' },
    }))

    let system = this.o.system ?? ''
    if (built.systemNotes.length) system = [system, ...built.systemNotes].filter(Boolean).join('\n\n')
    if (args.cwd) system = [system, `Working directory: ${args.cwd}`].filter(Boolean).join('\n\n')

    const maxIter = this.o.maxIterations ?? 40
    try {
      for (let iter = 0; iter < maxIter; iter++) {
        if (signal.aborted) return end('interrupted')
        const req = {
          model: model.model,
          messages: compactMessages(messages, this.o.maxHistoryChars ?? 2_000_000),
          tools: modelTools,
          signal,
          ...(model.effort ? { effort: model.effort } : {}),
          ...(system ? { system } : {}),
          ...(this.o.maxTokens ? { maxTokens: this.o.maxTokens } : {}),
        }
        let text = ''
        let thinking = ''
        const uses: Extract<ContentBlock, { type: 'tool_use' }>[] = []
        let streamError: string | undefined
        for await (const ev of client.stream(req)) {
          if (ev.type === 'text_delta') {
            text += ev.text
            this.o.onDelta?.(threadId, { type: 'text', text: ev.text })
          } else if (ev.type === 'thinking_delta') {
            thinking += ev.text
            this.o.onDelta?.(threadId, { type: 'thinking', text: ev.text })
          } else if (ev.type === 'tool_use') {
            const addr = names.addr(ev.name) ?? ev.name
            const block: Extract<ContentBlock, { type: 'tool_use' }> = { type: 'tool_use', id: ev.id, name: addr, input: ev.input }
            if (!addr.startsWith(HUB_TOOL_PREFIX) && addr.includes('/')) block.machineId = addr.slice(0, addr.indexOf('/'))
            uses.push(block)
          } else if (ev.type === 'done') {
            usage = addUsage(usage, ev.usage)
          } else if (ev.type === 'error') {
            streamError = ev.message ?? ev.error ?? 'model stream error'
          }
          if (signal.aborted) break
        }
        const content: ContentBlock[] = []
        if (thinking) content.push({ type: 'thinking', text: thinking })
        if (text) content.push({ type: 'text', text })
        content.push(...uses)
        if (content.length) {
          emit({ kind: 'message', role: 'assistant', content, model })
          messages.push({ role: 'assistant', content })
        }
        if (signal.aborted) {
          this.emitInterruptedResults(uses, emit)
          return end('interrupted')
        }
        if (streamError) {
          this.emitInterruptedResults(uses, emit)
          return end('error', streamError)
        }
        if (!uses.length) return end('completed')

        const results: ContentBlock[] = []
        for (const u of uses) {
          if (signal.aborted) {
            results.push({ type: 'tool_result', toolUseId: u.id, content: 'Interrupted before running.', isError: true })
            continue
          }
          results.push(await this.execTool(u, descs.get(u.name), threadId, turnId, sink, signal))
        }
        emit({ kind: 'message', role: 'user', content: results })
        messages.push({ role: 'user', content: results })
        if (signal.aborted) return end('interrupted')
      }
      return end('error', `stopped after ${maxIter} model calls without finishing`)
    } catch (e) {
      if (signal.aborted) return end('interrupted')
      return end('error', (e as Error)?.message ?? String(e))
    }
  }

  private emitInterruptedResults(uses: { id: string }[], emit: (b: EventBody) => void) {
    if (!uses.length) return
    emit({
      kind: 'message',
      role: 'user',
      content: uses.map((u) => ({ type: 'tool_result', toolUseId: u.id, content: 'Tool call did not run (turn ended).', isError: true })),
    })
  }

  private async execTool(
    u: Extract<ContentBlock, { type: 'tool_use' }>,
    desc: ToolDescriptor | undefined,
    threadId: ThreadId,
    turnId: string,
    sink: TurnSink,
    signal: AbortSignal,
  ): Promise<ContentBlock> {
    const fail = (msg: string): ContentBlock => ({ type: 'tool_result', toolUseId: u.id, content: msg, isError: true })
    if (!desc) return fail(`Unknown tool ${u.name}`)
    try {
      const gated = !!desc.dangerous || !!this.o.needsPermission?.(u.name, desc)
      if (gated) {
        const requestId = `perm_${this.newId()}`
        const r = await sink.requestPermission(requestId, u.name, u.input)
        if (!r.allow) return fail(`Permission denied for ${u.name}${r.note ? `: ${r.note}` : ''}`)
      }
      let out: unknown
      if (u.name.startsWith(HUB_TOOL_PREFIX)) {
        const deps = {
          threadId,
          emit: (b: EventBody) => sink.emit(b),
          defaultMachineId: this.o.defaultMachineId ?? 'm_hub',
          ...(this.o.reports ? { reports: this.o.reports } : {}),
          ...(this.o.decisions ? { decisions: this.o.decisions } : {}),
        }
        out = await callBuiltin(u.name, u.input, deps)
      } else {
        if (!this.o.tools) return fail('No tool router configured')
        out = await this.o.tools.call(u.name, u.input, { threadId, turnId, toolUseId: u.id, signal })
      }
      return { type: 'tool_result', toolUseId: u.id, content: this.stringify(out) }
    } catch (e) {
      return fail(`Error: ${(e as Error)?.message ?? String(e)}`)
    }
  }

  private stringify(out: unknown): string {
    let s: string
    if (typeof out === 'string') s = out
    else if (out === undefined) s = ''
    else {
      try {
        s = JSON.stringify(out)
      } catch {
        s = String(out)
      }
    }
    const max = this.o.maxToolResultChars ?? 100_000
    return s.length > max ? `${s.slice(0, max)}\n[truncated ${s.length - max} chars]` : s
  }
}
