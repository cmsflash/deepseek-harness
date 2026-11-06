/**
 * The wide-table breakout as CSS text. jsdom has no layout, so this reads the
 * declarations that start the widened block in the lead and keep its end at
 * the transcript edge.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/chat/AssistantMarkdown.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

function declarationsOf(selector: string): Map<string, string> {
  const escaped = selector.replace(/[.[\]():*+^$\\~>]/g, '\\$&')
  const rule = new RegExp(`(?:^|[{}])\\s*${escaped}\\s*\\{([^{}]*)\\}`).exec(css)
  if (rule?.[1] === undefined) throw new Error(`no rule for ${selector}`)
  return new Map(rule[1].split(';').map(part => part.trim()).filter(part => part !== '').map((part) => {
    const colon = part.indexOf(':')
    return [part.slice(0, colon).trim(), part.slice(colon + 1).trim()]
  }))
}

describe('AssistantMarkdown.module.css wide table', () => {
  it('shifts the widened block left by the lead it adds to its width', () => {
    const wide = declarationsOf('.body :global(.md-table-wide)')
    expect(wide.get('width')).toBe('calc(100% + var(--dsh-table-lead) + var(--dsh-table-spare))')
    expect(wide.get('margin-left')).toBe('calc(-1 * var(--dsh-table-lead))')
    expect(wide.get('padding-left')).toBe('var(--dsh-table-lead)')
  })
})
