import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ConversationViewSelection } from '../src/client/selected-view-store.ts'

const SESSION = 'session-1' as SessionId
const OTHER = 'session-2' as SessionId

describe('ConversationViewSelection', () => {
  it('publishes the selected View through one identity-stable source per Session', () => {
    const selection = new ConversationViewSelection()
    const selected = selection.selected(SESSION)
    const listener = vi.fn()
    selected.subscribe(listener)
    expect(selected.getSnapshot()).toBeUndefined()

    selection.setSelected(SESSION, 'chat')
    selection.setSelected(SESSION, 'chat')
    expect(selection.selected(SESSION)).toBe(selected)
    expect(selected.getSnapshot()).toBe('chat')
    expect(listener).toHaveBeenCalledTimes(1)

    selection.setSelected(SESSION, 'custom')
    expect(selected.getSnapshot()).toBe('custom')
    expect(selection.selected(OTHER).getSnapshot()).toBeUndefined()

    selection.forget(SESSION)
    expect(selected.getSnapshot()).toBeUndefined()
    expect(selection.selected(OTHER).getSnapshot()).toBeUndefined()
    expect(selection.selected(SESSION)).not.toBe(selected)
  })
})
