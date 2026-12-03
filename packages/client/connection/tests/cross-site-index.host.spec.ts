/** Same-origin re-entry for cross-site navigations to the index page. */
import { ServerResponse, type IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'vitest'

import { isCrossSiteIndexNavigation, writeCrossSiteIndexReentry } from '../src/cross-site-index.ts'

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
    const bare = Readable.from([]) as IncomingMessage
    Object.assign(bare, { method: 'GET', headers: { host: '127.0.0.1:8216', ...NAVIGATION } })
    expect(isCrossSiteIndexNavigation(bare, [], '127.0.0.1', 'http:')).toBe(true)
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

  it('shifts pathname before replacing when the URL has a fragment so the browser reloads instead of scrolling', () => {
    let html = ''
    const res = new ServerResponse(request({}))
    res.end = ((body?: string) => { html = body ?? ''; return res }) as ServerResponse['end']
    writeCrossSiteIndexReentry(res)
    const script = /<script>([\s\S]+)<\/script>/u.exec(html)?.[1]
    expect(script).toBeDefined()

    const run = (href: string) => {
      const parsed = new URL(href)
      const calls: string[] = []
      runInNewContext(script!, {
        location: {
          href,
          pathname: parsed.pathname,
          search: parsed.search,
          replace: (next: string) => { calls.push(`replace:${next}`) },
        },
        history: {
          replaceState: (_state: unknown, _title: string, next: string) => { calls.push(`state:${next}`) },
        },
      })
      return calls
    }

    expect(run('https://box.example/dsh/')).toEqual(['replace:https://box.example/dsh/'])
    expect(run('https://box.example/dsh/#new-session')).toEqual([
      'state:/dsh/index.html',
      'replace:https://box.example/dsh/#new-session',
    ])
    expect(run('https://box.example/dsh/#')).toEqual([
      'state:/dsh/index.html',
      'replace:https://box.example/dsh/#',
    ])
    expect(run('https://box.example/dsh/?login=qr#secret')).toEqual([
      'state:/dsh/index.html?login=qr',
      'replace:https://box.example/dsh/?login=qr#secret',
    ])
    expect(run('https://box.example/dsh/index.html#secret')).toEqual([
      'state:/dsh/',
      'replace:https://box.example/dsh/index.html#secret',
    ])
    expect(run('http://127.0.0.1:8216/#frag')).toEqual([
      'state:/index.html',
      'replace:http://127.0.0.1:8216/#frag',
    ])
  })
})
