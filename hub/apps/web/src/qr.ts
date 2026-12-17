// Minimal dependency-free QR Code encoder (ISO/IEC 18004), used to show the TOTP otpauth:// URI.
// Byte mode (UTF-8) only, versions 1-40, error correction L/M/Q/H, automatic mask choice by penalty score.
// Structure follows Project Nayuki's reference QR Code generator (MIT).

export type Ecc = 'L' | 'M' | 'Q' | 'H'
export interface QrCode { version: number; size: number; ecc: Ecc; mask: number; modules: boolean[][] }

const ECC_INDEX: Record<Ecc, number> = { L: 0, M: 1, Q: 2, H: 3 }
const ECC_FORMAT_BITS: Record<Ecc, number> = { L: 1, M: 0, Q: 3, H: 2 }

// [ecc][version]; index 0 unused
export const ECC_CODEWORDS_PER_BLOCK: readonly (readonly number[])[] = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
]
export const NUM_ERROR_CORRECTION_BLOCKS: readonly (readonly number[])[] = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
]

/** Modules available for data + ECC codewords (all but function patterns and format/version info). */
export function numRawDataModules(ver: number): number {
  let r = (16 * ver + 128) * ver + 64
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2
    r -= (25 * numAlign - 10) * numAlign - 55
    if (ver >= 7) r -= 36
  }
  return r
}
export function numDataCodewords(ver: number, ecc: Ecc): number {
  const e = ECC_INDEX[ecc]
  return Math.floor(numRawDataModules(ver) / 8) - ECC_CODEWORDS_PER_BLOCK[e]![ver]! * NUM_ERROR_CORRECTION_BLOCKS[e]![ver]!
}
export function alignmentPositions(ver: number): number[] {
  if (ver === 1) return []
  const numAlign = Math.floor(ver / 7) + 2
  const step = Math.floor((ver * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2
  const out = [6]
  for (let pos = ver * 4 + 17 - 7; out.length < numAlign; pos -= step) out.splice(1, 0, pos)
  return out
}

// ---- Reed-Solomon over GF(2^8), polynomial 0x11D ----
export function gfMul(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}
function rsDivisor(degree: number): number[] {
  const r = new Array<number>(degree).fill(0)
  r[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < r.length; j++) {
      r[j] = gfMul(r[j]!, root)
      if (j + 1 < r.length) r[j]! ^= r[j + 1]!
    }
    root = gfMul(root, 0x02)
  }
  return r
}
export function rsRemainder(data: readonly number[], degree: number): number[] {
  const div = rsDivisor(degree)
  const r = new Array<number>(degree).fill(0)
  for (const b of data) {
    const factor = b ^ r.shift()!
    r.push(0)
    for (let i = 0; i < div.length; i++) r[i]! ^= gfMul(div[i]!, factor)
  }
  return r
}

const bit = (x: number, i: number) => ((x >>> i) & 1) !== 0

/** 15-bit format word (ECC level + mask, BCH(15,5), XOR 0x5412). */
export function formatWord(ecc: Ecc, mask: number): number {
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}
/** 18-bit version word (BCH(18,6)), versions >= 7. */
export function versionWord(ver: number): number {
  let rem = ver
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  return (ver << 12) | rem
}

function maskHit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0
    case 1: return y % 2 === 0
    case 2: return x % 3 === 0
    case 3: return (x + y) % 3 === 0
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    default: return ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0
  }
}

/** Data codewords (mode, count, bytes, terminator, padding) for `bytes` at `ver`/`ecc`. */
function dataCodewords(bytes: Uint8Array, ver: number, ecc: Ecc): number[] {
  const capBits = numDataCodewords(ver, ecc) * 8
  const bits: number[] = []
  const push = (v: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1) }
  push(0b0100, 4)
  push(bytes.length, ver <= 9 ? 8 : 16)
  for (const b of bytes) push(b, 8)
  push(0, Math.min(4, capBits - bits.length))
  push(0, (8 - (bits.length % 8)) % 8)
  for (let pad = 0xec; bits.length < capBits; pad ^= 0xec ^ 0x11) push(pad, 8)
  const out = new Array<number>(bits.length / 8).fill(0)
  bits.forEach((b, i) => { out[i >>> 3]! |= b << (7 - (i & 7)) })
  return out
}

/** Split into blocks, append ECC to each, interleave. */
function addEccAndInterleave(data: number[], ver: number, ecc: Ecc): number[] {
  const e = ECC_INDEX[ecc]
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[e]![ver]!
  const eccLen = ECC_CODEWORDS_PER_BLOCK[e]![ver]!
  const raw = Math.floor(numRawDataModules(ver) / 8)
  const numShort = numBlocks - (raw % numBlocks)
  const shortLen = Math.floor(raw / numBlocks)
  const blocks: number[][] = []
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1))
    k += dat.length
    const ec = rsRemainder(dat, eccLen)
    if (i < numShort) dat.push(0) // placeholder, skipped when interleaving
    blocks.push(dat.concat(ec))
  }
  const out: number[] = []
  for (let i = 0; i < blocks[0]!.length; i++) {
    blocks.forEach((b, j) => { if (i !== shortLen - eccLen || j >= numShort) out.push(b[i]!) })
  }
  return out
}

