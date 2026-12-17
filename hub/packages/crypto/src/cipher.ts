import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** Envelope: [version=1][nonce 12][ciphertext][tag 16]. Version byte is bound into the AAD. */
export const CIPHER_VERSION = 1
const NONCE_LEN = 12
const TAG_LEN = 16

export class CipherError extends Error {}

function fullAad(aad: string | Buffer | undefined): Buffer {
  const a = aad === undefined ? Buffer.alloc(0) : Buffer.isBuffer(aad) ? aad : Buffer.from(aad, 'utf8')
  return Buffer.concat([Buffer.from([CIPHER_VERSION]), a])
}

export class Cipher {
  readonly #key: Buffer
  constructor(key: Buffer) {
    if (key.length !== 32) throw new CipherError('key must be 32 bytes')
    this.#key = Buffer.from(key)
  }

  encrypt(plaintext: Buffer | string, aad?: string | Buffer): Buffer {
    const pt = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
    const nonce = randomBytes(NONCE_LEN)
    const c = createCipheriv('aes-256-gcm', this.#key, nonce, { authTagLength: TAG_LEN })
    c.setAAD(fullAad(aad))
    const ct = Buffer.concat([c.update(pt), c.final()])
    return Buffer.concat([Buffer.from([CIPHER_VERSION]), nonce, ct, c.getAuthTag()])
  }

  decrypt(blob: Buffer, aad?: string | Buffer): Buffer {
    if (blob.length < 1 + NONCE_LEN + TAG_LEN) throw new CipherError('ciphertext too short')
    if (blob[0] !== CIPHER_VERSION) throw new CipherError(`unsupported cipher version ${blob[0]}`)
    const nonce = blob.subarray(1, 1 + NONCE_LEN)
    const tag = blob.subarray(blob.length - TAG_LEN)
    const ct = blob.subarray(1 + NONCE_LEN, blob.length - TAG_LEN)
    const d = createDecipheriv('aes-256-gcm', this.#key, nonce, { authTagLength: TAG_LEN })
    d.setAAD(fullAad(aad))
    d.setAuthTag(tag)
    try {
      return Buffer.concat([d.update(ct), d.final()])
    } catch {
      throw new CipherError('decryption failed (wrong key or tampered data)')
    }
  }

  decryptString(blob: Buffer, aad?: string | Buffer): string {
    return this.decrypt(blob, aad).toString('utf8')
  }

  /** Overwrite the in-memory key copy. */
  destroy(): void { this.#key.fill(0) }
}
