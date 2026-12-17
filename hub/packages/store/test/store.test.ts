import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubStore, StoreError } from '../src/index.ts'

let dir: string
let clock = 1_700_000_000_000
let s: HubStore
const now = () => clock
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hubstore-')); clock = 1_700_000_000_000; s = new HubStore({ dbPath: join(dir, 'hub.db'), blobDir: join(dir, 'blobs'), now }) })
afterEach(() => { try { s.close() } catch {} rmSync(dir, { recursive: true, force: true }) })

const text = (t: string) => ({ kind: 'message' as const, role: 'user' as const, content: [{ type: 'text' as const, text: t }] })

describe('migrations', () => {
  it('sets schema version and reopens idempotently', () => {
    expect(s.schemaVersion()).toBe(3)
    const t = s.createThread({ harness: 'server', machineId: 'm_hub', title: 'x' })
    s.close()
    s = new HubStore({ dbPath: join(dir, 'hub.db'), blobDir: join(dir, 'blobs'), now })
    expect(s.schemaVersion()).toBe(3)
    expect(s.getThread(t.id)?.title).toBe('x')
  })
})

describe('threads', () => {
  it('create/get/update/delete', () => {
    const t = s.createThread({ harness: 'claude-code', machineId: 'm_mac', title: 'Hello', native: { harness: 'claude-code', nativeId: 'abc', cwd: '/w' }, model: { providerId: 'anthropic', model: 'opus' } })
    expect(t.id).toMatch(/^t_/)
    expect(t.lastSeq).toBe(0)
    expect(s.getThread(t.id)).toEqual(t)
    expect(s.findByNative('claude-code', 'abc')?.id).toBe(t.id)
    expect(s.findByNative('claude-code', 'abc', 'm_win')).toBeUndefined()
    clock += 1000
    const u = s.updateThread(t.id, { title: 'Renamed', state: 'running', parentId: 't_p', model: undefined })
    expect(u.title).toBe('Renamed'); expect(u.model).toBeUndefined(); expect(u.updatedAt).not.toBe(t.updatedAt)
    expect(s.getThread(t.id)).toEqual(u)
    expect(() => s.updateThread('t_nope', { title: 'x' })).toThrow(StoreError)
    expect(s.deleteThread(t.id)).toBe(true)
    expect(s.getThread(t.id)).toBeUndefined()
  })
  it('rejects duplicate native on same machine', () => {
    s.createThread({ harness: 'codex', machineId: 'm_mac', native: { harness: 'codex', nativeId: 'n1' } })
    expect(() => s.createThread({ harness: 'codex', machineId: 'm_mac', native: { harness: 'codex', nativeId: 'n1' } })).toThrow()
    s.createThread({ harness: 'codex', machineId: 'm_hub', native: { harness: 'codex', nativeId: 'n1' } })
  })
  it('list with filters', () => {
    const a = s.createThread({ harness: 'server', machineId: 'm_hub', title: 'alpha 100%' })
    clock++; const b = s.createThread({ harness: 'claude-code', machineId: 'm_mac', title: 'beta', parentId: a.id, state: 'running' })
    clock++; s.createThread({ harness: 'codex', machineId: 'm_mac', title: 'gamma', state: 'archived', origin: 'mirrored' })
    expect(s.listThreads().map((t) => t.id)).toEqual([b.id, a.id])
    expect(s.listThreads({ includeArchived: true })).toHaveLength(3)
    expect(s.listThreads({ state: 'archived' })[0]?.title).toBe('gamma')
    expect(s.listThreads({ machineId: 'm_mac' }).map((t) => t.title)).toEqual(['beta'])
    expect(s.listThreads({ harness: 'server' })).toHaveLength(1)
    expect(s.listThreads({ parentId: a.id })[0]?.id).toBe(b.id)
    expect(s.listThreads({ parentId: null }).map((t) => t.id)).toEqual([a.id])
    expect(s.listThreads({ q: '100%' }).map((t) => t.id)).toEqual([a.id])
    expect(s.listThreads({ q: '%' })).toHaveLength(1)
    expect(s.listThreads({ origin: 'mirrored', includeArchived: true })).toHaveLength(1)
    expect(s.listThreads({ limit: 1 })).toHaveLength(1)
  })
  it('archived in the native app (D12 B): stored, filtered, and cleared; lists go by last activity', () => {
    const a = s.createThread({ harness: 'codex', machineId: 'm_mac', title: 'active', origin: 'mirrored', activityAt: '2026-11-20T00:00:00.000Z' })
    clock++; const b = s.createThread({ harness: 'codex', machineId: 'm_mac', title: 'archived', origin: 'mirrored', archived: true, activityAt: '2026-07-01T00:00:00.000Z' })
    clock++; const c = s.createThread({ harness: 'server', machineId: 'm_hub', title: 'hub thread' }) // no activityAt: updatedAt (2023)
    expect(s.getThread(b.id)).toMatchObject({ archived: true, activityAt: '2026-07-01T00:00:00.000Z' })
    expect(s.getThread(a.id)!.archived).toBeUndefined()
    expect(s.listThreads().map((t) => t.title)).toEqual(['active', 'archived', 'hub thread'])
    expect(s.listThreads({ archived: true }).map((t) => t.id)).toEqual([b.id])
    expect(s.listThreads({ archived: false }).map((t) => t.id)).toEqual([a.id, c.id])
    // uploading history bumps updatedAt, not the order
    clock += 10 ** 12
    s.appendEvents(b.id, [text('old')])
    expect(s.listThreads().map((t) => t.title)).toEqual(['active', 'archived', 'hub thread'])
    const u = s.updateThread(b.id, { archived: false, activityAt: '2026-11-26T00:00:00.000Z' })
    expect(u.archived).toBeUndefined()
    expect(s.getThread(b.id)).toEqual(u)
    expect(s.listThreads({ archived: true })).toEqual([])
    expect(s.listThreads().map((t) => t.title)).toEqual(['archived', 'active', 'hub thread'])
    expect(s.updateThread(b.id, { title: 'renamed' }).activityAt).toBe('2026-11-26T00:00:00.000Z') // untouched fields stay
  })
  it('migration v3 adds the columns to a v2 database; old threads are not archived', () => {
    const t = s.createThread({ harness: 'codex', machineId: 'm_mac', title: 'old' })
    s.db.exec('ALTER TABLE threads DROP COLUMN archived; ALTER TABLE threads DROP COLUMN activity_at; PRAGMA user_version = 2;')
    s.close()
    s = new HubStore({ dbPath: join(dir, 'hub.db'), blobDir: join(dir, 'blobs'), now })
    expect(s.schemaVersion()).toBe(3)
    expect(s.getThread(t.id)).toMatchObject({ title: 'old' })
    expect(s.getThread(t.id)!.archived).toBeUndefined()
    expect(s.listThreads({ archived: false }).map((x) => x.id)).toEqual([t.id])
  })
})

