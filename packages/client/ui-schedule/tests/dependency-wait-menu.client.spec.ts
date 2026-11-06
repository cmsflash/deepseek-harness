import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ScheduleCatalogEntry, ScheduleId } from '@deepseek-ai/dsh-schedule/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CatalogSnapshot } from '../src/client/catalog-source.ts'
import { dependencyWaitMenu, STOP_WAIT_ICON, WAIT_ICON } from '../src/client/dependency-wait-menu.ts'
import { en, zh, type ScheduleCatalogKey } from '../src/client/locales.ts'

const SESSION = brandString<SessionId>('waiting-session')
const TARGET = { sessionId: SESSION, displayTitle: 'Thread' }

function fixed<T>(value: T): HostObservable<T> {
  return { getSnapshot: () => value, subscribe: () => () => {} }
}

function catalog(records: readonly ScheduleCatalogEntry[]): CatalogSnapshot<ScheduleCatalogEntry> {
  return { records, status: 'ready', deleting: [], settled: true, readRequest: 1, readSettled: 1 }
}

function wait(sessionId: SessionId = SESSION): ScheduleCatalogEntry {
  return {
    id: brandString<ScheduleId>('wait'), target: { kind: 'session', sessionId }, involvedSessionIds: [sessionId], status: 'active',
    kind: 'every', title: 'Dependency check', prompt: 'Check', everySeconds: 3600, scheduledAt: '2099-01-01T00:00:00.000Z',
    dependencyWait: {},
  }
}

function workspaces(archivedSessionIds: readonly SessionId[] = []): WorkspaceSnapshot {
  return { items: [], archivedSessionIds: [...archivedSessionIds], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }
}

function menu(options: { records?: readonly ScheduleCatalogEntry[]; archived?: boolean; zh?: boolean } = {}) {
  const startWait = vi.fn()
  const stopWait = vi.fn()
  const dictionary = options.zh === true ? zh : en
  const sources = {
    catalog: fixed(catalog(options.records ?? [])),
    workspaces: fixed(workspaces(options.archived === true ? [SESSION] : [])),
    locale: fixed('locale'),
  }
  const contribution = dependencyWaitMenu({
    ...sources, t: (key: ScheduleCatalogKey) => dictionary[key], startWait, stopWait,
  })
  return { contribution, sources, startWait, stopWait, actions: () => contribution.resolve(TARGET, new AbortController().signal) }
}

describe('dependencyWaitMenu', () => {
  it('sits between the fork and copy-id rows of the Session menu and follows the catalog, membership, and locale', () => {
    const { contribution, sources } = menu()
    expect(contribution).toMatchObject({ id: 'schedule.dependency-wait', target: 'session', order: 350 })
    expect(contribution.observe?.(TARGET)).toEqual([sources.catalog, sources.workspaces, sources.locale])
  })

  it('starts a wait without asking anything, naming the task in the reader\'s language', async () => {
    const english = menu({ records: [wait(brandString<SessionId>('other'))] })
    const [start] = await english.actions()
    expect(start).toMatchObject({ id: 'wait', label: en['wait.menu'], icon: { key: WAIT_ICON } })
    await start?.run?.()
    expect(english.startWait).toHaveBeenCalledExactlyOnceWith(SESSION, 'Dependency check')
    expect(english.stopWait).not.toHaveBeenCalled()

    const chinese = menu({ zh: true })
    const [startZh] = await chinese.actions()
    expect(startZh?.label).toBe(zh['wait.menu'])
    await startZh?.run?.()
    expect(chinese.startWait).toHaveBeenCalledExactlyOnceWith(SESSION, '依赖检查')
  })

  it('stops the wait of a waiting Session', async () => {
    const { actions, startWait, stopWait } = menu({ records: [wait()] })
    const [stop] = await actions()
    expect(stop).toMatchObject({ id: 'wait', label: en['wait.stop'], icon: { key: STOP_WAIT_ICON } })
    await stop?.run?.()
    expect(stopWait).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(startWait).not.toHaveBeenCalled()
  })

  it('offers nothing on an archived row', async () => {
    expect(await menu({ records: [wait()], archived: true }).actions()).toEqual([])
  })
})
