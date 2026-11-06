/**
 * The dependency-wait action: one row in each Session's menu that puts the
 * Session on hold until something outside it happens, or takes it off hold.
 * Starting a wait asks the user nothing; the Session's own agent works out
 * what it is waiting on and names the wait.
 */
import type { MenuContribution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CatalogSnapshot } from './catalog-source.ts'
import { sessionWaits } from './dependency-wait.ts'
import type { ScheduleCatalogKey } from './locales.ts'

/** Icon key of the row that starts a wait. */
export const WAIT_ICON = 'schedule.wait'

/** Icon key of the row that ends a wait. */
export const STOP_WAIT_ICON = 'schedule.stopWait'

/** Sources and actions the menu row reads at each resolution. */
export interface DependencyWaitMenuOptions {
  /** One Host catalog shared with every other Schedule surface. */
  readonly catalog: HostObservable<CatalogSnapshot<ScheduleCatalogEntry>>
  /** Workspace membership; archived Sessions offer no row. */
  readonly workspaces: ObservableSnapshot<WorkspaceSnapshot>
  /** Active locale, observed so an open menu follows a language change. */
  readonly locale: ObservableSnapshot<unknown>
  /** Translator bound to the Schedule header namespace. */
  readonly t: (key: ScheduleCatalogKey) => string
  /**
   * Put one Session on hold; the action reports its own failure.
   * @param sessionId - Session to put on hold.
   * @param title - localized name the wait task carries until the agent renames it.
   */
  readonly startWait: (sessionId: SessionId, title: string) => void
  /**
   * End every active wait of one Session; the action reports its own outcome.
   * @param sessionId - Session to take off hold.
   */
  readonly stopWait: (sessionId: SessionId) => void
}

/**
 * Build the Session menu contribution: **Wait on dependency** starts a wait; on a
 * waiting Session the row reads **Stop waiting** and ends the wait. Archived
 * Sessions, whose tasks archiving already stopped, offer no row.
 * @param options - catalog, Workspace membership, locale, and the start and stop actions.
 * @returns the contribution to register with the context-menu service.
 */
export function dependencyWaitMenu(options: DependencyWaitMenuOptions): MenuContribution<'session'> {
  const { catalog, workspaces, locale, t, startWait, stopWait } = options
  return {
    id: 'schedule.dependency-wait',
    target: 'session',
    // Between the Workspace fork (300) and copy-id (450) rows.
    order: 350,
    observe: () => [catalog, workspaces, locale],
    resolve: ({ sessionId }) => {
      if (workspaces.getSnapshot().archivedSessionIds.includes(sessionId)) return []
      const waiting = sessionWaits(catalog.getSnapshot(), sessionId).length > 0
      return [{
        id: 'wait',
        label: t(waiting ? 'wait.stop' : 'wait.menu'),
        icon: { key: waiting ? STOP_WAIT_ICON : WAIT_ICON },
        run: () => {
          if (waiting) stopWait(sessionId)
          else startWait(sessionId, t('wait.taskTitle'))
        },
      }]
    },
  }
}