describe('events', () => {
  it('assigns gapless seq across batches and updates lastSeq', () => {
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' })
    const e1 = s.appendEvents(t.id, [text('a'), text('b')])
    expect(e1.map((e) => e.seq)).toEqual([1, 2])
    const e2 = s.appendEvents(t.id, [{ body: text('c'), nativeOffset: 42, at: '2026-01-01T00:00:00.000Z' }])
    expect(e2[0]).toMatchObject({ seq: 3, nativeOffset: 42, at: '2026-01-01T00:00:00.000Z' })
    expect(s.getThread(t.id)?.lastSeq).toBe(3)
    expect(s.appendEvents(t.id, [])).toEqual([])
    expect(s.listEvents(t.id).map((e) => e.seq)).toEqual([1, 2, 3])
    expect(s.listEvents(t.id, 1, 1).map((e) => e.seq)).toEqual([2])
    expect(s.listEvents(t.id, 3)).toEqual([])
    expect(s.listEvents(t.id)[2]).toEqual(e2[0])
  })
  it('throws for unknown thread and rolls back', () => {
    expect(() => s.appendEvents('t_x', [text('a')])).toThrow(StoreError)
  })
  it('separate threads have independent seq', () => {
    const a = s.createThread({ harness: 'server', machineId: 'm_hub' }); const b = s.createThread({ harness: 'server', machineId: 'm_hub' })
    s.appendEvents(a.id, [text('1'), text('2')]); expect(s.appendEvents(b.id, [text('1')])[0]?.seq).toBe(1)
  })
  it('transaction rollback leaves no partial events', () => {
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' })
    const bad = { kind: 'message', role: 'user', content: [] } as unknown as Parameters<HubStore['appendEvents']>[1][number]
    const circ: Record<string, unknown> = { kind: 'state', state: 'idle' }; circ.self = circ
    expect(() => s.appendEvents(t.id, [bad, circ as never])).toThrow()
    expect(s.listEvents(t.id)).toEqual([]); expect(s.getThread(t.id)?.lastSeq).toBe(0)
    expect(s.appendEvents(t.id, [text('ok')])[0]?.seq).toBe(1)
  })
})

