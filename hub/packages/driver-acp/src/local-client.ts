// Local fs + terminal backing for ACP client capabilities (fs/*, terminal/*).
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

export async function readTextFile(path: string, line?: number | null, limit?: number | null, cwd?: string): Promise<string> {
  const p = isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path)
  const text = await readFile(p, 'utf8')
  if (line == null && limit == null) return text
  const lines = text.split('\n')
  const start = Math.max(0, (line ?? 1) - 1) // ACP lines are 1-based
  const end = limit == null ? lines.length : start + limit
  return lines.slice(start, end).join('\n')
}

export async function writeTextFile(path: string, content: string, cwd?: string): Promise<void> {
  const p = isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path)
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, content, 'utf8')
}

interface Term {
  child: ChildProcess
  output: Buffer
  truncated: boolean
  limit: number
  exit?: { exitCode: number | null; signal: string | null }
  exited: Promise<{ exitCode: number | null; signal: string | null }>
}

const DEFAULT_OUTPUT_LIMIT = 1_000_000

/** Terminals created on behalf of one ACP connection. Call disposeAll() when the connection ends. */
export class TerminalManager {
  private terms = new Map<string, Term>()

  create(req: { command: string; args?: string[]; env?: { name: string; value: string }[]; cwd?: string | null; outputByteLimit?: number | null }, defaultCwd?: string): string {
    const id = 'term_' + randomUUID()
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const e of req.env ?? []) env[e.name] = e.value
    // ACP agents send either a full command line or a binary + args; use a shell only when no args given.
    const useShell = !req.args || req.args.length === 0
    const child = spawn(req.command, req.args ?? [], { cwd: req.cwd ?? defaultCwd, env, shell: useShell, stdio: ['ignore', 'pipe', 'pipe'] })
    const term: Term = {
      child,
      output: Buffer.alloc(0),
      truncated: false,
      limit: req.outputByteLimit ?? DEFAULT_OUTPUT_LIMIT,
      exited: undefined as never,
    }
    term.exited = new Promise((res) => {
      const done = (exitCode: number | null, signal: string | null) => {
        if (!term.exit) term.exit = { exitCode, signal }
        res(term.exit)
      }
      child.on('close', (code, sig) => done(code, sig))
      child.on('error', (err) => {
        this.append(term, Buffer.from(String(err.message) + '\n'))
        done(127, null)
      })
    })
    const onData = (b: Buffer) => this.append(term, b)
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    this.terms.set(id, term)
    return id
  }

  private append(t: Term, b: Buffer) {
    let out = Buffer.concat([t.output, b])
    if (out.length > t.limit) {
      // truncate from the beginning, at a utf8 character boundary
      let start = out.length - t.limit
      while (start < out.length && (out[start]! & 0xc0) === 0x80) start++
      out = out.subarray(start)
      t.truncated = true
    }
    t.output = out
  }

  private get(id: string): Term {
    const t = this.terms.get(id)
    if (!t) throw new Error(`unknown terminal ${id}`)
    return t
  }

  output(id: string) {
    const t = this.get(id)
    return { output: t.output.toString('utf8'), truncated: t.truncated, exitStatus: t.exit ?? null }
  }

  async waitForExit(id: string) {
    return await this.get(id).exited
  }

  kill(id: string) {
    const t = this.get(id)
    if (!t.exit) t.child.kill('SIGTERM')
  }

  release(id: string) {
    const t = this.terms.get(id)
    if (!t) return
    if (!t.exit) t.child.kill('SIGKILL')
    this.terms.delete(id)
  }

  disposeAll() {
    for (const id of [...this.terms.keys()]) this.release(id)
  }
}
