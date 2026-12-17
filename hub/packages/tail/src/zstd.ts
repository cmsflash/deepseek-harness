// zstd helpers for compressed transcripts (Codex keeps idle rollouts as `<name>.jsonl.zst`; DeepSeek Harness writes
// `session.jsonl.zstd`). Node's zstd decoder stops after the first frame, so frames are split here (RFC 8878
// frame/block headers) and decoded one by one.
import { createWriteStream, promises as fsp } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50

export interface FrameRange { start: number; end: number }

/** Split a buffer of concatenated zstd frames. A torn final frame is left out (`tornAt` is its start). */
export function scanZstdFrames(buf: Buffer): { frames: FrameRange[]; tornAt?: number } {
  const frames: FrameRange[] = []
  let off = 0
  while (off < buf.length) {
    const start = off
    if (buf.length - off < 8) return { frames, tornAt: start }
    const magic = buf.readUInt32LE(off)
    if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) { // skippable frame: magic + u32 size + payload
      const size = buf.readUInt32LE(off + 4)
      if (buf.length - off - 8 < size) return { frames, tornAt: start }
      off += 8 + size
      continue
    }
    if (magic !== ZSTD_MAGIC) throw new Error(`not a zstd frame at byte ${off}`)
    off += 4
    const fhd = buf.readUInt8(off); off += 1
    const fcsFlag = fhd >>> 6
    const single = (fhd & 0x20) !== 0
    const checksum = (fhd & 0x04) !== 0
    const dictFlag = fhd & 0x03
    const header = (single ? 0 : 1) + (dictFlag === 3 ? 4 : dictFlag) + (fcsFlag === 0 ? (single ? 1 : 0) : 1 << fcsFlag)
    if (buf.length - off < header) return { frames, tornAt: start }
    off += header
    for (;;) {
      if (buf.length - off < 3) return { frames, tornAt: start }
      const bh = buf.readUIntLE(off, 3); off += 3
      const last = (bh & 1) !== 0
      const type = (bh >>> 1) & 3
      const size = bh >>> 3
      if (type === 3) throw new Error(`reserved zstd block type at byte ${off - 3}`)
      const payload = type === 1 ? 1 : size // RLE blocks carry one byte
      if (buf.length - off < payload) return { frames, tornAt: start }
      off += payload
      if (last) break
    }
    if (checksum) {
      if (buf.length - off < 4) return { frames, tornAt: start }
      off += 4
    }
    frames.push({ start, end: off })
  }
  return { frames }
}

export interface DecompressResult {
  /** bytes written to `dest` */
  plainBytes: number
  /** whole frames decoded */
  frames: number
  /** the file ended in an incomplete frame (still being written?): its bytes were not decoded */
  torn: boolean
}

/**
 * Decompresses every whole frame of `src` into `dest` (written to a temp file in the same directory, then renamed;
 * mode 0600). Streams each frame, so memory stays near the compressed size. Refuses files over `maxCompressedBytes`.
 */
export async function decompressZstFile(src: string, dest: string, maxCompressedBytes = 512 * 1024 * 1024): Promise<DecompressResult> {
  const st = await fsp.stat(src)
  if (st.size > maxCompressedBytes) throw new Error(`${src} is ${st.size} bytes compressed, over the ${maxCompressedBytes}-byte limit`)
  const buf = await fsp.readFile(src)
  const { frames, tornAt } = scanZstdFrames(buf)
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`
  try {
    const out = createWriteStream(tmp, { mode: 0o600 })
    try {
      for (const f of frames) await pipeline(Readable.from([buf.subarray(f.start, f.end)]), createZstdDecompress(), out, { end: false })
    } finally {
      await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
    }
    const size = (await fsp.stat(tmp)).size
    await fsp.rename(tmp, dest)
    return { plainBytes: size, frames: frames.length, torn: tornAt !== undefined }
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}