describe('raw chunks', () => {
  const T = 't_raw'
  it('appends contiguous chunks, reassembles, rejects gaps/overlaps, idempotent replay', () => {
    const l1 = '{"a":1}\n', l2 = '{"b":"héllo"}\n', l3 = '{"c":3}\n'
    const b1 = Buffer.byteLength(l1), b2 = Buffer.byteLength(l2)
    expect(s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: 0, data: l1 })).toBe('appended')
    expect(s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: b1, data: l2 })).toBe('appended')
    expect(s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: 0, data: l1 })).toBe('duplicate')
    expect(s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: 0, data: l1 + l2 })).toBe('duplicate')
    expect(() => s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: 0, data: '{"x":9}\n' })).toThrow(/differs/)
    expect(() => s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: 3, data: 'xx\n' })).toThrow(StoreError)
    expect(() => s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: b1 + b2 + 5, data: l3 })).toThrow(/stored end/)
    try { s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: b1 + b2 + 5, data: l3 }) } catch (e) { expect((e as StoreError).code).toBe('raw_gap') }
    expect(s.appendRaw({ threadId: T, file: 's.jsonl', startOffset: b1 + b2, data: l3 })).toBe('appended')
    expect(s.rawEnd(T, 's.jsonl')).toBe(b1 + b2 + Buffer.byteLength(l3))
    expect(s.readRaw(T, 's.jsonl').toString()).toBe(l1 + l2 + l3)
    expect(s.readRaw(T, 's.jsonl', b1).toString()).toBe(l2 + l3)
    expect(s.readRaw(T, 's.jsonl', b1 + 3).toString()).toBe(Buffer.from(l2 + l3).subarray(3).toString())
    expect(s.readRaw(T, 's.jsonl', 10_000).length).toBe(0)
  })
  it('files are independent and listed', () => {
    s.appendRaw({ threadId: T, file: 'a.jsonl', startOffset: 0, data: 'x\n' })
    s.appendRaw({ threadId: T, file: 'subagents/b.jsonl', startOffset: 0, data: 'yy\n' })
    expect(() => s.appendRaw({ threadId: T, file: 'c.jsonl', startOffset: 5, data: 'z\n' })).toThrow()
    expect(s.rawFiles(T)).toEqual([{ file: 'a.jsonl', size: 2 }, { file: 'subagents/b.jsonl', size: 3 }])
  })
})

