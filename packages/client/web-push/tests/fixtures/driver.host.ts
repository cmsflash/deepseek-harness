#!/usr/bin/env node
/** Test driver: one subscribed browser and one turn through the headless Loader composition, with the push service faked. */

import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type {} from '@deepseek-ai/dsh-client-web-push'
import { bootProductionProfile } from '../../../../test-support/loader-smoke/tests/fixtures/production-profile.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('web-push driver requires a config path')

const PUSH_ORIGIN = 'https://push.example.test'
const browser = createECDH('prime256v1')
browser.generateKeys()
const auth = randomBytes(16)
const pushes: { readonly headers: Readonly<Record<string, string>>; readonly body: Buffer }[] = []
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(PUSH_ORIGIN)) return realFetch(input, init)
  pushes.push({ headers: Object.fromEntries(new Headers(init?.headers).entries()), body: Buffer.from(init?.body as Uint8Array) })
  return new Response(null, { status: 201 })
}

/** Decrypt one aes128gcm push body (RFC 8291) with the subscribing browser's keys. */
function decrypt(body: Buffer): unknown {
  const salt = body.subarray(0, 16)
  const keyLength = body.readUInt8(20)
  const sender = body.subarray(21, 21 + keyLength)
  const shared = browser.computeSecret(sender)
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), browser.getPublicKey(), sender])
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32))
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const record = body.subarray(21 + keyLength)
  const decipher = createDecipheriv('aes-128-gcm', key, nonce)
  decipher.setAuthTag(record.subarray(record.length - 16))
  const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()])
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString('utf8'))
}

const ctx = await bootProductionProfile({
  binName: 'web-push-e2e',
  profile: 'headless',
  overlayPaths: [resolveConfigPath(configPath, undefined)],
})
try {
  const webPush = ctx.get('webPush')
  if (webPush === undefined) throw new Error('web-push did not activate')
  const status = await webPush.status()
  await webPush.register({
    subscription: { endpoint: `${PUSH_ORIGIN}/subscription/1`, keys: { p256dh: browser.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
    maxActions: 2, locale: 'en', label: 'Fixture browser', scope: 'https://dsh.example.test/',
    events: { decision: true, answer: true, finished: true, failed: true, question: true, approval: true, progress: true },
  })
  const result = await runFixtureTurn(ctx, { task: 'Run the build' })
  const deadline = Date.now() + 10_000
  while (pushes.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  await writeFile('captures.json', JSON.stringify({
    publicKey: status.publicKey,
    output: result.output,
    pushes: pushes.map(push => ({ headers: push.headers, message: decrypt(push.body) })),
  }))
} finally {
  await ctx.fiber.dispose()
}
