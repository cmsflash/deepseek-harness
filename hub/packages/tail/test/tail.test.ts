import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, truncateSync, renameSync, mkdirSync, readFileSync, unlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonlTailer, DirectoryWatcher, OffsetStore, type TailLine, type TailReset } from '../src/index.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-tail-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('JsonlTailer.readAvailable', () => {
  it('yields complete lines with start offsets and holds partial line', async () => {
    const f = join(dir, 'a.jsonl')
    writeFileSync(f, '{"a":1}\n{"b":2}\n{"c":')
    const t = new JsonlTailer(f)
    const b1 = await t.readAvailable()
    expect(b1.lines).toEqual([
      { line: '{"a":1}', offset: 0, endOffset: 8 },
      { line: '{"b":2}', offset: 8, endOffset: 16 },
    ])
    expect(t.offset).toBe(16)
    expect(t.pendingBytes).toBe(5)
    expect((await t.readAvailable()).lines).toEqual([])
    appendFileSync(f, '3}')
    expect((await t.readAvailable()).lines).toEqual([])
    appendFileSync(f, '\n{"d":4}\n')
    const b2 = await t.readAvailable()
    expect(b2.lines.map((l) => l.line)).toEqual(['{"c":3}', '{"d":4}'])
    expect(b2.lines[0]!.offset).toBe(16)
    expect(t.offset).toBe(statSync(f).size)
  })

  it('handles tiny chunks and multibyte UTF-8 split across chunks and writes', async () => {
    const f = join(dir, 'u.jsonl')
    const lines = ['{"t":"你好世界"}', '{"e":"😀🎉 emoji"}', '{"x":"é"}']
    const all = Buffer.from(lines.join('\n') + '\n', 'utf8')
    writeFileSync(f, '')
    const t = new JsonlTailer(f, { chunkSize: 3 })
    const got: TailLine[] = []
    // write byte by byte (splits every multibyte sequence)
    for (let i = 0; i < all.length; i++) {
      appendFileSync(f, all.subarray(i, i + 1))
      if (i % 2 === 0) got.push(...(await t.readAvailable()).lines)
    }
    got.push(...(await t.readAvailable()).lines)
    expect(got.map((l) => l.line)).toEqual(lines)
    let off = 0
    for (const l of got) {
      expect(l.offset).toBe(off)
      off = l.endOffset
    }
    expect(off).toBe(all.length)
  })

  it('strips CR and handles empty lines', async () => {
    const f = join(dir, 'c.jsonl')
    writeFileSync(f, 'a\r\n\nb\n')
    const t = new JsonlTailer(f)
    expect((await t.readAvailable()).lines.map((l) => l.line)).toEqual(['a', '', 'b'])
  })

  it('resumes from a start offset', async () => {
    const f = join(dir, 'r.jsonl')
    writeFileSync(f, 'one\ntwo\nthree\n')
    const ino = statSync(f).ino
    const t = new JsonlTailer(f, { startOffset: 4, inode: ino })
    const b = await t.readAvailable()
    expect(b.reset).toBeUndefined()
    expect(b.lines.map((l) => l.line)).toEqual(['two', 'three'])
    expect(b.lines[0]!.offset).toBe(4)
  })

  it('detects truncation and restarts from 0', async () => {
    const f = join(dir, 't.jsonl')
    writeFileSync(f, 'aaaa\nbbbb\n')
    const t = new JsonlTailer(f)
    await t.readAvailable()
    truncateSync(f, 0)
    writeFileSync(f, 'x\n')
    const b = await t.readAvailable()
    expect(b.reset?.reason).toBe('truncated')
    expect(b.reset?.previousOffset).toBe(10)
    expect(b.lines).toEqual([{ line: 'x', offset: 0, endOffset: 2 }])
  })

  it('detects truncation into a held partial line', async () => {
    const f = join(dir, 'tp.jsonl')
    writeFileSync(f, 'aaaa\nbbbbbb')
    const t = new JsonlTailer(f)
    await t.readAvailable()
    truncateSync(f, 7)
    const b = await t.readAvailable()
    expect(b.reset?.reason).toBe('truncated')
    expect(t.pendingBytes).toBe(2) // "bb" re-read from 0 after "aaaa\n"
  })

  it('detects replacement by inode and restarts', async () => {
    const f = join(dir, 'i.jsonl')
    writeFileSync(f, 'old1\nold2\n')
    const t = new JsonlTailer(f)
    await t.readAvailable()
    const tmp = join(dir, 'i.tmp')
    writeFileSync(tmp, 'new1\nnew2\nnew3\n')
    renameSync(tmp, f)
    const b = await t.readAvailable()
    expect(b.reset?.reason).toBe('replaced')
    expect(b.lines.map((l) => l.line)).toEqual(['new1', 'new2', 'new3'])
  })

  it('restarts when stored inode mismatches', async () => {
    const f = join(dir, 'm.jsonl')
    writeFileSync(f, 'a\nb\n')
    const t = new JsonlTailer(f, { startOffset: 2, inode: statSync(f).ino + 12345 })
    const b = await t.readAvailable()
    expect(b.reset?.reason).toBe('replaced')
    expect(b.lines.map((l) => l.line)).toEqual(['a', 'b'])
  })

  it('tolerates a missing file, then picks it up', async () => {
    const f = join(dir, 'later.jsonl')
    const t = new JsonlTailer(f)
    expect(await t.readAvailable()).toEqual({ lines: [], reset: undefined })
    writeFileSync(f, 'hi\n')
    expect((await t.readAvailable()).lines.map((l) => l.line)).toEqual(['hi'])
    unlinkSync(f)
    expect((await t.readAvailable()).reset?.reason).toBe('missing')
  })

  it('respects a line limit and continues later', async () => {
    const f = join(dir, 'l.jsonl')
    writeFileSync(f, Array.from({ length: 100 }, (_, i) => `${i}`).join('\n') + '\n')
    const t = new JsonlTailer(f, { chunkSize: 16 })
    const b1 = await t.readAvailable(5)
    expect(b1.lines.length).toBeGreaterThanOrEqual(5)
    expect(b1.lines.length).toBeLessThan(100)
    const b2 = await t.readAvailable()
    const all = [...b1.lines, ...b2.lines].map((l) => l.line)
    expect(all).toEqual(Array.from({ length: 100 }, (_, i) => `${i}`))
  })

  it('reads a large file in bounded chunks', async () => {
    const f = join(dir, 'big.jsonl')
    const line = JSON.stringify({ pad: 'x'.repeat(1000) })
    writeFileSync(f, (line + '\n').repeat(5000)) // ~5 MB
    const t = new JsonlTailer(f, { chunkSize: 64 * 1024 })
    const b = await t.readAvailable()
    expect(b.lines.length).toBe(5000)
    expect(b.lines[4999]!.offset).toBe(4999 * (line.length + 1))
  })

  it('handles a single line longer than the chunk size', async () => {
    const f = join(dir, 'long.jsonl')
    const long = 'y'.repeat(10000)
    writeFileSync(f, long + '\nz\n')
    const t = new JsonlTailer(f, { chunkSize: 100 })
    const b = await t.readAvailable()
    expect(b.lines.map((l) => l.line)).toEqual([long, 'z'])
    expect(b.lines[1]!.offset).toBe(10001)
  })
})

