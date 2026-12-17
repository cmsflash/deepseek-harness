import { describe, expect, it } from 'vitest'
import { totp, createSession, validateSession } from '../../auth/src/index.ts'
import { FailureLimiter, KvAuthStore, MemoryKv, MemoryStore, RawError, deviceLabelFromUa, looksLikeRecoveryKey, machineIdFromName, matchTotp, sessionHandle, readCookie } from '../src/index.ts'

describe('FailureLimiter', () => {
  it('counts attempts up front, erases successes and cancels, expires after the window', () => {
    let now = 0
    const l = new FailureLimiter({ perIp: 2, global: 3, windowMs: 1000, now: () => now })
    l.begin('a').fail(); l.begin('a') // second one never settled: still counted
    expect(() => l.begin('a')).toThrow(/too many/)
    try { l.begin('a') } catch (e: any) { expect(e.status).toBe(429); expect(e.headers['retry-after']).toBe('1') }
    l.begin('b').cancel()
    l.begin('b').succeed()
    expect(l.stats().global).toBe(2)
    l.begin('c').fail()
    expect(() => l.begin('d')).toThrow(/too many/) // global
    now = 1001
    expect(() => l.begin('a')).not.toThrow()
  })
})

describe('KvAuthStore', () => {
  it('keys sessions by sha256(token), never by the token; passkey public keys round-trip', () => {
    const kv = new MemoryKv()
    const st = new KvAuthStore(kv)
    const s = createSession(st, 'owner', 'phone', 1000)
    expect(kv.kvGet('auth.sessions', s.id)).toBeUndefined()
    expect(kv.kvGet('auth.sessions', sessionHandle(s.id))).toMatchObject({ deviceLabel: 'phone' })
    expect(JSON.stringify([...kv.data.get('auth.sessions')!])).not.toContain(s.id)
    expect(validateSession(st, s.id, 2000)?.deviceLabel).toBe('phone')
    expect(st.listSessions('owner')[0]!.id).toBe(sessionHandle(s.id))
    st.putCredential({ id: 'c1', userId: 'owner', publicKey: new Uint8Array([1, 2, 255]), counter: 3 })
    st.updateCredential('c1', { label: 'laptop' })
    st.putCredential({ ...st.listCredentials('owner')[0]!, counter: 4 }) // what finishPasskeyAuthentication does
    const c = st.listCredentials('owner')[0]!
    expect([...c.publicKey]).toEqual([1, 2, 255]); expect(c.counter).toBe(4); expect(c.label).toBe('laptop')
    st.putChallenge({ userId: 'owner', kind: 'register', challenge: 'x', expiresAt: 5 })
    expect(st.takeChallenge('owner', 'register')?.challenge).toBe('x')
    expect(st.takeChallenge('owner', 'register')).toBeUndefined()
  })
})

describe('MemoryStore raw + event keys (same semantics as @hub/store)', () => {
  it('duplicate / gap / overlap / extend, chunked reads, keyed events', () => {
    const s = new MemoryStore()
    const t = s.createThread({ title: 't', harness: 'codex', machineId: 'm', state: 'idle', origin: 'hub' })
    const c = (startOffset: number, data: string) => ({ threadId: t.id, file: 'f', startOffset, data })
    expect(s.appendRaw(c(0, 'ab\n'))).toBe('appended')
    expect(s.appendRaw(c(0, 'ab\n'))).toBe('duplicate')
    expect(s.appendRaw(c(0, 'ab\ncd\n'))).toBe('appended')
    expect(() => s.appendRaw(c(9, 'x\n'))).toThrow(RawError)
    try { s.appendRaw(c(3, 'zz\n')) } catch (e: any) { expect(e.code).toBe('raw_overlap') }
    expect(s.rawEnd(t.id, 'f')).toBe(6)
    expect([...s.readRawIter(t.id, 'f', 1, 2)].map(b => b.toString())).toEqual(['b\n', 'cd', '\n'])
    const out = s.appendEvents(t.id, [{ body: { kind: 'state', state: 'idle' }, key: 'k' }, { body: { kind: 'state', state: 'idle' }, key: 'k' }, { body: { kind: 'state', state: 'idle' } }])
    expect(out.map(e => e.seq)).toEqual([1, 2])
    expect(s.appendEvents(t.id, [{ body: { kind: 'state', state: 'idle' }, key: 'k' }])).toEqual([])
  })
})

describe('helpers', () => {
  it('TOTP matching rejects replays and codes outside +/-1 step', () => {
    const secret = 'JBSWY3DPEHPK3PXP'
    const now = 1_800_000_000_000
    const step = Math.floor(now / 30_000)
    expect(matchTotp(secret, totp(secret, now), now)).toBe(step)
    expect(matchTotp(secret, totp(secret, now - 30_000), now)).toBe(step - 1)
    expect(matchTotp(secret, totp(secret, now), now, step)).toBeUndefined()
    expect(matchTotp(secret, totp(secret, now - 90_000), now)).toBeUndefined()
    expect(matchTotp(secret, '12345', now)).toBeUndefined()
  })
  it('recovery-key shape, machine ids, device labels, cookies', () => {
    expect(looksLikeRecoveryKey('ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789-ABCD-EFGH-JKLM-NPQR-STUV')).toBe(true)
    expect(looksLikeRecoveryKey('abcd efgh jklm npqr stuv wxyz 2345 6789 abcd efgh jklm npqr stuv')).toBe(true)
    expect(looksLikeRecoveryKey('correct horse battery staple')).toBe(false)
    expect(machineIdFromName('Work MacBook Pro')).toBe('m_work-macbook-pro')
    expect(machineIdFromName('💻')).toBe('m_machine')
    expect(deviceLabelFromUa('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iPhone')
    expect(deviceLabelFromUa('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36')).toBe('Chrome on macOS')
    expect(readCookie('a=1; hub_session=abc; b=2')).toBe('abc')
    expect(readCookie('hub_session=%E0%A4%A')).toBeUndefined()
  })
})
