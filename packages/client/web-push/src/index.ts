/** Host half of Web Push notifications: VAPID keys, subscribed devices, delivery, and the `webPush` Remote namespace. */
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
// Typert-generated ./typert and ./remote artifacts import Zod at runtime.
import type {} from 'zod'
import { ThreadAlerts, type AlertDelivery, type AlertDevice, type AlertOutbox, type AlertScope } from './alerts.ts'
import { copyFor, type Copy } from './copy.ts'
import { DecisionNotices } from './decisions.ts'
import {
  assertVapidKeys, buildPushRequest, generateVapidKeys, MAX_PUSH_PAYLOAD_BYTES, sendPushRequest, type PushDelivery, type VapidKeys,
} from './protocol.ts'
import { SESSION_QUERY_PARAM } from './notification.ts'
import { deviceIdOf, VAPID_KEY, webPushDomain, type WebPushDeviceRecord } from './store.ts'
import { graphemes, truncate } from './text.ts'
import type {
  WebPushAnswerResult, WebPushDeliveryFailure, WebPushDeviceId, WebPushDeviceView, WebPushEventPreferences, WebPushInteractionId,
  WebPushMessage, WebPushRegisterRequest, WebPushShowMessage, WebPushStatus, WebPushTestResult,
} from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host sender of Web Push alerts and owner of the `webPush` Remote namespace. */
    webPush: WebPushService
  }
}

/** Web Push alert configuration. */
export interface Config {
  /**
   * Contact the Host names to push services in each VAPID token, a `mailto:` address or an `https:` URL.
   * Omitted, each device's messages name the origin of the app that registered it.
   */
  subject?: string
  /**
   * Milliseconds after a turn ends before notifications about it are sent; omission defaults to 60000. A finished or
   * failed notification is dropped when the thread starts a new turn meanwhile; decisions raised and questions
   * answered in the turn are sent all the same. Each is dropped when a visible page acknowledged reading the turn.
   */
  quietMs?: number
  /**
   * Milliseconds between a question or approval and its alert; omission defaults to 3000. Nothing is sent when it
   * was answered meanwhile.
   */
  interactionDelayMs?: number
  /** Milliseconds a turn runs before its first progress notification; omission defaults to 60000. */
  progressDelayMs?: number
  /** Milliseconds between progress checks of one running turn; omission defaults to 30000. An unchanged turn sends nothing. */
  progressIntervalMs?: number
  /** Seconds a push service keeps an undelivered alert for an unreachable device; omission defaults to 86400. */
  alertTtlSeconds?: number
  /**
   * Threads whose turn ends and progress alert; omission defaults to `waiting`. `waiting`: top-level threads (not
   * nested under another thread, or nested but reporting to the user directly) once no attached Report or subagent
   * turn and no background job of theirs still runs; `top-level`: every turn end of a top-level thread; `all`: every
   * thread. Archived threads never alert about turn ends; questions and approvals alert from every thread.
   */
  scope?: AlertScope
  /** Milliseconds one push service request may take; omission defaults to 15000. */
  sendTimeoutMs?: number
}

const DEFAULT_QUIET_MS = 60_000
const DEFAULT_INTERACTION_DELAY_MS = 3_000
const DEFAULT_PROGRESS_DELAY_MS = 60_000
const DEFAULT_PROGRESS_INTERVAL_MS = 30_000
const DEFAULT_ALERT_TTL_SECONDS = 86_400
const DEFAULT_SEND_TIMEOUT_MS = 15_000

/** VAPID token lifetime; RFC 8292 allows at most 24 hours. */
const VAPID_TOKEN_SECONDS = 12 * 3_600
const LABEL_LIMIT = 80
const LOCALE_LIMIT = 35
const MAX_ACTIONS_LIMIT = 16
/** Longest endpoint or scope URL accepted; push service endpoints are a few hundred characters. */
const URL_LIMIT = 2048

interface ResolvedConfig {
  readonly subject: string | undefined
  readonly quietMs: number
  readonly interactionDelayMs: number
  readonly progressDelayMs: number
  readonly progressIntervalMs: number
  readonly alertTtlSeconds: number
  readonly scope: AlertScope
  readonly sendTimeoutMs: number
}

interface QueuedMessage {
  readonly message: WebPushMessage
  readonly delivery: AlertDelivery
}

interface DeviceState {
  readonly queue: QueuedMessage[]
  running: boolean
  deliveredAt?: number | undefined
  failure?: WebPushDeliveryFailure | undefined
}

