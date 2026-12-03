/** Durable Web Push state: the Host's VAPID key pair and one record per subscribed browser. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { VapidKeys } from './protocol.ts'
import type { WebPushDeviceId, WebPushEventPreferences } from './types.ts'

/** Key of the one record in the `keys` table. */
export const VAPID_KEY = 'vapid'

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/)

const vapidSchema: z.ZodType<VapidKeys> = z.object({
  publicKey: base64url,
  privateKey: base64url,
}).strict()

const eventsSchema: z.ZodType<WebPushEventPreferences> = z.object({
  decision: z.boolean(),
  answer: z.boolean(),
  finished: z.boolean(),
  failed: z.boolean(),
  question: z.boolean(),
  approval: z.boolean(),
  progress: z.boolean(),
}).strict()

/** One subscribed browser as stored; `endpoint`, `p256dh` and `auth` let anyone holding them push to it. */
export interface WebPushDeviceRecord {
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
  readonly maxActions: number
  readonly locale: string
  readonly label: string
  /** Service worker scope URL of the app that registered the device; its origin is the VAPID subject when the Host configures none. */
  readonly scope: string
  readonly events: WebPushEventPreferences
  readonly createdAt: number
  readonly updatedAt: number
}

const deviceSchema: z.ZodType<WebPushDeviceRecord> = z.object({
  endpoint: z.url({ protocol: /^https$/ }),
  p256dh: base64url,
  auth: base64url,
  maxActions: z.number().int().min(0),
  locale: z.string(),
  label: z.string(),
  scope: z.url({ protocol: /^https?$/ }),
  events: eventsSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).strict()

/** The `web_push` storage domain. */
export const webPushDomain = defineDomain({
  name: 'web_push',
  version: 1,
  tables: {
    keys: domainTable<typeof VAPID_KEY, VapidKeys>(vapidSchema),
    devices: domainTable<WebPushDeviceId, WebPushDeviceRecord>(deviceSchema),
  },
})

/**
 * Derive the stable device identity of one subscription without storing or exposing its endpoint.
 * @param endpoint - the subscription's push service URL.
 * @returns the first 22 base64url characters of the endpoint's SHA-256.
 */
export function deviceIdOf(endpoint: string): WebPushDeviceId {
  return brandString<WebPushDeviceId>(createHash('sha256').update(endpoint).digest('base64url').slice(0, 22))
}
