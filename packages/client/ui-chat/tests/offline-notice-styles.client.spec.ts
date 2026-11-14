/**
 * The offline notice beside the Chat aside layer, as CSS text. jsdom has no
 * layout, so this reads the declarations that keep the notice across the
 * scrollport and the layer's occupant below it.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/chat/ChatView.module.css', import.meta.url)), 'utf8')

function declarationsOf(selector: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\~>]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(text)
  if (rule === null) throw new Error(`no \`${selector}\` rule`)
  return (rule[1] ?? '').split(';').map(part => part.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()).filter(Boolean)
}

describe('Chat offline notice', () => {
  it('reaches across the Conversation body\'s end inset with the aside layer and keeps its text over the transcript', () => {
    const aside = declarationsOf('.asideSlot').find(declaration => declaration.startsWith('margin-inline-end:'))
    expect(declarationsOf('.offline')).toEqual(expect.arrayContaining([
      'position: sticky', 'top: 0',
      'padding-inline-end: calc(var(--dsh-chat-end-inset, 0px) + var(--dsh-composer-side-clearance) + 16px)',
    ]))
    expect(declarationsOf('.offline')).toContain(aside)
    expect(declarationsOf('.offline').find(declaration => declaration.startsWith('transition:'))).toBe(
      'transition: margin-inline-end var(--dsh-chat-end-reserve-transition, 0s),'
      + ' padding-inline-end var(--dsh-chat-end-reserve-transition, 0s)',
    )
  })

  it('starts the aside layer below the notice and takes the notice out of its occupant\'s room above the composer', () => {
    expect(declarationsOf('.frame:has(> .offline)')).toEqual(['--dsh-chat-frame-composer-height: var(--dsh-composer-height, 152px)'])
    expect(declarationsOf('.offline ~ .asideSlot')).toEqual([
      'top: var(--dsh-chat-offline-height, 0px)',
      '--dsh-composer-height: calc(var(--dsh-chat-frame-composer-height) + var(--dsh-chat-offline-height, 0px))',
    ])
  })
})
