/** The composer seat docks beneath a fullscreen right panel and leaves the layout for an on-screen keyboard. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
const docked = String.raw`:global\(\[data-rightbar-fullscreen\]\) \.body\[data-composer-docks\] \.scrollBody`

describe('docked composer seat', () => {
  it('applies only to a seat its content marks as docking', () => {
    const rules = [...css.matchAll(/([^{}]*\.composerSeat[^{}]*|[^{}]*\.scrollBody[^{}]*::after[^{}]*)\{/g)]
      .map(([, selector]) => selector!.trim())
      .filter(selector => selector.includes('[data-rightbar-fullscreen]'))
    expect(rules).toHaveLength(5)
    for (const selector of rules) expect(selector).toContain('.body[data-composer-docks]')
  })

  it('spans the area the fullscreen panel covers, above the panel dock and below its floats', () => {
    const seat = css.match(new RegExp(String.raw`${docked} > \.composerSeat\s*\{([^}]*)\}`))?.[1]
    expect(seat).toContain('position: fixed')
    expect(seat).toContain('left: var(--dsh-sidebar-width, 0px)')
    expect(seat).toContain('z-index: 45')
    expect(seat).toContain('background: var(--dsw-alias-bg-base)')
  })

  it('stays above an on-screen keyboard that leaves the layout viewport at full height', () => {
    const seat = css.match(new RegExp(String.raw`${docked} > \.composerSeat\s*\{([^}]*)\}`))?.[1]
    expect(seat).toContain('bottom: calc(100% - var(--dsh-keyboard-fit-height, 100%))')
  })

  it('holds the docked draft at one line and lets it scroll', () => {
    const seat = css.match(new RegExp(String.raw`${docked} > \.composerSeat\s*\{([^}]*)\}`))?.[1]
    expect(seat).toContain('--dsh-composer-draft-max-height: 36px')
    const inputBar = readFileSync(new URL('../src/client/skeleton/InputBar.module.css', import.meta.url), 'utf8')
    expect(inputBar).toContain('max-height: var(--dsh-composer-draft-max-height, var(--dsh-composer-text-max-height))')
  })

  it('fades the end of the panel into the seat without taking its pointer events', () => {
    const fade = css.match(new RegExp(String.raw`${docked} > \.composerSeat::before\s*\{([^}]*)\}`))?.[1]
    expect(fade).toContain('bottom: 100%')
    expect(fade).toContain('height: 36px')
    expect(fade).toContain('pointer-events: none')
  })

  it('keeps the transcript scroll height except under a view-owned composer overlay', () => {
    const spacer = css.match(new RegExp(String.raw`${docked}:not\(:has\(\[data-conversation-composer-overlay\]\)\)::after\s*\{([^}]*)\}`))?.[1]
    expect(spacer).toContain('height: var(--dsh-composer-height, 0px)')
  })

  it('docks without motion when reduced motion is requested', () => {
    expect(css).toMatch(new RegExp(String.raw`@media \(prefers-reduced-motion: reduce\)\s*\{\s*${docked} > \.composerSeat\s*\{\s*animation: none;`))
  })
})

describe('composer seat under an on-screen keyboard', () => {
  const rule = css.match(/([^{}]*\[data-onscreen-keyboard\][^{}]*)\{([^}]*)\}/)
  const selectors = rule?.[1]!.split(/,\s*\n/).map(selector => selector.trim())

  it('leaves the layout for a text field elsewhere in the active main conversation', () => {
    expect(selectors?.[0]).toBe(String.raw`:global(html[data-onscreen-keyboard]) .root[data-phase='active']:focus-within :where(:scope, *) .composerSeat:not(:focus-within)`)
    expect(rule?.[2]?.trim()).toBe('display: none;')
  })

  it('leaves the layout beneath a fullscreen right panel for a text field anywhere else', () => {
    expect(selectors?.[1]).toBe(String.raw`:global(html[data-onscreen-keyboard]) :global([data-rightbar-fullscreen]) .body[data-composer-docks] .scrollBody > .composerSeat:not(:focus-within)`)
    expect(selectors).toHaveLength(2)
  })

  it('rests the hero composer at the bottom of the scrollport above the keyboard', () => {
    expect(css).toContain(String.raw`:global(html[data-onscreen-keyboard]) .root[data-phase='hero'] :where(:scope, *) .scrollBody`)
    expect(css).toContain('justify-content: flex-start;')
    expect(css).toContain(String.raw`:global(html[data-onscreen-keyboard]) .root[data-phase='hero'] :where(:scope, *) .composerSeat`)
    expect(css).toContain('margin-top: auto;')
    expect(css).toMatch(/:global\(html\[data-onscreen-keyboard\]\)\s*\.composerHero\s*\{\s*padding-bottom:\s*4px;\s*\}/)
  })
})
