/**
 * Same-origin re-entry for a cross-site navigation to the index page. A link
 * from another site, such as a chat message or another DSH Host, opens the
 * index with `Sec-Fetch-Site: cross-site`, which the source fence refuses
 * with 403, and the browser withholds the `SameSite=Strict` sign-in cookie
 * from it anyway. Reloading such a page keeps the cross-site marker. The
 * response here carries no Host data and runs no route: it only asks the page
 * to load its own URL again, which the browser sends as a same-origin
 * navigation with the cookie, so the fence and authentication then decide as
 * for a typed address. Only the index qualifies; every other route keeps the
 * refusal because a GET there can act (opening a file, reading data).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { isTrustedApiRequest } from './api-request-trust.ts'
import type { ConnectionTrustRequest } from './rpc.ts'

const INDEX_PATHS: ReadonlySet<string> = new Set(['/', '/index.html'])

// When the URL carries a `#fragment`, `location.replace(location.href)` is a
// same-document fragment scroll and sends no network request. Shifting the
// current entry's pathname (`/` <-> `/index.html`) via `history.replaceState`
// first forces a real same-origin navigation to the original URL with its
// fragment preserved.
const PAGE = '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex">'
  + '<script>(()=>{const u=location.href;if(u.includes("#")){const p=location.pathname;history.replaceState(null,"",(p.endsWith("/index.html")?p.slice(0,-10):p.replace(/\\/?$/,"/")+"index.html")+location.search)}location.replace(u)})()</script>'
  + '<noscript><meta http-equiv="refresh" content="0"></noscript>'

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Whether a request is a top-level cross-site navigation to the index page
 * that the source fence would accept without its cross-site marker.
 * @param request - incoming Web request.
 * @param trustedHosts - configured `trustedHosts` authorities.
 * @param bindHost - the listener's bind address.
 * @param protocol - the listener's protocol.
 * @returns true when the request should be answered with the re-entry page.
 */
export function isCrossSiteIndexNavigation(
  request: IncomingMessage,
  trustedHosts: readonly string[],
  bindHost: string | undefined,
  protocol: 'http:' | 'https:',
): boolean {
  if (request.method !== 'GET') return false
  const headers = request.headers
  if (single(headers['sec-fetch-site']) !== 'cross-site') return false
  if (single(headers['sec-fetch-mode']) !== 'navigate') return false
  // The offline shell's service worker forwards a navigation with destination `empty`.
  const dest = single(headers['sec-fetch-dest'])
  if (dest !== 'document' && dest !== 'empty') return false
  const pathname = new URL(request.url ?? '/', 'http://dsh.invalid').pathname
  if (!INDEX_PATHS.has(pathname)) return false
  const { 'sec-fetch-site': _site, ...rest } = headers
  const unmarked: ConnectionTrustRequest = { headers: rest }
  return isTrustedApiRequest(unmarked, trustedHosts, bindHost, protocol)
}

/**
 * Answer with the page that reloads itself as a same-origin navigation.
 * @param response - the response to write.
 */
export function writeCrossSiteIndexReentry(response: ServerResponse): void {
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'",
  })
  response.end(PAGE)
}
