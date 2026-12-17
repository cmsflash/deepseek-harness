import type { DecisionOption, EventBody, HarnessKind, ModelSelection, ThreadId, ToolDescriptor } from '@hub/protocol'
import type { DecisionSink, ReportDispatcher } from './interfaces.js'

export const HUB_TOOL_PREFIX = 'hub/'

export const BUILTIN_TOOLS: ToolDescriptor[] = [
  {
    name: 'hub/dispatch_report',
    description:
      'Dispatch a Report: a child thread (visible top-level row) that works on a self-contained brief and reports back. Prefer this over doing long side work inline.',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'Complete, self-contained brief for the report.' },
        title: { type: 'string' },
        harness: { type: 'string', enum: ['server', 'claude-code', 'codex', 'acp'], description: 'Default: server' },
        machineId: { type: 'string', description: 'Machine to run on. Default: m_hub' },
        model: {
          type: 'object',
          properties: { providerId: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' } },
          required: ['providerId', 'model'],
        },
      },
      required: ['brief'],
    },
  },
  {
    name: 'hub/message_report',
    description: 'Send a follow-up message to a Report you dispatched earlier.',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: { childId: { type: 'string' }, text: { type: 'string' } },
      required: ['childId', 'text'],
    },
  },
  {
    name: 'hub/raise_decision',
    description:
      'Raise a decision (D-numbered) for the human: at least two lettered options, a recommendation (option key + one sentence), optional draft replies. Do not block on it; the answer arrives later as a message like "D3: A".',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        context: { type: 'string', description: 'Markdown context.' },
        options: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            properties: { key: { type: 'string' }, text: { type: 'string' }, draftReply: { type: 'string' } },
            required: ['key', 'text'],
          },
        },
        recommendation: { type: 'string' },
      },
      required: ['title', 'context', 'options'],
    },
  },
  {
    name: 'hub/ask_qa',
    description: 'Record a question for the human in the Q&A list (Q-numbered). Use parent to make a sub-question (Q3.1).',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string' }, parent: { type: 'string' } },
      required: ['question'],
    },
  },
]

export interface BuiltinDeps {
  threadId: ThreadId
  reports?: ReportDispatcher
  decisions?: DecisionSink
  emit: (body: EventBody) => void
  defaultMachineId: string
}

const HARNESSES: HarnessKind[] = ['server', 'claude-code', 'codex', 'acp']

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${field} must be a non-empty string`)
  return v
}

export function builtinsAvailable(deps: { reports?: ReportDispatcher; decisions?: DecisionSink }): ToolDescriptor[] {
  return BUILTIN_TOOLS.filter((t) =>
    t.name.endsWith('_report') ? !!deps.reports : !!deps.decisions,
  )
}

export async function callBuiltin(addr: string, input: unknown, d: BuiltinDeps): Promise<string> {
  const a = (input ?? {}) as Record<string, unknown>
  switch (addr) {
    case 'hub/dispatch_report': {
      if (!d.reports) throw new Error('reports are not available on this hub')
      const brief = str(a.brief, 'brief')
      const harness = (a.harness ?? 'server') as HarnessKind
      if (!HARNESSES.includes(harness)) throw new Error(`unknown harness ${String(a.harness)}`)
      const machineId = typeof a.machineId === 'string' && a.machineId ? a.machineId : d.defaultMachineId
      let model: ModelSelection | undefined
      if (a.model && typeof a.model === 'object') {
        const m = a.model as Record<string, unknown>
        model = { providerId: str(m.providerId, 'model.providerId'), model: str(m.model, 'model.model') }
        if (typeof m.effort === 'string') model.effort = m.effort as ModelSelection['effort']
      }
      const title = typeof a.title === 'string' ? a.title : undefined
      const { childId } = await d.reports.dispatch({
        parentId: d.threadId,
        brief,
        harness,
        machineId,
        ...(model ? { model } : {}),
        ...(title ? { title } : {}),
      })
      d.emit({ kind: 'report_spawned', childId, brief })
      return `Dispatched report ${childId} (${harness} on ${machineId}). Its updates will arrive as [report ${childId}] notes.`
    }
    case 'hub/message_report': {
      if (!d.reports) throw new Error('reports are not available on this hub')
      const childId = str(a.childId, 'childId')
      const text = str(a.text, 'text')
      await d.reports.message({ parentId: d.threadId, childId, text })
      return `Message sent to ${childId}.`
    }
    case 'hub/raise_decision': {
      if (!d.decisions) throw new Error('decisions are not available on this hub')
      const title = str(a.title, 'title')
      const context = typeof a.context === 'string' ? a.context : ''
      if (!Array.isArray(a.options) || a.options.length < 2) throw new Error('options must have at least two entries')
      const options: DecisionOption[] = a.options.map((o, i) => {
        const r = (o ?? {}) as Record<string, unknown>
        const opt: DecisionOption = {
          key: typeof r.key === 'string' && r.key ? r.key : String.fromCharCode(65 + i),
          text: str(r.text, `options[${i}].text`),
        }
        if (typeof r.draftReply === 'string') opt.draftReply = r.draftReply
        return opt
      })
      const recommendation = typeof a.recommendation === 'string' ? a.recommendation : undefined
      const decision = await d.decisions.raiseDecision({
        threadId: d.threadId,
        title,
        context,
        options,
        ...(recommendation ? { recommendation } : {}),
      })
      d.emit({ kind: 'decision', decision })
      return `Raised D${decision.number}: ${title}. Do not wait; the human answers later (e.g. "D${decision.number}: ${options[0]!.key}").`
    }
    case 'hub/ask_qa': {
      if (!d.decisions) throw new Error('Q&A is not available on this hub')
      const question = str(a.question, 'question')
      const parent = typeof a.parent === 'string' ? a.parent : undefined
      const qa = await d.decisions.askQa({ threadId: d.threadId, question, ...(parent ? { parent } : {}) })
      d.emit({ kind: 'qa', qa })
      return `Recorded Q${qa.number}.`
    }
    default:
      throw new Error(`unknown hub tool ${addr}`)
  }
}
