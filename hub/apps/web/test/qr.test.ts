import { describe, expect, it } from 'vitest'
import {
  ECC_CODEWORDS_PER_BLOCK, NUM_ERROR_CORRECTION_BLOCKS, alignmentPositions, encodeQr, formatWord, gfMul,
  numDataCodewords, qrPath, rsRemainder, versionWord, type Ecc, type QrCode,
} from '../src/qr'

const capacity = (v: number, e: Ecc) => Math.floor((numDataCodewords(v, e) * 8 - 4 - (v <= 9 ? 8 : 16)) / 8)

describe('QR constants (ISO/IEC 18004 values)', () => {
  it('byte capacities, alignment positions, format and version words, Reed-Solomon', () => {
    expect((['L', 'M', 'Q', 'H'] as Ecc[]).map((e) => capacity(1, e))).toEqual([17, 14, 11, 7])
    expect((['L', 'M', 'Q', 'H'] as Ecc[]).map((e) => capacity(10, e))).toEqual([271, 213, 151, 119])
    expect((['L', 'M', 'Q', 'H'] as Ecc[]).map((e) => capacity(40, e))).toEqual([2953, 2331, 1663, 1273])
    expect(alignmentPositions(2)).toEqual([6, 18])
    expect(alignmentPositions(7)).toEqual([6, 22, 38])
    expect(alignmentPositions(32)).toEqual([6, 34, 60, 86, 112, 138])
    expect(alignmentPositions(40)).toEqual([6, 30, 58, 86, 114, 142, 170])
    expect([formatWord('L', 0), formatWord('M', 0), formatWord('Q', 0), formatWord('H', 0)]).toEqual([0x77c4, 0x5412, 0x355f, 0x1689])
    expect([versionWord(7), versionWord(8)]).toEqual([0x07c94, 0x085bc])
    // "HELLO WORLD" 1-M worked example: data codewords -> 10 ECC codewords
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]
    expect(rsRemainder(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23])
  })
})

