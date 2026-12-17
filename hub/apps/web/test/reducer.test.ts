import { describe, expect, it } from 'vitest'
import type { Thread, ThreadEvent } from '@hub/protocol'
import { applyEvents, buildTree, emptyView, filterThreads, flattenTree } from '../src/reducer'

const ev = (seq: number, body: ThreadEvent['body']): ThreadEvent => ({ threadId: 't1', seq, at: '2026-11-25T00:00:00Z', body })

describe('applyEvents', () => {
  it('folds messages, tool calls/results, permissions, decisions; ignores replays', () => {
    let v = applyEvents(emptyView(), [
      ev(2, { kind: 'message', role: 'assistant', content: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text: 'hi' }, { type: 'tool_use', id: 'u1', name: 'shell.exec', input: { cmd: 'ls' }, machineId: 'm_mac' }] }),
      ev(1, { kind: 'turn_start', turnId: 'x', model: { providerId: 'anthropic', model: 'claude' } }),
      ev(3, { kind: 'message', role: 'user', content: [{ type: 'tool_result', toolUseId: 'u1', content: 'a\nb' }] }),
      ev(4, { kind: 'permission_request', requestId: 'p1', tool: 'fs.write', input: {} }),
    ])
    expect(v.lastSeq).toBe(4)
    expect(v.running).toBe(true)
    expect(v.model?.model).toBe('claude')
    expect(v.items.map((i) => i.k)).toEqual(['msg', 'tool', 'perm'])
    const tool = v.items[1]!
    expect(tool.k === 'tool' && tool.result?.content).toBe('a\nb')
    expect(v.pendingPermissions).toBe(1)

    const before = v
    v = applyEvents(v, [ev(3, { kind: 'turn_end', turnId: 'x', status: 'completed' })])
    expect(v).toBe(before) // replayed seq ignored

    v = applyEvents(v, [
      ev(5, { kind: 'permission_response', requestId: 'p1', allow: true }),
      ev(6, { kind: 'decision', decision: { threadId: 't1', number: 1, title: 'Pick', context: '', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], status: 'open', createdAt: '' } }),
      ev(7, { kind: 'model_changed', model: { providerId: 'deepseek', model: 'deepseek-chat' } }),
      ev(8, { kind: 'turn_end', turnId: 'x', status: 'completed' }),
    ])
    expect(v.pendingPermissions).toBe(0)
    expect(v.decisions.get(1)?.title).toBe('Pick')
    expect(v.model?.providerId).toBe('deepseek')
    expect(v.running).toBe(false)
  })

  it('a turn_end after "state running" leaves the view idle (or error), like the hub does', () => {
    let v = applyEvents(emptyView(), [
      ev(1, { kind: 'state', state: 'running' }),
      ev(2, { kind: 'turn_start', turnId: 'a' }),
      ev(3, { kind: 'turn_end', turnId: 'a', status: 'completed' }),
    ])
    expect(v.state).toBe('idle')
    v = applyEvents(v, [ev(4, { kind: 'state', state: 'running' }), ev(5, { kind: 'turn_end', turnId: 'b', status: 'error', error: 'x' })])
    expect(v.state).toBe('error')
    v = applyEvents(v, [ev(6, { kind: 'state', state: 'archived' }), ev(7, { kind: 'turn_end', turnId: 'c', status: 'completed' })])
    expect(v.state).toBe('archived')
  })
})

const th = (id: string, parentId?: string, updatedAt = '2026-01-01', machineId = 'm_hub'): Thread => ({ id, title: id, harness: 'server', machineId, parentId, state: 'idle', origin: 'hub', lastSeq: 0, createdAt: '', updatedAt })

describe('tree', () => {
  it('nests by parentId, orphans become roots, filter keeps ancestors', () => {
    const ts = [th('a'), th('b', 'a'), th('c', 'b', '2026-01-01', 'm_mac'), th('d', 'missing', '2026-02-01')]
    const rows = flattenTree(buildTree(ts))
    expect(rows.map((r) => [r.thread.id, r.depth])).toEqual([['d', 0], ['a', 0], ['b', 1], ['c', 2]])
    const f = filterThreads(ts, { machine: 'm_mac' })
    expect(f.map((t) => t.id).sort()).toEqual(['a', 'b', 'c'])
    expect(filterThreads(ts, { q: 'D' }).map((t) => t.id)).toEqual(['d'])
  })
})
