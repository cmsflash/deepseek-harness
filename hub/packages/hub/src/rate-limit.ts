// Login failure limiter (contract [B]): password / recovery-key / TOTP / pairing failures, 5 per IP and 20 globally per
// 15 minutes; over the limit the hub answers 429 with Retry-After. Every attempt is counted as a failure when it STARTS
// and erased when it succeeds or turns out not to be a credential check (bad input), so concurrent guesses cannot run
// past the limit and the expensive Argon2 work behind each guess is bounded too.
import { HttpError } from './http-util.ts'

export interface RateLimitOptions { perIp?: number; global?: number; windowMs?: number; now?: () => number }

export interface Attempt {
  /** The credential was wrong: keep it counted (also the default when an attempt is never settled). */
  fail(): void
  /** Correct credential: erase this attempt and the IP's earlier failures. */
  succeed(): void
  /** Not a credential check after all (malformed request): erase this attempt only. */
  cancel(): void
}

interface Hit { at: number }

export class FailureLimiter {
  readonly perIp: number
  readonly global: number
  readonly windowMs: number
  private now: () => number
  private byIp = new Map<string, Hit[]>()
  private all: Hit[] = []

  constructor(o: RateLimitOptions = {}) {
    this.perIp = o.perIp ?? 5
    this.global = o.global ?? 20
    this.windowMs = o.windowMs ?? 15 * 60_000
    this.now = o.now ?? Date.now
  }

  private prune(now: number) {
    const live = (h: Hit) => h.at + this.windowMs > now
    this.all = this.all.filter(live)
    for (const [ip, hits] of this.byIp) {
      const keep = hits.filter(live)
      if (keep.length) this.byIp.set(ip, keep); else this.byIp.delete(ip)
    }
  }

  /** Seconds until another attempt from `ip` is allowed (0 = allowed now). */
  retryAfter(ip: string): number {
    const now = this.now()
    this.prune(now)
    const ipHits = this.byIp.get(ip) ?? []
    let until = 0
    if (ipHits.length >= this.perIp) until = Math.max(until, ipHits[ipHits.length - this.perIp]!.at + this.windowMs)
    if (this.all.length >= this.global) until = Math.max(until, this.all[this.all.length - this.global]!.at + this.windowMs)
    return until ? Math.max(1, Math.ceil((until - now) / 1000)) : 0
  }

  /** Starts an attempt or throws HttpError 429 (with Retry-After). */
  begin(ip: string): Attempt {
    const wait = this.retryAfter(ip)
    if (wait > 0) throw new HttpError(429, 'too many failed attempts; try again later', { retryAfter: wait }, { 'retry-after': String(wait) })
    const hit: Hit = { at: this.now() }
    const list = this.byIp.get(ip) ?? []
    list.push(hit); this.byIp.set(ip, list)
    this.all.push(hit)
    let settled = false
    const erase = (clearIp: boolean) => {
      if (settled) return
      settled = true
      this.all = this.all.filter(h => h !== hit)
      const l = (this.byIp.get(ip) ?? []).filter(h => h !== hit && !clearIp)
      if (l.length) this.byIp.set(ip, l); else this.byIp.delete(ip)
    }
    return {
      fail: () => { settled = true },
      succeed: () => erase(true),
      cancel: () => erase(false),
    }
  }

  /** Counts of live failures (diagnostics/tests). */
  stats() { const now = this.now(); this.prune(now); return { global: this.all.length, ips: this.byIp.size } }
}