// An independent reader: function-pattern map from the standard's layout, then unmask, de-interleave,
// check every block's Reed-Solomon syndromes and parse the byte-mode segment.
function maskBit(mask: number, x: number, y: number): boolean {
  return [
    (x + y) % 2 === 0, y % 2 === 0, x % 3 === 0, (x + y) % 3 === 0, (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    ((x * y) % 2) + ((x * y) % 3) === 0, (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ][mask]!
}

function decode(q: QrCode): { text: string; ecc: Ecc; mask: number } {
  const size = q.size, ver = (size - 17) / 4, m = q.modules
  const bitAt = (x: number, y: number) => (m[y]![x] ? 1 : 0)
  const c1: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]]
  const c2: [number, number][] = [...Array.from({ length: 8 }, (_, i): [number, number] => [size - 1 - i, 8]), ...Array.from({ length: 7 }, (_, i): [number, number] => [8, size - 7 + i])]
  const word = (cs: [number, number][]) => cs.reduce((w, [x, y], i) => w | (bitAt(x, y) << i), 0)
  const fw = word(c1)
  expect(word(c2)).toBe(fw)
  // BCH(15,5): the unmasked word must be divisible by the generator 0x537
  let rem = fw ^ 0x5412
  for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10)
  expect(rem).toBe(0)
  const five = (fw ^ 0x5412) >>> 10
  const ecc = (['M', 'L', 'H', 'Q'] as Ecc[])[five >>> 3]!
  const mask = five & 7
  expect(bitAt(8, size - 8)).toBe(1) // dark module

  const fn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const mark = (x0: number, y0: number, w: number, h: number) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) fn[y]![x] = true }
  mark(0, 0, 9, 9); mark(size - 8, 0, 8, 9); mark(0, size - 8, 9, 8) // finders, separators, format areas
  mark(6, 0, 1, size); mark(0, 6, size, 1) // timing
  const al = alignmentPositions(ver), last = al.length - 1
  al.forEach((ax, i) => al.forEach((ay, j) => {
    if (!((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0))) mark(ax - 2, ay - 2, 5, 5) // not under a finder
  }))
  if (ver >= 7) { mark(size - 11, 0, 3, 6); mark(0, size - 11, 6, 3) }
  // finder patterns are where the standard puts them
  for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let d = 0; d < 7; d++) { expect(bitAt(ox! + d, oy!)).toBe(1); expect(bitAt(ox!, oy! + d)).toBe(1) }
    expect(bitAt(ox! + 1, oy! + 1)).toBe(0)
    expect(bitAt(ox! + 3, oy! + 3)).toBe(1)
  }
  for (let i = 8; i < size - 8; i++) { expect(bitAt(i, 6)).toBe(i % 2 === 0 ? 1 : 0); expect(bitAt(6, i)).toBe(i % 2 === 0 ? 1 : 0) }

  const bits: number[] = []
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert
      if (!fn[y]![x]) bits.push(bitAt(x, y) ^ (maskBit(mask, x, y) ? 1 : 0))
    }
  }
  const raw = bits.length >>> 3
  const bytes = Array.from({ length: raw }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((a, b) => (a << 1) | b, 0))
  const e = ['L', 'M', 'Q', 'H'].indexOf(ecc)
  const nb = NUM_ERROR_CORRECTION_BLOCKS[e]![ver]!, ecLen = ECC_CODEWORDS_PER_BLOCK[e]![ver]!
  const shortLen = Math.floor(raw / nb), numShort = nb - (raw % nb)
  const dataLen = (b: number) => shortLen - ecLen + (b < numShort ? 0 : 1)
  const blocks: number[][] = Array.from({ length: nb }, () => [])
  let k = 0
  for (let i = 0; i <= shortLen - ecLen; i++) for (let b = 0; b < nb; b++) if (i < dataLen(b)) blocks[b]!.push(bytes[k++]!)
  for (let i = 0; i < ecLen; i++) for (let b = 0; b < nb; b++) blocks[b]!.push(bytes[k++]!)
  expect(k).toBe(raw)
  for (const block of blocks) {
    for (let i = 0, a = 1; i < ecLen; i++, a = gfMul(a, 2)) {
      let s = 0
      for (const c of block) s = gfMul(s, a) ^ c
      expect(s).toBe(0)
    }
  }
  const data = blocks.flatMap((b, i) => b.slice(0, dataLen(i)))
  const dbits = data.flatMap((byte) => Array.from({ length: 8 }, (_, i) => (byte >>> (7 - i)) & 1))
  let p = 0
  const read = (n: number) => { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | dbits[p++]!; return v }
  expect(read(4)).toBe(0b0100)
  const n = read(ver <= 9 ? 8 : 16)
  const out = Uint8Array.from({ length: n }, () => read(8))
  return { text: new TextDecoder().decode(out), ecc, mask }
}

describe('encodeQr', () => {
  it('produces codes that decode back to the text (otpauth URI, UTF-8, every ECC level, versions 1..40)', () => {
    const uri = 'otpauth://totp/Agent%20Hub:owner?secret=JBSWY3DPEHPK3PXP&issuer=Agent%20Hub'
    const q = encodeQr(uri)
    expect(q.ecc).toBe('M')
    expect(decode(q)).toMatchObject({ text: uri, ecc: 'M', mask: q.mask })
    expect(decode(encodeQr('Agent Hub — 你好 ✓', 'H')).text).toBe('Agent Hub — 你好 ✓')
    const masks = new Set<number>()
    const eccs: Ecc[] = ['L', 'M', 'Q', 'H']
    for (const v of [1, 2, 6, 7, 9, 10, 14, 26, 27, 40]) {
      const ecc = eccs[v % 4]!
      const text = Array.from({ length: capacity(v, ecc) }, (_, i) => String.fromCharCode(33 + ((i * 7 + v) % 90))).join('')
      const code = encodeQr(text, ecc)
      expect(code.version).toBe(v)
      expect(code.size).toBe(v * 4 + 17)
      const d = decode(code)
      expect(d.text).toBe(text)
      masks.add(d.mask)
    }
    expect(masks.size).toBeGreaterThan(1)
    expect(() => encodeQr('x'.repeat(3000), 'L')).toThrow(RangeError)
  })

  it('renders dark runs as an SVG path inside the quiet zone', () => {
    const q = encodeQr('hi', 'L')
    const d = qrPath(q, 4)
    expect(d.startsWith('M4 4h7v1h-7z')).toBe(true) // top row of the top-left finder
    const area = [...d.matchAll(/h(\d+)v1/g)].reduce((a, x) => a + Number(x[1]), 0)
    expect(area).toBe(q.modules.flat().filter(Boolean).length)
  })
})
