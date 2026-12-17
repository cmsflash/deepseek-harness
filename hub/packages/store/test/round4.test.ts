import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { HubStore, StoreError, type Cipher } from '../src/index.ts'

const key = randomBytes(32)
const gcm: Cipher = {
  encrypt(buf, aad) {
    const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.from(aad))
    const ct = Buffer.concat([c.update(buf), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct])
  },
  decrypt(buf, aad) {
    const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12)); d.setAAD(Buffer.from(aad)); d.setAuthTag(buf.subarray(12, 28))
    return Buffer.concat([d.update(buf.subarray(28)), d.final()])
  },
}
const text = (t: string) => ({ kind: 'message' as const, role: 'user' as const, content: [{ type: 'text' as const, text: t }] })
const texts = (s: HubStore, id: string) => s.listEvents(id, 0, 10_000).map((e) => (e.body as { content: { text: string }[] }).content[0]!.text)
const code = (f: () => unknown) => { try { f() } catch (e) { return (e as StoreError).code } return 'no error' }
function allBytes(d: string): Buffer {
  return Buffer.concat(readdirSync(d, { recursive: true }).map(String).map((f) => join(d, f)).filter((p) => statSync(p).isFile()).map((p) => readFileSync(p)))
}

let dir: string
let s: HubStore
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hubr4-')); s = new HubStore({ dbPath: join(dir, 'hub.db'), blobDir: join(dir, 'blobs') }) })
afterEach(() => { s.close(); rmSync(dir, { recursive: true, force: true }) })

