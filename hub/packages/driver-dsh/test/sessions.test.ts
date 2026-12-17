import { describe, expect, it, beforeEach } from 'vitest'
import { mkdir, mkdtemp, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'
import { decodeSessionLines, scanZstdFrames, SessionScanner, sessionInfoFromLines } from '../src/index.ts'

const line = (o: unknown) => JSON.stringify(o) + '\n'
const frame = (text: string, checksum = true) => zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: checksum ? 1 : 0 } })
const header = (id: string, extra: Record<string, unknown> = {}) => line({ type: 'session', version: 0, id, cwd: '/w', createdAt: '2026-11-26T00:00:00.000Z', delegationDepth: 0, ...extra })
const prompt = (text: string) => line({ type: 'user/message', seq: 4, time: 1, data: { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: 'u' } })
const title = (t: string) => line({ type: 'session/title', seq: 5, time: 1, data: { title: t, messageSeqs: [4], source: { kind: 'fallback' } } })

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dsh-sessions-')) })

describe('zstd frames', () => {
  it('splits concatenated frames (Node decodes only the first) and leaves a torn tail out', () => {
    const a = frame(header('s1'))
    const b = frame(prompt('hello') + title('hello'), false)
    const buf = Buffer.concat([a, b])
    expect(scanZstdFrames(buf).frames).toEqual([{ start: 0, end: a.length }, { start: a.length, end: buf.length }])
    const torn = Buffer.concat([a, b.subarray(0, b.length - 2)])
    expect(scanZstdFrames(torn)).toEqual({ frames: [{ start: 0, end: a.length }], tornAt: a.length })
    expect(decodeSessionLines(buf, true).map((l) => JSON.parse(l).type)).toEqual(['session', 'user/message', 'session/title'])
    expect(() => scanZstdFrames(Buffer.from('not zstd at all'))).toThrow(/zstd/)
  })
  it('raw logs drop a torn last line', () => {
    expect(decodeSessionLines(Buffer.from(header('s') + '{"type":"turn/st'), false)).toHaveLength(1)
  })
})

describe('session info', () => {
  const meta = { path: '/p', compressed: false, size: 1, mtimeMs: 1 }
  it('title: last session/title, else first user prompt, else id', () => {
    const lines = (s: string) => s.split('\n').filter(Boolean)
    expect(sessionInfoFromLines(lines(header('s1') + prompt('first ask') + title('Old') + title('New title')), meta)?.title).toBe('New title')
    expect(sessionInfoFromLines(lines(header('s1') + prompt('fix the   flaky\ntest')), meta)?.title).toBe('fix the flaky test')
    expect(sessionInfoFromLines(lines(header('session-abcdef1234567')), meta)?.title).toBe('DSH session session-abcd')
    expect(sessionInfoFromLines(lines(line({ type: 'turn/start' })), meta)).toBeUndefined()
    expect(sessionInfoFromLines(lines(header('c', { parentSession: 'p', delegationDepth: 1 })), meta)).toMatchObject({ parentSession: 'p', delegationDepth: 1 })
  })
  it('scans both encodings under the project/session layout, newest first, with a cache', async () => {
    const z = join(dir, '--w--', 's-z')
    const r = join(dir, '--w--', 's-r')
    await mkdir(z, { recursive: true }); await mkdir(r, { recursive: true })
    await mkdir(join(dir, '_no-cwd', 'empty'), { recursive: true }) // a created-but-never-appended session has no file
    await writeFile(join(z, 'session.jsonl.zstd'), Buffer.concat([frame(header('s-z')), frame(prompt('zipped prompt') + title('Zipped'))]))
    await writeFile(join(r, 'session.jsonl'), header('s-r') + prompt('raw prompt'))
    await utimes(join(r, 'session.jsonl'), new Date(1000), new Date(1000))
    const sc = new SessionScanner()
    const found = await sc.scan(dir)
    expect(found.map((f) => [f.id, f.title, f.compressed])).toEqual([['s-z', 'Zipped', true], ['s-r', 'raw prompt', false]])
    expect(found[1]!.path).toBe(join(r, 'session.jsonl'))
    expect(await sc.scan(join(dir, 'missing'))).toEqual([])
    // cache: unchanged file is not re-read; a changed one is
    await writeFile(join(r, 'session.jsonl'), header('s-r') + prompt('raw prompt') + title('Renamed'))
    expect((await sc.scan(dir)).find((f) => f.id === 's-r')?.title).toBe('Renamed')
  })
  it('reads only the head of very large files', async () => {
    const z = join(dir, '--w--', 'big')
    await mkdir(z, { recursive: true })
    await writeFile(join(z, 'session.jsonl'), header('big') + prompt('early') + 'x'.repeat(5000) + '\n' + title('Late title'))
    const found = await new SessionScanner({ maxReadBytes: 1024 }).scan(dir)
    expect(found[0]).toMatchObject({ id: 'big', title: 'early' })
  })
})
