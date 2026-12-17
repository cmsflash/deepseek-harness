// Lock notices by Web Push in the PWA (D6 A): keeping the subscription registered, and the base64url helpers.
import { describe, expect, it } from 'vitest'
import { HubApi } from '../src/api'
import { b64urlToBytes, bytesToB64url, syncPush } from '../src/push'
import { FakeHub, fakePush } from './fake-hub'

const apiFor = (hub: FakeHub) => new HubApi({ base: 'http://hub.test', fetch: hub.fetch })

describe('syncPush', () => {
  it('re-sends an existing subscription to the hub; does nothing when notices were never turned on here', async () => {
    const hub = new FakeHub({ signedIn: true })
    expect(await syncPush(apiFor(hub), fakePush().env)).toBe('skipped')
    expect(await syncPush(apiFor(hub), undefined)).toBe('skipped')
    expect(hub.paths().filter((p) => p.startsWith('POST /api/push'))).toEqual([])
    const p = fakePush({ perm: 'granted', sub: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'BP', auth: 'AU' } }, serverKey: hub.push.publicKey })
    expect(await syncPush(apiFor(hub), p.env)).toBe('synced')
    expect(hub.push.subs).toEqual([{ endpoint: 'https://fcm.googleapis.com/fcm/send/x', current: true }])
    expect(p.st.keys).toEqual([]) // no new subscription needed
  })

  it('subscribes again when the hub key changed (push.json replaced), and leaves it off when the browser refuses', async () => {
    const hub = new FakeHub({ signedIn: true })
    const p = fakePush({ perm: 'granted', sub: { endpoint: 'https://fcm.googleapis.com/old' }, serverKey: 'OLDKEY' })
    expect(await syncPush(apiFor(hub), p.env)).toBe('resubscribed')
    expect(p.st.keys).toEqual([hub.push.publicKey])
    expect(hub.push.subs[0]!.endpoint).toBe('https://web.push.apple.com/dev-1')
    const q = fakePush({ perm: 'granted', sub: { endpoint: 'https://fcm.googleapis.com/old' }, serverKey: 'OLDKEY', refuse: true })
    const hub2 = new FakeHub({ signedIn: true })
    expect(await syncPush(apiFor(hub2), q.env)).toBe('skipped')
    expect(hub2.push.subs).toEqual([])
  })

  it('a hub without push is left alone', async () => {
    const hub = new FakeHub({ signedIn: true })
    hub.push.enabled = false
    const p = fakePush({ perm: 'granted', sub: { endpoint: 'https://fcm.googleapis.com/x' }, serverKey: 'K' })
    expect(await syncPush(apiFor(hub), p.env)).toBe('skipped')
  })
})

describe('base64url helpers', () => {
  it('round-trip the 65-byte VAPID key, with and without padding-length remainders', () => {
    for (const n of [65, 1, 2, 3, 16]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 250) % 256)
      const text = bytesToB64url(bytes)!
      expect(text).toMatch(/^[\w-]+$/)
      expect([...b64urlToBytes(text)]).toEqual([...bytes])
      expect(bytesToB64url(bytes.buffer)).toBe(text)
    }
    expect(bytesToB64url(null)).toBeUndefined()
  })
})
