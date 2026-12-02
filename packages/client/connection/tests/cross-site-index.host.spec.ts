/** Same-origin re-entry for cross-site navigations to the index page. */
import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { isCrossSiteIndexNavigation } from '../src/cross-site-index.ts'

const NAVIGATION = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }

function request(headers: Record<string, string>, url = '/', method = 'GET'): IncomingMessage {
  const value = Readable.from([]) as IncomingMessage
  Object.assign(value, { url, method, headers })
  return value
}

describe('cross-site index navigation', () => {
  it('accepts a top-level cross-site navigation to the index of a trusted Host', () => {
    expect(isCrossSiteIndexNavigation(request({ host: '127.0.0.1:8216', ...NAVIGATION }), [], '127.0.0.1', 'http:')).toBe(true)
    expect(isCrossSiteIndexNavigation(request({ host: 'box.example', ...NAVIGATION }, '/?login=qr'), ['box.example'], '127.0.0.1', 'https:')).toBe(true)
    expect(isCrossSiteIndexNavigation(request({ host: 'box.example', ...NAVIGATION }, '/index.html'), ['box.example'], '127.0.0.1', 'https:')).toBe(true)
    expect(isCrossSiteIndexNavigation(request({ host: '127.0.0.1:8216', ...NAVIGATION, 'sec-fetch-dest': 'empty' }), [], '127.0.0.1', 'http:')).toBe(true)
  })

  it('leaves every other request to the source fence', () => {
    const trusted = (headers: Record<string, string>, url?: string, method?: string): boolean =>
      isCrossSiteIndexNavigation(request({ host: '127.0.0.1:8216', ...headers }, url, method), [], '127.0.0.1', 'http:')
    expect(trusted({ ...NAVIGATION }, '/api/present/open')).toBe(false)
    expect(trusted({ ...NAVIGATION }, '/', 'POST')).toBe(false)
    expect(trusted({ ...NAVIGATION, 'sec-fetch-site': 'same-origin' })).toBe(false)
    expect(trusted({ ...NAVIGATION, 'sec-fetch-mode': 'no-cors' })).toBe(false)
    expect(trusted({ ...NAVIGATION, 'sec-fetch-dest': 'iframe' })).toBe(false)
    expect(trusted({ ...NAVIGATION, origin: 'https://attacker.example' })).toBe(false)
    expect(isCrossSiteIndexNavigation(request({ host: 'attacker.example', ...NAVIGATION }), [], '127.0.0.1', 'http:')).toBe(false)
  })
})