describe('JsonlTailer.start (push mode)', () => {
  it('follows appends via watch/poll and emits reset', async () => {
    const f = join(dir, 'p.jsonl')
    writeFileSync(f, 'a\n')
    const t = new JsonlTailer(f, { pollIntervalMs: 50 })
    const got: string[] = []
    const resets: TailReset[] = []
    t.on('lines', (ls) => got.push(...ls.map((l) => l.line)))
    t.on('reset', (r) => resets.push(r))
    t.start()
    await waitFor(() => got.length === 1)
    appendFileSync(f, 'b\nc')
    await waitFor(() => got.length === 2)
    appendFileSync(f, '\n')
    await waitFor(() => got.length === 3)
    truncateSync(f, 0)
    appendFileSync(f, 'z\n')
    await waitFor(() => resets.length === 1 && got.at(-1) === 'z')
    t.stop()
    await t.idle()
    expect(got).toEqual(['a', 'b', 'c', 'z'])
  })

  it('works with polling only', async () => {
    const f = join(dir, 'po.jsonl')
    writeFileSync(f, '')
    const t = new JsonlTailer(f, { pollIntervalMs: 20, useWatch: false })
    const got: string[] = []
    t.on('lines', (ls) => got.push(...ls.map((l) => l.line)))
    t.start()
    appendFileSync(f, '1\n2\n')
    await waitFor(() => got.length === 2)
    t.stop()
    expect(got).toEqual(['1', '2'])
  })
})

