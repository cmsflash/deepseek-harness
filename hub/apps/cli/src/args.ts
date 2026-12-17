// hubctl argument parsing (node:util parseArgs only). Pure: argv in, Command out, throws UsageError.
import { parseArgs } from 'node:util'
import type { HarnessKind, ModelSelection } from '@hub/protocol'

export class UsageError extends Error {}

export const HARNESSES: HarnessKind[] = ['server', 'claude-code', 'codex', 'acp', 'dsh']
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

export type Command =
  | { cmd: 'help' }
  | { cmd: 'login'; hubUrl?: string; recovery: boolean; label?: string }
  | { cmd: 'unlock'; hubUrl?: string; recovery: boolean; label?: string }
  | { cmd: 'logout' }
  | { cmd: 'status'; hubUrl?: string; json: boolean }
  | { cmd: 'lock' }
  | { cmd: 'pair-code'; json: boolean }
  | { cmd: 'machines'; json: boolean }
  | { cmd: 'threads'; tree: boolean; json: boolean; state?: string; machine?: string; q?: string }
  | { cmd: 'show'; id: string; follow: boolean; after: number; limit?: number; json: boolean }
  | { cmd: 'send'; id: string; text: string; model?: ModelSelection }
  | { cmd: 'new'; harness: HarnessKind; machine: string; model?: ModelSelection; title?: string; cwd?: string; parent?: string; text?: string }
  | { cmd: 'model'; id: string; model: ModelSelection }
  | { cmd: 'migrate'; id: string; toMachine: string; toHarness: HarnessKind; toModel?: ModelSelection; cwd?: string }
  | { cmd: 'interrupt'; id: string }
  | { cmd: 'tools'; machine?: string; json: boolean }
  | { cmd: 'call'; tool: string; input: unknown }
  | { cmd: 'decisions'; id: string; json: boolean; all: boolean }
  | { cmd: 'answer'; id: string; number: number; answer: string }
  | { cmd: 'qa'; id: string; question?: string; json: boolean }

export const USAGE = `hubctl — Agent Hub command line

  hubctl login [hubUrl] [--recovery] [--label L]   sign in with the owner password (asked without echo; TOTP if on);
                                           unlocks a locked hub; saves the 30-day session in cli.json (0600)
  hubctl unlock [hubUrl] [--recovery]      sign in only if the hub is locked (after a restart)
  hubctl logout                            end this CLI session and forget it
  hubctl status [hubUrl] [--json]          set up / locked / signed in / TOTP / passkeys
  hubctl lock                              lock the hub now (every client must sign in again)
  hubctl pair-code [--json]                one-time 6-digit code for: hubd pair <code> --hub <url>
  hubctl machines [--json]
  hubctl threads [--tree] [--state S] [--machine M] [--q TEXT] [--json]
  hubctl show <threadId> [--follow] [--after SEQ] [--limit N] [--json]
  hubctl send <threadId> <text...> [--model provider/model]
  hubctl new --harness H --machine M [--model provider/model] [--title T] [--cwd DIR] [--parent ID] [text...]
  hubctl model <threadId> <provider/model> [--effort E]
  hubctl migrate <threadId> --to-machine M --to-harness H [--to-model provider/model] [--cwd DIR]
  hubctl interrupt <threadId>
  hubctl tools [--machine M] [--json]
  hubctl call <machine/tool> '<json input>'
  hubctl decisions <threadId> [--all] [--json]
  hubctl answer <threadId> D3 A [more words...]   (or "D3: A, because ...")
  hubctl qa <threadId> [question...] [--json]

Harnesses: ${HARNESSES.join(', ')}. Env AGENT_HUB_URL / AGENT_HUB_SESSION override cli.json.
--recovery signs in with the recovery key instead of the password (it also unlocks the vault).`

export function parseModel(s: string, effort?: string): ModelSelection {
  const i = s.indexOf('/')
  if (i <= 0 || i === s.length - 1) throw new UsageError(`model must be provider/model, got "${s}"`)
  const sel: ModelSelection = { providerId: s.slice(0, i), model: s.slice(i + 1) }
  if (effort !== undefined) {
    if (!(EFFORTS as readonly string[]).includes(effort)) throw new UsageError(`effort must be one of ${EFFORTS.join(', ')}`)
    sel.effort = effort as ModelSelection['effort']
  }
  return sel
}

function harness(s: string | undefined, flag: string): HarnessKind {
  if (!s) throw new UsageError(`${flag} is required`)
  if (!(HARNESSES as string[]).includes(s)) throw new UsageError(`${flag} must be one of ${HARNESSES.join(', ')}`)
  return s as HarnessKind
}

