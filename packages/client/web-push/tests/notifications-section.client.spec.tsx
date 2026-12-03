// @vitest-environment jsdom
/** The Notifications settings page shows this device's state, offers the actions each state allows, and lists the kinds while on. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WebPushDeviceId, WebPushDeviceView } from '../src/types.ts'
import type { DeviceState } from '../src/client/device.ts'
import {
  NotificationsSection, type NotificationsSectionInjected, type NotificationsSectionProps,
} from '../src/client/NotificationsSection.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import type {} from '../src/client/index.ts'

afterEach(cleanup)

const DEVICE: WebPushDeviceView = {
  deviceId: brandString<WebPushDeviceId>('device-a'),
  label: 'Android Chrome',
  maxActions: 2,
  events: { decision: true, answer: false, question: true, approval: true, failed: true, finished: false, progress: true },
  createdAt: Date.UTC(2026, 10, 30, 18),
}

const KINDS = ['decision', 'answer', 'question', 'approval', 'failed', 'finished', 'progress'] as const

/**
 * Render the section over a device snapshot the test drives.
 * @param initial - device state fields over a loading device on a Host that keeps a decision store.
 * @param language - interface language.
 * @returns the snapshot store and the section's operations.
 */
function section(initial: Partial<DeviceState> = {}, language: 'en' | 'zh' = 'en') {
  const device = createSnapshotStore<DeviceState>({
    phase: 'loading', device: undefined, busy: false, error: undefined, test: undefined, decisions: true, ...initial,
  })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.register('webPush', { en, zh, ja, es, fr, de, ru, pt })
  locale.setLocale(language)
  const actions = {
    enable: vi.fn<() => void>(),
    disable: vi.fn<() => void>(),
    setEvent: vi.fn<NotificationsSectionInjected['setEvent']>(),
    sendTest: vi.fn<() => void>(),
    reload: vi.fn<() => void>(),
    formatTime: vi.fn<NotificationsSectionInjected['formatTime']>(at => new Date(at).toISOString()),
  }
  const face: InjectFace<NotificationsSectionInjected> = { ...actions, useDevice: bindSnapshotSelector(device) }
  const props = { ...face, t: locale.bind('webPush') } as NotificationsSectionProps
  render(<NotificationsSection {...props} />)
  return { device, ...actions }
}

function deviceRegion(): HTMLElement {
  return screen.getByRole('region', { name: en['device.title'] })
}

