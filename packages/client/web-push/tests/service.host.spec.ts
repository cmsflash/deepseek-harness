/** The Web Push service: VAPID keys, browser registrations, encrypted delivery to push services, and answers from buttons. */
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebPushService, { type Config } from '../src/index.ts'
import { generateVapidKeys, MAX_PUSH_PAYLOAD_BYTES } from '../src/protocol.ts'
import { deviceIdOf, VAPID_KEY, webPushDomain } from '../src/store.ts'
import type { WebPushEventPreferences, WebPushInteractionId, WebPushRegisterRequest } from '../src/types.ts'

const START = Date.parse('2026-12-01T20:00:00Z')
const allEvents: WebPushEventPreferences = {
  decision: true, answer: true, finished: true, failed: true, question: true, approval: true, progress: true,
}

/** One request the Host sent to a push service. */
interface PushRequest {
  readonly url: string
  readonly headers: Headers
  readonly body: Uint8Array
  readonly signal: AbortSignal | undefined
}

/** A subscribed browser: its push subscription keys and the registration it sends. */
interface Browser {
  readonly endpoint: string
  readonly keys: ECDH
  readonly auth: string
  readonly request: WebPushRegisterRequest
}

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function fcm(name: string): string {
  return `https://fcm.googleapis.com/fcm/send/${name}`
}

function apple(name: string): string {
  return `https://web.push.apple.com/${name}`
}

function browser(endpoint: string, overrides: Partial<Omit<WebPushRegisterRequest, 'subscription'>> = {}): Browser {
  const keys = createECDH('prime256v1')
  keys.generateKeys()
  const auth = randomBytes(16).toString('base64url')
  return {
    endpoint,
    keys,
    auth,
    request: {
      subscription: { endpoint, keys: { p256dh: keys.getPublicKey().toString('base64url'), auth } },
      maxActions: 2,
      locale: 'en-US',
      label: 'Pixel 9',
      scope: 'https://dsh.example.net/',
      events: allEvents,
      ...overrides,
    },
  }
}

type PushAnswer = (request: PushRequest) => Response | Promise<Response>

const accepted: PushAnswer = () => new Response(null, { status: 201 })

/** Answer every push request with `answer`, recording each request as it arrives. */
function pushService(answer: PushAnswer = accepted): PushRequest[] {
  const requests: PushRequest[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = init?.body
    if (!(body instanceof Uint8Array)) throw new TypeError('a push request carries its encrypted bytes')
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const request: PushRequest = { url, headers: new Headers(init?.headers), body, signal: init?.signal ?? undefined }
    requests.push(request)
    return answer(request)
  })
  return requests
}

/** Never answers; fails with the abort reason once the request's signal aborts, as fetch does. */
async function untilAborted(request: PushRequest): Promise<Response> {
  const signal = request.signal
  if (signal === undefined) throw new Error('the push request carries no signal')
  if (!signal.aborted) await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
  throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason))
}

function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array | string, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
}

/** Decrypt one push body as the subscribed browser does (RFC 8291 section 3.4, RFC 8188 section 2). */
function plaintextOf(subscriber: Browser, request: PushRequest | undefined): Buffer {
  if (request === undefined) throw new Error('nothing was pushed')
  expect(request.url).toBe(subscriber.endpoint)
  const body = Buffer.from(request.body)
  const salt = body.subarray(0, 16)
  const senderKey = body.subarray(21, 21 + body.readUInt8(20))
  const record = body.subarray(21 + senderKey.length)
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), subscriber.keys.getPublicKey(), senderKey])
  const ikm = hkdf(Buffer.from(subscriber.auth, 'base64url'), subscriber.keys.computeSecret(senderKey), info, 32)
  const cek = hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16)
  const decipher = createDecipheriv('aes-128-gcm', cek, hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12))
  decipher.setAuthTag(record.subarray(-16))
  const plaintext = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()])
  expect(plaintext.at(-1)).toBe(0x02)
  return plaintext.subarray(0, -1)
}

function payloadOf(subscriber: Browser, request: PushRequest | undefined): unknown {
  return JSON.parse(plaintextOf(subscriber, request).toString('utf8'))
}

