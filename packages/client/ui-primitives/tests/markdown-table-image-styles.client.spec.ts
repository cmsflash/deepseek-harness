/**
 * The gap between a table and a paragraph of stacked images, as CSS text. jsdom
 * has no layout, so this reads which element the gap rules name as the
 * paragraph's sibling: the table's block, which wraps its scroller.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/markdown/MarkdownText.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

const IMAGES = 'p:has(> .imageButton ~ .imageButton):not(:has(> :not(.imageButton)))'
const GAP = 'calc(var(--dsl-markdown-paragraph-gap) - var(--dsl-markdown-image-half-gap))'

function ruleBody(selector: string): string | undefined {
  const escaped = selector.replace(/[.[\]():*+^$\\~>]/g, '\\$&')
  return new RegExp(`(?:^|[{}])\\s*${escaped}\\s*\\{([^{}]*)\\}`).exec(css)?.[1]?.trim()
}

describe('MarkdownText.module.css table beside stacked images', () => {
  it('restores the paragraph gap after a table block', () => {
    expect(ruleBody(`.markdown:not(.compact) .tableBlock + ${IMAGES}`)).toBe(`margin-top: ${GAP};`)
  })

  it('restores the paragraph gap before a table block', () => {
    expect(ruleBody(`.markdown:not(.compact) ${IMAGES}:has(+ .tableBlock)`)).toBe(`margin-bottom: ${GAP};`)
  })

  it('names no table scroller as a paragraph sibling, since the block wraps it', () => {
    expect(css).not.toMatch(/\.tableScroll\s*\+|\+\s*\.tableScroll/)
  })
})
