/**
 * Embedded composer seats that are laid out, one record per plugin fiber.
 *
 * An embedded Conversation occurrence, such as a right Sidebar chat tab, has its
 * own composer. While one of them is laid out, a fullscreen right panel shows a
 * conversation that the user writes to directly, so the main occurrence keeps its
 * composer in its column instead of docking it beneath that panel.
 */

import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Records which embedded composer seats are laid out and publishes whether any is. */
export class EmbeddedComposerSeats {
  private readonly shown = new Set<Element>()
  private readonly store = createSnapshotStore(false)

  /** Whether at least one embedded composer seat is laid out. */
  readonly anyShown: ObservableSnapshot<boolean> = this.store

  /**
   * Record whether one embedded composer seat is laid out.
   * @param seat - the occurrence's composer seat element.
   * @param shown - whether the seat has a layout box; false also when the seat unmounts.
   */
  readonly report = (seat: Element, shown: boolean): void => {
    if (shown) this.shown.add(seat)
    else this.shown.delete(seat)
    const any = this.shown.size > 0
    if (any !== this.store.getSnapshot()) this.store.set(any)
  }
}