function vapidClaims(request: PushRequest | undefined): unknown {
  const match = /^vapid t=[\w-]+\.([\w-]+)\.[\w-]+, k=[\w-]+$/u.exec(request?.headers.get('authorization') ?? '')
  if (match?.[1] === undefined) throw new Error('the push request carries no VAPID token')
  return JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'))
}

function interactionIn(payload: unknown): WebPushInteractionId {
  if (typeof payload !== 'object' || payload === null || !('interaction' in payload) || typeof payload.interaction !== 'string') {
    throw new Error('the notification offers no buttons')
  }
  return brandString<WebPushInteractionId>(payload.interaction)
}

function thrown(action: () => unknown): unknown {
  try {
    action()
  } catch (error: unknown) {
    return error
  }
  throw new Error('nothing was thrown')
}

function warnings(ctx: Context): unknown[] {
  return ctx.logger.buffer.filter(message => message.type === 'warn').map((message): unknown => message.args[0])
}

function agentOf(session: Session): Agent {
  return { id: session.id, session } as Agent
}

/** A page answerer that fails once the forwarded request is withdrawn. */
function withdrawnPage(request: ApprovalRequestEvent): () => Promise<ApprovalOutcome> {
  return () => new Promise<ApprovalOutcome>((_resolve, reject) => {
    const signal = request.signal
    signal?.addEventListener('abort', () => { reject(new Error('the request was withdrawn', { cause: signal.reason })) }, { once: true })
  })
}

function unanswered<T>(): Promise<T> {
  return new Promise<T>(() => undefined)
}

function openDomain(ctx: Context) {
  const domain = ctx.storageDomain.get('web_push')
  if (domain === undefined) throw new Error('the web_push domain is not open')
  return domain
}

async function storageHost(directory?: string) {
  const root = directory ?? await mkdtemp(join(tmpdir(), 'dsh-web-push-'))
  if (directory === undefined) directories.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(SessionStore)
  return { ctx, root }
}

async function host(config: Config = {}, directory?: string) {
  const { ctx, root } = await storageHost(directory)
  const fiber = ctx.plugin(WebPushService, { quietMs: 0, interactionDelayMs: 0, ...config })
  await fiber
  return { ctx, root, fiber, service: ctx.webPush }
}

describe('status', () => {
  it('creates one VAPID key pair on first use and keeps it across restarts', async () => {
    const first = await host()
    const [created, concurrent] = await Promise.all([first.service.status(), first.service.status()])
    expect(created).toEqual({ publicKey: concurrent.publicKey, deviceCount: 0, decisions: false })
    expect(Buffer.from(created.publicKey, 'base64url')).toHaveLength(65)
    await first.ctx.fiber.dispose()
    const second = await host({}, first.root)
    expect(await second.service.status()).toEqual(created)
  })

  it('reports the registration of the asking browser and the number of registered browsers', async () => {
    const { service } = await host()
    const phone = browser(fcm('phone'))
    const device = await service.register(phone.request)
    await service.register(browser(fcm('laptop'), { maxActions: 0 }).request)
    const { publicKey } = await service.status()
    expect(await service.status(phone.endpoint)).toEqual({ publicKey, device, deviceCount: 2, decisions: false })
    expect(await service.status(fcm('unknown'))).toEqual({ publicKey, deviceCount: 2, decisions: false })
  })

  it('reports decision notifications available once a decision store is present', async () => {
    const { ctx, service } = await host()
    expect(await service.status()).toMatchObject({ decisions: false })
    const quiet = (signal: AbortSignal): AsyncIterable<unknown> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<unknown>>((resolve) => {
          signal.addEventListener('abort', () => { resolve({ done: true, value: undefined }) }, { once: true })
        }),
      }),
    })
    ctx.provide('decisions', { follow: quiet, item: () => Promise.resolve(null) })
    await vi.waitFor(async () => { expect(await service.status()).toMatchObject({ decisions: true }) })
  })

  it('refuses to start with a stored key pair whose halves do not belong together', async () => {
    const { ctx } = await storageHost()
    const domain = await ctx.storageDomain.open(webPushDomain)
    await domain.table('keys').put(VAPID_KEY, { publicKey: generateVapidKeys().publicKey, privateKey: generateVapidKeys().privateKey })
    await domain.close()
    await expect(ctx.plugin(WebPushService, {})).rejects.toThrow('VAPID public key does not belong to the VAPID private key')
    expect(ctx.storageDomain.get('web_push')).toBeUndefined()
  })
})