function int(s: string | undefined, flag: string, dflt?: number): number | undefined {
  if (s === undefined) return dflt
  const n = Number(s)
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${flag} must be a non-negative integer`)
  return n
}

// Accepts ["D3","A"], ["D3:","A"], ["D3:A"], ["3","A, because x"], ["D3: A, because x"].
export function parseAnswer(words: string[]): { number: number; answer: string } {
  const joined = words.join(' ').trim()
  const m = /^D?(\d+)\s*[:.]?\s*(.*)$/is.exec(joined)
  if (!m || !m[2]) throw new UsageError('answer needs a decision number and an answer, e.g. "D3 A"')
  return { number: Number(m[1]), answer: m[2].trim() }
}

const need = (pos: string[], n: number, what: string) => {
  if (pos.length < n) throw new UsageError(`missing ${what}`)
}

export function parseHubctl(argv: string[]): Command {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return { cmd: 'help' }
  const p = (options: NonNullable<NonNullable<Parameters<typeof parseArgs>[0]>['options']> = {}) => {
    try {
      const r = parseArgs({ args: rest, options: { json: { type: 'boolean' }, ...options }, allowPositionals: true, strict: true })
      return { v: r.values as Record<string, string | boolean | undefined>, pos: r.positionals }
    } catch (e: any) { throw new UsageError(e.message) }
  }
  const s = (x: unknown) => (typeof x === 'string' ? x : undefined)
  switch (cmd) {
    case 'login': case 'unlock': {
      const { v, pos } = p({ recovery: { type: 'boolean' }, label: { type: 'string' } })
      if (pos.length > 1) throw new UsageError(`${cmd} takes at most one hubUrl`)
      return { cmd, hubUrl: pos[0], recovery: !!v.recovery, label: s(v.label) }
    }
    case 'logout': case 'lock': { const { pos } = p(); if (pos.length) throw new UsageError(`${cmd} takes no arguments`); return { cmd } }
    case 'status': {
      const { v, pos } = p()
      if (pos.length > 1) throw new UsageError('status takes at most one hubUrl')
      return { cmd, hubUrl: pos[0], json: !!v.json }
    }
    case 'pair-code': { const { v, pos } = p(); if (pos.length) throw new UsageError('pair-code takes no arguments'); return { cmd, json: !!v.json } }
    case 'machines': return { cmd, json: !!p().v.json }
    case 'threads': {
      const { v } = p({ tree: { type: 'boolean' }, state: { type: 'string' }, machine: { type: 'string' }, q: { type: 'string' } })
      return { cmd, tree: !!v.tree, json: !!v.json, state: s(v.state), machine: s(v.machine), q: s(v.q) }
    }
    case 'show': {
      const { v, pos } = p({ follow: { type: 'boolean', short: 'f' }, after: { type: 'string' }, limit: { type: 'string' } })
      need(pos, 1, 'threadId')
      return { cmd, id: pos[0]!, follow: !!v.follow, after: int(s(v.after), '--after', 0)!, limit: int(s(v.limit), '--limit'), json: !!v.json }
    }
    case 'send': {
      const { v, pos } = p({ model: { type: 'string' }, effort: { type: 'string' } })
      need(pos, 2, 'threadId and text')
      return { cmd, id: pos[0]!, text: pos.slice(1).join(' '), model: v.model ? parseModel(s(v.model)!, s(v.effort)) : undefined }
    }
    case 'new': {
      const { v, pos } = p({ harness: { type: 'string' }, machine: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, title: { type: 'string' }, cwd: { type: 'string' }, parent: { type: 'string' } })
      const h = harness(s(v.harness), '--harness')
      const machine = s(v.machine) ?? (h === 'server' ? 'm_hub' : undefined)
      if (!machine) throw new UsageError('--machine is required')
      return { cmd, harness: h, machine, model: v.model ? parseModel(s(v.model)!, s(v.effort)) : undefined, title: s(v.title), cwd: s(v.cwd), parent: s(v.parent), text: pos.length ? pos.join(' ') : undefined }
    }
    case 'model': {
      const { v, pos } = p({ effort: { type: 'string' } })
      need(pos, 2, 'threadId and provider/model')
      return { cmd, id: pos[0]!, model: parseModel(pos[1]!, s(v.effort)) }
    }
    case 'migrate': {
      const { v, pos } = p({ 'to-machine': { type: 'string' }, 'to-harness': { type: 'string' }, 'to-model': { type: 'string' }, cwd: { type: 'string' } })
      need(pos, 1, 'threadId')
      const toMachine = s(v['to-machine'])
      if (!toMachine) throw new UsageError('--to-machine is required')
      return { cmd, id: pos[0]!, toMachine, toHarness: harness(s(v['to-harness']), '--to-harness'), toModel: v['to-model'] ? parseModel(s(v['to-model'])!) : undefined, cwd: s(v.cwd) }
    }
    case 'interrupt': { const { pos } = p(); need(pos, 1, 'threadId'); return { cmd, id: pos[0]! } }
    case 'tools': { const { v } = p({ machine: { type: 'string' } }); return { cmd, machine: s(v.machine), json: !!v.json } }
    case 'call': {
      const { pos } = p()
      need(pos, 1, 'machine/tool')
      const tool = pos[0]!
      if (!/^[^/]+\/.+/.test(tool)) throw new UsageError(`tool must be <machine>/<tool>, got "${tool}"`)
      let input: unknown = {}
      if (pos.length > 1) {
        const text = pos.slice(1).join(' ')
        try { input = JSON.parse(text) } catch { throw new UsageError(`input is not valid JSON: ${text}`) }
      }
      return { cmd, tool, input }
    }
    case 'decisions': {
      const { v, pos } = p({ all: { type: 'boolean' } })
      need(pos, 1, 'threadId')
      return { cmd, id: pos[0]!, json: !!v.json, all: !!v.all }
    }
    case 'answer': {
      const { pos } = p()
      need(pos, 2, 'threadId and answer')
      return { cmd, id: pos[0]!, ...parseAnswer(pos.slice(1)) }
    }
    case 'qa': {
      const { v, pos } = p()
      need(pos, 1, 'threadId')
      return { cmd, id: pos[0]!, question: pos.length > 1 ? pos.slice(1).join(' ') : undefined, json: !!v.json }
    }
    default: throw new UsageError(`unknown command "${cmd}"`)
  }
}
