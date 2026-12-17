// Small pure formatting helpers shared by the auth screens and settings (no DOM access).

/** Epoch ms from an ISO string, epoch ms or epoch seconds; undefined when absent or unparsable. */
export function toMs(v: string | number | null | undefined): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'number') return Number.isFinite(v) ? (v < 1e11 ? v * 1000 : v) : undefined
  if (/^\d+$/.test(v)) return toMs(Number(v))
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : t
}

const pad = (n: number) => String(n).padStart(2, '0')

/** "4:59", "1:02:03"; never negative. */
export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  return h ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`
}

/** Local "YYYY-MM-DD HH:MM", or "" when unknown. */
export function formatDate(v: string | number | null | undefined): string {
  const t = toMs(v)
  if (t === undefined) return ''
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** "just now", "5 min ago", "3 h ago", "2 days ago", "in 29 days"; falls back to the date past 60 days. */
export function formatAgo(v: string | number | null | undefined, now: number): string {
  const t = toMs(v)
  if (t === undefined) return ''
  const d = t - now, a = Math.abs(d)
  const f = (n: number, u: string) => (d < 0 ? `${n} ${u} ago` : `in ${n} ${u}`)
  if (a < 60_000) return 'just now'
  if (a < 3_600_000) return f(Math.round(a / 60_000), 'min')
  if (a < 86_400_000) return f(Math.round(a / 3_600_000), 'h')
  if (a < 60 * 86_400_000) { const n = Math.round(a / 86_400_000); return f(n, n === 1 ? 'day' : 'days') }
  return formatDate(t).slice(0, 10)
}

/** Seconds to wait from a Retry-After header (delta-seconds or HTTP-date). */
export function parseRetryAfter(v: string | null | undefined, now: number): number | undefined {
  if (!v) return undefined
  const s = v.trim()
  if (/^\d+$/.test(s)) return Number(s)
  const t = Date.parse(s)
  return Number.isNaN(t) ? undefined : Math.max(0, Math.ceil((t - now) / 1000))
}

/** "Safari on iPhone", "Chrome on macOS"; sent as the session's deviceLabel at sign-in. */
export function deviceLabel(ua: string, touch = false): string {
  const browser =
    /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /CriOS|Chrome\/|Chromium\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Browser'
  const os =
    /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && touch) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows'
    : /Linux/.test(ua) ? 'Linux'
    : ''
  return os ? `${browser} on ${os}` : browser
}

/** Groups a base32 secret for reading aloud / typing: "JBSW Y3DP EHPK 3PXP". */
export function groupSecret(s: string): string {
  return s.replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ')
}