/**
 * Resolve omitted fields to their defaults.
 * @param config - validated plugin Config.
 * @returns every field with its effective value.
 */
function resolve(config: Config): ResolvedConfig {
  return {
    subject: config.subject,
    quietMs: config.quietMs ?? DEFAULT_QUIET_MS,
    interactionDelayMs: config.interactionDelayMs ?? DEFAULT_INTERACTION_DELAY_MS,
    progressDelayMs: config.progressDelayMs ?? DEFAULT_PROGRESS_DELAY_MS,
    progressIntervalMs: config.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS,
    alertTtlSeconds: config.alertTtlSeconds ?? DEFAULT_ALERT_TTL_SECONDS,
    scope: config.scope ?? 'waiting',
    sendTimeoutMs: config.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
  }
}

/**
 * Sends Web Push notifications about threads to subscribed browsers: decisions and
 * answers from the decision store, turn ends, questions, approvals and progress, and
 * answers questions and approvals from notification buttons. Subscriptions and the VAPID
 * key pair are stored in the `web_push` storage domain; delivery state is kept in memory.
 */
export class WebPushService extends TypertRemoteService {
  static inject = ['storageDomain']

  static Config: z<Config> = z.object({
    subject: z.string().pattern(/^(mailto:\S+@\S+|https:\/\/\S+)$/),
    quietMs: z.number().step(1).min(0).max(3_600_000).default(DEFAULT_QUIET_MS),
    interactionDelayMs: z.number().step(1).min(0).max(600_000).default(DEFAULT_INTERACTION_DELAY_MS),
    progressDelayMs: z.number().step(1).min(0).max(3_600_000).default(DEFAULT_PROGRESS_DELAY_MS),
    progressIntervalMs: z.number().step(1).min(5_000).max(3_600_000).default(DEFAULT_PROGRESS_INTERVAL_MS),
    alertTtlSeconds: z.number().step(1).min(0).max(2_419_200).default(DEFAULT_ALERT_TTL_SECONDS),
    scope: z.union([z.const('waiting'), z.const('top-level'), z.const('all')]).default('waiting'),
    sendTimeoutMs: z.number().step(1).min(1_000).max(120_000).default(DEFAULT_SEND_TIMEOUT_MS),
  })

  private readonly config: ResolvedConfig
  private readonly alerts: ThreadAlerts
  private readonly notices: DecisionNotices
  private readonly ready: Promise<Domain<typeof webPushDomain>>
  private domain: Domain<typeof webPushDomain> | undefined
  private keys: Promise<VapidKeys> | undefined
  private readonly states = new Map<WebPushDeviceId, DeviceState>()
  private readonly copies = new Map<string, Copy>()
  private readonly lifetime = new AbortController()

  /**
   * @param ctx - Host context with storage domains, Session events and the answerer waterfalls.
   * @param config - validated alert configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'webPush')
    this.config = resolve(config)
    this.ready = ctx.storageDomain.open(webPushDomain)
    const outbox: AlertOutbox = {
      devices: () => this.alertDevices(),
      enqueue: (deviceId, message, delivery) => { this.enqueue(deviceId, message, delivery) },
    }
    this.alerts = new ThreadAlerts(ctx, this.config, outbox)
    this.alerts.install()
    this.notices = new DecisionNotices(ctx, this.config, outbox)
    this.notices.install()
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('web-push: the plugin stopped'))
      const domain = await this.ready
      this.domain = undefined
      await domain.close()
    }, 'web-push: close the web_push domain')
  }

  async [Service.init](): Promise<void> {
    const domain = await this.ready
    const stored = domain.table('keys').get(VAPID_KEY)
    if (stored !== undefined) assertVapidKeys(stored)
    this.domain = domain
  }

  /**
   * Read the application server key, creating the Host's VAPID key pair on first use, and one browser's registration.
   * @param endpoint - the caller's current push subscription endpoint, when it has one.
   * @returns the key, the device registered for `endpoint`, and the number of registered devices.
   */
  @Remote
  async status(endpoint?: string): Promise<WebPushStatus> {
    const keys = await this.vapid()
    const devices = this.requireDomain().table('devices')
    const deviceId = endpoint === undefined ? undefined : deviceIdOf(endpoint)
    const record = deviceId === undefined ? undefined : devices.get(deviceId)
    return {
      publicKey: keys.publicKey,
      ...deviceId === undefined || record === undefined ? {} : { device: this.view(deviceId, record) },
      deviceCount: devices.size,
      decisions: this.notices.available,
    }
  }

