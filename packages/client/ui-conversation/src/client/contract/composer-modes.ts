/** Composer modes: how a view outside this package gets the resident composer with its own send. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubmitOutcome } from './input.ts'

/** One alternative use of the composer, elected while its view is selected. */
export interface ComposerMode {
  /** Stable id; it names the mode's draft in browser storage and marks its element. */
  readonly id: string
  /** The `conversation.view` id during which this mode takes the composer seat. */
  readonly view: string
  /**
   * Rank among composer takeovers (ascending; a pending question or approval at a lower rank still wins the seat).
   * Among `reuseInput` modes registered for one view, the lowest rank supplies the resident input.
   */
  readonly priority: number
  /**
   * Reuse the Session's resident chat composer instead of taking it over. The mode keeps its own draft and send, while
   * the bar keeps the session-level controls (model, permission, plan). Default false: a text-only takeover bar.
   */
  readonly reuseInput?: boolean
  /** @returns the localized placeholder, read at render. */
  placeholder(): string
  /**
   * Send the typed text instead of prompting the Session.
   * @param sessionId - the Session whose view is shown.
   * @param text - the draft exactly as typed.
   * @param signal - aborted when the attempt is abandoned.
   * @returns `success` clears the draft; `error` keeps it and shows `text` as the composer's error.
   */
  send(sessionId: SessionId, text: string, signal: AbortSignal): Promise<SubmitOutcome>
}

/** The registry other plugins reach through `ctx.conversation.composerModes`. */
export interface ComposerModes {
  /**
   * Register one mode. Its draft is kept per Session, apart from the chat draft. A default mode takes the composer over
   * through a chain entry; a `reuseInput` mode instead supplies the resident bar's input face while its view is selected.
   * Disposal removes the entry or resident registration and the cached input shell, including its persistence
   * subscription; a later registration restores that draft and uses the new sender.
   * @param mode - the mode.
   * @returns the disposer that unregisters the mode and drops its cached input.
   */
  register(mode: ComposerMode): () => void
}
