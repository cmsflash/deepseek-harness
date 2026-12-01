/**
 * Operator-chosen sign-in token, stored only as an scrypt hash. The Host never
 * holds the token itself: it derives a key from each submitted value and
 * compares it with the configured hash.
 */

import { scryptSync, timingSafeEqual } from 'node:crypto'
import { isLoopbackHostname } from './loopback-hostname.ts'
import type { ConnectionTrustRequest } from './rpc.ts'

/** Parsed `signInTokenHash` configuration value. */
export interface SignInTokenHash {
  readonly cost: number
  readonly salt: Buffer
  readonly key: Buffer
}

const BLOCK_SIZE = 8
const PARALLELIZATION = 1
const MIN_COST = 2 ** 14
const MAX_COST = 2 ** 17
const MIN_SALT_BYTES = 16
const KEY_BYTES = 32
/** Longest submitted value hashed; longer values cannot be a sign-in token. */
const MAX_TOKEN_BYTES = 1024
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip']

function derive(token: string, salt: Buffer, cost: number): Buffer {
  return scryptSync(token, salt, KEY_BYTES, {
    N: cost, r: BLOCK_SIZE, p: PARALLELIZATION, maxmem: 256 * cost * BLOCK_SIZE,
  })
}

function decode(value: string): Buffer | undefined {
  return BASE64URL_PATTERN.test(value) ? Buffer.from(value, 'base64url') : undefined
}

/**
 * Parse a configured hash, `scrypt$<N>$<salt>$<key>` with base64url fields,
 * block size 8, and parallelization 1.
 * @param text - the configured value, verbatim.
 * @returns the parsed hash.
 * @throws when the value is not a supported hash, so a typo fails plugin load
 * instead of leaving the Host with a sign-in token nobody can enter.
 */
export function parseSignInTokenHash(text: string): SignInTokenHash {
  const [scheme, costText, saltText, keyText, ...rest] = text.split('$')
  const cost = Number(costText)
  const salt = decode(saltText ?? '')
  const key = decode(keyText ?? '')
  if (scheme !== 'scrypt' || rest.length > 0
    || !Number.isInteger(cost) || cost < MIN_COST || cost > MAX_COST || (cost & (cost - 1)) !== 0
    || salt === undefined || salt.byteLength < MIN_SALT_BYTES
    || key?.byteLength !== KEY_BYTES) {
    throw new Error('client-connection: signInTokenHash is not a supported scrypt$<N>$<salt>$<key> hash')
  }
  return { cost, salt, key }
}

/**
 * Hash a sign-in token into the `signInTokenHash` configuration format.
 * @param token - the token to accept.
 * @param salt - at least 16 random bytes.
 * @param cost - scrypt CPU/memory cost, a power of two from 2^14 to 2^17.
 * @returns the configuration value.
 */
export function formatSignInTokenHash(token: string, salt: Buffer, cost = MIN_COST): string {
  return `scrypt$${String(cost)}$${salt.toString('base64url')}$${derive(token, salt, cost).toString('base64url')}`
}

/**
 * Compare a submitted value with the configured hash.
 * @param hash - parsed configured hash.
 * @param token - value submitted by the caller.
 * @returns true only for the token the hash was made from.
 */
export function matchesSignInToken(hash: SignInTokenHash, token: string): boolean {
  if (token === '' || Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) return false
  return timingSafeEqual(derive(token, hash.salt, hash.cost), hash.key)
}

/**
 * Whether a request reached a loopback-bound listener from a process on this
 * machine rather than through a reverse proxy: its Host is loopback and it
 * carries no forwarding header. Reverse proxies on this machine, such as
 * `tailscale serve`, connect from loopback too, and they add those headers.
 * @param headers - request headers.
 * @returns true for a direct loopback request.
 */
export function isDirectLoopbackRequest(headers: ConnectionTrustRequest['headers']): boolean {
  const read = (name: string): string | readonly string[] | undefined =>
    headers instanceof Headers ? headers.get(name) ?? undefined : headers[name]
  if (FORWARDING_HEADERS.some(name => read(name) !== undefined)) return false
  const host = read('host')
  if (typeof host !== 'string') return false
  try {
    return isLoopbackHostname(new URL(`http://${host}`).hostname)
  } catch {
    return false
  }
}

/**
 * Whether a Web listener's configured bind address is loopback.
 * @param host - the bind address, or undefined without a Web carrier.
 * @returns true for `localhost`, `::1`, or an address in 127/8.
 */
export function isLoopbackBind(host: string | undefined): boolean {
  return host !== undefined && (host === '::1' || isLoopbackHostname(host))
}
