/** This browser's push subscription and its registration on the Host. */
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  WebPushDeliveryFailure, WebPushDeviceView, WebPushEventPreferences, WebPushRegisterRequest, WebPushStatus, WebPushTestResult,
} from '../types.ts'

/** The `webPush` Remote methods the settings use. */
export interface WebPushApi {
  status(endpoint?: string): Promise<RemoteResult<WebPushStatus>>
  register(request: WebPushRegisterRequest): Promise<RemoteResult<WebPushDeviceView>>
  update(endpoint: string, events: WebPushEventPreferences): Promise<RemoteResult<WebPushDeviceView>>
  unregister(endpoint: string): Promise<RemoteResult<void>>
  test(endpoint: string): Promise<RemoteResult<WebPushTestResult>>
}

/** Browser facts and capabilities the controller reads; tests supply their own. */
export interface PushEnvironment {
  /** Why this page cannot subscribe: `install` on an iPhone or iPad outside the Home Screen app, `browser` without the APIs. */
  readonly unsupported: 'install' | 'browser' | undefined
  /** @returns the page's notification permission. */
  permission(): NotificationPermission
  /** @returns the service worker registration controlling this app, once one is active. */
  registration(): Promise<PushRegistration | undefined>
  /** Action buttons this browser renders on a notification. */
  readonly maxActions: number
  /** Short device description for the Host's records. */
  readonly label: string
  /** @returns the interface language. */
  locale(): string
}

/** The part of `ServiceWorkerRegistration` the controller uses. */
export interface PushRegistration {
  /** URL the app's service worker controls. */
  readonly scope: string
  readonly pushManager: {
    getSubscription(): Promise<PushSubscriptionLike | null>
    subscribe(options: { userVisibleOnly: true; applicationServerKey: BufferSource }): Promise<PushSubscriptionLike>
  }
}

/** The part of `PushSubscription` the controller uses. */
export interface PushSubscriptionLike {
  readonly endpoint: string
  toJSON(): { endpoint?: string; keys?: Record<string, string> }
  unsubscribe(): Promise<boolean>
}

/** Where this browser stands. */
export type DevicePhase = 'loading' | 'unsupported' | 'install' | 'blocked' | 'off' | 'on'

/** The last operation that failed, with the Host's or browser's explanation. */
export interface DeviceError {
  readonly operation: 'load' | 'enable' | 'disable' | 'update'
  readonly reason: string
}

/** Snapshot the settings section renders. */
export interface DeviceState {
  readonly phase: DevicePhase
  /** The registration while the phase is `on`. */
  readonly device: WebPushDeviceView | undefined
  readonly busy: boolean
  readonly error: DeviceError | undefined
  /** Outcome of the last test notification since the page loaded. */
  readonly test: { readonly outcome: 'sent' } | { readonly outcome: 'failed'; readonly failure: WebPushDeliveryFailure } | undefined
  /** Whether the Host keeps a decision store, so decision and answer notifications can fire. */
  readonly decisions: boolean
}

const INITIAL: DeviceState = { phase: 'loading', device: undefined, busy: false, error: undefined, test: undefined, decisions: false }

/**
 * Notification kinds a newly registered device receives: everything that needs the user or reports a failure, not
 * every finished turn; progress needs notifications that update in place.
 */
function defaultEvents(maxActions: number): WebPushEventPreferences {
  return { decision: true, answer: true, question: true, approval: true, failed: true, finished: false, progress: maxActions > 0 }
}

/**
 * Owns this browser's push subscription: reads it on load, subscribes and registers it on request,
 * and keeps the Host's notification kinds for it. `enable` calls `pushManager.subscribe` before its first
 * await, because iOS grants the permission prompt only inside the user's tap.
 */
export class PushDeviceController {
  private readonly store = createSnapshotStore<DeviceState>(INITIAL)
  private registration: PushRegistration | undefined
  private subscription: PushSubscriptionLike | undefined
  private publicKey: string | undefined
  private disposed = false

  /**
   * @param api - the `webPush` Remote methods.
   * @param environment - browser facts and APIs.
   */
  constructor(private readonly api: WebPushApi, private readonly environment: PushEnvironment) {}

  /** Snapshot source for the settings hook. */
  get state(): ObservableSnapshot<DeviceState> {
    return this.store
  }

  /** Stop publishing results of operations still in flight. */
  dispose(): void {
    this.disposed = true
  }

  /** Read the subscription, the permission and the Host's registration. */
  async load(): Promise<void> {
    const unsupported = this.environment.unsupported
    if (unsupported !== undefined) {
      this.publish({ phase: unsupported === 'install' ? 'install' : 'unsupported' })
      return
    }
    this.publish({ busy: true, error: undefined })
    try {
      this.registration = await this.environment.registration()
      if (this.registration === undefined) {
        this.publish({ phase: 'unsupported', busy: false })
        return
      }
      this.subscription = await this.registration.pushManager.getSubscription() ?? undefined
      const status = unwrap(await this.api.status(this.subscription?.endpoint))
      this.publicKey = status.publicKey
      this.publish({ decisions: status.decisions })
      this.settle(status.device)
    } catch (error: unknown) {
      this.publish({ phase: 'off', busy: false, error: { operation: 'load', reason: reasonOf(error) } })
    }
  }

