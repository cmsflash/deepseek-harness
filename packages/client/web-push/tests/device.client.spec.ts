/** This browser's push subscription and its Host registration through load, enable, alert-kind changes, test notifications and disable. */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  WebPushDeviceId, WebPushDeviceView, WebPushEventPreferences, WebPushStatus, WebPushTestResult,
} from '../src/types.ts'
import {
  PushDeviceController, type DeviceState, type PushEnvironment, type PushRegistration, type PushSubscriptionLike, type WebPushApi,
} from '../src/client/device.ts'

afterEach(() => { vi.useRealTimers() })

const ENDPOINT = 'https://push.example/send/device-a'
const SCOPE = 'https://dsh.example/app/'
const KEYS = { p256dh: 'BBrowserPublicKey', auth: 'browserAuthSecret' }
const EVERY_KIND: WebPushEventPreferences = {
  decision: true, answer: true, question: true, approval: true, failed: true, finished: true, progress: true,
}
const NEW_DEVICE_KINDS: WebPushEventPreferences = { ...EVERY_KIND, finished: false }
const DEVICE: WebPushDeviceView = {
  deviceId: brandString<WebPushDeviceId>('device-a'), label: 'Android Chrome', maxActions: 2, events: EVERY_KIND, createdAt: 1_764_633_600_000,
}

/** Encode bytes as unpadded base64url, the form the Host sends its application server key in. */
function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function keyBytes(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (0xfb + index * 0x3d) & 0xff)
}

const HOST_KEY_BYTES = keyBytes(65)
const HOST_KEY = base64url(HOST_KEY_BYTES)

function ok<T>(value: T): RemoteResult<T> {
  return { ok: true, value }
}

function refused<T>(message: string): RemoteResult<T> {
  return { ok: false, error: new RemoteError('web-push/not-registered', message, {}) }
}

interface FakeSubscription extends PushSubscriptionLike {
  readonly unsubscribe: Mock<PushSubscriptionLike['unsubscribe']>
}

/**
 * A browser subscription.
 * @param endpoint - push service URL.
 * @param keys - what `toJSON` reports as keys; `null` reports none.
 */
function subscription(endpoint = ENDPOINT, keys: Record<string, string> | null = KEYS): FakeSubscription {
  return {
    endpoint,
    toJSON: () => keys === null ? { endpoint } : { endpoint, keys },
    unsubscribe: vi.fn<PushSubscriptionLike['unsubscribe']>(async () => true),
  }
}

type PushManager = PushRegistration['pushManager']

interface FakeRegistration extends PushRegistration {
  readonly pushManager: {
    readonly getSubscription: Mock<PushManager['getSubscription']>
    readonly subscribe: Mock<PushManager['subscribe']>
  }
}

function registration(current: PushSubscriptionLike | null, created: PushSubscriptionLike = subscription()): FakeRegistration {
  return {
    scope: SCOPE,
    pushManager: {
      getSubscription: vi.fn<PushManager['getSubscription']>(async () => current),
      subscribe: vi.fn<PushManager['subscribe']>(async () => created),
    },
  }
}

class FakeEnvironment implements PushEnvironment {
  unsupported: PushEnvironment['unsupported'] = undefined
  notificationPermission: NotificationPermission = 'granted'
  maxActions = 2
  readonly label = 'Android Chrome'
  readonly registration: Mock<PushEnvironment['registration']>

  constructor(registration: PushRegistration | undefined) {
    this.registration = vi.fn<PushEnvironment['registration']>(async () => registration)
  }

  permission(): NotificationPermission {
    return this.notificationPermission
  }

  locale(): string {
    return 'zh-CN'
  }
}

function fakeApi(device: WebPushDeviceView | undefined) {
  const status: WebPushStatus = device === undefined
    ? { publicKey: HOST_KEY, deviceCount: 0, decisions: true }
    : { publicKey: HOST_KEY, device, deviceCount: 1, decisions: true }
  return {
    status: vi.fn<WebPushApi['status']>(async () => ok(status)),
    register: vi.fn<WebPushApi['register']>(async () => ok(DEVICE)),
    update: vi.fn<WebPushApi['update']>(async (_endpoint, events) => ok({ ...DEVICE, events })),
    unregister: vi.fn<WebPushApi['unregister']>(async () => ok(undefined)),
    test: vi.fn<WebPushApi['test']>(async () => ok<WebPushTestResult>({ outcome: 'delivered' })),
  }
}