  /**
   * Register one browser subscription, or replace the registration of the same endpoint.
   * @param request - subscription, capabilities, language, label, app scope and alert kinds.
   * @returns the stored registration.
   * @throws RemoteError `web-push/invalid-request` naming the malformed field; `scope` also when it is not an
   * `https:` URL and no `subject` is configured, because the app's origin is then the VAPID contact.
   */
  @Remote
  async register(request: WebPushRegisterRequest): Promise<WebPushDeviceView> {
    const { subscription } = request
    if (subscription.endpoint.length > URL_LIMIT || !isHttpsUrl(subscription.endpoint)) throw invalid('subscription.endpoint')
    if (decodedLength(subscription.keys.p256dh) !== 65) throw invalid('subscription.keys.p256dh')
    if (decodedLength(subscription.keys.auth) !== 16) throw invalid('subscription.keys.auth')
    if (!Number.isSafeInteger(request.maxActions) || request.maxActions < 0 || request.maxActions > MAX_ACTIONS_LIMIT) {
      throw invalid('maxActions')
    }
    if (request.locale.length > LOCALE_LIMIT) throw invalid('locale')
    // Without a configured subject, VAPID tokens name the app's origin, which push services accept only as https.
    if (request.scope.length > URL_LIMIT || !(this.config.subject === undefined ? isHttpsUrl(request.scope) : isWebUrl(request.scope))) {
      throw invalid('scope')
    }
    const devices = this.requireDomain().table('devices')
    const deviceId = deviceIdOf(subscription.endpoint)
    const now = Date.now()
    const record: WebPushDeviceRecord = {
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      // The system shows declarative messages itself: no buttons, no replacement, no closing.
      maxActions: displaysDeclarative(subscription.endpoint) ? 0 : request.maxActions,
      locale: request.locale,
      label: truncate(request.label.trim(), LABEL_LIMIT),
      scope: new URL(request.scope).href,
      events: preferences(request.events),
      createdAt: devices.get(deviceId)?.createdAt ?? now,
      updatedAt: now,
    }
    await devices.put(deviceId, record)
    return this.view(deviceId, record)
  }

  /**
   * Change the alert kinds one registered browser receives.
   * @param endpoint - the browser's subscription endpoint.
   * @param events - the alert kinds to send it.
   * @returns the updated registration.
   * @throws RemoteError `web-push/not-registered` when no device has the endpoint.
   */
  @Remote
  async update(endpoint: string, events: WebPushEventPreferences): Promise<WebPushDeviceView> {
    const devices = this.requireDomain().table('devices')
    const deviceId = deviceIdOf(endpoint)
    if (devices.get(deviceId) === undefined) throw notRegistered()
    const record = await devices.update(deviceId, current => ({ ...current, events: preferences(events), updatedAt: Date.now() }))
    return this.view(deviceId, record)
  }

  /**
   * Stop sending alerts to one browser; unknown endpoints are already unregistered.
   * @param endpoint - the browser's subscription endpoint.
   */
  @Remote
  async unregister(endpoint: string): Promise<void> {
    const deviceId = deviceIdOf(endpoint)
    this.states.delete(deviceId)
    await this.requireDomain().table('devices').delete(deviceId)
  }

  /**
   * Send one test notification to a registered browser and wait for its push service's answer.
   * @param endpoint - the browser's subscription endpoint.
   * @returns whether the push service accepted the message, with its explanation when it did not.
   * @throws RemoteError `web-push/not-registered` when no device has the endpoint.
   */
  @Remote
  async test(endpoint: string): Promise<WebPushTestResult> {
    const deviceId = deviceIdOf(endpoint)
    const record = this.requireDomain().table('devices').get(deviceId)
    if (record === undefined) throw notRegistered()
    const copy = this.copyOf(record.locale)
    const result = await this.deliver(deviceId, record, {
      v: 1, type: 'show', tag: 'dsh:test', title: copy('title.test'), body: copy('body.test'),
      timestamp: Date.now(), silent: false, renotify: true,
    }, { ttlSeconds: 60, urgency: 'high' })
    if (result.kind === 'delivered') return { outcome: 'delivered' }
    return { outcome: 'failed', failure: this.states.get(deviceId)?.failure ?? failureOf(result) }
  }

