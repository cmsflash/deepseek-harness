// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ComposerMode } from '../src/client/contract/composer-modes.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { ResidentInput } from '../src/client/input/resident.ts'

const SCTX = {} as Context

function makeShell() {
  return new SessionInputShell({
    actx: SCTX,
    defaultSink: async () => ({ kind: 'success' }),
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: () => '' },
  })
}

const mode: ComposerMode = {
  id: 'qa', view: 'qa', priority: 10, reuseInput: true,
  placeholder: () => 'Ask a question…', send: async () => ({ kind: 'success' }),
}

describe('ResidentInput', () => {
  it('binds the active mode shell and exposes its state, actions, keyboard, and notices', () => {
    const modeShell = makeShell()
    const resident = new ResidentInput(() => modeShell)

    expect(resident.mode.getSnapshot()).toBeUndefined()
    expect(resident.state.getSnapshot()).toBeUndefined()
    expect(resident.actions.getSnapshot()).toBeUndefined()
    expect(resident.keyboard.getSnapshot()).toBeUndefined()

    resident.setMode(mode)
    expect(resident.mode.getSnapshot()).toBe(mode)
    expect(resident.keyboard.getSnapshot()?.editor).toBe(modeShell.editor)
    expect(resident.keyboard.getSnapshot()?.snapshot).toBe(modeShell.snapshot)
    expect(resident.actions.getSnapshot()).toBe(modeShell.actions)

    modeShell.setDraft('mode')
    expect(resident.state.getSnapshot()?.draft).toBe('mode')
    modeShell.notify('error', 'mode notice')
    expect(resident.notices.getSnapshot()).toMatchObject({ level: 'error', text: 'mode notice' })

    resident.actions.getSnapshot()?.setDraft('mode actions')
    expect(modeShell.snapshot.draft).toBe('mode actions')

    resident.setMode(undefined)
    expect(resident.mode.getSnapshot()).toBeUndefined()
    expect(resident.state.getSnapshot()).toBeUndefined()
    expect(resident.actions.getSnapshot()).toBeUndefined()
    expect(resident.keyboard.getSnapshot()).toBeUndefined()
    expect(resident.notices.getSnapshot()).toBeNull()
  })

  it('publishes the mode and its shell face atomically to synchronous subscribers', () => {
    const first = makeShell()
    const second = makeShell()
    const shells = new Map([['first', first], ['second', second]])
    const resident = new ResidentInput(candidate => shells.get(candidate.id)!)
    const firstMode = { ...mode, id: 'first' }
    const secondMode = { ...mode, id: 'second' }
    first.setDraft('first draft')
    second.setDraft('second draft')

    const seen: { mode: string | undefined; state: string | undefined; actions: boolean; keyboard: boolean }[] = []
    const stop = resident.mode.subscribe(() => {
      const active = resident.mode.getSnapshot()
      const shell = active === undefined ? undefined : shells.get(active.id)
      seen.push({
        mode: active?.id,
        state: resident.state.getSnapshot()?.draft,
        actions: active === undefined
          ? resident.actions.getSnapshot() === undefined
          : resident.actions.getSnapshot() === shell?.actions,
        keyboard: active === undefined
          ? resident.keyboard.getSnapshot() === undefined
          : resident.keyboard.getSnapshot()?.editor === shell?.editor,
      })
    })

    resident.setMode(firstMode)
    expect(seen.at(-1)).toEqual({ mode: 'first', state: 'first draft', actions: true, keyboard: true })
    resident.setMode(secondMode)
    expect(seen.at(-1)).toEqual({ mode: 'second', state: 'second draft', actions: true, keyboard: true })
    expect(seen.filter(entry => entry.mode === 'second').every(entry => entry.state === 'second draft')).toBe(true)
    resident.setMode(undefined)
    expect(seen.at(-1)).toEqual({ mode: undefined, state: undefined, actions: true, keyboard: true })
    stop()
  })

  it('detaches a mode or shell before disposal and ignores unrelated ones', () => {
    const first = makeShell()
    const second = makeShell()
    const shells = new Map([['first', first], ['second', second]])
    const resident = new ResidentInput(candidate => shells.get(candidate.id)!)
    const firstMode = { ...mode, id: 'first' }
    const secondMode = { ...mode, id: 'second' }

    resident.setMode(firstMode)
    resident.detachMode('unrelated')
    expect(resident.mode.getSnapshot()).toBe(firstMode)
    resident.detachShell(second)
    expect(resident.mode.getSnapshot()).toBe(firstMode)

    resident.detachShell(first)
    expect(resident.mode.getSnapshot()).toBeUndefined()
    expect(resident.state.getSnapshot()).toBeUndefined()

    resident.setMode(secondMode)
    resident.detachMode('second')
    expect(resident.mode.getSnapshot()).toBeUndefined()
    expect(resident.keyboard.getSnapshot()).toBeUndefined()

    resident.setMode(secondMode)
    resident.dispose()
    expect(resident.mode.getSnapshot()).toBeUndefined()
    expect(resident.state.getSnapshot()).toBeUndefined()
    second.setDraft('after dispose')
    expect(resident.state.getSnapshot()).toBeUndefined()
  })
})
