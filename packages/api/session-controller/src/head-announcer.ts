/** Coalesced `api-session/head` announcements of ordinary Session log growth. */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/** One Session's unannounced growth: its newest seq and the timer that announces it. */
interface PendingHead {
  seq: number
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * Announces each ordinary Session's newest event seq once per burst of
 * appended events. A Session's first unannounced event starts one timer; the
 * events appended before it fires share its announcement, and the next event
 * after it starts another. Subagent Sessions are never announced.
 */
export class HeadAnnouncer {
  private readonly pending = new Map<SessionId, PendingHead>()

  /**
   * @param ctx - Host context; its disposal stops listening and cancels every pending announcement.
   * @param announceMs - positive milliseconds from a Session's first unannounced event to its announcement.
   */
  constructor(private readonly ctx: Context, private readonly announceMs: number) {
    ctx.effect(() => () => {
      for (const { timer } of this.pending.values()) clearTimeout(timer)
      this.pending.clear()
    }, 'session-controller.head-announcer')
    // Registered after the effect: reverse-order teardown removes this listener
    // before the timers are cleared, so no event starts a timer that outlives them.
    ctx.on('session/event', (session, event) => { this.observe(session, event) })
  }

  private observe(session: Session, event: SessionEvent): void {
    if (session.header.origin === 'subagent') return
    const waiting = this.pending.get(session.id)
    if (waiting !== undefined) {
      waiting.seq = event.seq
      return
    }
    const head: PendingHead = {
      seq: event.seq,
      timer: setTimeout(() => {
        this.pending.delete(session.id)
        this.ctx.emit('api-session/head', session.id, head.seq)
      }, this.announceMs),
    }
    this.pending.set(session.id, head)
  }
}
