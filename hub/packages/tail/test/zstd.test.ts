// zstd helpers: frame splitting and decompress-to-file.
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { decompressZstFile, scanZstdFrames } from '../src/index.js'

const frame = (text: string) => zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const dir = () => mkdtempSync(join(tmpdir(), 'tzst-'))

describe('decompressZstFile', () => {
  it('decodes every frame into a 0600 file', async () => {
    const d = dir(), src = join(d, 'a.jsonl.zst'), dest = join(d, 'a.jsonl')
    const parts = ['{"n":1}\n', '{"n":2}\n{"n":3}\n', 'x'.repeat(200_000) + '\n']
    writeFileSync(src, Buffer.concat(parts.map(frame)))
    const r = await decompressZstFile(src, dest)
    expect(r).toEqual({ plainBytes: Buffer.byteLength(parts.join('')), frames: 3, torn: false })
    expect(readFileSync(dest, 'utf8')).toBe(parts.join(''))
    expect(statSync(dest).mode & 0o777).toBe(0o600)
    expect(readdirSync(d).sort()).toEqual(['a.jsonl', 'a.jsonl.zst']) // no temp file left
    expect(scanZstdFrames(readFileSync(src)).frames).toHaveLength(3)
  })

  it('a torn last frame is left out and reported; garbage and oversized files are refused', async () => {
    const d = dir(), src = join(d, 'b.zst'), dest = join(d, 'b.jsonl')
    const whole = frame('{"n":1}\n'), next = frame('{"n":2}\n')
    writeFileSync(src, Buffer.concat([whole, next.subarray(0, next.length - 3)]))
    expect(await decompressZstFile(src, dest)).toEqual({ plainBytes: 8, frames: 1, torn: true })
    expect(readFileSync(dest, 'utf8')).toBe('{"n":1}\n')
    writeFileSync(src, 'not zstd at all, sorry')
    await expect(decompressZstFile(src, join(d, 'c.jsonl'))).rejects.toThrow(/not a zstd frame/)
    writeFileSync(src, whole)
    await expect(decompressZstFile(src, join(d, 'd.jsonl'), 4)).rejects.toThrow(/over the 4-byte limit/)
    expect(readdirSync(d).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})
