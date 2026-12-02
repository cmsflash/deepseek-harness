/** Per-Session selected-View sources used by the package's composer chain. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The selected-View store (one instance per plugin fiber). */
export class ConversationViewSelection {
  private readonly selections = new Map<SessionId, SnapshotStore<string | undefined>>()

  /**
   * Read the View selected in one Session's main Conversation.
   * @param sessionId - Session whose selection is read.
   * @returns identity-stable selected-View source, absent while the Session has no binding.
   */
  selected(sessionId: SessionId): SnapshotStore<string | undefined> {
    const existing = this.selections.get(sessionId)
    if (existing !== undefined) return existing
    const created = createSnapshotStore<string | undefined>(undefined)
    this.selections.set(sessionId, created)
    return created
  }

  /**
   * Publish the View activated in one Session.
   * @param sessionId - Session whose selection changed.
   * @param view - activated `conversation.view` entry id.
   */
  setSelected(sessionId: SessionId, view: string): void {
    this.selected(sessionId).set(view)
  }

  /**
   * Drop a selection when its Session binding ends.
   * @param sessionId - ended Session binding.
   */
  forget(sessionId: SessionId): void {
    const selected = this.selections.get(sessionId)
    this.selections.delete(sessionId)
    selected?.set(undefined)
  }
}
