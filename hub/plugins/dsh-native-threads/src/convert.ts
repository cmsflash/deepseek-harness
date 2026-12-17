/**
 * Turns the hub's events for one native thread (Claude Code, Codex) into the harness's thread events, so the harness
 * shows the native session with its own list, conversation view and tool cards. Pure: no I/O, no clock unless asked.
 *
 * The harness's thread is a sequence of turns; a turn is a user message followed by steps; a step is one model
 * message plus the results of the tool calls it made. Native transcripts carry no such marks, so they are inferred:
 *   - a user message with text starts a turn (and ends the one before);
 *   - consecutive assistant entries are one model message (Claude Code writes each content block as its own line);
 *   - a step ends when every tool call of its message has a result, or when the next model message begins;
 *   - a turn ends at the hub's `turn_end`, at the next user message, or when the caller calls `close()`.
 */

export interface HubEvent { seq: number; at: string; body: any }

/** One harness event before it gets its place in the thread (`seq`). */
export interface Draft { type: string; time: number; data: any; surfaceOp?: 'append' }

export interface ConverterOptions {
  /** Prefix for message ids, unique per thread. */
  idPrefix: string
  /** Shown by the harness as where the message came from, e.g. `claude-code` and the machine's name. */
  provider: string
  model: string
}

export class NativeConverter {
  private turn = 0
  private step = 0
  private turnOpen = false
  private stepOpen = false
  /** Tool calls still waiting for a result: call id -> the step that made the call. */
  private readonly calls = new Map<string, number>()
  /** Assistant content collected since the last flush: one model message in the making. */
  private pending: { blocks: any[]; time: number; seq: number } | undefined
  private n = 0
  /** Time of the latest event fed, in ms; never goes backwards. */
  lastTime = 0
  /** Time of the latest entry of the open turn: when the turn is ended by the next user message, it ended here. */
  private turnLast = 0

  constructor(private readonly o: ConverterOptions) {}

  /** True while a turn is open (the harness shows the thread as working). */
  get open(): boolean { return this.turnOpen || this.pending !== undefined }