describe('machines', () => {
  it('upsert and presence', () => {
    const m = s.upsertMachine({ id: 'm_mac', name: 'Mac', os: 'darwin', harnesses: ['claude-code'], tools: [{ name: 'shell.exec', description: 'sh', inputSchema: {}, source: 'builtin' }], daemonVersion: '0.1' })
    expect(m.online).toBe(true)
    expect(s.getMachine('m_mac')).toEqual(m)
    s.upsertMachine({ id: 'm_mac', name: 'Mac2', os: 'darwin', harnesses: [], tools: [], daemonVersion: '0.2' })
    expect(s.getMachine('m_mac')?.name).toBe('Mac2')
    clock += 5000
    const off = s.setPresence('m_mac', false)
    expect(off?.online).toBe(false); expect(off?.lastSeen).toBe(new Date(clock).toISOString())
    s.upsertMachine({ id: 'm_hub', name: 'hub', os: 'linux', harnesses: [], tools: [], daemonVersion: '0.1' })
    s.markAllOffline()
    expect(s.listMachines().map((x) => [x.id, x.online])).toEqual([['m_hub', false], ['m_mac', false]])
    expect(s.setPresence('m_none', true)).toBeUndefined()
  })
})

describe('queue', () => {
  it('enqueue/peek/ack in order, per machine', () => {
    const c = [{ type: 'text' as const, text: 'hi' }]
    const q1 = s.enqueue('t1', 'm_mac', c, { providerId: 'p', model: 'm' })
    clock++; const q2 = s.enqueue('t1', 'm_mac', [{ type: 'text', text: 'again' }])
    clock++; const q3 = s.enqueue('t2', 'm_win', c)
    expect(s.peek('t1')).toEqual(q1)
    expect(s.pendingForMachine('m_mac').map((q) => q.id)).toEqual([q1.id, q2.id])
    expect(s.ack(q1.id)).toBe(true); expect(s.ack(q1.id)).toBe(false)
    expect(s.peek('t1')?.id).toBe(q2.id)
    expect(s.pendingForThread('t1').map((q) => q.id)).toEqual([q2.id])
    expect(s.retargetQueue('t1', 'm_hub')).toBe(1)
    expect(s.pendingForMachine('m_hub').map((q) => q.id)).toEqual([q2.id])
    expect(s.pendingForMachine('m_win')[0]?.id).toBe(q3.id)
    s.ack(q2.id); expect(s.peek('t1')).toBeUndefined()
  })
})

describe('decisions', () => {
  const opts = [{ key: 'A', text: 'yes' }, { key: 'B', text: 'no' }]
  it('numbers increase and are never reused', () => {
    const d1 = s.upsertDecision({ threadId: 't1', title: 'one', context: '', options: opts })
    const d2 = s.upsertDecision({ threadId: 't1', title: 'two', context: '', options: opts, recommendation: 'A — fine' })
    expect([d1.number, d2.number]).toEqual([1, 2])
    expect(d1.status).toBe('open')
    const a = s.answerDecision('t1', 1, 'D1: A')
    expect(a).toMatchObject({ status: 'decided', answer: 'D1: A', title: 'one' }); expect(a.decidedAt).toBeDefined()
    expect(s.upsertDecision({ threadId: 't1', title: 'three', context: '', options: opts }).number).toBe(3)
    s.deleteDecision('t1', 3)
    expect(s.nextDecisionNumber('t1')).toBe(4)
    expect(s.upsertDecision({ threadId: 't2', title: 'x', context: '', options: opts }).number).toBe(1)
    const ex = s.upsertDecision({ threadId: 't1', number: 10, title: 'ten', context: '', options: opts })
    expect(ex.number).toBe(10); expect(s.nextDecisionNumber('t1')).toBe(11)
  })
  it('upsert keeps createdAt and updates fields; filters by status; validation', () => {
    const d = s.upsertDecision({ threadId: 't1', title: 'a', context: 'c', options: opts })
    clock += 1000
    const u = s.upsertDecision({ ...d, title: 'b', status: 'moot' })
    expect(u.createdAt).toBe(d.createdAt); expect(u.title).toBe('b')
    expect(s.listDecisions('t1', 'moot')).toHaveLength(1); expect(s.listDecisions('t1', 'open')).toHaveLength(0)
    expect(() => s.upsertDecision({ threadId: 't1', title: 'x', context: '', options: [opts[0]!] })).toThrow(/two options/)
    expect(() => s.answerDecision('t1', 99, 'x')).toThrow(StoreError)
  })
})