describe('DirectoryWatcher', () => {
  it('discovers jsonl files recursively, including new ones', async () => {
    const root = join(dir, 'projects')
    mkdirSync(join(root, 'p1'), { recursive: true })
    writeFileSync(join(root, 'p1', 's1.jsonl'), '')
    writeFileSync(join(root, 'p1', 'note.txt'), '')
    const w = new DirectoryWatcher(root, { pollIntervalMs: 50 })
    const added: string[] = []
    const removed: string[] = []
    w.on('add', (p) => added.push(p))
    w.on('remove', (p) => removed.push(p))
    w.start()
    await waitFor(() => added.length === 1)
    mkdirSync(join(root, '2026', '11', '25'), { recursive: true })
    writeFileSync(join(root, '2026', '11', '25', 'rollout-x.jsonl'), '{}\n')
    await waitFor(() => added.length === 2)
    unlinkSync(join(root, 'p1', 's1.jsonl'))
    await waitFor(() => removed.length === 1)
    w.stop()
    await w.idle()
    expect(added).toEqual([join(root, 'p1', 's1.jsonl'), join(root, '2026', '11', '25', 'rollout-x.jsonl')])
    expect(w.files).toEqual([join(root, '2026', '11', '25', 'rollout-x.jsonl')])
  })

  it('handles a root that does not exist yet', async () => {
    const root = join(dir, 'nope')
    const w = new DirectoryWatcher(root, { pollIntervalMs: 30 })
    expect(await w.scan()).toEqual([])
    const added: string[] = []
    w.on('add', (p) => added.push(p))
    w.start()
    mkdirSync(root)
    writeFileSync(join(root, 'a.jsonl'), '')
    await waitFor(() => added.length === 1)
    w.stop()
  })

  it('scan() is idempotent and supports a custom matcher', async () => {
    writeFileSync(join(dir, 'a.jsonl'), '')
    writeFileSync(join(dir, 'b.log'), '')
    const w = new DirectoryWatcher(dir, { match: (n) => n.endsWith('.log') })
    expect(await w.scan()).toEqual([join(dir, 'b.log')])
    expect(await w.scan()).toEqual([])
  })
})