describe('registration', () => {
  it('registers a browser, keeping its first registration time and cutting its label', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    const { service } = await host()
    const phone = browser(fcm('phone'), { label: `  ${'L'.repeat(100)}  ` })
    const deviceId = deviceIdOf(phone.endpoint)
    expect(await service.register(phone.request)).toEqual({
      deviceId, label: `${'L'.repeat(79)}…`, maxActions: 2, events: allEvents, createdAt: START,
    })
    vi.setSystemTime(START + 60_000)
    const events = { ...allEvents, progress: false }
    expect(await service.register({ ...phone.request, maxActions: 1, label: 'Pixel', events })).toEqual({
      deviceId, label: 'Pixel', maxActions: 1, events, createdAt: START,
    })
    expect(await service.status()).toMatchObject({ deviceCount: 1 })
  })

  const phone = browser(fcm('phone'))
  const { keys } = phone.request.subscription
  const subscription = (change: Partial<WebPushRegisterRequest['subscription']['keys']> & { readonly endpoint?: string }) => ({
    ...phone.request,
    subscription: {
      endpoint: change.endpoint ?? phone.endpoint,
      keys: { p256dh: change.p256dh ?? keys.p256dh, auth: change.auth ?? keys.auth },
    },
  })

  const contact: Config = { subject: 'mailto:ops@example.com' }

  it.each<[string, string, WebPushRegisterRequest, Config]>([
    ['an http: endpoint', 'subscription.endpoint', subscription({ endpoint: 'http://fcm.googleapis.com/fcm/send/phone' }), {}],
    ['an endpoint that is not a URL', 'subscription.endpoint', subscription({ endpoint: 'fcm.googleapis.com/fcm/send/phone' }), {}],
    ['an endpoint longer than 2048 characters', 'subscription.endpoint', subscription({ endpoint: fcm('e'.repeat(2_048)) }), {}],
    ['a 64-byte p256dh', 'subscription.keys.p256dh', subscription({ p256dh: randomBytes(64).toString('base64url') }), {}],
    ['a padded p256dh', 'subscription.keys.p256dh', subscription({ p256dh: `${keys.p256dh}=` }), {}],
    ['a 15-byte auth secret', 'subscription.keys.auth', subscription({ auth: randomBytes(15).toString('base64url') }), {}],
    ['an empty auth secret', 'subscription.keys.auth', subscription({ auth: '' }), {}],
    ['negative maxActions', 'maxActions', { ...phone.request, maxActions: -1 }, {}],
    ['maxActions above 16', 'maxActions', { ...phone.request, maxActions: 17 }, {}],
    ['fractional maxActions', 'maxActions', { ...phone.request, maxActions: 1.5 }, {}],
    ['NaN maxActions', 'maxActions', { ...phone.request, maxActions: Number.NaN }, {}],
    ['a locale longer than 35 characters', 'locale', { ...phone.request, locale: `en-${'x'.repeat(33)}` }, {}],
    ['an http: scope without a configured contact', 'scope', { ...phone.request, scope: 'http://localhost:8216/' }, {}],
    ['a scope that is not a URL', 'scope', { ...phone.request, scope: 'dsh.example.net' }, {}],
    ['a scope longer than 2048 characters', 'scope', { ...phone.request, scope: `https://dsh.example.net/${'s'.repeat(2_048)}` }, {}],
    ['an ftp: scope with a configured contact', 'scope', { ...phone.request, scope: 'ftp://dsh.example.net/' }, contact],
    ['a scope that is not a URL with a configured contact', 'scope', { ...phone.request, scope: 'dsh.example.net' }, contact],
  ])('rejects %s naming the malformed field', async (_case, field, request, config) => {
    const { service } = await host(config)
    const failure = await service.register(request).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(RemoteError)
    expect(failure).toMatchObject({ code: 'web-push/invalid-request', details: { field } })
    expect(await service.status()).toMatchObject({ deviceCount: 0 })
  })

  it('changes the alert kinds of a registered browser and drops other fields', async () => {
    const { service } = await host()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const requested = { ...allEvents, finished: false, progress: false, sound: true }
    const expected = { ...allEvents, finished: false, progress: false }
    expect((await service.update(phone.endpoint, requested)).events).toStrictEqual(expected)
    expect((await service.status(phone.endpoint)).device?.events).toStrictEqual(expected)
    await expect(service.update(fcm('unknown'), allEvents)).rejects.toMatchObject({ code: 'web-push/not-registered' })
  })

  it('forgets an unregistered browser and treats an unknown endpoint as unregistered', async () => {
    const { service } = await host()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    await service.unregister(phone.endpoint)
    await expect(service.unregister(fcm('unknown'))).resolves.toBeUndefined()
    expect(await service.status(phone.endpoint)).not.toHaveProperty('device')
    expect(await service.status()).toMatchObject({ deviceCount: 0 })
  })
})