/**
 * A controller over fake browser and Host faces.
 * @param options.current - the subscription the browser already holds.
 * @param options.device - the Host's registration for that subscription.
 */
function setup(options: { current?: PushSubscriptionLike; device?: WebPushDeviceView } = {}) {
  const pushRegistration = registration(options.current ?? null)
  const environment = new FakeEnvironment(pushRegistration)
  const api = fakeApi(options.device)
  const controller = new PushDeviceController(api, environment)
  return { api, environment, pushRegistration, controller, state: (): DeviceState => controller.state.getSnapshot() }
}

/** Wait until the operation the controller runs without a returned promise, `enable`, has settled. */
async function settled(controller: PushDeviceController): Promise<void> {
  await vi.waitFor(() => { expect(controller.state.getSnapshot().busy).toBe(false) })
}

describe('loading this browser\'s state', () => {
  it('starts loading with nothing known', () => {
    const { state } = setup()
    expect(state()).toEqual({ phase: 'loading', device: undefined, busy: false, error: undefined, test: undefined, decisions: false })
  })

  it.each([
    ['install', 'install'],
    ['browser', 'unsupported'],
  ] as const)('reports a page that cannot subscribe for reason %s as %s without asking the Host', async (reason, phase) => {
    const { api, environment, controller, state } = setup()
    environment.unsupported = reason
    await controller.load()
    expect(state()).toEqual({ phase, device: undefined, busy: false, error: undefined, test: undefined, decisions: false })
    expect(environment.registration).not.toHaveBeenCalled()
    expect(api.status).not.toHaveBeenCalled()
  })

  it('counts a page whose service worker never activates as unable to subscribe', async () => {
    const { api, environment, controller, state } = setup()
    environment.registration.mockResolvedValueOnce(undefined)
    await controller.load()
    expect(state()).toMatchObject({ phase: 'unsupported', busy: false, error: undefined })
    expect(api.status).not.toHaveBeenCalled()
  })

  it('marks the device busy while it reads the subscription and the Host registration', async () => {
    const { environment, controller, state } = setup()
    const worker = Promise.withResolvers<PushRegistration | undefined>()
    environment.registration.mockReturnValueOnce(worker.promise)
    const loading = controller.load()
    expect(state()).toMatchObject({ phase: 'loading', busy: true })
    worker.resolve(registration(null))
    await loading
    expect(state()).toMatchObject({ phase: 'off', busy: false })
  })

  it('shows notifications off when the browser holds no subscription', async () => {
    const { api, controller, state } = setup()
    await controller.load()
    expect(api.status).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(state()).toEqual({ phase: 'off', device: undefined, busy: false, error: undefined, test: undefined, decisions: true })
  })

  it('shows notifications on when the browser subscription is registered and notifications are allowed', async () => {
    const { api, controller, state } = setup({ current: subscription(), device: DEVICE })
    await controller.load()
    expect(api.status).toHaveBeenCalledExactlyOnceWith(ENDPOINT)
    expect(state()).toEqual({ phase: 'on', device: DEVICE, busy: false, error: undefined, test: undefined, decisions: true })
  })

  it.each([
    ['the Host has no registration for the subscription', 'granted', undefined],
    ['the permission was never granted', 'default', DEVICE],
  ] as const)('shows notifications off when %s', async (_case, permission, device) => {
    const { environment, controller, state } = setup({ current: subscription(), ...device === undefined ? {} : { device } })
    environment.notificationPermission = permission
    await controller.load()
    expect(state()).toMatchObject({ phase: 'off', device: undefined, busy: false })
  })

  it('shows notifications blocked when the permission is denied, even with a registration', async () => {
    const { environment, controller, state } = setup({ current: subscription(), device: DEVICE })
    environment.notificationPermission = 'denied'
    await controller.load()
    expect(state()).toEqual({ phase: 'blocked', device: undefined, busy: false, error: undefined, test: undefined, decisions: true })
  })

  it.each([true, false])('reports whether the Host keeps a decision store (%s)', async (decisions) => {
    const { api, controller, state } = setup()
    api.status.mockResolvedValueOnce(ok({ publicKey: HOST_KEY, deviceCount: 0, decisions }))
    await controller.load()
    expect(state()).toMatchObject({ phase: 'off', busy: false, decisions })
  })

  it.each([
    ['the service worker lookup fails', (context: ReturnType<typeof setup>) => {
      context.environment.registration.mockRejectedValueOnce(new DOMException('The operation is insecure.', 'SecurityError'))
    }, 'The operation is insecure.'],
    ['the subscription cannot be read', (context: ReturnType<typeof setup>) => {
      context.pushRegistration.pushManager.getSubscription.mockRejectedValueOnce(new Error('push service unavailable'))
    }, 'push service unavailable'],
    ['the Host refuses the status request', (context: ReturnType<typeof setup>) => {
      context.api.status.mockResolvedValueOnce(refused('web-push: the Host is shutting down'))
    }, 'web-push: the Host is shutting down'],
    ['the Remote call rejects with a non-error value', (context: ReturnType<typeof setup>) => {
      context.api.status.mockRejectedValueOnce('connection reset')
    }, 'connection reset'],
  ])('reports a failed load when %s and clears it on the next load', async (_case, fail, reason) => {
    const context = setup()
    fail(context)
    await context.controller.load()
    expect(context.state()).toEqual({ phase: 'off', device: undefined, busy: false, error: { operation: 'load', reason }, test: undefined, decisions: false })
    const reloading = context.controller.load()
    expect(context.state()).toMatchObject({ busy: true, error: undefined })
    await reloading
    expect(context.state()).toMatchObject({ phase: 'off', busy: false, error: undefined })
  })
})

