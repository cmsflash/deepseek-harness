/** Browser half of Web Push alerts: the Notifications settings section and opening threads from notifications. */
import type { Context } from '@deepseek-ai/cordis'
import webPushRemote from '@deepseek-ai/dsh-client-web-push/remote'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { decisionsTag, notificationTag } from '../notification.ts'
import { PushDeviceController } from './device.ts'
import { browserPushEnvironment } from './environment.ts'
import { en, zh, ja, es, fr, de, ru, pt, type WebPushLocaleKey } from './locales.ts'
import { installNotificationNavigation } from './navigation.ts'
import { NotificationsSection, type NotificationsSectionInjected } from './NotificationsSection.tsx'

export type { NotificationsSectionInjected } from './NotificationsSection.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Notifications settings copy. */
    webPush: WebPushLocaleKey
  }
}

/** Services the settings section and the notification navigation read. */
export const inject = ['slots', 'locale', 'remote', 'sessions', 'uiWorkspace']

/**
 * Mount the `webPush` Remote, register the Notifications settings section, and open the
 * threads notifications name. The desktop window has no service worker and registers nothing.
 * @param ctx - browser context with slots, locale, Remote, Sessions and Workspace navigation.
 * @returns after the Remote namespace is mounted.
 */
export async function apply(ctx: Context): Promise<void> {
  await ctx.remote.$mount(webPushRemote)
  if ('dshDesktop' in globalThis) return
  ctx.effect(() => ctx.locale.register('webPush', { en, zh, ja, es, fr, de, ru, pt }), 'web-push: dictionaries')
  const t = ctx.locale.bind('webPush')
  ctx.effect(() => installNotificationNavigation({
    location, history, document,
    serviceWorker: 'serviceWorker' in navigator ? navigator.serviceWorker : undefined,
  }, {
    listed: (sessionId) => {
      const list = ctx.sessions.list.getSnapshot()
      if (list.phase !== 'ready') return 'loading'
      return list.ids.includes(sessionId) ? 'listed' : 'missing'
    },
    openSession: (sessionId) => { ctx.uiWorkspace.openSession(sessionId) },
    mainSession: () => Object.values(ctx.sessions.list.getSnapshot().byId)
      .find(row => (row.retainedBy.mainView ?? 0) > 0)?.id,
    subscribe: listener => ctx.sessions.list.subscribe(listener),
  }, sessionId => [notificationTag(sessionId), decisionsTag(sessionId)]), 'web-push: notification navigation')
  ctx.inject(['remote.webPush'], (scope) => {
    const remote = scope.remote.webPush
    const controller = new PushDeviceController({
      status: endpoint => remote.status(endpoint),
      register: request => remote.register(request),
      update: (endpoint, events) => remote.update(endpoint, events),
      unregister: endpoint => remote.unregister(endpoint),
      test: endpoint => remote.test(endpoint),
    }, browserPushEnvironment(() => ctx.locale.getLocale().active))
    scope.effect(() => () => { controller.dispose() }, 'web-push: device controller')
    void controller.load()
    const face = (): NotificationsSectionInjected => ({
      hooks: { device: controller.state },
      enable: () => { controller.enable() },
      disable: () => { void controller.disable() },
      setEvent: (kind, enabled) => { void controller.setEvent(kind, enabled) },
      sendTest: () => { void controller.sendTest() },
      reload: () => { void controller.load() },
      formatTime: at => new Intl.DateTimeFormat(ctx.locale.getLocale().active, { dateStyle: 'short', timeStyle: 'short' }).format(at),
    })
    scope.slots.inject('settings.section', () => scope.slots.register({
      name: 'settings.section', id: 'web-push', order: 5, label: () => t('title'), locale: 'webPush', inject: face,
    }, NotificationsSection))
  })
}