describe('test notifications', () => {
  it('delivers an encrypted test notification in the browser language and records the delivery', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    const requests = pushService()
    const { service } = await host()
    const phone = browser(fcm('phone'), { locale: 'de-DE' })
    await service.register(phone.request)
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'delivered' })
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'delivered' })
    expect(requests.map(request => [request.headers.get('ttl'), request.headers.get('urgency')])).toEqual([['60', 'high'], ['60', 'high']])
    expect(payloadOf(phone, requests[0])).toEqual({
      v: 1, type: 'show', tag: 'dsh:test', title: 'Benachrichtigungen sind aktiviert',
      body: 'Thread-Benachrichtigungen dieses Hosts erscheinen auf diesem Gerät.', timestamp: START, silent: false, renotify: true,
    })
    expect((await service.status(phone.endpoint)).device).toMatchObject({ deliveredAt: START })
  })

  it('reports a rejected test notification and shows the failure until a delivery succeeds', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    let status = 500
    pushService(() => new Response('Internal Server Error', { status }))
    const { ctx, service } = await host()
    const phone = browser(fcm('phone'))
    const { deviceId } = await service.register(phone.request)
    const failure = { at: START, status: 500, reason: 'Internal Server Error' }
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'failed', failure })
    expect((await service.status(phone.endpoint)).device).toMatchObject({ failure })
    expect(warnings(ctx)).toEqual([`web-push: device ${deviceId} (fcm.googleapis.com): failed 500: Internal Server Error`])
    status = 201
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'delivered' })
    const { device } = await service.status(phone.endpoint)
    expect(device).toMatchObject({ deliveredAt: START })
    expect(device).not.toHaveProperty('failure')
  })

  it('reports a push service that cannot be reached without a status', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    pushService(() => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND fcm.googleapis.com') }) })
    const { ctx, service } = await host()
    const phone = browser(fcm('phone'))
    const { deviceId } = await service.register(phone.request)
    const reason = 'fetch failed: getaddrinfo ENOTFOUND fcm.googleapis.com'
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'failed', failure: { at: START, reason } })
    expect(warnings(ctx)).toEqual([`web-push: device ${deviceId} (fcm.googleapis.com): failed: ${reason}`])
  })

  it.each([404, 410])('forgets a browser whose subscription the push service answers %i for', async (status) => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    pushService(() => new Response('push subscription has unsubscribed or expired.', { status }))
    const { service } = await host()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'failed', failure: { at: START, status, reason: 'gone' } })
    expect(await service.status(phone.endpoint)).not.toHaveProperty('device')
    expect(await service.status()).toMatchObject({ deviceCount: 0 })
  })

  it('keeps a gone browser registered and warns when forgetting it fails', async () => {
    pushService(() => new Response(null, { status: 410 }))
    const { ctx, service } = await host()
    const phone = browser(fcm('phone'))
    const { deviceId } = await service.register(phone.request)
    vi.spyOn(openDomain(ctx).table('devices'), 'delete').mockRejectedValueOnce(new Error('disk full'))
    expect(await service.test(phone.endpoint)).toMatchObject({ outcome: 'failed', failure: { status: 410, reason: 'gone' } })
    expect(await service.status(phone.endpoint)).toHaveProperty('device')
    expect(warnings(ctx)).toContain(`web-push: forgetting device ${deviceId} failed: Error: disk full`)
  })

  it('creates the key pair again after storing it failed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    const requests = pushService()
    const { ctx, service } = await host()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    vi.spyOn(openDomain(ctx).table('keys'), 'put').mockRejectedValueOnce('disk full')
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'failed', failure: { at: START, reason: 'disk full' } })
    expect(requests).toHaveLength(0)
    expect(await service.test(phone.endpoint)).toEqual({ outcome: 'delivered' })
    const { publicKey } = await service.status()
    expect(requests[0]?.headers.get('authorization')).toContain(`, k=${publicKey}`)
  })

  it('refuses a test notification for an unregistered browser', async () => {
    const { service } = await host()
    await expect(service.test(fcm('unknown'))).rejects.toMatchObject({ code: 'web-push/not-registered' })
  })
})

