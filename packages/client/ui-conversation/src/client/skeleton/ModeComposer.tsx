/** The resident composer in a registered mode: the chat input's own bar over a second draft, with the mode's send. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { InputActions, InputState } from '../contract/input.ts'
import type { ComposerBarInjected } from '../contract/slots.ts'
import { InputBar, type InputBarProps } from './InputBar.tsx'

/** What a mode's chain entry injects: the bar's own face over the mode's input, and the mode's copy. */
export interface ModeComposerInjected extends Omit<ComposerBarInjected, 'hooks'> {
  /** The registered mode's id. */
  modeId: string
  /** @returns the mode's localized placeholder. */
  placeholder: () => string
  /** Actions of the mode's input. */
  modeActions: InputActions
  hooks: ComposerBarInjected['hooks'] & {
    /** State of the mode's input. */
    modeInput: ObservableSnapshot<InputState>
  }
}

/** Full props of the mode composer. */
export type ModeComposerProps = PropsRuntime<'conversation.composer'>
  & InjectFace<ModeComposerInjected>
  & PropsLocale<'conversation'>
  & { readonly matched: { readonly sessionId: SessionId } }

const noSlots = (() => null) as InputBarProps['renderSlot']
const noSlotChains = ((_key, _owner, options) => options?.fallback ?? null) as InputBarProps['renderSlotChain']

/** The bar's Session-maybe seat names a provider the bar never mounts; a chain entry already has its Session. */
const SessionProvider: InputBarProps['SessionProvider'] = ({ children }) => children

/**
 * Render the composer bar for one registered mode.
 * @param props - the Session's standard props, the mode's input and its copy.
 * @returns the chat input's bar without the controls that configure a chat turn.
 */
export function ModeComposer(props: ModeComposerProps) {
  const { useModeInput, modeActions, modeId, placeholder, ...bar } = props
  return (
    <div data-composer-mode={modeId}>
      <InputBar {...bar} SessionProvider={SessionProvider} useInput={useModeInput} inputActions={modeActions}
        renderSlot={noSlots} renderSlotChain={noSlotChains} variant="composer" occurrence="main" plain placeholder={placeholder()} />
    </div>
  )
}
