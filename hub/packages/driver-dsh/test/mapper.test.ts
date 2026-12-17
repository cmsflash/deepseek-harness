import { describe, expect, it } from 'vitest'
import {
  addUsage, assistantBlocks, intervalStatus, isInboxReceipt, mapDshEvent, parseArguments, parseDshLine, resultText, toDshBlocks, turnStatus,
} from '../src/index.ts'

// Shapes as captured from a real DSH jsonrpc child (fork b150a551b8, examples/jsonrpc-agent snapshots).
const assistantToolCall = {
  type: 'assistant/message', seq: 62, time: 0,
  data: {
    turn: 1, step: 1,
    message: {
      role: 'assistant', id: 'm1', source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      content: [
        { type: 'reasoning', text: 'The user wants me to run a command.' },
        { type: 'tool-call', id: 'call_00_R', name: 'bash', arguments: '{"command": "echo dsh-sdk-proof-7391", "description": "Run the echo command"}' },
      ],
    },
    usage: { inputTokens: 123, outputTokens: 89, cacheReadTokens: 1664, reasoningTokens: 17 },
  },
}
const toolResult = {
  type: 'tool/result', seq: 64, time: 0,
  data: {
    turn: 1, step: 1,
    message: {
      role: 'user', id: 'm2', source: { kind: 'tool', callId: 'call_00_R' },
      content: [{ type: 'tool-result', toolCallId: 'call_00_R', content: [{ type: 'text', text: 'dsh-sdk-proof-7391\n' }], isError: false }],
    },
  },
  sourceEventSeqs: [63], surfaceOp: 'append',
}
const model = { providerId: 'deepseek', model: 'deepseek-v4-flash' }

describe('mapDshEvent', () => {
  it('assistant/message -> thinking + tool_use with parsed arguments', () => {
    expect(mapDshEvent(assistantToolCall, model)).toEqual([{
      kind: 'message', role: 'assistant', model,
      content: [
        { type: 'thinking', text: 'The user wants me to run a command.' },
        { type: 'tool_use', id: 'call_00_R', name: 'bash', input: { command: 'echo dsh-sdk-proof-7391', description: 'Run the echo command' } },
      ],
    }])
  })
  it('tool/result -> user tool_result; errors keep isError', () => {
    expect(mapDshEvent(toolResult)).toEqual([{ kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'call_00_R', content: 'dsh-sdk-proof-7391\n' }] }])
    const err = { ...toolResult, data: { ...toolResult.data, message: { ...toolResult.data.message, content: [{ type: 'tool-result', toolCallId: 'c', content: [{ type: 'text', text: 'Error: nope' }], isError: true }] } } }
    expect(mapDshEvent(err)[0]).toMatchObject({ content: [{ type: 'tool_result', toolUseId: 'c', content: 'Error: nope', isError: true }] })
  })
  it('drops markers, chunks, prompts and audit events; drops empty assistant messages', () => {
    for (const type of ['turn/start', 'turn/end', 'step/start', 'assistant/chunk', 'user/message', 'request/header', 'session/title', 'approval/asked', 'todo/write', 'agent/inbox/spliced']) {
      expect(mapDshEvent({ type, data: {} })).toEqual([])
    }
    expect(mapDshEvent({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '' }] } } })).toEqual([])
    expect(mapDshEvent(undefined)).toEqual([])
  })
  it('text, images and malformed arguments', () => {
    expect(assistantBlocks([{ type: 'text', text: 'hi' }, { type: 'image', attachment: { id: 'a1', mediaType: 'image/png' } }, { type: 'mystery' }])).toEqual([
      { type: 'text', text: 'hi' }, { type: 'text', text: '[image image/png a1]' },
    ])
    expect(parseArguments('{bad')).toBe('{bad')
    expect(parseArguments('')).toEqual({})
    expect(resultText([{ type: 'text', text: 'a' }, { type: 'image', attachment: { id: 'x' } }])).toBe('a[image x]')
  })
})