describe('VAPID subject', () => {
  it('names the configured contact, also for an app served over http', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    const requests = pushService()
    const { service } = await host({ subject: 'mailto:ops@example.com' })
    const phone = browser(fcm('phone'), { scope: 'http://localhost:8216/' })
    await service.register(phone.request)
    await service.test(phone.endpoint)
    expect(vapidClaims(requests[0])).toEqual({ aud: 'https://fcm.googleapis.com', exp: START / 1_000 + 12 * 3_600, sub: 'mailto:ops@example.com' })
  })

  it('names the origin of the app that registered the browser when no contact is configured', async () => {
    const requests = pushService()
    const { service } = await host()
    const phone = browser(fcm('phone'), { scope: 'https://dsh.example.net/app/' })
    await service.register(phone.request)
    await service.test(phone.endpoint)
    expect(vapidClaims(requests[0])).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'https://dsh.example.net' })
  })
})

describe('alerts', () => {
  it('delivers a finished turn alert with the configured lifetime', async () => {
    const requests = pushService()
    const { ctx, service } = await host({ alertTtlSeconds: 600 })
    await service.status()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    expect([requests[0]?.headers.get('ttl'), requests[0]?.headers.get('urgency')]).toEqual(['600', 'high'])
    expect(payloadOf(phone, requests[0])).toMatchObject({
      v: 1, type: 'show', tag: 'dsh:thread', sessionId: 'thread', title: 'Finished · Untitled thread', body: 'The turn ended.',
    })
  })

  it('shortens a body that does not fit one push record', async () => {
    const requests = pushService()
    const { ctx, service } = await host()
    await service.status()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const session = ctx.sessions.create(SessionId('thread'))
    void ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'x'.repeat(5_000) }, unanswered)
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    expect(plaintextOf(phone, requests[0]).byteLength).toBeLessThanOrEqual(MAX_PUSH_PAYLOAD_BYTES)
    expect(payloadOf(phone, requests[0])).toMatchObject({ title: 'Approval needed · Untitled thread', body: `Allow ${'x'.repeat(2_496)}…` })
  })

  it('records an alert that cannot fit one push record as a failed delivery', async () => {
    const requests = pushService()
    const { ctx, service } = await host()
    await service.status()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const session = ctx.sessions.create(SessionId('s'.repeat(2_500)))
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.waitFor(async () => { expect((await service.status(phone.endpoint)).device).toHaveProperty('failure') })
    const { device } = await service.status(phone.endpoint)
    expect(device?.failure?.reason).toMatch(/^Push payload is \d+ bytes; one record carries at most 3993$/u)
    expect(requests).toHaveLength(0)
  })

  it('sends Apple devices declarative notifications that open the thread', async () => {
    const requests = pushService()
    const { ctx, service } = await host()
    const iphone = browser(apple('iphone'), { scope: 'https://dsh.example.net/app/' })
    expect(await service.register(iphone.request)).toMatchObject({ maxActions: 0 })
    await service.test(iphone.endpoint)
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
    await vi.waitFor(() => { expect(requests).toHaveLength(2) })
    expect(requests.map(request => payloadOf(iphone, request))).toEqual([
      {
        web_push: 8030,
        notification: {
          title: 'Notifications are on', body: 'Notifications about this Host’s threads will appear on this device.',
          navigate: 'https://dsh.example.net/app/', tag: 'dsh:test', silent: false,
        },
      },
      {
        web_push: 8030,
        notification: {
          title: 'Failed · Untitled thread', body: 'Stopped at the output limit.',
          navigate: 'https://dsh.example.net/app/?session=thread', tag: 'dsh:thread', silent: false,
        },
      },
    ])
  })

  it('records a close message to an Apple device stored with buttons as a failure without sending it', async () => {
    const requests = pushService()
    const { ctx } = await storageHost()
    const iphone = browser(apple('iphone'))
    const stored = await ctx.storageDomain.open(webPushDomain)
    const { subscription: { keys }, ...registration } = iphone.request
    await stored.table('devices').put(deviceIdOf(iphone.endpoint), {
      ...registration, endpoint: iphone.endpoint, p256dh: keys.p256dh, auth: keys.auth, createdAt: START, updatedAt: START,
    })
    await stored.close()
    await ctx.plugin(WebPushService, { interactionDelayMs: 0 })
    const service = ctx.webPush
    await service.status()
    const page = Promise.withResolvers<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }, () => page.promise)
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    page.resolve('allowed-once')
    await expect(outcome).resolves.toBe('allowed-once')
    const reason = 'web-push: a declarative push service cannot close a notification'
    await vi.waitFor(async () => { expect((await service.status(iphone.endpoint)).device).toMatchObject({ failure: { reason } }) })
    expect((await service.status(iphone.endpoint)).device?.failure).not.toHaveProperty('status')
    expect(requests).toHaveLength(1)
  })

  it('answers an approval from a notification button and closes it on the other browsers', async () => {
    const requests = pushService()
    const { ctx, service } = await host()
    await service.status()
    const phone = browser(fcm('phone'))
    const tablet = browser(fcm('tablet'))
    await service.register(phone.request)
    await service.register(tablet.request)
    const request: ApprovalRequestEvent = { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }
    const outcome = ctx.waterfall('approval/request', request, withdrawnPage(request))
    await vi.waitFor(() => { expect(requests).toHaveLength(2) })
    const shown = requests.find(pushed => pushed.url === phone.endpoint)
    const interaction = interactionIn(payloadOf(phone, shown))
    const refused = thrown(() => service.answer(interaction, 'maybe', phone.endpoint))
    expect(refused).toBeInstanceOf(RemoteError)
    expect(refused).toMatchObject({ code: 'web-push/invalid-request', details: { field: 'action' } })
    expect(service.answer(interaction, 'allow', phone.endpoint)).toEqual({ outcome: 'answered' })
    await expect(outcome).resolves.toBe('allowed-once')
    await vi.waitFor(() => { expect(requests).toHaveLength(3) })
    expect(payloadOf(tablet, requests[2])).toEqual({ v: 1, type: 'close', tag: 'dsh:thread', interaction })
    expect(service.answer(interaction, 'allow')).toEqual({ outcome: 'gone' })
  })
})

