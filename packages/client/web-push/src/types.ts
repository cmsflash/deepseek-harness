/** Browser-safe Web Push Remote requests, results and the push message the service worker reads. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-typert-protocol'

/** Opaque Host identity of one registered push subscription, derived from its endpoint URL. */
export type WebPushDeviceId = Branded<'WebPushDeviceId'>

/** Opaque Host identity of one question or approval sent to devices with answer buttons. */
export type WebPushInteractionId = Branded<'WebPushInteractionId'>

/** Notification kinds one device receives; each is switched on or off in that device's settings. */
export interface WebPushEventPreferences {
  /** A thread raised decisions only the user can make, or one became the user's move again. */
  readonly decision: boolean
  /** A thread answered one of the user's questions or follow-ups in its Q&A or Decisions view. */
  readonly answer: boolean
  /** A thread's turn ended normally. */
  readonly finished: boolean
  /** A thread's turn ended with an error or at the output limit. */
  readonly failed: boolean
  /** A thread asks the user a question. */
  readonly question: boolean
  /** A thread needs approval for a tool call. */
  readonly approval: boolean
  /** One notification per running thread that updates in place; sent only to devices with action buttons. */
  readonly progress: boolean
}

/** A browser push subscription as `PushSubscription.toJSON()` reports it. */
export interface WebPushSubscriptionJson {
  /** Push service URL that receives messages for this subscription; it carries the subscription's capability. */
  readonly endpoint: string
  /** Subscription keys, base64url without padding. */
  readonly keys: {
    /** The browser's P-256 public key (65-byte uncompressed point). */
    readonly p256dh: string
    /** The 16-byte authentication secret. */
    readonly auth: string
  }
}

/** One browser asking the Host to send it alerts. */
export interface WebPushRegisterRequest {
  /** The browser's current subscription, created with the Host's application server key. */
  readonly subscription: WebPushSubscriptionJson
  /** `Notification.maxActions` in this browser, or 0 where notifications show no action buttons. */
  readonly maxActions: number
  /** BCP 47 language of the page's interface; notification text uses the closest supported language. */
  readonly locale: string
  /** Short description of the device shown in settings. */
  readonly label: string
  /**
   * Scope URL of the app's service worker. Notifications open threads under it, and its origin is
   * the contact the Host names to push services when it configures none.
   */
  readonly scope: string
  /** Alert kinds to send to this device. */
  readonly events: WebPushEventPreferences
}

/** The most recent failed delivery to one device. */
export interface WebPushDeliveryFailure {
  /** Epoch milliseconds of the failed attempt. */
  readonly at: number
  /** HTTP status the push service answered, absent when no response arrived. */
  readonly status?: number
  /** The push service's explanation or the network error, truncated. */
  readonly reason: string
}

/** One registered device as settings show it; the subscription keys never leave the Host. */
export interface WebPushDeviceView {
  readonly deviceId: WebPushDeviceId
  readonly label: string
  readonly maxActions: number
  readonly events: WebPushEventPreferences
  /** Epoch milliseconds of the first registration. */
  readonly createdAt: number
  /** Epoch milliseconds of the last message a push service accepted for this device. */
  readonly deliveredAt?: number
  /** The last failure, cleared by the next accepted message. */
  readonly failure?: WebPushDeliveryFailure
}

/** What one browser needs to know before subscribing or showing its settings. */
export interface WebPushStatus {
  /** Application server key: the Host's VAPID public key as a base64url uncompressed P-256 point. */
  readonly publicKey: string
  /** The device registered for the endpoint the caller asked about, when there is one. */
  readonly device?: WebPushDeviceView
  /** Number of devices registered on this Host, the caller's included. */
  readonly deviceCount: number
  /** Whether this Host keeps a decision store, without which decision and answer notifications never fire. */
  readonly decisions: boolean
}

/** Result of one test notification. */
export type WebPushTestResult =
  | { readonly outcome: 'delivered' }
  | { readonly outcome: 'failed'; readonly failure: WebPushDeliveryFailure }

/** Result of answering a question or approval from a notification button. */
export type WebPushAnswerResult =
  /** The answer reached the waiting thread. */
  | { readonly outcome: 'answered' }
  /** Nothing waits for this answer any more: it was answered elsewhere, withdrawn, or the Host restarted. */
  | { readonly outcome: 'gone' }

/** One action button of a notification. */
export interface WebPushAction {
  /** Value the service worker reports back with `webPush/answer`. */
  readonly action: string
  /** Button text. */
  readonly title: string
}

/**
 * Show or replace a notification about one thread. Messages with the same `tag`
 * replace each other where the browser supports tags: a thread's turn, progress,
 * question and approval notifications share one tag, and its decision and answer
 * notifications another.
 */
export interface WebPushShowMessage {
  readonly v: 1
  readonly type: 'show'
  readonly tag: string
  /** Thread the notification opens; absent for the test notification, which opens the app. */
  readonly sessionId?: SessionId
  readonly title: string
  readonly body: string
  /** Epoch milliseconds of the event the notification reports. */
  readonly timestamp: number
  /** Show without sound or vibration: progress updates. */
  readonly silent: boolean
  /** Alert again even though a notification with this tag is already shown. */
  readonly renotify: boolean
  /** The question or approval the buttons answer. */
  readonly interaction?: WebPushInteractionId
  /** Action buttons, only for devices that render them. */
  readonly actions?: readonly WebPushAction[]
  /** Text of the notification shown when an answer from a button cannot be delivered. */
  readonly answerFailure?: { readonly title: string; readonly body: string }
}

/** Close a thread's notification, or only the one that shows `interaction`. */
export interface WebPushCloseMessage {
  readonly v: 1
  readonly type: 'close'
  readonly tag: string
  readonly interaction?: WebPushInteractionId
  /** Thread a fallback notification opens. */
  readonly sessionId?: SessionId
  /**
   * Shown silently with the same tag when closing leaves the app no notification while no page of it is visible,
   * because a browser that requires a notification for every push shows its own otherwise.
   */
  readonly fallback?: { readonly title: string; readonly body: string }
}

/** Decrypted payload of one push message, read by the Web app's service worker. */
export type WebPushMessage = WebPushShowMessage | WebPushCloseMessage

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A request field is malformed; nothing changed. */
    'web-push/invalid-request': { readonly field: string }
    /** No device is registered for the endpoint; register it again. */
    'web-push/not-registered': Record<string, never>
  }
}
