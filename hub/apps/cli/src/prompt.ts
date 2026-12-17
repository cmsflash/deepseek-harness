// Terminal prompts. readSecret hides what is typed (raw mode on a TTY); on piped stdin both helpers read the
// next line, from one shared reader so a password line and a TOTP line can both be piped in.
import { createInterface, type Interface } from 'node:readline'

type In = NodeJS.ReadStream
type Out = NodeJS.WriteStream

interface Piped { rl: Interface; lines: string[]; waiters: ((l: string | undefined) => void)[]; ended: boolean }
const readers = new WeakMap<In, Piped>() // one line reader per stream: a second readline would lose buffered lines

function nextPipedLine(input: In): Promise<string | undefined> {
  let p = readers.get(input)
  if (!p) {
    const rl = createInterface({ input, terminal: false })
    const state: Piped = { rl, lines: [], waiters: [], ended: false }
    rl.on('line', (l) => { const w = state.waiters.shift(); if (w) w(l); else state.lines.push(l) })
    rl.on('close', () => { state.ended = true; for (const w of state.waiters.splice(0)) w(undefined) })
    readers.set(input, state)
    p = state
  }
  if (p.lines.length) return Promise.resolve(p.lines.shift())
  if (p.ended) return Promise.resolve(undefined)
  return new Promise((resolve) => p.waiters.push(resolve))
}

/** Prompt on stderr and read one line with echo (TTY) or the next piped line. */
export async function readLine(prompt: string, input: In = process.stdin, output: Out = process.stderr): Promise<string> {
  output.write(prompt)
  if (!input.isTTY) { const l = ((await nextPipedLine(input)) ?? '').trim(); output.write('\n'); return l }
  const rl = createInterface({ input, output, terminal: true })
  try {
    return await new Promise<string>((resolve) => rl.question('', (a) => resolve(a.trim())))
  } finally { rl.close() }
}

/** Prompt on stderr and read a secret without echo. Ctrl-C rejects; Backspace and Ctrl-U edit. */
export async function readSecret(prompt: string, input: In = process.stdin, output: Out = process.stderr): Promise<string> {
  output.write(prompt)
  if (!input.isTTY || typeof input.setRawMode !== 'function') { const l = (await nextPipedLine(input)) ?? ''; output.write('\n'); return l }
  return new Promise<string>((resolve, reject) => {
    let buf = ''
    const wasRaw = input.isRaw
    const done = () => {
      input.off('data', onData)
      input.setRawMode(wasRaw)
      input.pause()
      output.write('\n')
    }
    const onData = (chunk: Buffer | string) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') { done(); resolve(buf); return }
        if (ch === '\u0003') { done(); reject(new Error('cancelled')); return }
        if (ch === '\u0004') { if (!buf) { done(); resolve(buf); return } continue }
        if (ch === '\u007f' || ch === '\b') { buf = Array.from(buf).slice(0, -1).join(''); continue }
        if (ch === '\u0015') { buf = ''; continue }
        if (ch < ' ') continue
        buf += ch
      }
    }
    input.setRawMode(true)
    input.setEncoding('utf8')
    input.resume()
    input.on('data', onData)
  })
}