  /**
   * Answer a waiting question or approval with a notification button.
   * @param interaction - the interaction the notification carried.
   * @param action - the pressed button's value.
   * @param endpoint - the answering browser's subscription endpoint; that browser closes its own notification.
   * @returns `gone` when nothing waits for the answer any more.
   * @throws RemoteError `web-push/invalid-request` for an action the notification never offered.
   */
  @Remote
  answer(interaction: WebPushInteractionId, action: string, endpoint?: string): WebPushAnswerResult {
    return this.alerts.answer(interaction, action, endpoint === undefined ? undefined : deviceIdOf(endpoint))
  }

  private requireDomain(): Domain<typeof webPushDomain> {
    if (this.domain === undefined) throw new Error('web-push: the web_push storage domain is not open')
    return this.domain
  }

  private vapid(): Promise<VapidKeys> {
    this.keys ??= (async () => {
      const table = this.requireDomain().table('keys')
      const stored = table.get(VAPID_KEY)
      if (stored !== undefined) return stored
      const created = generateVapidKeys()
      await table.put(VAPID_KEY, created)
      return created
    })().catch((error: unknown) => {
      this.keys = undefined
      throw error
    })
    return this.keys
  }

  private alertDevices(): readonly AlertDevice[] {
    const devices = this.domain?.table('devices')
    if (devices === undefined) return []
    return [...devices.entries()].map(([deviceId, record]) => ({
      deviceId, maxActions: record.maxActions, events: record.events, copy: this.copyOf(record.locale),
    }))
  }

  private copyOf(locale: string): Copy {
    let copy = this.copies.get(locale)
    if (copy === undefined) {
      copy = copyFor(locale)
      this.copies.set(locale, copy)
    }
    return copy
  }

  private stateOf(deviceId: WebPushDeviceId): DeviceState {
    let state = this.states.get(deviceId)
    if (state === undefined) {
      state = { queue: [], running: false }
      this.states.set(deviceId, state)
    }
    return state
  }

  private enqueue(deviceId: WebPushDeviceId, message: WebPushMessage, delivery: AlertDelivery): void {
    const state = this.stateOf(deviceId)
    if (message.type === 'show' && message.silent) {
      const queued = state.queue.findIndex(item =>
        item.message.type === 'show' && item.message.silent && item.message.tag === message.tag)
      if (queued >= 0) {
        state.queue[queued] = { message, delivery }
        return
      }
    }
    state.queue.push({ message, delivery })
    if (!state.running) void this.drain(deviceId, state)
  }

  private async drain(deviceId: WebPushDeviceId, state: DeviceState): Promise<void> {
    state.running = true
    try {
      for (let item = state.queue.shift(); item !== undefined; item = state.queue.shift()) {
        const record = this.domain?.table('devices').get(deviceId)
        if (record === undefined || this.lifetime.signal.aborted) {
          state.queue.length = 0
          return
        }
        await this.deliver(deviceId, record, item.message, item.delivery)
      }
    } finally {
      state.running = false
    }
  }

  /** Encrypt, sign and send one message, record the outcome, and forget a device its push service no longer knows. */
  private async deliver(
    deviceId: WebPushDeviceId,
    record: WebPushDeviceRecord,
    message: WebPushMessage,
    delivery: AlertDelivery,
  ): Promise<PushDelivery> {
    let result: PushDelivery
    try {
      const vapid = {
        keys: await this.vapid(),
        subject: this.config.subject ?? new URL(record.scope).origin,
        expiresAt: Math.floor(Date.now() / 1_000) + VAPID_TOKEN_SECONDS,
      }
      const target = { endpoint: record.endpoint, p256dh: record.p256dh, auth: record.auth }
      const request = buildPushRequest(target, encode(message, record), vapid, delivery)
      const signal = AbortSignal.any([AbortSignal.timeout(this.config.sendTimeoutMs), this.lifetime.signal])
      result = await sendPushRequest(request, fetch, signal)
    } catch (error: unknown) {
      result = { kind: 'failed', reason: error instanceof Error ? error.message : String(error) }
    }
    // A device unregistered while the request was in flight keeps no delivery state.
    const devices = this.domain?.table('devices')
    if (devices?.get(deviceId) === undefined) return result
    const state = this.stateOf(deviceId)
    if (result.kind === 'delivered') {
      state.deliveredAt = Date.now()
      state.failure = undefined
      return result
    }
    const failure = failureOf(result)
    state.failure = failure
    const status = failure.status === undefined ? '' : ` ${failure.status}`
    this.ctx.logger.warn(`web-push: device ${deviceId} (${new URL(record.endpoint).host}): ${result.kind}${status}: ${failure.reason}`)
    if (result.kind === 'gone') {
      this.states.delete(deviceId)
      try {
        await devices.delete(deviceId)
      } catch (error: unknown) {
        this.ctx.logger.warn(`web-push: forgetting device ${deviceId} failed: ${String(error)}`)
      }
    }
    return result
  }