/** Smallest version that holds `byteLength` bytes at `ecc` (throws past version 40). */
export function versionFor(byteLength: number, ecc: Ecc): number {
  for (let v = 1; v <= 40; v++) if (4 + (v <= 9 ? 8 : 16) + byteLength * 8 <= numDataCodewords(v, ecc) * 8) return v
  throw new RangeError('text too long for a QR code')
}

export function encodeQr(text: string, ecc: Ecc = 'M'): QrCode {
  const bytes = new TextEncoder().encode(text)
  const ver = versionFor(bytes.length, ecc)
  const size = ver * 4 + 17
  const mods: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const fn: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const set = (x: number, y: number, dark: boolean) => { mods[y]![x] = dark; fn[y]![x] = true }

  // timing patterns, then finders (with separators) over them, alignment patterns, format + version areas
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0) }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4)
    }
  }
  const al = alignmentPositions(ver)
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i]! + dx, al[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
  }
  const drawFormat = (mask: number) => {
    const b = formatWord(ecc, mask)
    for (let i = 0; i <= 5; i++) set(8, i, bit(b, i))
    set(8, 7, bit(b, 6)); set(8, 8, bit(b, 7)); set(7, 8, bit(b, 8))
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(b, i))
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(b, i))
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(b, i))
    set(8, size - 8, true) // dark module
  }
  drawFormat(0)
  if (ver >= 7) {
    const b = versionWord(ver)
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3), c = Math.floor(i / 3)
      set(a, c, bit(b, i)); set(c, a, bit(b, i))
    }
  }

  // codewords in the zigzag order, two columns at a time from the right, skipping the vertical timing column
  const all = addEccAndInterleave(dataCodewords(bytes, ver, ecc), ver, ecc)
  let k = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert
        if (!fn[y]![x] && k < all.length * 8) { mods[y]![x] = bit(all[k >>> 3]!, 7 - (k & 7)); k++ }
      }
    }
  }

  const applyMask = (mask: number) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y]![x] && maskHit(mask, x, y)) mods[y]![x] = !mods[y]![x]
  }
  let best = 0, bestScore = Infinity
  for (let m = 0; m < 8; m++) {
    applyMask(m); drawFormat(m)
    const s = penalty(mods)
    if (s < bestScore) { best = m; bestScore = s }
    applyMask(m) // XOR again to undo
  }
  applyMask(best); drawFormat(best)
  return { version: ver, size, ecc, mask: best, modules: mods }
}

/** Penalty score from the standard's mask evaluation (N1..N4). */
function penalty(m: boolean[][]): number {
  const size = m.length
  let score = 0
  const addHistory = (run: number, h: number[]) => { if (h[0] === 0) run += size; h.pop(); h.unshift(run) }
  const countFinder = (h: number[]) => {
    const n = h[1]!
    const core = n > 0 && h[2] === n && h[3] === n * 3 && h[4] === n && h[5] === n
    return (core && h[0]! >= n * 4 && h[6]! >= n ? 1 : 0) + (core && h[6]! >= n * 4 && h[0]! >= n ? 1 : 0)
  }
  const line = (get: (i: number) => boolean) => {
    let runColor = false, run = 0
    const h = [0, 0, 0, 0, 0, 0, 0]
    for (let i = 0; i < size; i++) {
      if (get(i) === runColor) {
        run++
        if (run === 5) score += 3
        else if (run > 5) score++
      } else {
        addHistory(run, h)
        if (!runColor) score += countFinder(h) * 40
        runColor = get(i)
        run = 1
      }
    }
    if (runColor) { addHistory(run, h); run = 0 }
    run += size
    addHistory(run, h)
    score += countFinder(h) * 40
  }
  for (let y = 0; y < size; y++) line((x) => m[y]![x]!)
  for (let x = 0; x < size; x++) line((y) => m[y]![x]!)
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
    const c = m[y]![x]
    if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3
  }
  let dark = 0
  for (const row of m) for (const c of row) if (c) dark++
  const total = size * size
  score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10
  return score
}

/** SVG path ("M x y h n v1 h-n z" per horizontal run of dark modules), offset by a quiet zone of `border`. */
export function qrPath(q: QrCode, border = 4): string {
  let d = ''
  q.modules.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      if (!row[x]) { x++; continue }
      let n = 1
      while (x + n < row.length && row[x + n]) n++
      d += `M${x + border} ${y + border}h${n}v1h-${n}z`
      x += n
    }
  })
  return d
}
