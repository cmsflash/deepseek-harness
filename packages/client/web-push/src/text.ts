/** Plain-text excerpts of thread content for notification bodies. */
import type { AssistantMessage } from '@deepseek-ai/dsh-llm'

/**
 * Join the text blocks of one assistant message.
 * @param message - committed assistant message.
 * @returns its visible text, without reasoning or tool calls.
 */
export function assistantText(message: AssistantMessage): string {
  let text = ''
  for (const block of message.content) {
    if (block.type === 'text') text += block.text
  }
  return text.trim()
}

/**
 * Split text into user-perceived characters, so a cut never separates an emoji or a combining mark.
 * @param text - source text.
 * @returns the grapheme clusters in order.
 */
export function graphemes(text: string): string[] {
  return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), part => part.segment)
}

/**
 * Cut text to a number of grapheme clusters, marking the cut with an ellipsis.
 * @param text - source text.
 * @param maximum - clusters kept, the ellipsis included.
 * @returns the text, its prefix followed by `…`, or an empty string when `maximum` is below 1.
 */
export function truncate(text: string, maximum: number): string {
  const characters = graphemes(text)
  if (characters.length <= maximum) return text
  if (maximum < 1) return ''
  return `${characters.slice(0, maximum - 1).join('').trimEnd()}…`
}

/** Start of the private-use range an escaped ASCII character moves to while Markdown marks are stripped. */
const ESCAPED = 0xE000

/**
 * Reduce Markdown to the plain lines a notification can show: fences, table rules,
 * heading and quote markers, emphasis, code marks and link targets are dropped and
 * escaped characters are kept literally; list markers stay.
 * @param markdown - assistant Markdown.
 * @param maximum - grapheme clusters kept.
 * @returns non-empty trimmed lines joined by newlines, truncated.
 */
export function plainExcerpt(markdown: string, maximum: number): string {
  const lines: string[] = []
  let fenced = false
  for (const raw of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced || /^\s*\|?\s*:?-{3,}/.test(raw)) continue
    const line = raw
      .replace(/\\([\\`*_{}[\]()#+\-.!$|])/g, (_match, character: string) => String.fromCharCode(ESCAPED + character.charCodeAt(0)))
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .replace(/^\s*\|/, '')
      .replace(/\|\s*$/, '')
      .replace(/\s*\|\s*/g, ' · ')
      .replace(/\s+/g, ' ')
      .replace(/[\uE000-\uE07F]/g, character => String.fromCharCode(character.charCodeAt(0) - ESCAPED))
      .trim()
    if (line !== '') lines.push(line)
  }
  return truncate(lines.join('\n'), maximum)
}

const SUMMARY_FIELDS = ['command', 'file_path', 'path', 'url', 'pattern', 'query', 'description', 'prompt'] as const

/**
 * Describe one tool call in a few words: its name and its most telling string argument.
 * @param name - model-facing tool name.
 * @param args - raw JSON arguments as the model produced them.
 * @param maximum - grapheme clusters kept.
 * @returns `name` alone when no argument describes the call.
 */
export function toolSummary(name: string, args: string, maximum: number): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(args)
  } catch {
    // Arguments that are not JSON describe nothing; the tool name still does.
    return truncate(name, maximum)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return truncate(name, maximum)
  const record = parsed as Readonly<Record<string, unknown>>
  const field = SUMMARY_FIELDS.map(key => record[key]).find((value): value is string => typeof value === 'string' && value.trim() !== '')
    ?? Object.values(record).find((value): value is string => typeof value === 'string' && value.trim() !== '')
  if (field === undefined) return truncate(name, maximum)
  return truncate(`${name}: ${field.replace(/\s+/g, ' ').trim()}`, maximum)
}