describe('delivery queue', () => {
  it('replaces a queued progress update with a newer one while a delivery is in flight', async () => {
    vi.useFakeTimers({ now: START })
    const released = Promise.withResolvers<undefined>()
    const requests = pushService(async () => {
      if (requests.length === 1) await released.promise
      return new Response(null, { status: 201 })
    })
    const { ctx, service } = await host({ progressDelayMs: 0, progressIntervalMs: 5_000 })
    await service.status()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    void ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'bash' }, unanswered)
    for (const step of [2, 3]) {
      session.append('step/start', { turn: 1, step })
      await vi.advanceTimersByTimeAsync(5_000)
    }
    released.resolve(undefined)
    await vi.waitFor(() => { expect(requests).toHaveLength(3) })
    expect(requests.map(request => payloadOf(phone, request))).toMatchObject([
      { body: 'Step 1', silent: true },
      { body: 'Allow bash?', silent: false },
      { body: 'Step 3', silent: true },
    ])
  })

  it('drops the queued messages of a browser unregistered while a delivery is in flight', async () => {
    const released = Promise.withResolvers<undefined>()
    const requests = pushService(async () => {
      await released.promise
      return new Response(null, { status: 503 })
    })
    const { ctx, service } = await host()
    await service.status()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    for (const id of ['first', 'second']) {
      void ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId(id))), toolName: 'bash' }, unanswered)
    }
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    await service.unregister(phone.endpoint)
    released.resolve(undefined)
    // Everything after the push service answers runs in microtasks, so one macrotask turn lets the queue settle.
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(requests).toHaveLength(1)
    expect(warnings(ctx)).toEqual([])
    expect(await service.status(phone.endpoint)).not.toHaveProperty('device')
  })
})

