import { argon2, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Cipher, CipherError } from './cipher.ts'

export interface KdfParams { memory: number; passes: number; parallelism: number }
/** OWASP-ish defaults: 64 MiB, 3 passes, 4 lanes. */
export const DEFAULT_KDF: KdfParams = { memory: 65536, passes: 3, parallelism: 4 }

interface KeyFile {
  v: 1
  kdf: { alg: 'argon2id'; salt: string } & KdfParams
  wrappedByPassword: string
  wrappedByRecovery: string
  createdAt: string
}

export class VaultError extends Error {}

const AAD_PW = 'hub-keyvault:password'
const AAD_REC = 'hub-keyvault:recovery'
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no I/O/0/1

function encodeRecovery(bytes: Buffer): string {
  let bits = 0, val = 0, out = ''
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31]
  return out.match(/.{1,4}/g)!.join('-')
}

function decodeRecovery(s: string): Buffer | null {
  const clean = s.toUpperCase().replace(/[\s-]/g, '')
  const out: number[] = []
  let bits = 0, val = 0
  for (const ch of clean) {
    const i = B32.indexOf(ch)
    if (i < 0) return null
    val = ((val << 5) | i) & 0xffff; bits += 5
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 0xff); bits -= 8 }
  }
  return out.length === 32 ? Buffer.from(out) : null
}

function recoveryKek(raw: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', raw, Buffer.alloc(0), 'hub-keyvault recovery kek', 32))
}

function passwordKek(password: string, salt: Buffer, p: KdfParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce: salt, tagLength: 32, ...p }, (err, key) => {
      if (err) reject(err); else resolve(Buffer.from(key))
    })
  })
}

function unwrap(kek: Buffer, wrapped: string, aad: string): Buffer | null {
  const c = new Cipher(kek)
  try { return c.decrypt(Buffer.from(wrapped, 'base64'), aad) } catch (e) {
    if (e instanceof CipherError) return null
    throw e
  } finally { c.destroy(); kek.fill(0) }
}

function wrap(kek: Buffer, dataKey: Buffer, aad: string): string {
  const c = new Cipher(kek)
  try { return c.encrypt(dataKey, aad).toString('base64') } finally { c.destroy(); kek.fill(0) }
}

/**
 * Holds the hub's 256-bit data key. On disk only the key wrapped twice (by an
 * Argon2id password key and by a one-time recovery key) is kept. Starts locked.
 */
export class KeyVault {
  readonly #path: string
  readonly #kdf: KdfParams
  #dataKey: Buffer | null = null
  #cipher: Cipher | null = null

  constructor(keyfilePath: string, opts: { kdf?: KdfParams } = {}) {
    this.#path = keyfilePath
    this.#kdf = opts.kdf ?? DEFAULT_KDF
  }

  async exists(): Promise<boolean> {
    try { await readFile(this.#path); return true } catch { return false }
  }

  /** Create a new keyfile. Returns the recovery key; show it once, never store it. Leaves the vault unlocked. */
  async init(password: string): Promise<{ recoveryKey: string }> {
    if (!password) throw new VaultError('password required')
    if (await this.exists()) throw new VaultError('keyfile already exists')
    const dataKey = randomBytes(32)
    const recRaw = randomBytes(32)
    const salt = randomBytes(16)
    const file: KeyFile = {
      v: 1,
      kdf: { alg: 'argon2id', salt: salt.toString('base64'), ...this.#kdf },
      wrappedByPassword: wrap(await passwordKek(password, salt, this.#kdf), dataKey, AAD_PW),
      wrappedByRecovery: wrap(recoveryKek(recRaw), dataKey, AAD_REC),
      createdAt: new Date().toISOString(),
    }
    await this.#write(file, true)
    this.#setKey(dataKey)
    const recoveryKey = encodeRecovery(recRaw)
    recRaw.fill(0)
    return { recoveryKey }
  }

  /** Unlock with the password or the recovery key. Throws VaultError on a wrong secret. */
  async unlock(secret: string): Promise<void> {
    const file = await this.#read()
    let key: Buffer | null = null
    const rec = decodeRecovery(secret)
    if (rec) key = unwrap(recoveryKek(rec), file.wrappedByRecovery, AAD_REC)
    if (!key) key = unwrap(await passwordKek(secret, Buffer.from(file.kdf.salt, 'base64'), file.kdf), file.wrappedByPassword, AAD_PW)
    if (!key) throw new VaultError('wrong password or recovery key')
    this.#setKey(key)
  }

  lock(): void {
    this.#cipher?.destroy()
    this.#dataKey?.fill(0)
    this.#cipher = null
    this.#dataKey = null
  }

  isLocked(): boolean { return this.#dataKey === null }

  /** The data-key cipher; throws while locked. */
  cipher(): Cipher {
    if (!this.#cipher) throw new VaultError('vault is locked')
    return this.#cipher
  }

  /** Re-wrap the data key under a new password. `current` may be the old password or the recovery key. */
  async changePassword(current: string, next: string): Promise<void> {
    if (!next) throw new VaultError('password required')
    const probe = new KeyVault(this.#path, { kdf: this.#kdf })
    await probe.unlock(current)
    const dataKey = Buffer.from(probe.#dataKey!)
    probe.lock()
    const file = await this.#read()
    const salt = randomBytes(16)
    file.kdf = { alg: 'argon2id', salt: salt.toString('base64'), ...this.#kdf }
    file.wrappedByPassword = wrap(await passwordKek(next, salt, this.#kdf), dataKey, AAD_PW)
    await this.#write(file, false)
    dataKey.fill(0)
  }

  /** Short fingerprint of the data key (for diagnostics; does not reveal it). */
  fingerprint(): string {
    if (!this.#dataKey) throw new VaultError('vault is locked')
    return createHash('sha256').update('hub-keyvault fp').update(this.#dataKey).digest('hex').slice(0, 16)
  }

  #setKey(key: Buffer): void {
    this.lock()
    this.#dataKey = key
    this.#cipher = new Cipher(key)
  }

  async #read(): Promise<KeyFile> {
    let raw: string
    try { raw = await readFile(this.#path, 'utf8') } catch { throw new VaultError('keyfile not found; run init') }
    const f = JSON.parse(raw) as KeyFile
    if (f.v !== 1 || f.kdf?.alg !== 'argon2id') throw new VaultError('unsupported keyfile')
    return f
  }

  async #write(file: KeyFile, exclusive: boolean): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true })
    const data = JSON.stringify(file, null, 2) + '\n'
    if (exclusive) { await writeFile(this.#path, data, { mode: 0o600, flag: 'wx' }); return }
    const tmp = `${this.#path}.${process.pid}.tmp`
    await writeFile(tmp, data, { mode: 0o600 })
    await rename(tmp, this.#path)
  }
}