  private view(deviceId: WebPushDeviceId, record: WebPushDeviceRecord): WebPushDeviceView {
    const state = this.states.get(deviceId)
    return {
      deviceId,
      label: record.label,
      maxActions: record.maxActions,
      events: record.events,
      createdAt: record.createdAt,
      ...state?.deliveredAt === undefined ? {} : { deliveredAt: state.deliveredAt },
      ...state?.failure === undefined ? {} : { failure: state.failure },
    }
  }
}

export default WebPushService

/**
 * Declarative Web Push message (WebKit, iOS 18.4 and later): the system shows it without
 * running the service worker, opens `navigate` on a tap, and never counts it as a push that
 * showed nothing, which three times over deletes the app's subscriptions.
 */
interface DeclarativeMessage {
  readonly web_push: 8030
  readonly notification: {
    readonly title: string
    readonly body: string
    readonly navigate: string
    readonly tag: string
    readonly silent: boolean
  }
}

/**
 * Whether a push service displays declarative messages itself: Apple's, for Safari and Home Screen apps.
 * @param endpoint - subscription endpoint.
 * @returns true for `*.push.apple.com`.
 */
function displaysDeclarative(endpoint: string): boolean {
  return new URL(endpoint).hostname.endsWith('.push.apple.com')
}

/**
 * Serialize one message in the form the device's push service and service worker read, shortening
 * a body that does not fit one push record.
 * @param message - decrypted payload.
 * @param record - receiving device.
 * @returns UTF-8 JSON of at most {@link MAX_PUSH_PAYLOAD_BYTES} bytes unless the message cannot shrink.
 * @throws TypeError for a `close` message to a device whose push service shows declarative messages.
 */
function encode(message: WebPushMessage, record: WebPushDeviceRecord): Uint8Array {
  const declarative = displaysDeclarative(record.endpoint)
  if (message.type === 'close') {
    if (declarative) throw new TypeError('web-push: a declarative push service cannot close a notification')
    return new TextEncoder().encode(JSON.stringify(message))
  }
  const serialize = (shown: WebPushShowMessage): string => JSON.stringify(declarative ? declarativeOf(shown, record.scope) : shown)
  const encoder = new TextEncoder()
  let bytes = encoder.encode(serialize(message))
  for (let body = message.body; bytes.length > MAX_PUSH_PAYLOAD_BYTES && body !== '';) {
    body = truncate(body, Math.floor(graphemes(body).length / 2))
    bytes = encoder.encode(serialize({ ...message, body }))
  }
  return bytes
}

function declarativeOf(message: WebPushShowMessage, scope: string): DeclarativeMessage {
  const navigate = new URL(scope)
  if (message.sessionId !== undefined) navigate.searchParams.set(SESSION_QUERY_PARAM, message.sessionId)
  return {
    web_push: 8030,
    notification: { title: message.title, body: message.body, navigate: navigate.href, tag: message.tag, silent: message.silent },
  }
}

function failureOf(result: Exclude<PushDelivery, { kind: 'delivered' }>): WebPushDeliveryFailure {
  return {
    at: Date.now(),
    ...result.status === undefined ? {} : { status: result.status },
    reason: 'reason' in result ? result.reason : result.kind,
  }
}

/**
 * Copy exactly the seven notification kinds, dropping any other field a caller sent.
 * @param events - requested alert kinds.
 * @returns the stored alert kinds.
 */
function preferences(events: WebPushEventPreferences): WebPushEventPreferences {
  const { decision, answer, finished, failed, question, approval, progress } = events
  return { decision, answer, finished, failed, question, approval, progress }
}

function invalid(field: string): RemoteError {
  return new RemoteError('web-push/invalid-request', `web-push: ${field} is malformed`, { field })
}

function notRegistered(): RemoteError {
  const message = 'web-push: no device is registered for this subscription; turn notifications on again'
  return new RemoteError('web-push/not-registered', message, {})
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    // An unparsable endpoint is malformed.
    return false
  }
}

function isWebUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    // An unparsable URL is malformed.
    return false
  }
}

function decodedLength(value: string): number {
  return /^[A-Za-z0-9_-]+$/.test(value) ? Buffer.from(value, 'base64url').length : -1
}
