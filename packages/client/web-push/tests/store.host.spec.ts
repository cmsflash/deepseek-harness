/** The `web_push` storage domain: device identities and the stored records it reads back. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { afterEach, describe, expect, it } from 'vitest'
import { generateVapidKeys } from '../src/protocol.ts'
import { deviceIdOf, VAPID_KEY, webPushDomain, type WebPushDeviceRecord } from '../src/store.ts'

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function storage(): Promise<Context> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-push-store-'))
  directories.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  return ctx
}

const endpoint = 'https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bHPRgkF3JUikC4ENAHEeMrd41Zxv3hVZjC9KtT8OvPVGJ'

const device: WebPushDeviceRecord = {
  endpoint,
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  maxActions: 2,
  locale: 'en-US',
  label: 'Pixel 9',
  scope: 'https://dsh.example.net/',
  events: { decision: true, answer: true, finished: false, failed: true, question: true, approval: true, progress: false },
  createdAt: 1_796_000_000_000,
  updatedAt: 1_796_000_060_000,
}

describe('deviceIdOf', () => {
  it('derives a stable 22-character identity that does not contain the endpoint', () => {
    const id = deviceIdOf(endpoint)
    expect(id).toBe(deviceIdOf(endpoint))
    expect(id).toMatch(/^[\w-]{22}$/u)
    expect(endpoint).not.toContain(id)
    expect(deviceIdOf(`${endpoint}x`)).not.toBe(id)
  })
})

describe('webPushDomain', () => {
  it('reads back the stored key pair and devices', async () => {
    const ctx = await storage()
    const keys = generateVapidKeys()
    const written = await ctx.storageDomain.open(webPushDomain)
    await written.table('keys').put(VAPID_KEY, keys)
    await written.table('devices').put(deviceIdOf(endpoint), device)
    await written.close()
    const read = await ctx.storageDomain.open(webPushDomain)
    expect(read.table('keys').get(VAPID_KEY)).toEqual(keys)
    expect([...read.table('devices').entries()]).toEqual([[deviceIdOf(endpoint), device]])
    await read.close()
  })

  it.each<[string, Partial<WebPushDeviceRecord>]>([
    ['an http: endpoint', { endpoint: 'http://fcm.googleapis.com/fcm/send/x' }],
    ['a padded subscription key', { auth: 'BTBZMqHH6r4Tts7J_aSIgg==' }],
    ['a negative button count', { maxActions: -1 }],
    ['a scope that is not a web URL', { scope: 'file:///home/user/app/' }],
    ['a fractional registration time', { createdAt: 1.5 }],
  ])('refuses to load a device record with %s', async (_case, change) => {
    const ctx = await storage()
    const key = deviceIdOf(endpoint)
    const written = await ctx.storageDomain.open(webPushDomain)
    await written.table('devices').put(key, { ...device, ...change })
    await written.close()
    await expect(ctx.storageDomain.open(webPushDomain)).rejects.toMatchObject({ code: 'invalid-record', detail: { table: 'devices', key } })
  })

  it('refuses to load a key pair outside the base64url alphabet', async () => {
    const ctx = await storage()
    const written = await ctx.storageDomain.open(webPushDomain)
    await written.table('keys').put(VAPID_KEY, { publicKey: 'a+b/c=', privateKey: 'abc' })
    await written.close()
    await expect(ctx.storageDomain.open(webPushDomain)).rejects.toMatchObject({ code: 'invalid-record', detail: { table: 'keys', key: VAPID_KEY } })
  })
})
