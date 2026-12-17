import { describe, expect, it } from 'vitest'
import { acceptablePassword, MIN_PASSWORD, passwordStrength } from '../src/password'
import { deviceLabel, formatAgo, formatCountdown, groupSecret, parseRetryAfter, toMs } from '../src/format'

describe('passwordStrength', () => {
  it('rates guessable passwords low and random or long ones high', () => {
    expect(passwordStrength('').score).toBe(0)
    expect(passwordStrength('short').hint).toMatch(`at least ${MIN_PASSWORD}`)
    for (const weak of ['password1234', 'aaaaaaaaaaaa', 'qwertyuiop12', 'abcabcabcabc', 'P@ssw0rd2026', '123456789012', 'agenthub2026!']) {
      expect(passwordStrength(weak).score, weak).toBeLessThanOrEqual(1)
      expect(acceptablePassword(weak), weak).toBe(false)
    }
    expect(passwordStrength('kX9#mQ2$vL7!').score).toBeGreaterThanOrEqual(3)
    expect(passwordStrength('correct horse battery staple').score).toBe(4)
    expect(passwordStrength('mvqtzhkpwrnd').score).toBeGreaterThanOrEqual(2) // 12 random lowercase letters
    expect(acceptablePassword('correct horse battery staple')).toBe(true)
    expect(acceptablePassword('Tr0ub4dor&3')).toBe(false) // 11 characters
  })
})

describe('format', () => {
  it('parses times, countdowns, Retry-After and secrets', () => {
    expect(toMs('2026-11-26T10:00:00Z')).toBe(Date.parse('2026-11-26T10:00:00Z'))
    expect(toMs(1_764_000_000)).toBe(1_764_000_000_000) // seconds
    expect(toMs(1_764_000_000_000)).toBe(1_764_000_000_000)
    expect(toMs('nope')).toBeUndefined()
    expect(formatCountdown(299_001)).toBe('5:00')
    expect(formatCountdown(299_000)).toBe('4:59')
    expect(formatCountdown(3_723_000)).toBe('1:02:03')
    expect(formatCountdown(-5)).toBe('0:00')
    const now = Date.parse('2026-11-26T10:00:00Z')
    expect(formatAgo('2026-11-26T09:55:00Z', now)).toBe('5 min ago')
    expect(formatAgo('2026-12-01T10:00:00Z', now)).toBe('in 5 days')
    expect(parseRetryAfter('900', now)).toBe(900)
    expect(parseRetryAfter('Thu, 26 Nov 2026 10:01:00 GMT', now)).toBe(60)
    expect(parseRetryAfter(null, now)).toBeUndefined()
    expect(groupSecret('JBSWY3DPEHPK3PXP')).toBe('JBSW Y3DP EHPK 3PXP')
  })

  it('labels devices from the user agent', () => {
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1')).toBe('Safari on iPhone')
    expect(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')).toBe('Chrome on macOS')
    expect(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', true)).toBe('Safari on iPad')
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0')).toBe('Edge on Windows')
    expect(deviceLabel('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36')).toBe('Chrome on Android')
    expect(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox on Linux')
  })
})
