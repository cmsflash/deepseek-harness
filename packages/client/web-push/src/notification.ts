/** Notification identity shared by the Host, which sends notifications, and the page, which opens and clears them. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Query parameter of the app URL that names the thread the page opens on load. */
export const SESSION_QUERY_PARAM = 'session'

/**
 * Tag of a thread's turn, progress, question and approval notifications, so a later one replaces an earlier one
 * where the browser supports it.
 * @param sessionId - thread identity.
 * @returns the notification tag.
 */
export function notificationTag(sessionId: SessionId): string {
  return `dsh:${sessionId}`
}

/**
 * Tag of a thread's decision and answer notifications, kept apart from {@link notificationTag} so a later
 * progress notification never replaces one.
 * @param sessionId - thread identity.
 * @returns the notification tag.
 */
export function decisionsTag(sessionId: SessionId): string {
  return `dsh:${sessionId}:decisions`
}