describe('status and usage', () => {
  it('turnStatus covers TurnEndReasonMap', () => {
    expect(turnStatus({ kind: 'completed' })).toEqual({ status: 'completed' })
    expect(turnStatus({ kind: 'max-tokens' })).toEqual({ status: 'completed', error: 'max-tokens' })
    expect(turnStatus({ kind: 'aborted', reason: { kind: 'user' } })).toEqual({ status: 'interrupted' })
    expect(turnStatus({ kind: 'interrupted' })).toEqual({ status: 'interrupted' })
    expect(turnStatus({ kind: 'blocked' }).status).toBe('error')
    expect(turnStatus({ kind: 'error', error: { message: 'session "s1" ... (id collision)', code: 'UNKNOWN' } })).toEqual({ status: 'error', error: 'session "s1" ... (id collision)' })
    expect(turnStatus(undefined)).toEqual({ status: 'error', error: 'no turn/end event' })
  })
  it('intervalStatus: error wins, cancel -> interrupted, else last', () => {
    expect(intervalStatus([{ kind: 'completed' }, { kind: 'completed' }], false)).toEqual({ status: 'completed' })
    expect(intervalStatus([{ kind: 'error', error: { message: 'x' } }, { kind: 'completed' }], false)).toEqual({ status: 'error', error: 'x' })
    expect(intervalStatus([{ kind: 'aborted' }], true)).toEqual({ status: 'interrupted' })
    expect(intervalStatus([], true)).toEqual({ status: 'interrupted' })
    expect(intervalStatus([], false).status).toBe('error')
  })
  it('addUsage sums disjoint counts', () => {
    const u = addUsage(addUsage({}, assistantToolCall.data.usage), { inputTokens: 1, outputTokens: 2 })
    expect(u).toEqual({ inputTokens: 124, outputTokens: 91, cacheReadTokens: 1664 })
    expect(addUsage({}, undefined)).toEqual({})
  })
})

describe('input and receipts', () => {
  it('toDshBlocks turns hub blocks into text blocks', () => {
    expect(toDshBlocks([{ type: 'text', text: 'go' }, { type: 'image', mediaType: 'image/png', dataRef: 'b1' }])).toEqual([{ type: 'text', text: 'go' }, { type: 'text', text: '[image image/png b1]' }])
    expect(toDshBlocks([])).toEqual([{ type: 'text', text: '' }])
  })
  it('isInboxReceipt matches the queued message id', () => {
    const ev = { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'msg-1', role: 'user', content: [] }] } }
    expect(isInboxReceipt(ev, 'msg-1')).toBe(true)
    expect(isInboxReceipt(ev, 'msg-2')).toBe(false)
    expect(isInboxReceipt({ type: 'agent/inbox/spliced', data: { removedCount: 1, inserted: [] } }, 'msg-1')).toBe(false)
  })
})

describe('parseDshLine (stored log lines, for a mirror converter)', () => {
  it('maps prompts, turn markers and messages; skips header and packed rows', () => {
    expect(parseDshLine(JSON.stringify({ type: 'session', version: 0, id: 's', createdAt: 1 }))).toEqual([])
    expect(parseDshLine(JSON.stringify({ type: 'text-chunks', seq0: 3 }))).toEqual([])
    expect(parseDshLine(JSON.stringify({ type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } }))).toEqual([{ kind: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }])
    expect(parseDshLine(JSON.stringify({ type: 'user/message', data: { content: [{ type: 'text', text: 'ctx' }], source: { kind: 'plugin' } } }))).toEqual([])
    expect(parseDshLine(JSON.stringify({ type: 'turn/start', data: { turn: 2 } }))).toEqual([{ kind: 'turn_start', turnId: 'dsh-turn-2' }])
    expect(parseDshLine(JSON.stringify({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }))).toEqual([{ kind: 'turn_end', turnId: 'dsh-turn-2', status: 'completed' }])
    expect(parseDshLine(JSON.stringify(toolResult))[0]).toMatchObject({ kind: 'message', role: 'user' })
    expect(parseDshLine('{not json')).toEqual([])
  })
})