describe('turning notifications on', () => {
  it('subscribes inside the tap, then registers every kind but finished turns and sends a test notification', async () => {
    const { api, controller, pushRegistration, state } = setup()
    await controller.load()
    controller.enable()
    expect(pushRegistration.pushManager.subscribe)
      .toHaveBeenCalledExactlyOnceWith({ userVisibleOnly: true, applicationServerKey: HOST_KEY_BYTES })
    expect(state()).toMatchObject({ phase: 'off', busy: true })
    expect(api.register).not.toHaveBeenCalled()
    await settled(controller)
    expect(api.register).toHaveBeenCalledExactlyOnceWith({
      subscription: { endpoint: ENDPOINT, keys: KEYS }, maxActions: 2, locale: 'zh-CN', label: 'Android Chrome', scope: SCOPE, events: NEW_DEVICE_KINDS,
    })
    expect(api.test).toHaveBeenCalledExactlyOnceWith(ENDPOINT)
    expect(state()).toEqual({ phase: 'on', device: DEVICE, busy: false, error: undefined, test: { outcome: 'sent' }, decisions: true })
  })

  it('leaves progress alerts off for a browser without notification buttons', async () => {
    const { api, environment, controller } = setup()
    environment.maxActions = 0
    await controller.load()
    controller.enable()
    await settled(controller)
    expect(api.register).toHaveBeenCalledWith(expect.objectContaining({ maxActions: 0, events: { ...NEW_DEVICE_KINDS, progress: false } }))
  })

  it.each([65, 3, 1])('passes subscribe the %i key bytes the Host sent as unpadded base64url', async (length) => {
    const bytes = keyBytes(length)
    const key = base64url(bytes)
    expect(key).toMatch(/^[\w-]+$/)
    const { api, controller, pushRegistration } = setup()
    api.status.mockResolvedValueOnce(ok({ publicKey: key, deviceCount: 0, decisions: true }))
    await controller.load()
    controller.enable()
    expect(pushRegistration.pushManager.subscribe).toHaveBeenCalledExactlyOnceWith({ userVisibleOnly: true, applicationServerKey: bytes })
    await settled(controller)
  })

  it('removes a subscription made with another Host key and subscribes again', async () => {
    const stale = subscription('https://push.example/send/stale')
    const fresh = subscription('https://push.example/send/fresh')
    const { api, controller, pushRegistration, state } = setup()
    await controller.load()
    pushRegistration.pushManager.subscribe
      .mockRejectedValueOnce(new DOMException('A subscription with a different applicationServerKey already exists.', 'InvalidStateError'))
      .mockResolvedValueOnce(fresh)
    pushRegistration.pushManager.getSubscription.mockResolvedValueOnce(stale)
    controller.enable()
    await settled(controller)
    const { subscribe } = pushRegistration.pushManager
    expect(subscribe).toHaveBeenCalledTimes(2)
    const [first, retried] = subscribe.mock.calls.map(([options]) => options)
    expect(first).toEqual({ userVisibleOnly: true, applicationServerKey: HOST_KEY_BYTES })
    expect(retried).toBe(first)
    expect(stale.unsubscribe).toHaveBeenCalledOnce()
    const [, retry] = subscribe.mock.invocationCallOrder
    expect(stale.unsubscribe.mock.invocationCallOrder[0]).toBeLessThan(retry ?? 0)
    expect(api.register).toHaveBeenCalledWith(expect.objectContaining({ subscription: { endpoint: fresh.endpoint, keys: KEYS } }))
    expect(api.test).toHaveBeenCalledExactlyOnceWith(fresh.endpoint)
    expect(state()).toMatchObject({ phase: 'on', device: DEVICE, error: undefined })
  })

  it('subscribes again when the conflicting subscription is already gone', async () => {
    const { controller, pushRegistration, state } = setup()
    await controller.load()
    pushRegistration.pushManager.subscribe.mockRejectedValueOnce(new DOMException('Subscription conflict', 'InvalidStateError'))
    controller.enable()
    await settled(controller)
    expect(pushRegistration.pushManager.subscribe).toHaveBeenCalledTimes(2)
    expect(state().phase).toBe('on')
  })

  it('reports a malformed Host key without subscribing, and subscribes once the Host sends a valid key', async () => {
    const { api, controller, pushRegistration, state } = setup()
    api.status.mockResolvedValueOnce(ok({ publicKey: 'BKey!', deviceCount: 0, decisions: true }))
    await controller.load()
    expect(() => { controller.enable() }).not.toThrow()
    expect(pushRegistration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ phase: 'off', busy: false, error: { operation: 'enable' } })
    expect(state().error?.reason).toMatch(/\S/)
    await controller.load()
    controller.enable()
    await settled(controller)
    expect(state()).toMatchObject({ phase: 'on', error: undefined })
  })

  it.each([
    ['an error', new TypeError('Failed to execute \'subscribe\' on \'PushManager\': Illegal invocation'),
      'Failed to execute \'subscribe\' on \'PushManager\': Illegal invocation'],
    ['a non-error value', 'push unavailable', 'push unavailable'],
  ])('reports %s thrown synchronously by subscribe as a failed enable', async (_case, failure, reason) => {
    const { api, controller, pushRegistration, state } = setup()
    await controller.load()
    pushRegistration.pushManager.subscribe.mockImplementationOnce(() => { throw failure })
    expect(() => { controller.enable() }).not.toThrow()
    await settled(controller)
    expect(api.register).not.toHaveBeenCalled()
    expect(state()).toEqual({ phase: 'off', device: undefined, busy: false, error: { operation: 'enable', reason }, test: undefined, decisions: true })
  })

  it('retries a subscription conflict that subscribe throws synchronously', async () => {
    const { controller, pushRegistration, state } = setup()
    await controller.load()
    pushRegistration.pushManager.subscribe.mockImplementationOnce(() => {
      throw new DOMException('Subscription conflict', 'InvalidStateError')
    })
    controller.enable()
    await settled(controller)
    expect(pushRegistration.pushManager.subscribe).toHaveBeenCalledTimes(2)
    expect(state()).toMatchObject({ phase: 'on', error: undefined })
  })

  it.each([
    ['a push service refusal', new DOMException('Registration failed - push service error', 'AbortError'), 'Registration failed - push service error'],
    ['a script error', new TypeError('applicationServerKey is not valid'), 'applicationServerKey is not valid'],
    ['a non-error rejection', 'push unavailable', 'push unavailable'],
  ])('leaves notifications off and reports %s without subscribing again', async (_case, failure, reason) => {
    const { api, controller, pushRegistration, state } = setup()
    await controller.load()
    pushRegistration.pushManager.subscribe.mockRejectedValueOnce(failure)
    controller.enable()
    await settled(controller)
    expect(pushRegistration.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(pushRegistration.pushManager.getSubscription).toHaveBeenCalledOnce()
    expect(api.register).not.toHaveBeenCalled()
    expect(state()).toEqual({ phase: 'off', device: undefined, busy: false, error: { operation: 'enable', reason }, test: undefined, decisions: true })
  })

  it('shows notifications blocked without an error when the permission prompt is refused', async () => {
    const { environment, controller, pushRegistration, state } = setup()
    await controller.load()
    pushRegistration.pushManager.subscribe.mockImplementationOnce(async () => {
      environment.notificationPermission = 'denied'
      throw new DOMException('Registration failed - permission denied', 'NotAllowedError')
    })
    controller.enable()
    await settled(controller)
    expect(state()).toEqual({ phase: 'blocked', device: undefined, busy: false, error: undefined, test: undefined, decisions: true })
  })

  it.each([
    ['no keys', null],
    ['no public key', { auth: KEYS.auth }],
    ['no authentication secret', { p256dh: KEYS.p256dh }],
  ])('refuses a browser subscription with %s', async (_case, keys) => {
    const { api, controller, pushRegistration, state } = setup()
    await controller.load()
    pushRegistration.pushManager.subscribe.mockResolvedValueOnce(subscription(ENDPOINT, keys))
    controller.enable()
    await settled(controller)
    expect(api.register).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ phase: 'off', error: { operation: 'enable', reason: 'the browser returned a subscription without keys' } })
  })

  it('keeps no subscription when the Host refuses the registration, then succeeds on the next tap', async () => {
    const created = subscription()
    const { api, controller, pushRegistration, state } = setup()
    pushRegistration.pushManager.subscribe.mockResolvedValue(created)
    await controller.load()
    const reason = 'web-push: subscription.keys.p256dh is not a P-256 point'
    api.register.mockResolvedValueOnce({ ok: false, error: new RemoteError('web-push/invalid-request', reason, { field: 'subscription.keys.p256dh' }) })
    controller.enable()
    await settled(controller)
    expect(state()).toMatchObject({ phase: 'off', error: { operation: 'enable', reason } })
    await controller.sendTest()
    await controller.disable()
    expect(api.test).not.toHaveBeenCalled()
    expect(api.unregister).not.toHaveBeenCalled()
    expect(created.unsubscribe).not.toHaveBeenCalled()
    controller.enable()
    expect(state()).toMatchObject({ busy: true, error: undefined })
    await settled(controller)
    expect(state()).toMatchObject({ phase: 'on', error: undefined, test: { outcome: 'sent' } })
    expect(api.test).toHaveBeenCalledExactlyOnceWith(ENDPOINT)
  })

  it('ignores the tap before the Host key is known and while another operation runs', async () => {
    const { api, controller, pushRegistration } = setup()
    controller.enable()
    api.status.mockResolvedValueOnce(refused('web-push: the Host is shutting down'))
    await controller.load()
    controller.enable()
    expect(pushRegistration.pushManager.subscribe).not.toHaveBeenCalled()
    await controller.load()
    const registering = Promise.withResolvers<RemoteResult<WebPushDeviceView>>()
    api.register.mockReturnValueOnce(registering.promise)
    controller.enable()
    controller.enable()
    expect(pushRegistration.pushManager.subscribe).toHaveBeenCalledOnce()
    registering.resolve(ok(DEVICE))
    await settled(controller)
    expect(api.register).toHaveBeenCalledOnce()
  })
})

