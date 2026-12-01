/** Configured sign-in token hashing and direct-loopback classification. */

import { describe, expect, it } from 'vitest'
import {
  formatSignInTokenHash, isDirectLoopbackRequest, isLoopbackBind, matchesSignInToken, parseSignInTokenHash,
} from '../src/sign-in-token.ts'

const SALT = Buffer.alloc(16, 7)

describe('sign-in token hash', () => {
  it('accepts only the token the hash was made from', () => {
    const hash = parseSignInTokenHash(formatSignInTokenHash('correct horse battery staple', SALT))
    expect(matchesSignInToken(hash, 'correct horse battery staple')).toBe(true)
    expect(matchesSignInToken(hash, 'correct horse battery stapl')).toBe(false)
    expect(matchesSignInToken(hash, '')).toBe(false)
    expect(matchesSignInToken(hash, 'x'.repeat(1025))).toBe(false)
    const costlier = parseSignInTokenHash(formatSignInTokenHash('correct horse battery staple', SALT, 2 ** 15))
    expect(costlier.cost).toBe(2 ** 15)
    expect(matchesSignInToken(costlier, 'correct horse battery staple')).toBe(true)
  })

  it('refuses every value that is not a supported hash', () => {
    const [, cost, salt, key] = formatSignInTokenHash('token', SALT).split('$') as [string, string, string, string]
    for (const text of [
      '',
      'plain-token',
      `bcrypt$${cost}$${salt}$${key}`,
      `scrypt$${cost}$${salt}$${key}$extra`,
      `scrypt$${cost}$${salt}`,
      `scrypt$${cost}`,
      `scrypt$1024$${salt}$${key}`,
      `scrypt$${String(2 ** 18)}$${salt}$${key}`,
      `scrypt$20000$${salt}$${key}`,
      `scrypt$16384.5$${salt}$${key}`,
      `scrypt$${cost}$${Buffer.alloc(8).toString('base64url')}$${key}`,
      `scrypt$${cost}$not+base64url$${key}`,
      `scrypt$${cost}$${salt}$${Buffer.alloc(16).toString('base64url')}`,
      `scrypt$${cost}$${salt}$not+base64url`,
    ]) {
      expect(() => parseSignInTokenHash(text), text).toThrow('signInTokenHash is not a supported')
    }
  })
})

describe('direct loopback requests', () => {
  it('requires a loopback Host and no forwarding header', () => {
    expect(isDirectLoopbackRequest({ host: '127.0.0.1:8216' })).toBe(true)
    expect(isDirectLoopbackRequest(new Headers({ host: 'localhost:8216' }))).toBe(true)
    expect(isDirectLoopbackRequest({ host: '[::1]:8216' })).toBe(true)
    expect(isDirectLoopbackRequest({ host: 'host.example:8216' })).toBe(false)
    expect(isDirectLoopbackRequest({})).toBe(false)
    expect(isDirectLoopbackRequest({ host: ['127.0.0.1', '127.0.0.1'] })).toBe(false)
    expect(isDirectLoopbackRequest({ host: 'not a host' })).toBe(false)
    for (const name of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip']) {
      expect(isDirectLoopbackRequest({ host: '127.0.0.1:8216', [name]: '100.64.0.1' }), name).toBe(false)
      expect(isDirectLoopbackRequest(new Headers({ host: '127.0.0.1:8216', [name]: '100.64.0.1' })), name).toBe(false)
    }
    expect(isDirectLoopbackRequest({ 'host': '127.0.0.1:8216', 'x-forwarded-for': ['100.64.0.1'] })).toBe(false)
  })

  it('classifies listener bind addresses', () => {
    expect(isLoopbackBind('127.0.0.1')).toBe(true)
    expect(isLoopbackBind('localhost')).toBe(true)
    expect(isLoopbackBind('::1')).toBe(true)
    expect(isLoopbackBind('100.89.137.115')).toBe(false)
    expect(isLoopbackBind(undefined)).toBe(false)
  })
})