describe('qa', () => {
  it('numbers questions and follow-ups, orders numerically', () => {
    expect(s.addQuestion('t1', 'first?').number).toBe('1')
    expect(s.addQuestion('t1', 'second?').number).toBe('2')
    expect(s.addQuestion('t1', 'f1', { followUpOf: '1' }).number).toBe('1.1')
    expect(s.addQuestion('t1', 'f2', { followUpOf: '1.1' }).number).toBe('1.2')
    for (let i = 0; i < 8; i++) s.addQuestion('t1', `q${i}`)
    expect(s.addQuestion('t1', 'ten-fu', { followUpOf: '10' }).number).toBe('10.1')
    const list = s.listQA('t1').map((q) => q.number)
    expect(list.slice(0, 4)).toEqual(['1', '1.1', '1.2', '2'])
    expect(list.indexOf('10')).toBeGreaterThan(list.indexOf('9'))
    const a = s.answerQA('t1', '1.1', 'yes')
    expect(a.answer).toBe('yes'); expect(a.question).toBe('f1')
    expect(s.addQuestion('t1', 'dispatched', { dispatchedTo: 't_child' }).dispatchedTo).toBe('t_child')
    expect(() => s.upsertQA({ threadId: 't1', number: 'x', question: '', at: '' })).toThrow(/bad Q/)
    expect(() => s.answerQA('t1', '77', 'x')).toThrow(StoreError)
  })
})

describe('providers', () => {
  it('crud and seed without overwrite', () => {
    const p = { id: 'anthropic', label: 'Anthropic', api: 'anthropic-messages' as const, baseUrl: 'https://api.anthropic.com', usage: 'any' as const, models: ['x'] }
    s.upsertProvider(p); expect(s.getProvider('anthropic')).toEqual(p)
    s.upsertProvider({ ...p, label: 'Mine' })
    s.seedProviders([p, { ...p, id: 'openai', label: 'OpenAI' }])
    expect(s.listProviders().map((x) => x.label)).toEqual(['Mine', 'OpenAI'])
    expect(s.deleteProvider('openai')).toBe(true); expect(s.listProviders()).toHaveLength(1)
  })
})

describe('blobs', () => {
  it('content-addressed, deduped, validated', () => {
    const b = s.putBlob('hello', 'text/plain')
    expect(b.id).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
    expect(existsSync(join(dir, 'blobs', '2c', b.id))).toBe(true)
    expect(s.putBlob(Buffer.from('hello')).id).toBe(b.id)
    expect(s.getBlob(b.id)?.toString()).toBe('hello')
    expect(s.blobInfo(b.id)).toEqual({ id: b.id, size: 5, mediaType: 'text/plain' })
    expect(s.getBlob('0'.repeat(64))).toBeUndefined()
    expect(() => s.getBlob('../etc/passwd')).toThrow(/bad blob/)
    const noDir = new HubStore(); expect(() => noDir.putBlob('x')).toThrow(/blobDir/); noDir.close()
  })
})

describe('tokens', () => {
  it('stores only hashes, verifies by kind, revokes', () => {
    const u = s.createToken('user', 'zhuoran', 'phone'); const m = s.createToken('machine', 'm_mac')
    expect(u).toMatch(/^hu_/); expect(m).toMatch(/^hm_/)
    expect(s.verifyToken(u)).toMatchObject({ kind: 'user', subject: 'zhuoran', label: 'phone' })
    expect(s.verifyToken(u, 'machine')).toBeUndefined()
    expect(s.verifyToken(m, 'machine')?.subject).toBe('m_mac')
    expect(s.verifyToken('hu_bogus')).toBeUndefined()
    const all = s.listTokens(); expect(all.some((t) => t.hash === u)).toBe(false)
    const dump = JSON.stringify(s.db.prepare('SELECT * FROM tokens').all()); expect(dump).not.toContain(u)
    expect(s.revokeToken(u)).toBe(true); expect(s.verifyToken(u)).toBeUndefined(); expect(s.revokeToken(u)).toBe(false)
    expect(s.revokeTokensFor('m_mac')).toBe(1); expect(s.verifyToken(m)).toBeUndefined()
  })
})

