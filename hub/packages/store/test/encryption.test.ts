import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { HubStore, type Cipher } from '../src/index.ts'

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
const MARK = 'PLAINTEXT_MARKER_7731'
const text = (t: string) => ({ kind: 'message' as const, role: 'user' as const, content: [{ type: 'text' as const, text: t }] })

let dir: string
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function allBytes(d: string): Buffer {
  return Buffer.concat(readdirSync(d, { recursive: true }).map(String).map((f) => join(d, f)).filter((p) => statSync(p).isFile()).map((p) => readFileSync(p)))
}
function fill(s: HubStore) {
  const t = s.createThread({ harness: 'server', machineId: 'm_hub', title: `Title ${MARK}` })
  s.appendEvents(t.id, [text(`event ${MARK}`), text('second')])
  s.appendRaw({ threadId: t.id, file: 'a.jsonl', startOffset: 0, data: `raw ${MARK}\n` })
  s.appendRaw({ threadId: t.id, file: 'a.jsonl', startOffset: 0, data: `raw ${MARK}\nmore\n` })
  s.upsertDecision({ threadId: t.id, title: `D ${MARK}`, context: `q ${MARK}`, options: [{ key: "A", text: "a" }, { key: "B", text: "b" }] })
  s.addQuestion(t.id, `question ${MARK}`)
  const b = s.putBlob(`blob ${MARK}`)
  return { t, b }
}

describe('at-rest encryption', () => {
  it('stores ciphertext on disk and round-trips', () => {
    dir = mkdtempSync(join(tmpdir(), 'hubenc-'))
    const opts = { dbPath: join(dir, 'hub.db'), blobDir: join(dir, 'blobs'), cipher: gcm }
    let s = new HubStore(opts)
    const { t, b } = fill(s)
    s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    s.close()
    expect(allBytes(dir).includes(Buffer.from(MARK))).toBe(false)

    s = new HubStore(opts)
    expect(s.getThread(t.id)!.title).toBe(`Title ${MARK}`)
    expect(s.listThreads({ q: MARK.toLowerCase() }).map((x) => x.id)).toEqual([t.id])
    expect(s.listThreads({ q: 'nope' })).toEqual([])
    expect(s.listEvents(t.id).map((e) => (e.body as { content: { text: string }[] }).content[0]!.text)).toEqual([`event ${MARK}`, 'second'])
    expect(s.readRaw(t.id, 'a.jsonl').toString()).toBe(`raw ${MARK}\nmore\n`)
    expect(s.readRaw(t.id, 'a.jsonl', 4).toString()).toBe(`${MARK}\nmore\n`)
    expect(s.appendRaw({ threadId: t.id, file: 'a.jsonl', startOffset: 0, data: `raw ${MARK}\n` })).toBe('duplicate')
    expect(s.getDecision(t.id, 1)!.context).toBe(`q ${MARK}`)
    expect(s.listDecisions(t.id)).toHaveLength(1)
    expect(s.listQA(t.id)[0]!.question).toBe(`question ${MARK}`)
    expect(s.getBlob(b.id)!.toString()).toBe(`blob ${MARK}`)
    s.updateThread(t.id, { title: `New ${MARK}` })
    expect(s.getThread(t.id)!.title).toBe(`New ${MARK}`)
    s.close()
  })

  it('without a cipher, the marker is visible (control) and reading encrypted data fails', () => {
    dir = mkdtempSync(join(tmpdir(), 'hubenc-'))
    const plain = new HubStore({ dbPath: join(dir, 'p.db'), blobDir: join(dir, 'pb') })
    fill(plain); plain.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); plain.close()
    expect(allBytes(dir).includes(Buffer.from(MARK))).toBe(true)

    const enc = new HubStore({ dbPath: join(dir, 'e.db'), blobDir: join(dir, 'eb'), cipher: gcm })
    const { t } = fill(enc); enc.close()
    const noKey = new HubStore({ dbPath: join(dir, 'e.db'), blobDir: join(dir, 'eb') })
    expect(() => noKey.getThread(t.id)).toThrow()
    noKey.close()
  })
})
