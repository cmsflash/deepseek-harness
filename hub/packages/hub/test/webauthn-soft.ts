// Minimal software authenticator (ES256, attestation "none") so passkey routes run through the real
// @simplewebauthn/server verification in tests, without a browser.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

const head = (major: number, n: number) => {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 256) return Buffer.from([(major << 5) | 24, n])
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255])
  throw new Error('cbor: too long')
}
const int = (n: number) => (n >= 0 ? head(0, n) : head(1, -1 - n))
const bytes = (b: Buffer) => Buffer.concat([head(2, b.length), b])
const text = (s: string) => { const b = Buffer.from(s); return Buffer.concat([head(3, b.length), b]) }
const map = (entries: [Buffer, Buffer][]) => Buffer.concat([head(5, entries.length), ...entries.flat()])

export class SoftAuthenticator {
  keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  credId = randomBytes(16)
  counter = 0
  constructor(public origin: string, public rpId: string) {}
  get id() { return this.credId.toString('base64url') }

  private coseKey() {
    const jwk = this.keys.publicKey.export({ format: 'jwk' }) as { x: string; y: string }
    return map([[int(1), int(2)], [int(3), int(-7)], [int(-1), int(1)], [int(-2), bytes(Buffer.from(jwk.x, 'base64url'))], [int(-3), bytes(Buffer.from(jwk.y, 'base64url'))]])
  }
  private authData(flags: number, attested?: Buffer) {
    const c = Buffer.alloc(4); c.writeUInt32BE(this.counter)
    return Buffer.concat([createHash('sha256').update(this.rpId).digest(), Buffer.from([flags]), c, ...(attested ? [attested] : [])])
  }
  private clientData(type: string, challenge: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }))
  }

  /** navigator.credentials.create() result for PublicKeyCredentialCreationOptionsJSON. */
  register(options: { challenge: string }) {
    const len = Buffer.alloc(2); len.writeUInt16BE(this.credId.length)
    const authData = this.authData(0x45 /* UP | UV | AT */, Buffer.concat([Buffer.alloc(16), len, this.credId, this.coseKey()]))
    const att = map([[text('fmt'), text('none')], [text('attStmt'), map([])], [text('authData'), bytes(authData)]])
    return {
      id: this.id, rawId: this.id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: this.clientData('webauthn.create', options.challenge).toString('base64url'), attestationObject: att.toString('base64url'), transports: ['internal'] },
    }
  }

  /** navigator.credentials.get() result for PublicKeyCredentialRequestOptionsJSON. */
  authenticate(options: { challenge: string }) {
    this.counter++
    const cd = this.clientData('webauthn.get', options.challenge)
    const authData = this.authData(0x05 /* UP | UV */)
    const sig = sign('sha256', Buffer.concat([authData, createHash('sha256').update(cd).digest()]), this.keys.privateKey)
    return {
      id: this.id, rawId: this.id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: cd.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: sig.toString('base64url') },
    }
  }
}
