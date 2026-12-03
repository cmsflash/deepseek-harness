/** Settings section that turns this device's notifications on or off and chooses its alert kinds. */
import { useId } from 'react'
import { Button, StateDot, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WebPushDeviceView, WebPushEventPreferences } from '../types.ts'
import type { DeviceState } from './device.ts'
import type { WebPushLocaleKey } from './locales.ts'
import css from './NotificationsSection.module.css'

/** The device snapshot and the operations the section offers. */
export interface NotificationsSectionInjected {
  hooks: { device: ObservableSnapshot<DeviceState> }
  /** Subscribe this browser; runs inside the tap so the browser may ask for permission. */
  enable(): void
  disable(): void
  setEvent(kind: keyof WebPushEventPreferences, enabled: boolean): void
  sendTest(): void
  reload(): void
  /**
   * Format a delivery time in the interface language.
   * @param at - epoch milliseconds.
   * @returns the date and time as the active locale writes them.
   */
  formatTime(at: number): string
}

/** Section owner, localized copy and device face. */
export type NotificationsSectionProps =
  PropsRuntime<'settings.section'> & PropsLocale<'webPush'> & InjectFace<NotificationsSectionInjected>

const EVENTS = ['decision', 'answer', 'question', 'approval', 'failed', 'finished', 'progress'] as const satisfies readonly (keyof WebPushEventPreferences)[]

/**
 * Whether a device can receive one kind: progress needs notifications that update in place, decisions and answers
 * need the Host's decision store.
 */
function offered(kind: keyof WebPushEventPreferences, device: WebPushDeviceView, decisions: boolean): boolean {
  if (kind === 'progress') return device.maxActions > 0
  return decisions || (kind !== 'decision' && kind !== 'answer')
}

/**
 * Render this device's notification state, its actions, and one switch per alert kind while notifications are on.
 * @param props - localized copy, the device snapshot hook, and its operations.
 * @returns the Notifications settings page.
 */
export function NotificationsSection(props: NotificationsSectionProps) {
  const { t, useDevice } = props
  const state = useDevice(value => value)
  const deviceHeading = useId()
  const eventsHeading = useId()
  const device = state.phase === 'on' ? state.device : undefined
  return <div className={css.section}>
    <h2 className={css.title}>{t('title')}</h2>
    <p className={css.intro}>{t('intro')}</p>
    <section className={css.group} aria-labelledby={deviceHeading}>
      <h3 id={deviceHeading} className={css.groupTitle}>{t('device.title')}</h3>
      <div className={css.card}>
        <DeviceRow {...props} state={state} />
      </div>
    </section>
    {device !== undefined && <section className={css.group} aria-labelledby={eventsHeading}>
      <h3 id={eventsHeading} className={css.groupTitle}>{t('events.title')}</h3>
      <div className={css.card}>
        {EVENTS.filter(kind => offered(kind, device, state.decisions)).map(kind =>
          <div key={kind} className={css.row}>
            <div className={css.text}>
              <div className={css.rowTitle}>{t(`event.${kind}`)}</div>
              <div className={css.description}>{t(`event.${kind}.description`)}</div>
            </div>
            <Switch checked={device.events[kind]} label={t(`event.${kind}`)} disabled={state.busy}
              onChange={(enabled) => { props.setEvent(kind, enabled) }} />
          </div>)}
      </div>
    </section>}
  </div>
}

function DeviceRow(props: NotificationsSectionProps & { readonly state: DeviceState }) {
  const { t, state, enable, disable, sendTest, reload, formatTime } = props
  const { phase, device, busy, error, test } = state
  const description = phase === 'on' ? deviceDescription(t, device, formatTime) : undefined
  return <>
    <div className={css.row} aria-busy={busy || undefined}>
      <div className={css.text}>
        {phase === 'loading'
          ? <div className={css.status} role="status"><StateDot state="ongoing" size={14} /><span>{t('device.loading')}</span></div>
          : <div className={css.rowTitle}>{statusText(t, phase)}</div>}
        {description !== undefined && <div className={css.description}>{description}</div>}
      </div>
      <div className={css.actions}>
        {phase === 'off' && error?.operation !== 'load'
          && <Button variant="primary" size="sm" disabled={busy} onClick={enable}>{t('device.enable')}</Button>}
        {phase === 'on' && <>
          <Button variant="outline" size="sm" disabled={busy} onClick={sendTest}>{t('device.test')}</Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={disable}>{t('device.disable')}</Button>
        </>}
      </div>
    </div>
    {error !== undefined && <div className={css.notice}>
      <p className={css.error} role="alert">{errorText(t, error.operation, error.reason)}</p>
      {error.operation === 'load' && <Button variant="outline" size="sm" onClick={reload}>{t('retry')}</Button>}
    </div>}
    {test !== undefined && <div className={css.notice}>
      <p className={test.outcome === 'sent' ? css.success : css.error} role="status">
        {test.outcome === 'sent' ? t('test.sent') : t('test.failed', { reason: test.failure.reason })}
      </p>
    </div>}
  </>
}

function deviceDescription(
  t: NotificationsSectionProps['t'],
  device: DeviceState['device'],
  formatTime: NotificationsSectionInjected['formatTime'],
): string {
  const buttons = t(device !== undefined && device.maxActions > 0 ? 'device.buttons' : 'device.noButtons')
  if (device?.failure !== undefined) return `${buttons} ${t('device.failed', { reason: device.failure.reason })}`
  if (device?.deliveredAt !== undefined) return `${buttons} ${t('device.delivered', { time: formatTime(device.deliveredAt) })}`
  return buttons
}

function statusText(t: NotificationsSectionProps['t'], phase: Exclude<DeviceState['phase'], 'loading'>): string {
  const keys: Record<typeof phase, WebPushLocaleKey> = {
    unsupported: 'device.unsupported', install: 'device.install', blocked: 'device.blocked', off: 'device.off', on: 'device.on',
  }
  return t(keys[phase])
}

function errorText(t: NotificationsSectionProps['t'], operation: NonNullable<DeviceState['error']>['operation'], reason: string): string {
  const keys: Record<typeof operation, WebPushLocaleKey> = {
    load: 'error.load', enable: 'error.enable', disable: 'error.disable', update: 'error.update',
  }
  return t(keys[operation], { reason })
}
