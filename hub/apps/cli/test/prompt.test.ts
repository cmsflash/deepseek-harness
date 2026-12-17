import { describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'
import { readLine, readSecret } from '../src/prompt.ts'

const sink = () => { const s = new PassThrough(); let text = ''; s.on('data', (c) => { text += c }); return { s: s as unknown as NodeJS.WriteStream, text: () => text } }

describe('prompts', () => {
  it('piped stdin: a password line then a TOTP line, from one reader', async () => {
    const input = new PassThrough() as unknown as NodeJS.ReadStream
    const out = sink()
    ;(input as unknown as PassThrough).end('s3cret pass\n 123456 \n')
    expect(await readSecret('password: ', input, out.s)).toBe('s3cret pass')
    expect(await readLine('TOTP code: ', input, out.s)).toBe('123456')
    expect(await readLine('more: ', input, out.s)).toBe('') // EOF
    expect(out.text()).toBe('password: \nTOTP code: \nmore: \n')
  })
  it('TTY: raw mode, no echo, backspace and Ctrl-U edit, Enter ends; Ctrl-C rejects', async () => {
    const mk = () => {
      const p = new PassThrough() as any
      p.isTTY = true; p.isRaw = false
      p.modes = [] as boolean[]
      p.setRawMode = (on: boolean) => { p.modes.push(on); p.isRaw = on; return p }
      return p as NodeJS.ReadStream & { modes: boolean[] }
    }
    const input = mk(); const out = sink()
    const pr = readSecret('password: ', input, out.s)
    input.emit('data', 'abX\u007fc')
    input.emit('data', '\u0015pw')
    input.emit('data', 'd\r')
    expect(await pr).toBe('pwd')
    expect(input.modes).toEqual([true, false])
    expect(out.text()).toBe('password: \n') // nothing typed is echoed
    const i2 = mk()
    const p2 = readSecret('password: ', i2, sink().s)
    i2.emit('data', 'ab\u0003')
    await expect(p2).rejects.toThrow(/cancelled/)
    expect(i2.modes).toEqual([true, false])
  })
})