describe('lifecycle', () => {
  it('aborts deliveries in flight and closes the domain when the plugin stops', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    const reached = Promise.withResolvers<undefined>()
    const requests = pushService((request) => {
      reached.resolve(undefined)
      return untilAborted(request)
    })
    const { ctx, fiber, service } = await host()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const result = service.test(phone.endpoint)
    await reached.promise
    await fiber.dispose()
    expect(requests[0]?.signal?.aborted).toBe(true)
    await expect(result).resolves.toEqual({ outcome: 'failed', failure: { at: START, reason: 'web-push: the plugin stopped' } })
    expect(ctx.storageDomain.get('web_push')).toBeUndefined()
  })

  it('refuses calls once the plugin stopped and reports pending answers as gone', async () => {
    const { fiber, service } = await host()
    await fiber.dispose()
    const closed = 'web-push: the web_push storage domain is not open'
    const phone = browser(fcm('phone'))
    await expect(service.status()).rejects.toThrow(closed)
    await expect(service.status()).rejects.toThrow(closed)
    await expect(service.register(phone.request)).rejects.toThrow(closed)
    await expect(service.update(phone.endpoint, allEvents)).rejects.toThrow(closed)
    await expect(service.unregister(phone.endpoint)).rejects.toThrow(closed)
    await expect(service.test(phone.endpoint)).rejects.toThrow(closed)
    expect(service.answer(brandString<WebPushInteractionId>('unknown'), 'allow', phone.endpoint)).toEqual({ outcome: 'gone' })
  })

  it('sends nothing more about a request answered after the plugin stopped', async () => {
    const requests = pushService()
    const { ctx, fiber, service } = await host()
    await service.status()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const page = Promise.withResolvers<ApprovalOutcome>()
    const outcome = ctx.waterfall('approval/request', { agent: agentOf(ctx.sessions.create(SessionId('thread'))), toolName: 'bash' }, () => page.promise)
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    await fiber.dispose()
    page.resolve('rejected')
    await expect(outcome).resolves.toBe('rejected')
    expect(requests).toHaveLength(1)
  })
})

describe('construction outside the Loader', () => {
  it('applies the documented defaults to an empty Config', async () => {
    vi.useFakeTimers({ now: START })
    const requests = pushService()
    const { ctx } = await storageHost()
    const service = new WebPushService(ctx, {})
    await service[Service.init]()
    await service.status()
    const phone = browser(fcm('phone'))
    await service.register(phone.request)
    const session = ctx.sessions.create(SessionId('thread'))
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(requests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(() => { expect(requests).toHaveLength(1) })
    expect(requests[0]?.headers.get('ttl')).toBe('86400')
    void ctx.waterfall('approval/request', { agent: agentOf(session), toolName: 'bash' }, unanswered)
    await vi.advanceTimersByTimeAsync(2_900)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => { expect(requests).toHaveLength(2) })
  })
})
