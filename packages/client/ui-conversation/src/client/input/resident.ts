/**
 * Per-Session resident-mode input face. While a `reuseInput` composer mode is active, the resident bar delegates its
 * input state, actions, keyboard and notices to the mode's shell; the chat shell keeps its own sources and draft.
 */
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ComposerMode } from '../contract/composer-modes.ts'
import type { ComposerKeyboard } from '../contract/draft-editor.ts'
import type { InputActions, InputNotice, InputState } from '../contract/input.ts'
import type { SessionInputShell } from './facade.ts'

/** One atomic resident face: every value a bar reads for the active mode changes together. */
interface ResidentFace {
  readonly mode: ComposerMode
  readonly state: InputState
  readonly notices: InputNotice | null
  readonly actions: InputActions
  readonly keyboard: ComposerKeyboard
}

/**
 * A keyboard face bound to one mode shell. The wrapper is stored in the atomic face, so `devFreeze` freezes the
 * wrapper rather than the mutable shell it delegates to.
 * @param shell - the mode shell.
 * @returns the shell's keyboard face.
 */
function keyboardOf(shell: SessionInputShell): ComposerKeyboard {
  return {
    get snapshot() { return shell.snapshot },
    get editor() { return shell.editor },
    submit: (mode, source) => { shell.submit(mode, source) },
    steerQueue: () => { shell.steerQueue() },
    paste: (text) => { shell.paste(text) },
    caretSpan: () => shell.caretSpan(),
    arbitrate: (key, composing) => shell.arbitrate(key, composing),
    space: () => shell.space(),
    dismissPopup: () => { shell.dismissPopup() },
    recallHistory: direction => shell.recallHistory(direction),
    bindFilePicker: picker => shell.bindFilePicker(picker),
    bindImagePicker: picker => shell.bindImagePicker(picker),
  }
}

/**
 * The resident composer's mode face. Every source is absent while no resident mode is active. One atomic store holds
 * the active mode and its shell-derived values, so a synchronous subscriber never observes a mode with another mode's
 * state, actions or keyboard.
 */
export class ResidentInput {
  private readonly face: SnapshotStore<ResidentFace | undefined> = createSnapshotStore<ResidentFace | undefined>(undefined)
  private readonly keyboards = new WeakMap<SessionInputShell, ComposerKeyboard>()
  private shell: SessionInputShell | undefined
  private shellStops: (() => void)[] = []

  /** Active resident mode, absent for the ordinary chat composer. */
  readonly mode: ObservableSnapshot<ComposerMode | undefined> = this.derive(face => face.mode, undefined)
  /** State of the active mode shell, absent while no resident mode is active. */
  readonly state: ObservableSnapshot<InputState | undefined> = this.derive(face => face.state, undefined)
  /** Notices of the active mode shell. */
  readonly notices: ObservableSnapshot<InputNotice | null> = this.derive(face => face.notices, null)
  /** Actions of the active mode shell, absent while no resident mode is active. */
  readonly actions: ObservableSnapshot<InputActions | undefined> = this.derive(face => face.actions, undefined)
  /** Keyboard face of the active mode shell, absent while no resident mode is active. */
  readonly keyboard: ObservableSnapshot<ComposerKeyboard | undefined> = this.derive(face => face.keyboard, undefined)

  /** @param resolveModeShell - resolve (creating on first use) one mode's shell for this Session. */
  constructor(private readonly resolveModeShell: (mode: ComposerMode) => SessionInputShell) {}

  /**
   * Switch the resident composer to one mode's shell, or back to no resident mode.
   * @param mode - the active resident mode, or undefined for chat.
   */
  setMode(mode: ComposerMode | undefined): void {
    const nextShell = mode === undefined ? undefined : this.resolveModeShell(mode)
    const current = this.face.getSnapshot()
    if (current?.mode === mode && nextShell === this.shell) return
    this.bind(mode, nextShell)
  }

  /**
   * Detach from a mode whose registration is going away, before its shell is disposed.
   * @param modeId - the unregistered mode's id.
   */
  detachMode(modeId: string): void {
    if (this.face.getSnapshot()?.mode.id !== modeId) return
    this.bind(undefined, undefined)
  }

  /**
   * Detach from one shell before its owner disposes it.
   * @param shell - the shell being disposed.
   */
  detachShell(shell: SessionInputShell): void {
    if (this.shell !== shell) return
    this.bind(undefined, undefined)
  }

  /** Release the active shell subscriptions. */
  dispose(): void {
    this.bind(undefined, undefined)
  }

  /**
   * Derive one public source from the atomic face. Every derived source shares the face's subscription, so a
   * subscriber that reads several of them observes one transition.
   * @param select - the face member.
   * @param absent - value while no resident mode is active.
   * @returns the derived observable.
   */
  private derive<T>(select: (face: ResidentFace) => T, absent: T): ObservableSnapshot<T> {
    return {
      getSnapshot: () => {
        const face = this.face.getSnapshot()
        return face === undefined ? absent : select(face)
      },
      subscribe: listener => this.face.subscribe(listener),
    }
  }

  private bind(mode: ComposerMode | undefined, shell: SessionInputShell | undefined): void {
    for (const stop of this.shellStops) stop()
    this.shellStops = []
    this.shell = shell
    if (mode === undefined || shell === undefined) {
      this.face.set(undefined)
      return
    }
    const keyboard = this.keyboards.get(shell) ?? keyboardOf(shell)
    this.keyboards.set(shell, keyboard)
    this.face.set({
      mode,
      state: shell.state.getSnapshot(),
      notices: shell.notices.getSnapshot(),
      actions: shell.actions,
      keyboard,
    })
    const publish = (): void => {
      if (this.face.getSnapshot()?.mode !== mode || this.shell !== shell) return
      this.face.set({
        mode,
        state: shell.state.getSnapshot(),
        notices: shell.notices.getSnapshot(),
        actions: shell.actions,
        keyboard,
      })
    }
    this.shellStops = [
      shell.state.subscribe(publish),
      shell.notices.subscribe(publish),
    ]
  }
}
