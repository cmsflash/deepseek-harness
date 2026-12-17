import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Cipher, CipherError, KeyVault, VaultError } from '../src/index.ts'

const kdf = { memory: 1024, passes: 1, parallelism: 1 }
const path = () => join(mkdtempSync(join(tmpdir(), 'hubcrypto-')), 'keys.json')

describe('Cipher', () => {
  const c = new Cipher(randomBytes(32))
  it('round-trips with aad and random nonce', () => {
    const a = c.encrypt('hello', 'row:1'), b = c.encrypt('hello', 'row:1')
    expect(a[0]).toBe(1)
    expect(a.equals(b)).toBe(false)
    expect(c.decryptString(a, 'row:1')).toBe('hello')
  })
  it('detects tampering, wrong aad, wrong key', () => {
    const blob = c.encrypt(Buffer.from('secret'), 'x')
    const t = Buffer.from(blob); t[t.length - 20]! ^= 1
    expect(() => c.decrypt(t, 'x')).toThrow(CipherError)
    expect(() => c.decrypt(blob, 'y')).toThrow(CipherError)
    expect(() => new Cipher(randomBytes(32)).decrypt(blob, 'x')).toThrow(CipherError)
    const v = Buffer.from(blob); v[0] = 2
    expect(() => c.decrypt(v, 'x')).toThrow(/version/)
  })
})

describe('KeyVault', () => {
  it('init, lock, unlock by password and recovery; wrong password fails', async () => {
    const p = path()
    const v = new KeyVault(p, { kdf })
    const { recoveryKey } = await v.init('correct horse')
    expect(v.isLocked()).toBe(false)
    const blob = v.cipher().encrypt('data', 'a')
    const fp = v.fingerprint()
    expect(readFileSync(p, 'utf8')).not.toContain(recoveryKey)
    v.lock()
    expect(v.isLocked()).toBe(true)
    expect(() => v.cipher()).toThrow(VaultError)

    const v2 = new KeyVault(p, { kdf })
    await expect(v2.unlock('wrong')).rejects.toThrow(VaultError)
    expect(v2.isLocked()).toBe(true)
    await v2.unlock('correct horse')
    expect(v2.cipher().decryptString(blob, 'a')).toBe('data')
    v2.lock()
    await v2.unlock(recoveryKey.toLowerCase())
    expect(v2.fingerprint()).toBe(fp)
    await expect(v.init('again')).rejects.toThrow(/exists/)
  })

  it('changePassword keeps data key; old password stops working; recovery still works', async () => {
    const p = path()
    const v = new KeyVault(p, { kdf })
    const { recoveryKey } = await v.init('old')
    const blob = v.cipher().encrypt('x')
    await expect(v.changePassword('nope', 'new')).rejects.toThrow(VaultError)
    await v.changePassword('old', 'new')
    const v2 = new KeyVault(p, { kdf })
    await expect(v2.unlock('old')).rejects.toThrow(VaultError)
    await v2.unlock('new')
    expect(v2.cipher().decryptString(blob)).toBe('x')
    await v.changePassword(recoveryKey, 'newer')
    await new KeyVault(p, { kdf }).unlock('newer')
  })

  it('tampered keyfile is rejected', async () => {
    const p = path()
    await new KeyVault(p, { kdf }).init('pw')
    const f = JSON.parse(readFileSync(p, 'utf8'))
    const w = Buffer.from(f.wrappedByPassword, 'base64'); w[20]! ^= 1
    f.wrappedByPassword = w.toString('base64')
    writeFileSync(p, JSON.stringify(f))
    await expect(new KeyVault(p, { kdf }).unlock('pw')).rejects.toThrow(VaultError)
  })
})