describe('alert kinds and test notifications', () => {
  async function on() {
    const context = setup({ current: subscription(), device: DEVICE })
    await context.controller.load()
    return context
  }

  it('saves one alert kind for this browser and shows the Host\'s answer', async () => {
    const { api, controller, state } = await on()
    const saving = Promise.withResolvers<RemoteResult<WebPushDeviceView>>()
    api.update.mockReturnValueOnce(saving.promise)
    const change = controller.setEvent('progress', false)
    expect(state()).toMatchObject({ busy: true, error: undefined })
    await controller.setEvent('finished', false)
    expect(api.update).toHaveBeenCalledExactlyOnceWith(ENDPOINT, { ...EVERY_KIND, progress: false })
    const updated = { ...DEVICE, events: { ...EVERY_KIND, progress: false } }
    saving.resolve(ok(updated))
    await change
    expect(state()).toEqual({ phase: 'on', device: updated, busy: false, error: undefined, test: undefined, decisions: true })
  })

  it.each([
    ['the Host refuses it', (api: ReturnType<typeof fakeApi>) => { api.update.mockResolvedValueOnce(refused('web-push: no device is registered for this subscription')) },
      'web-push: no device is registered for this subscription'],
    ['the Remote call rejects', (api: ReturnType<typeof fakeApi>) => { api.update.mockRejectedValueOnce(new Error('connection lost')) }, 'connection lost'],
  ])('keeps the saved alert kinds when %s', async (_case, fail, reason) => {
    const { api, controller, state } = await on()
    fail(api)
    await controller.setEvent('question', false)
    expect(state()).toMatchObject({ phase: 'on', device: DEVICE, busy: false, error: { operation: 'update', reason } })
  })

  it('ignores alert kind changes while notifications are off', async () => {
    const { api, controller } = setup()
    await controller.load()
    await controller.setEvent('finished', false)
    expect(api.update).not.toHaveBeenCalled()
  })

  it('reports a delivered test notification as sent and ignores another request while it runs', async () => {
    const { api, controller, state } = await on()
    const sending = Promise.withResolvers<RemoteResult<WebPushTestResult>>()
    api.test.mockReturnValueOnce(sending.promise)
    const test = controller.sendTest()
    expect(state()).toMatchObject({ busy: true, test: undefined })
    await controller.sendTest()
    expect(api.test).toHaveBeenCalledExactlyOnceWith(ENDPOINT)
    sending.resolve(ok<WebPushTestResult>({ outcome: 'delivered' }))
    await test
    expect(state()).toMatchObject({ busy: false, test: { outcome: 'sent' } })
  })

  it('shows the failure the push service reported for a test notification', async () => {
    const { api, controller, state } = await on()
    const failure = { at: 1_764_633_600_000, status: 410, reason: 'push subscription has unsubscribed or expired' }
    api.test.mockResolvedValueOnce(ok<WebPushTestResult>({ outcome: 'failed', failure }))
    await controller.sendTest()
    expect(state()).toMatchObject({ phase: 'on', busy: false, error: undefined, test: { outcome: 'failed', failure } })
  })

  it.each([
    ['the Host refuses it', (api: ReturnType<typeof fakeApi>) => { api.test.mockResolvedValueOnce(refused('web-push: no device is registered for this subscription')) },
      'web-push: no device is registered for this subscription'],
    ['the Remote call rejects', (api: ReturnType<typeof fakeApi>) => { api.test.mockRejectedValueOnce(new Error('connection lost')) }, 'connection lost'],
  ])('reports a test notification as not delivered when %s', async (_case, fail, reason) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_764_640_000_000)
    const { api, controller, state } = await on()
    fail(api)
    await controller.sendTest()
    expect(state()).toMatchObject({ busy: false, error: undefined, test: { outcome: 'failed', failure: { at: 1_764_640_000_000, reason } } })
  })
})