describe('OffsetStore', () => {
  it('persists atomically and reloads', async () => {
    const file = join(dir, 'state', 'offsets.json')
    const s = new OffsetStore(file, { flushDelayMs: 0 })
    await s.load()
    expect(s.get('/x')).toBeUndefined()
    s.set('/x', 123, 42)
    s.set('/y', 7)
    await s.flush()
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    expect(raw['/x'].offset).toBe(123)
    expect(raw['/x'].inode).toBe(42)
    const s2 = await new OffsetStore(file).load()
    expect(s2.get('/x')).toMatchObject({ offset: 123, inode: 42 })
    s2.delete('/y')
    await s2.close()
    expect(OffsetStore.loadSync(file).get('/y')).toBeUndefined()
    // no temp files left behind
    const { readdirSync } = await import('node:fs')
    expect(readdirSync(join(dir, 'state'))).toEqual(['offsets.json'])
  })

  it('loads corrupt file as empty and drops bad entries', async () => {
    const file = join(dir, 'o.json')
    writeFileSync(file, '{not json')
    expect((await new OffsetStore(file).load()).entries()).toEqual({})
    writeFileSync(file, JSON.stringify({ a: { offset: 5 }, b: { offset: -1 }, c: 'x' }))
    expect(Object.keys((await new OffsetStore(file).load()).entries())).toEqual(['a'])
  })

  it('auto-flushes after debounce', async () => {
    const file = join(dir, 'auto.json')
    const s = new OffsetStore(file, { flushDelayMs: 20 })
    s.set('/a', 1)
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'))['/a']?.offset === 1
      } catch {
        return false
      }
    })
  })

  it('integrates with JsonlTailer resume', async () => {
    const f = join(dir, 's.jsonl')
    const file = join(dir, 'off.json')
    writeFileSync(f, 'a\nb\n')
    const t = new JsonlTailer(f)
    await t.readAvailable()
    const s = new OffsetStore(file, { flushDelayMs: 0 })
    s.set(f, t.offset, t.inode)
    await s.flush()
    appendFileSync(f, 'c\n')
    const e = (await new OffsetStore(file).load()).get(f)!
    const t2 = new JsonlTailer(f, { startOffset: e.offset, inode: e.inode })
    expect((await t2.readAvailable()).lines.map((l) => l.line)).toEqual(['c'])
  })
})

describe('QA regressions', () => {
  it('concurrent readAvailable calls never duplicate or garble lines', async () => {
    const f = join(dir, 'c.jsonl')
    const want: string[] = []
    let body = ''
    for (let i = 0; i < 500; i++) {
      const l = JSON.stringify({ i, s: '€'.repeat(i % 7) })
      want.push(l)
      body += l + '\n'
    }
    writeFileSync(f, body)
    const t = new JsonlTailer(f, { chunkSize: 37 })
    const batches = await Promise.all([t.readAvailable(), t.readAvailable(), t.readAvailable(), t.readAvailable(5)])
    const got = batches.flatMap((b) => b.lines)
    expect(got.map((l) => l.line)).toEqual(want)
    for (let i = 1; i < got.length; i++) expect(got[i]!.offset).toBe(got[i - 1]!.endOffset)
  })

  it('pull reads racing push mode do not duplicate lines', async () => {
    const f = join(dir, 'p.jsonl')
    writeFileSync(f, '')
    const t = new JsonlTailer(f, { useWatch: false, pollIntervalMs: 5, chunkSize: 16 })
    const seen: string[] = []
    t.on('lines', (ls) => seen.push(...ls.map((l) => l.line)))
    t.start()
    for (let i = 0; i < 50; i++) {
      appendFileSync(f, `{"n":${i}}\n`)
      seen.push(...(await t.readAvailable()).lines.map((l) => l.line))
    }
    await waitFor(() => seen.length >= 50)
    t.stop()
    await t.idle()
    expect(seen.sort()).toEqual(Array.from({ length: 50 }, (_, i) => `{"n":${i}}`).sort())
  })

  it('retries a failed debounced flush without another set()', async () => {
    const blocker = join(dir, 'blk')
    writeFileSync(blocker, 'x') // a file where the store's directory should be: mkdir fails
    const file = join(blocker, 'off.json')
    const s = new OffsetStore(file, { flushDelayMs: 15 })
    s.set('/a', 7)
    await new Promise((r) => setTimeout(r, 40))
    unlinkSync(blocker)
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'))['/a']?.offset === 7
      } catch {
        return false
      }
    })
    await s.close()
  })

  it('treats prototype-like keys as plain paths', async () => {
    const file = join(dir, 'proto.json')
    writeFileSync(file, '{"__proto__":{"offset":3},"constructor":{"offset":4}}')
    const s = await new OffsetStore(file).load()
    expect(s.get('__proto__')?.offset).toBe(3)
    expect(s.get('toString')).toBeUndefined()
  })
})