  /** Events for one hub event. Assistant content is held until `flush()` or the next non-assistant event. */
  feed(e: HubEvent): Draft[] {
    const b = e.body ?? {}
    // Only transcript messages and turn ends carry a time of the conversation. The hub's own entries (markers for
    // transcript lines without content, state changes) carry the time the hub stored them, which for an uploaded
    // history is the upload time; taking those would push every later message to that time.
    if (b.kind !== 'message' && b.kind !== 'turn_end') return []
    const parsed = Date.parse(e.at)
    const time = Math.max(this.lastTime, Number.isFinite(parsed) ? parsed : this.lastTime)
    this.lastTime = time
    const out: Draft[] = []
    if (b.kind === 'message') {
      const content: any[] = Array.isArray(b.content) ? b.content : []
      const results = content.filter((c) => c?.type === 'tool_result')
      if (b.role === 'assistant') {
        const blocks: any[] = []
        for (const c of content) {
          if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim() !== '') blocks.push({ type: 'text', text: c.text })
          else if (c?.type === 'thinking' && typeof c.text === 'string' && c.text.trim() !== '') blocks.push({ type: 'reasoning', text: c.text })
          else if (c?.type === 'tool_use' && typeof c.id === 'string') {
            blocks.push({ type: 'tool-call', id: c.id, name: String(c.name ?? 'tool'), arguments: typeof c.input === 'string' ? c.input : JSON.stringify(c.input ?? {}) })
          }
        }
        if (blocks.length) {
          if (this.pending) this.pending.blocks.push(...blocks)
          else this.pending = { blocks, time, seq: e.seq }
        }
      } else if (b.role === 'user') {
        const parts: any[] = []
        for (const c of content) {
          if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim() !== '') parts.push({ type: 'text', text: c.text })
          else if (c?.type === 'image') parts.push({ type: 'text', text: '[image]' })
        }
        if (parts.length) {
          out.push(...this.close(this.turnLast || time))
          this.turn++
          this.step = 0
          this.turnOpen = true
          out.push({ type: 'turn/start', time, data: { turn: this.turn } })
          out.push({ type: 'user/message', time, surfaceOp: 'append', data: { id: this.id(e.seq), role: 'user', content: parts, source: { kind: 'user' } } })
        }
      }
      for (const r of results) out.push(...this.result(r, e.seq, time))
    } else if (b.kind === 'turn_end') {
      out.push(...this.close(time, b.status, b.error))
    }
    if (b.kind === 'message' && b.role !== 'system') this.turnLast = time
    return out
  }

  /** Emit the model message collected so far. Call at the end of a batch so the latest text is visible. */
  flush(): Draft[] {
    const p = this.pending
    if (!p) return []
    this.pending = undefined
    const out: Draft[] = []
    if (!this.turnOpen) {
      // A transcript (or the loaded tail of one) can begin with the assistant.
      this.turn++
      this.step = 0
      this.turnOpen = true
      out.push({ type: 'turn/start', time: p.time, data: { turn: this.turn } })
    }
    if (this.stepOpen) out.push({ type: 'step/end', time: p.time, data: { turn: this.turn, step: this.step } })
    this.step++
    out.push({ type: 'step/start', time: p.time, data: { turn: this.turn, step: this.step } })
    out.push({
      type: 'assistant/message', time: p.time, surfaceOp: 'append',
      data: {
        turn: this.turn, step: this.step, stream: [],
        message: { id: this.id(p.seq), role: 'assistant', content: p.blocks, source: { kind: 'model', provider: this.o.provider, model: this.o.model } },
      },
    })
    let made = 0
    for (const c of p.blocks) {
      if (c.type !== 'tool-call') continue
      made++
      this.calls.set(c.id, this.step)
      out.push({ type: 'tool/call', time: p.time, data: { turn: this.turn, step: this.step, callId: c.id, name: c.name, arguments: c.arguments } })
    }
    this.stepOpen = made > 0
    if (!this.stepOpen) out.push({ type: 'step/end', time: p.time, data: { turn: this.turn, step: this.step } })
    return out
  }

  /** End the open step and turn, if any. */
  close(time: number, status: 'completed' | 'interrupted' | 'error' = 'completed', error?: string): Draft[] {
    const out = this.flush()
    if (this.stepOpen) {
      out.push({ type: 'step/end', time, data: { turn: this.turn, step: this.step } })
      this.stepOpen = false
    }
    if (this.turnOpen) {
      const reason = status === 'interrupted' ? { kind: 'aborted', reason: { kind: 'legacy' } }
        : status === 'error' ? { kind: 'error', error: { message: error || 'the turn failed', code: 'UNKNOWN' } }
          : { kind: 'completed' }
      out.push({ type: 'turn/end', time, data: { turn: this.turn, reason } })
      this.turnOpen = false
    }
    this.calls.clear()
    return out
  }

  private result(r: any, seq: number, time: number): Draft[] {
    const out = this.flush()
    const callId = String(r.toolUseId ?? '')
    const step = this.calls.get(callId)
    if (step === undefined) return out // its call is before the loaded part of the transcript
    this.calls.delete(callId)
    const text = typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')
    out.push({
      type: 'tool/result', time, surfaceOp: 'append',
      data: {
        turn: this.turn, step,
        message: {
          id: this.id(seq), role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', callId }, toolCallId: callId,
          ...(r.isError ? { isError: true } : {}),
        },
      },
    })
    if (this.stepOpen && ![...this.calls.values()].includes(this.step)) {
      out.push({ type: 'step/end', time, data: { turn: this.turn, step: this.step } })
      this.stepOpen = false
    }
    return out
  }

  private id(seq: number): string { return `${this.o.idPrefix}-${seq}-${this.n++}` }
}