describe('turning notifications off', () => {
  it('unregisters this browser, shows notifications off at once, removes the subscription, and then ignores further requests', async () => {
    const current = subscription()
    const { api, controller, state } = setup({ current, device: DEVICE })
    await controller.load()
    await controller.sendTest()
    const unregistering = Promise.withResolvers<RemoteResult<void>>()
    api.unregister.mockReturnValueOnce(unregistering.promise)
    const unsubscribing = Promise.withResolvers<boolean>()
    current.unsubscribe.mockReturnValueOnce(unsubscribing.promise)
    const disabling = controller.disable()
    expect(state()).toMatchObject({ phase: 'on', busy: true, error: undefined, test: undefined })
    await controller.disable()
    expect(api.unregister).toHaveBeenCalledExactlyOnceWith(ENDPOINT)
    expect(current.unsubscribe).not.toHaveBeenCalled()
    unregistering.resolve(ok(undefined))
    await vi.waitFor(() => { expect(current.unsubscribe).toHaveBeenCalledOnce() })
    expect(state()).toEqual({ phase: 'off', device: undefined, busy: true, error: undefined, test: undefined, decisions: true })
    unsubscribing.resolve(true)
    await disabling
    expect(state()).toEqual({ phase: 'off', device: undefined, busy: false, error: undefined, test: undefined, decisions: true })
    await controller.disable()
    await controller.sendTest()
    await controller.setEvent('finished', false)
    expect(api.unregister).toHaveBeenCalledOnce()
    expect(api.test).toHaveBeenCalledOnce()
    expect(api.update).not.toHaveBeenCalled()
  })

  it.each([
    ['refuses it', (api: ReturnType<typeof fakeApi>) => { api.unregister.mockResolvedValueOnce(refused('web-push: the Host is shutting down')) },
      'web-push: the Host is shutting down'],
    ['cannot be reached', (api: ReturnType<typeof fakeApi>) => { api.unregister.mockRejectedValueOnce(new Error('connection lost')) }, 'connection lost'],
  ])('keeps notifications on and the subscription when the Host %s, and turns them off on the next try', async (_case, fail, reason) => {
    const current = subscription()
    const { api, controller, state } = setup({ current, device: DEVICE })
    await controller.load()
    fail(api)
    await controller.disable()
    expect(current.unsubscribe).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ phase: 'on', device: DEVICE, busy: false, error: { operation: 'disable', reason } })
    await controller.disable()
    expect(api.unregister).toHaveBeenCalledTimes(2)
    expect(current.unsubscribe).toHaveBeenCalledOnce()
    expect(state()).toMatchObject({ phase: 'off', device: undefined, error: undefined })
  })

  it('shows notifications off and reports the browser failure when the Host unregistered but the subscription stays', async () => {
    const current = subscription()
    const { api, controller, state } = setup({ current, device: DEVICE })
    await controller.load()
    current.unsubscribe.mockRejectedValueOnce(new DOMException('Unsubscription failed', 'InvalidStateError'))
    await controller.disable()
    expect(state()).toEqual({
      phase: 'off', device: undefined, busy: false, error: { operation: 'disable', reason: 'Unsubscription failed' }, test: undefined, decisions: true,
    })
    await controller.disable()
    await controller.sendTest()
    expect(api.unregister).toHaveBeenCalledOnce()
    expect(current.unsubscribe).toHaveBeenCalledOnce()
    expect(api.test).not.toHaveBeenCalled()
  })
})

it('stops publishing results of operations still in flight once disposed', async () => {
  const { api, environment, controller, state } = setup()
  const worker = Promise.withResolvers<PushRegistration | undefined>()
  environment.registration.mockReturnValueOnce(worker.promise)
  const changes = vi.fn()
  const unsubscribe = controller.state.subscribe(changes)
  const loading = controller.load()
  const busy = state()
  expect(busy).toMatchObject({ phase: 'loading', busy: true })
  controller.dispose()
  worker.resolve(registration(null))
  await loading
  expect(api.status).toHaveBeenCalledOnce()
  expect(state()).toBe(busy)
  expect(changes).toHaveBeenCalledOnce()
  unsubscribe()
})