describe('migration v2', () => {
  it('upgrades a v1 database in place: events keep their seq, keys and kv work afterwards', () => {
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' })
    s.appendEvents(t.id, [text('old1'), text('old2')])
    // turn this database back into a v1 one (no kv table, no events.key column)
    s.db.exec('DROP INDEX events_key; ALTER TABLE events DROP COLUMN key; DROP TABLE kv; ALTER TABLE threads DROP COLUMN archived; ALTER TABLE threads DROP COLUMN activity_at; PRAGMA user_version = 1;')
    s.close()
    const raw = new DatabaseSync(join(dir, 'hub.db'))
    expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
    expect((raw.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('events') WHERE name = 'key'").get() as { n: number }).n).toBe(0)
    raw.close()
    s = new HubStore({ dbPath: join(dir, 'hub.db') })
    expect(s.schemaVersion()).toBe(3)
    expect(texts(s, t.id)).toEqual(['old1', 'old2'])
    expect(s.appendEvents(t.id, [{ body: text('k'), key: 'a#0' }]).map((e) => e.seq)).toEqual([3])
    expect(s.appendEvents(t.id, [{ body: text('k again'), key: 'a#0' }])).toEqual([])
    s.kvSet('ns', 'k', 1); expect(s.kvGet('ns', 'k')).toBe(1)
  })
})

describe('event idempotency keys', () => {
  it('skips stored keys silently and returns only new events with gapless seq', () => {
    const t = s.createThread({ harness: 'claude-code', machineId: 'm1' })
    const first = s.appendEvents(t.id, [{ body: text('a'), key: 's.jsonl@0#0' }, { body: text('b'), key: 's.jsonl@0#1' }, { body: text('c'), key: 's.jsonl@9#0', nativeOffset: 9 }])
    expect(first.map((e) => e.seq)).toEqual([1, 2, 3])
    // resend of the same lines plus one new one: only the new one is appended, with the next seq
    const again = s.appendEvents(t.id, [{ body: text('a'), key: 's.jsonl@0#0' }, { body: text('c'), key: 's.jsonl@9#0' }, { body: text('d'), key: 's.jsonl@20#0', nativeOffset: 20 }])
    expect(again).toHaveLength(1)
    expect(again[0]).toMatchObject({ seq: 4, nativeOffset: 20, body: text('d') })
    expect(texts(s, t.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(s.getThread(t.id)!.lastSeq).toBe(4)
  })
  it('an all-duplicate batch changes nothing (no lastSeq / updatedAt bump)', () => {
    let clock = 1_000
    s.close(); s = new HubStore({ dbPath: join(dir, 'hub.db'), now: () => clock })
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' })
    s.appendEvents(t.id, [{ body: text('a'), key: 'r1#0' }])
    const before = s.getThread(t.id)!
    clock += 5_000
    expect(s.appendEvents(t.id, [{ body: text('a'), key: 'r1#0' }])).toEqual([])
    expect(s.getThread(t.id)).toEqual(before)
  })
  it('dedupes a key repeated inside one batch; keys are per thread; unkeyed and empty keys never dedupe', () => {
    const a = s.createThread({ harness: 'server', machineId: 'm_hub' }); const b = s.createThread({ harness: 'server', machineId: 'm_hub' })
    expect(s.appendEvents(a.id, [{ body: text('1'), key: 'k' }, { body: text('1 dup'), key: 'k' }, { body: text('2'), key: 'k2' }]).map((e) => e.seq)).toEqual([1, 2])
    expect(texts(s, a.id)).toEqual(['1', '2'])
    expect(s.appendEvents(b.id, [{ body: text('same key, other thread'), key: 'k' }])).toHaveLength(1)
    expect(s.appendEvents(a.id, [text('plain'), text('plain'), { body: text('empty'), key: '' }, { body: text('empty'), key: '' }])).toHaveLength(4)
    expect(s.appendEvents(a.id, [{ body: text('u'), key: undefined }, { body: text('u') }])).toHaveLength(2)
    expect(s.getThread(a.id)!.lastSeq).toBe(8)
  })
  it('a rolled-back batch stores none of its keys', () => {
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' })
    const circ: Record<string, unknown> = { kind: 'state', state: 'idle' }; circ.self = circ
    expect(() => s.appendEvents(t.id, [{ body: text('a'), key: 'x#0' }, { body: circ as never, key: 'x#1' }])).toThrow()
    expect(s.appendEvents(t.id, [{ body: text('a'), key: 'x#0' }]).map((e) => e.seq)).toEqual([1])
  })
  it('stores keys as sha256 digests, not as text', () => {
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' })
    s.appendEvents(t.id, [{ body: text('a'), key: 'KEY_MARKER_4411' }])
    const row = s.db.prepare('SELECT key FROM events WHERE thread_id = ?').get(t.id) as { key: Uint8Array }
    expect(row.key.length).toBe(32)
    s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    expect(allBytes(dir).includes(Buffer.from('KEY_MARKER_4411'))).toBe(false)
  })
  it('deleteThread drops its keys with its events', () => {
    const t = s.createThread({ id: 't_fixed', harness: 'server', machineId: 'm_hub' })
    s.appendEvents(t.id, [{ body: text('a'), key: 'k' }])
    s.deleteThread(t.id)
    s.createThread({ id: 't_fixed', harness: 'server', machineId: 'm_hub' })
    expect(s.appendEvents('t_fixed', [{ body: text('a'), key: 'k' }])).toHaveLength(1)
  })
})

describe('kv', () => {
  it('get/set/delete/list with JSON values, namespaces isolated, ordered by key', () => {
    expect(s.kvGet('auth', 'state')).toBeUndefined()
    s.kvSet('auth', 'state', { initialized: true, n: 3 })
    expect(s.kvGet('auth', 'state')).toEqual({ initialized: true, n: 3 })
    s.kvSet('auth', 'state', { initialized: false })
    expect(s.kvGet('auth', 'state')).toEqual({ initialized: false })
    s.kvSet('auth', 'b', null); s.kvSet('auth', 'a', [1, 'x']); s.kvSet('other', 'state', 'str')
    expect(s.kvGet('auth', 'b')).toBeNull()
    expect(s.kvList('auth')).toEqual([{ key: 'a', value: [1, 'x'] }, { key: 'b', value: null }, { key: 'state', value: { initialized: false } }])
    expect(s.kvList('other')).toEqual([{ key: 'state', value: 'str' }])
    expect(s.kvList('none')).toEqual([])
    expect(s.kvDelete('auth', 'b')).toBe(true); expect(s.kvDelete('auth', 'b')).toBe(false)
    expect(s.kvGet('auth', 'b')).toBeUndefined()
    expect(s.kvGet('other', 'state')).toBe('str')
  })
  it('rejects values JSON cannot hold and non-string ns/key', () => {
    expect(code(() => s.kvSet('n', 'k', undefined))).toBe('invalid')
    expect(code(() => s.kvSet('n', 'k', () => 1))).toBe('invalid')
    const circ: Record<string, unknown> = {}; circ.self = circ
    expect(code(() => s.kvSet('n', 'k', circ))).toBe('invalid')
    expect(code(() => s.kvSet('n', 'k', 10n))).toBe('invalid')
    expect(code(() => s.kvGet(1 as unknown as string, 'k'))).toBe('invalid')
    expect(code(() => s.kvList(undefined as unknown as string))).toBe('invalid')
    expect(s.kvList('n')).toEqual([])
  })
  it('survives reopen', () => {
    s.kvSet('settings', 'x', { a: 1 }); s.close()
    s = new HubStore({ dbPath: join(dir, 'hub.db') })
    expect(s.kvGet('settings', 'x')).toEqual({ a: 1 })
  })
  it('with a cipher: values are ciphertext on disk, bound to "kv:<ns>:<key>"', () => {
    const MARK = 'KV_PLAINTEXT_MARKER_9917'
    s.close(); rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join(tmpdir(), 'hubr4-'))
    const aads: string[] = []
    const spy: Cipher = { encrypt: (b, aad) => { aads.push(aad); return gcm.encrypt(b, aad) }, decrypt: gcm.decrypt }
    s = new HubStore({ dbPath: join(dir, 'hub.db'), cipher: spy })
    s.kvSet('auth', 'passwordHash', { hash: MARK })
    expect(aads).toEqual(['kv:auth:passwordHash'])
    expect(s.kvGet('auth', 'passwordHash')).toEqual({ hash: MARK })
    expect(s.kvList('auth')).toEqual([{ key: 'passwordHash', value: { hash: MARK } }])
    s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    expect(allBytes(dir).includes(Buffer.from(MARK))).toBe(false)
    // a ciphertext moved to another key does not decrypt (aad mismatch)
    s.db.prepare("INSERT INTO kv (ns,key,value) SELECT ns, 'moved', value FROM kv WHERE ns='auth' AND key='passwordHash'").run()
    expect(() => s.kvGet('auth', 'moved')).toThrow()
    s.close()
    const noKey = new HubStore({ dbPath: join(dir, 'hub.db') })
    expect(() => noKey.kvGet('auth', 'passwordHash')).toThrow()
    noKey.close()
    s = new HubStore({ dbPath: join(dir, 'hub.db'), cipher: gcm })
    expect(s.kvGet('auth', 'passwordHash')).toEqual({ hash: MARK })
  })
})

describe('readRawIter', () => {
  const T = 't_iter', F = 'big.jsonl'
  function fill(st: HubStore, n: number) {
    let all = ''
    for (let i = 0; i < n; i++) {
      const line = `{"i":${i},"t":"ü${'x'.repeat(i % 37)}"}\n`
      st.appendRaw({ threadId: T, file: F, startOffset: Buffer.byteLength(all), data: line }); all += line
    }
    return Buffer.from(all)
  }
  it('yields exactly the readRaw bytes for any from / chunkBytes, in chunkBytes pieces', () => {
    const buf = fill(s, 120)
    for (const chunk of [1, 7, 64, 1000, 1 << 20]) {
      for (const from of [0, 1, 26, 500, buf.length - 1, buf.length, buf.length + 10]) {
        const parts = [...s.readRawIter(T, F, from, chunk)]
        const want = buf.subarray(Math.min(from, buf.length))
        expect(Buffer.concat(parts).equals(want)).toBe(true)
        expect(Buffer.concat(parts).equals(s.readRaw(T, F, from))).toBe(true)
        expect(parts.length).toBe(Math.ceil(want.length / chunk))
        parts.slice(0, -1).forEach((p) => expect(p.length).toBe(chunk))
      }
    }
    expect([...s.readRawIter(T, 'missing.jsonl')]).toEqual([])
    expect([...s.readRawIter('t_none', F)]).toEqual([])
  })
  it('defaults: from 0, 1 MiB pieces; a row bigger than chunkBytes is split without copying the rest', () => {
    const line = 'y'.repeat(3 * (1 << 20) + 5) + '\n'
    s.appendRaw({ threadId: T, file: F, startOffset: 0, data: line })
    const parts = [...s.readRawIter(T, F)]
    expect(parts.map((p) => p.length)).toEqual([1 << 20, 1 << 20, 1 << 20, 6])
    expect(Buffer.concat(parts).toString()).toBe(line)
  })
  it('is lazy and point-queried: rows appended while paused are included; writes between steps work', () => {
    s.appendRaw({ threadId: T, file: F, startOffset: 0, data: 'a\n' })
    s.appendRaw({ threadId: T, file: F, startOffset: 2, data: 'b\n' })
    const iter = s.readRawIter(T, F, 0, 2)
    expect(iter.next().value!.toString()).toBe('a\n')
    s.appendRaw({ threadId: T, file: F, startOffset: 4, data: 'c\n' }) // write (own transaction) while the iterator is suspended
    const t = s.createThread({ harness: 'server', machineId: 'm_hub' }); s.appendEvents(t.id, [text('x')])
    expect([...iter].map(String)).toEqual(['b\n', 'c\n'])
    const it2 = s.readRawIter(T, F, 0, 2)
    it2.next(); s.deleteRaw(T, F)
    expect([...it2]).toEqual([])
  })
  it('validates arguments', () => {
    expect(code(() => s.readRawIter(T, F, -1).next())).toBe('invalid')
    expect(code(() => s.readRawIter(T, F, 0, 0).next())).toBe('invalid')
    expect(code(() => s.readRawIter(T, F, 0.5).next())).toBe('invalid')
  })
  it('decrypts per row with a cipher', () => {
    s.close(); s = new HubStore({ dbPath: join(dir, 'enc.db'), cipher: gcm })
    const buf = fill(s, 40)
    expect(Buffer.concat([...s.readRawIter(T, F, 13, 50)]).equals(buf.subarray(13))).toBe(true)
  })
})

describe('close', () => {
  it('is idempotent', () => {
    const x = new HubStore()
    x.close()
    expect(() => x.close()).not.toThrow()
  })
})