describe('Notifications settings', () => {
  it('introduces the page and shows a checking status without actions while the device loads', () => {
    section()
    expect(screen.getByRole('heading', { level: 2, name: en.title })).toBeTruthy()
    expect(screen.getByText(en.intro)).toBeTruthy()
    const row = within(deviceRegion())
    expect(row.getByRole('status').textContent).toBe(en['device.loading'])
    expect(row.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('region', { name: en['events.title'] })).toBeNull()
  })

  it.each([
    ['install', en['device.install']],
    ['unsupported', en['device.unsupported']],
    ['blocked', en['device.blocked']],
  ] as const)('explains the %s state without offering an action', (phase, text) => {
    section({ phase })
    const row = within(deviceRegion())
    expect(row.getByText(text)).toBeTruthy()
    expect(row.queryByRole('button')).toBeNull()
    expect(row.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('offers to turn notifications on while they are off', () => {
    const { enable } = section({ phase: 'off' })
    const row = within(deviceRegion())
    expect(row.getByText(en['device.off'])).toBeTruthy()
    expect(row.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(row.getByRole('button', { name: en['device.enable'] }))
    expect(enable).toHaveBeenCalledOnce()
    expect(screen.queryByRole('region', { name: en['events.title'] })).toBeNull()
  })

  it('disables the action and marks the row busy while an operation runs', () => {
    const { device, enable } = section({ phase: 'off', busy: true })
    const button = screen.getByRole('button', { name: en['device.enable'] })
    expect(button).toHaveProperty('disabled', true)
    expect(button.closest('[aria-busy="true"]')).not.toBeNull()
    fireEvent.click(button)
    expect(enable).not.toHaveBeenCalled()
    act(() => { device.set({ ...device.getSnapshot(), busy: false }) })
    expect(button).toHaveProperty('disabled', false)
    expect(button.closest('[aria-busy]')).toBeNull()
  })

  it('offers a test and turning off, describes the buttons and the last delivery, and lists every notification kind while on', () => {
    const deliveredAt = Date.UTC(2026, 11, 1, 21, 14)
    const { sendTest, disable, setEvent, formatTime } = section({ phase: 'on', device: { ...DEVICE, deliveredAt } })
    const row = within(deviceRegion())
    expect(row.getByText(en['device.on'])).toBeTruthy()
    expect(row.getByText(`${en['device.buttons']} ${en['device.delivered'].replace('{time}', '2026-12-01T21:14:00.000Z')}`)).toBeTruthy()
    expect(formatTime).toHaveBeenCalledWith(deliveredAt)
    fireEvent.click(row.getByRole('button', { name: en['device.test'] }))
    expect(sendTest).toHaveBeenCalledOnce()
    fireEvent.click(row.getByRole('button', { name: en['device.disable'] }))
    expect(disable).toHaveBeenCalledOnce()
    const alerts = within(screen.getByRole('region', { name: en['events.title'] }))
    expect(alerts.getAllByRole('switch').map(toggle => [toggle.getAttribute('aria-label'), toggle.getAttribute('aria-checked')])).toEqual([
      [en['event.decision'], 'true'],
      [en['event.answer'], 'false'],
      [en['event.question'], 'true'],
      [en['event.approval'], 'true'],
      [en['event.failed'], 'true'],
      [en['event.finished'], 'false'],
      [en['event.progress'], 'true'],
    ])
    for (const kind of KINDS) {
      expect(alerts.getByText(en[`event.${kind}.description`])).toBeTruthy()
    }
    fireEvent.click(alerts.getByRole('switch', { name: en['event.answer'] }))
    expect(setEvent).toHaveBeenLastCalledWith('answer', true)
    fireEvent.click(alerts.getByRole('switch', { name: en['event.finished'] }))
    expect(setEvent).toHaveBeenLastCalledWith('finished', true)
    fireEvent.click(alerts.getByRole('switch', { name: en['event.progress'] }))
    expect(setEvent).toHaveBeenLastCalledWith('progress', false)
    expect(setEvent).toHaveBeenCalledTimes(3)
  })

  it('hides the progress switch and reports the last failed delivery on a device without notification buttons', () => {
    const reason = 'push subscription has unsubscribed or expired'
    section({
      phase: 'on',
      device: { ...DEVICE, maxActions: 0, deliveredAt: Date.UTC(2026, 11, 1), failure: { at: Date.UTC(2026, 11, 2), status: 410, reason } },
    })
    expect(within(deviceRegion()).getByText(`${en['device.noButtons']} ${en['device.failed'].replace('{reason}', reason)}`)).toBeTruthy()
    const alerts = within(screen.getByRole('region', { name: en['events.title'] }))
    expect(alerts.getAllByRole('switch').map(toggle => toggle.getAttribute('aria-label')))
      .toEqual(KINDS.filter(kind => kind !== 'progress').map(kind => en[`event.${kind}`]))
    expect(alerts.queryByText(en['event.progress.description'])).toBeNull()
  })

  it('hides decisions and answers when the Host keeps no decision store', () => {
    section({ phase: 'on', device: DEVICE, decisions: false })
    const alerts = within(screen.getByRole('region', { name: en['events.title'] }))
    expect(alerts.getAllByRole('switch').map(toggle => toggle.getAttribute('aria-label')))
      .toEqual([en['event.question'], en['event.approval'], en['event.failed'], en['event.finished'], en['event.progress']])
    expect(alerts.queryByText(en['event.decision.description'])).toBeNull()
    expect(alerts.queryByText(en['event.answer.description'])).toBeNull()
  })

  it('describes only the buttons before the first delivery', () => {
    section({ phase: 'on', device: { ...DEVICE, maxActions: 0 } })
    expect(within(deviceRegion()).getByText(en['device.noButtons'])).toBeTruthy()
  })

  it('disables both actions and every switch while an operation runs', () => {
    const { setEvent } = section({ phase: 'on', device: DEVICE, busy: true })
    for (const name of [en['device.test'], en['device.disable']]) {
      expect(screen.getByRole('button', { name })).toHaveProperty('disabled', true)
    }
    const switches = screen.getAllByRole('switch')
    expect(switches).toHaveLength(KINDS.length)
    for (const toggle of switches) expect(toggle).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('switch', { name: en['event.finished'] }))
    expect(setEvent).not.toHaveBeenCalled()
  })

  it('offers only a retry after the settings fail to load', () => {
    const { reload } = section({ phase: 'off', error: { operation: 'load', reason: 'connection lost' } })
    expect(screen.getByRole('alert').textContent).toBe(en['error.load'])
    expect(within(deviceRegion()).getByText(en['device.off'])).toBeTruthy()
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual([en.retry])
    fireEvent.click(screen.getByRole('button', { name: en.retry }))
    expect(reload).toHaveBeenCalledOnce()
  })

  it.each([
    ['enable', 'off', en['error.enable'].replace('{reason}', 'Registration failed - push service error'), 'button', en['device.enable']],
    ['disable', 'on', en['error.disable'], 'button', en['device.disable']],
    ['update', 'on', en['error.update'], 'switch', en['event.finished']],
  ] as const)('reports a failed %s without a retry button and keeps its control available', (operation, phase, text, role, name) => {
    section({ phase, device: phase === 'on' ? DEVICE : undefined, error: { operation, reason: 'Registration failed - push service error' } })
    expect(screen.getByRole('alert').textContent).toBe(text)
    expect(screen.queryByRole('button', { name: en.retry })).toBeNull()
    expect(screen.getByRole(role, { name })).toHaveProperty('disabled', false)
  })

  it('confirms a sent test notification and reports one that was not delivered', () => {
    const { device } = section({ phase: 'on', device: DEVICE, test: { outcome: 'sent' } })
    expect(screen.getByRole('status').textContent).toBe(en['test.sent'])
    const reason = 'push service answered 413 Payload Too Large'
    act(() => { device.set({ ...device.getSnapshot(), test: { outcome: 'failed', failure: { at: Date.UTC(2026, 11, 2), status: 413, reason } } }) })
    expect(screen.getByRole('status').textContent).toBe(en['test.failed'].replace('{reason}', reason))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('follows the device state from loading to on', () => {
    const { device } = section()
    act(() => { device.set({ phase: 'on', device: DEVICE, busy: false, error: undefined, test: undefined, decisions: true }) })
    expect(within(deviceRegion()).queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: en['device.disable'] })).toBeTruthy()
    expect(screen.getAllByRole('switch')).toHaveLength(KINDS.length)
  })

  it('shows its copy in the interface language', () => {
    section({ phase: 'off' }, 'zh')
    expect(screen.getByRole('heading', { level: 2, name: zh.title })).toBeTruthy()
    expect(screen.getByRole('region', { name: zh['device.title'] })).toBeTruthy()
    expect(screen.getByRole('button', { name: zh['device.enable'] })).toBeTruthy()
    cleanup()
    section({ phase: 'on', device: DEVICE }, 'zh')
    const alerts = within(screen.getByRole('region', { name: zh['events.title'] }))
    expect(alerts.getAllByRole('switch').map(toggle => toggle.getAttribute('aria-label'))).toEqual(KINDS.map(kind => zh[`event.${kind}`]))
  })
})