  /** Subscribe this browser and register it; call directly from the user's tap. */
  enable(): void {
    const registration = this.registration
    const publicKey = this.publicKey
    if (registration === undefined || publicKey === undefined || this.store.getSnapshot().busy) return
    let applicationServerKey: Uint8Array<ArrayBuffer>
    try {
      applicationServerKey = decodeKey(publicKey)
    } catch (error: unknown) {
      this.publish({ error: { operation: 'enable', reason: reasonOf(error) }, test: undefined })
      return
    }
    this.publish({ busy: true, error: undefined, test: undefined })
    const options = { userVisibleOnly: true as const, applicationServerKey }
    let subscribing: Promise<PushSubscriptionLike>
    try {
      subscribing = registration.pushManager.subscribe(options)
    } catch (error: unknown) {
      subscribing = Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
    void this.finishEnable(registration, subscribing.catch(async (error: unknown) => {
      // A subscription made with another Host key blocks a new one until it is removed.
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error
      await (await registration.pushManager.getSubscription())?.unsubscribe()
      return registration.pushManager.subscribe(options)
    }))
  }

  /** Unregister this browser and remove its subscription. */
  async disable(): Promise<void> {
    const subscription = this.subscription
    if (subscription === undefined || this.store.getSnapshot().busy) return
    this.publish({ busy: true, error: undefined, test: undefined })
    try {
      unwrap(await this.api.unregister(subscription.endpoint))
    } catch (error: unknown) {
      this.publish({ busy: false, error: { operation: 'disable', reason: reasonOf(error) } })
      return
    }
    this.subscription = undefined
    this.publish({ phase: 'off', device: undefined })
    try {
      await subscription.unsubscribe()
      this.publish({ busy: false })
    } catch (error: unknown) {
      this.publish({ busy: false, error: { operation: 'disable', reason: reasonOf(error) } })
    }
  }

  /**
   * Turn one alert kind on or off for this browser.
   * @param kind - alert kind.
   * @param enabled - whether this browser receives it.
   */
  async setEvent(kind: keyof WebPushEventPreferences, enabled: boolean): Promise<void> {
    const { device, busy } = this.store.getSnapshot()
    const subscription = this.subscription
    if (device === undefined || subscription === undefined || busy) return
    this.publish({ busy: true, error: undefined })
    try {
      const updated = unwrap(await this.api.update(subscription.endpoint, { ...device.events, [kind]: enabled }))
      this.publish({ device: updated, busy: false })
    } catch (error: unknown) {
      this.publish({ busy: false, error: { operation: 'update', reason: reasonOf(error) } })
    }
  }

  /** Ask the Host to send this browser a test notification. */
  async sendTest(): Promise<void> {
    const subscription = this.subscription
    if (subscription === undefined || this.store.getSnapshot().busy) return
    this.publish({ busy: true, error: undefined, test: undefined })
    try {
      const result = unwrap(await this.api.test(subscription.endpoint))
      this.publish({ busy: false, test: result.outcome === 'delivered' ? { outcome: 'sent' } : result })
    } catch (error: unknown) {
      this.publish({ busy: false, test: { outcome: 'failed', failure: { at: Date.now(), reason: reasonOf(error) } } })
    }
  }

  private async finishEnable(registration: PushRegistration, subscribing: Promise<PushSubscriptionLike>): Promise<void> {
    try {
      const subscription = await subscribing
      const json = subscription.toJSON()
      const p256dh = json.keys?.p256dh
      const auth = json.keys?.auth
      if (p256dh === undefined || auth === undefined) throw new Error('the browser returned a subscription without keys')
      const maxActions = this.environment.maxActions
      const device = unwrap(await this.api.register({
        subscription: { endpoint: subscription.endpoint, keys: { p256dh, auth } },
        maxActions,
        locale: this.environment.locale(),
        label: this.environment.label,
        scope: registration.scope,
        events: defaultEvents(maxActions),
      }))
      this.subscription = subscription
      this.publish({ phase: 'on', device, busy: false })
      await this.sendTest()
    } catch (error: unknown) {
      const blocked = this.environment.permission() === 'denied'
      this.publish({
        phase: blocked ? 'blocked' : 'off',
        busy: false,
        error: blocked ? undefined : { operation: 'enable', reason: reasonOf(error) },
      })
    }
  }

  private settle(device: WebPushDeviceView | undefined): void {
    const permission = this.environment.permission()
    if (permission === 'denied') this.publish({ phase: 'blocked', device: undefined, busy: false })
    else if (permission === 'granted' && this.subscription !== undefined && device !== undefined) {
      this.publish({ phase: 'on', device, busy: false })
    } else this.publish({ phase: 'off', device: undefined, busy: false })
  }

  private publish(change: Partial<DeviceState>): void {
    if (this.disposed) return
    this.store.set({ ...this.store.getSnapshot(), ...change })
  }
}

/** Raised for a failed Remote result; its message is the Host's explanation. */
class RemoteFailed extends Error {
  override readonly name = 'RemoteFailed'
}

function unwrap<T>(result: RemoteResult<T>): T {
  if (result.ok) return result.value
  throw new RemoteFailed(result.error.message)
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Decode the Host's base64url application server key.
 * @param key - base64url without padding.
 * @returns the raw key bytes.
 */
function decodeKey(key: string): Uint8Array<ArrayBuffer> {
  const base64 = key.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}