describe('writer lock', () => {
  it('acquire, renew, contend, expire, release', () => {
    expect(s.lockHolder('t1')).toBeUndefined()
    expect(s.acquireLock('t1', 'm_mac', 1000)).toBe(true)
    expect(s.lockHolder('t1')).toEqual({ machineId: 'm_mac', expiresAt: clock + 1000 })
    expect(s.acquireLock('t1', 'm_win', 1000)).toBe(false)
    clock += 500; expect(s.acquireLock('t1', 'm_mac', 1000)).toBe(true)
    expect(s.lockHolder('t1')?.expiresAt).toBe(clock + 1000)
    clock += 1001; expect(s.lockHolder('t1')).toBeUndefined()
    expect(s.acquireLock('t1', 'm_win', 1000)).toBe(true)
    expect(s.releaseLock('t1', 'm_mac')).toBe(false)
    expect(s.releaseLock('t1', 'm_win')).toBe(true)
    expect(s.acquireLock('t1', 'm_mac', 10)).toBe(true); expect(s.releaseLock('t1')).toBe(true)
  })
})

describe('qa review fixes', () => {
  it('createThread ignores explicit undefined fields instead of crashing on NOT NULL', () => {
    const t = s.createThread({ harness: 'server', machineId: 'm_hub', title: undefined, state: undefined, origin: undefined })
    expect(t.title).toBe('Untitled'); expect(t.state).toBe('idle'); expect(t.origin).toBe('hub')
    expect(s.getThread(t.id)?.title).toBe('Untitled')
  })
  it('native uniqueness violations surface as StoreError conflict (create and update)', () => {
    const native = { harness: 'codex' as const, nativeId: 'n1', cwd: '/w' }
    s.createThread({ harness: 'codex', machineId: 'm1', native })
    try { s.createThread({ harness: 'codex', machineId: 'm1', native }); expect.fail() } catch (e) { expect((e as StoreError).code).toBe('conflict') }
    const other = s.createThread({ harness: 'codex', machineId: 'm1', native: { ...native, nativeId: 'n2' } })
    try { s.updateThread(other.id, { native }); expect.fail() } catch (e) { expect((e as StoreError).code).toBe('conflict') }
    expect(s.getThread(other.id)?.native?.nativeId).toBe('n2')
    // same native on a different machine is allowed (migrated copy)
    expect(s.createThread({ harness: 'codex', machineId: 'm2', native }).machineId).toBe('m2')
  })
  it('raw replay that extends past stored end appends only the new tail; mismatched prefix rejected', () => {
    const T = 't_ext', f = 's.jsonl'
    const l1 = 'a\n', l2 = 'bé\n', l3 = 'c\n'
    s.appendRaw({ threadId: T, file: f, startOffset: 0, data: l1 })
    s.appendRaw({ threadId: T, file: f, startOffset: 2, data: l2 })
    expect(s.appendRaw({ threadId: T, file: f, startOffset: 0, data: l1 + l2 + l3 })).toBe('appended')
    expect(s.readRaw(T, f).toString()).toBe(l1 + l2 + l3)
    expect(s.rawEnd(T, f)).toBe(Buffer.byteLength(l1 + l2 + l3))
    expect(s.appendRaw({ threadId: T, file: f, startOffset: 2, data: l2 + l3 })).toBe('duplicate')
    expect(() => s.appendRaw({ threadId: T, file: f, startOffset: 0, data: 'X\n' + l2 + l3 + 'd\n' })).toThrow(/differs/)
    expect(s.readRaw(T, f).toString()).toBe(l1 + l2 + l3)
    expect(() => s.appendRaw({ threadId: T, file: f, startOffset: -1, data: 'x\n' })).toThrow(/bad startOffset/)
    expect(s.appendRaw({ threadId: T, file: f, startOffset: s.rawEnd(T, f), data: '' })).toBe('duplicate')
    expect(s.deleteRaw(T, f)).toBeGreaterThan(0)
    expect(s.rawEnd(T, f)).toBe(0)
    expect(s.appendRaw({ threadId: T, file: f, startOffset: 0, data: 'new\n' })).toBe('appended')
  })
  it('raw reassembly across many chunks with sub-ranges', () => {
    const T = 't_many', f = 'r.jsonl'; let all = ''
    for (let i = 0; i < 50; i++) { const line = `{"i":${i},"t":"ü${'x'.repeat(i)}"}\n`; s.appendRaw({ threadId: T, file: f, startOffset: Buffer.byteLength(all), data: line }); all += line }
    const buf = Buffer.from(all)
    for (const from of [0, 1, 37, 500, buf.length - 1, buf.length]) expect(s.readRaw(T, f, from).equals(buf.subarray(from))).toBe(true)
    // exact replay of lines 10..39 (spans 30 stored chunks) is a duplicate
    const lines = all.split('\n').slice(0, -1).map((l) => l + '\n')
    const off = Buffer.byteLength(lines.slice(0, 10).join(''))
    expect(s.appendRaw({ threadId: T, file: f, startOffset: off, data: lines.slice(10, 40).join('') })).toBe('duplicate')
    expect(s.rawEnd(T, f)).toBe(buf.length)
  })
  it('follow-up of a missing question is rejected', () => {
    expect(() => s.addQuestion('t9', 'orphan', { followUpOf: '4' })).toThrow(StoreError)
    expect(s.listQA('t9')).toEqual([])
  })
  it('appendEvents accepts wire-form events and preserves at/nativeOffset; listEvents paginates', () => {
    const t = s.createThread({ harness: 'claude-code', machineId: 'm1' })
    s.appendEvents(t.id, [{ body: text('a'), at: '2020-01-01T00:00:00.000Z', nativeOffset: 0 }, { body: text('b'), nativeOffset: 42 }, text('c')])
    const evs = s.listEvents(t.id)
    expect(evs.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(evs[0]!.at).toBe('2020-01-01T00:00:00.000Z'); expect(evs[1]!.nativeOffset).toBe(42); expect(evs[2]!.nativeOffset).toBeUndefined()
    expect(s.listEvents(t.id, 1, 1).map((e) => e.seq)).toEqual([2])
    expect(s.appendEvents(t.id, [])).toEqual([])
    expect(s.getThread(t.id)!.lastSeq).toBe(3)
  })
  it('two store instances on one db file keep seq gapless', () => {
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' })
    const s2 = new HubStore({ dbPath: join(dir, 'hub.db'), now })
    for (let i = 0; i < 10; i++) { s.appendEvents(t.id, [text(`a${i}`)]); s2.appendEvents(t.id, [text(`b${i}`), text(`c${i}`)]) }
    s2.close()
    expect(s.listEvents(t.id, 0, 1000).map((e) => e.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
    expect(s.getThread(t.id)!.lastSeq).toBe(30)
  })
  it('deleteThread clears dependent rows; queue retarget moves only pending', () => {
    const t = s.createThread({ harness: 'codex', machineId: 'm1' })
    s.appendEvents(t.id, [text('x')]); s.appendRaw({ threadId: t.id, file: 'f', startOffset: 0, data: 'l\n' })
    const q1 = s.enqueue(t.id, 'm1', [{ type: 'text', text: '1' }]); s.enqueue(t.id, 'm1', [{ type: 'text', text: '2' }])
    s.ack(q1.id)
    expect(s.retargetQueue(t.id, 'm_hub')).toBe(1)
    expect(s.pendingForMachine('m_hub').map((q) => q.content[0])).toEqual([{ type: 'text', text: '2' }])
    expect(s.pendingForMachine('m1')).toEqual([])
    expect(s.deleteThread(t.id)).toBe(true)
    expect(s.listEvents(t.id)).toEqual([]); expect(s.rawFiles(t.id)).toEqual([]); expect(s.pendingForThread(t.id)).toEqual([])
    expect(s.deleteThread(t.id)).toBe(false)
  })
})
