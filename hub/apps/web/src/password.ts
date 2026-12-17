// Dependency-free password strength estimate for the create/change password forms.
// It is a rough guess-cost estimate (bits), discounting common words, repeats, sequences and keyboard runs.
// The owner password wraps the hub's data key (Argon2id), so the forms require MIN_PASSWORD characters and
// at least a "Fair" score; the hub may enforce its own rule as well.

export const MIN_PASSWORD = 12
export interface Strength { score: 0 | 1 | 2 | 3 | 4; label: string; hint: string; bits: number }

const LABELS = ['Very weak', 'Weak', 'Fair', 'Good', 'Strong'] as const
const COMMON = [
  'password', 'passwort', 'qwerty', 'azerty', 'qwertz', 'letmein', 'welcome', 'admin', 'administrator', 'iloveyou',
  'monkey', 'dragon', 'sunshine', 'princess', 'football', 'baseball', 'soccer', 'master', 'shadow', 'hello', 'freedom',
  'whatever', 'trustno', 'secret', 'login', 'access', 'changeme', 'default', 'agenthub', 'agent', 'hub', 'test',
  'zxcvbn', 'asdf', 'qazwsx', 'pass', 'love', 'abc', 'user', 'root', 'summer', 'winter', 'spring', 'autumn',
].sort((a, b) => b.length - a.length)
const KEYBOARD_ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm']
const LEET: Record<string, string> = { '0': 'o', '1': 'l', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' }

function poolBits(pw: string): number {
  let pool = 0
  if (/[a-z]/.test(pw)) pool += 26
  if (/[A-Z]/.test(pw)) pool += 26
  if (/[0-9]/.test(pw)) pool += 10
  if (/[!-\/:-@\[-`{-~]/.test(pw)) pool += 33 // ASCII punctuation
  if (/\s/.test(pw)) pool += 1
  if (/[^\x00-\x7f]/.test(pw)) pool += 100
  return Math.log2(Math.max(pool, 2))
}

function adjacentOnKeyboard(a: string, b: string): boolean {
  for (const row of KEYBOARD_ROWS) {
    const i = row.indexOf(a), j = row.indexOf(b)
    if (i >= 0 && j >= 0 && Math.abs(i - j) === 1) return true
  }
  return false
}

/** Bits for a run of characters, with repeats/sequences/keyboard runs nearly free. */
function runBits(chars: string[], perChar: number): number {
  let bits = 0
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!, p = chars[i - 1]
    if (p === undefined) { bits += perChar; continue }
    const lc = c.toLowerCase(), lp = p.toLowerCase()
    const d = (lc.codePointAt(0) ?? 0) - (lp.codePointAt(0) ?? 0)
    if (lc === lp) bits += 1
    else if (Math.abs(d) === 1 && /[a-z0-9]/.test(lc) && /[a-z0-9]/.test(lp)) bits += 1
    else if (adjacentOnKeyboard(lc, lp)) bits += 1.5
    else bits += perChar
  }
  return bits
}

function estimateBits(pw: string): number {
  const chars = [...pw]
  const perChar = poolBits(pw)
  // a password that is one block repeated ("abcabcabc") costs the block plus the repeat count
  for (let len = 1; len <= chars.length / 2; len++) {
    if (chars.length % len) continue
    const block = chars.slice(0, len).join('')
    if (block.repeat(chars.length / len) === pw) return estimateBits(block) + Math.log2(chars.length / len)
  }
  // replace common words (after undoing leetspeak) with a small fixed cost
  const plain = chars.map((c) => LEET[c] ?? c.toLowerCase()).join('')
  const wordBits = Math.log2(COMMON.length) + 1
  let bits = 0, run: string[] = []
  for (let i = 0; i < chars.length;) {
    const w = COMMON.find((x) => plain.startsWith(x, i))
    if (w) { bits += runBits(run, perChar) + wordBits; run = []; i += w.length; continue }
    run.push(chars[i]!); i++
  }
  return bits + runBits(run, perChar)
}

export function passwordStrength(pw: string): Strength {
  const length = [...pw].length
  if (!length) return { score: 0, label: '', hint: `At least ${MIN_PASSWORD} characters. Four or more random words work well.`, bits: 0 }
  const bits = Math.round(estimateBits(pw))
  let score: Strength['score'] = bits < 30 ? 0 : bits < 45 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4
  let hint: string
  if (length < MIN_PASSWORD) {
    score = Math.min(score, 1) as Strength['score']
    hint = `Use at least ${MIN_PASSWORD} characters (${MIN_PASSWORD - length} more).`
  } else if (score <= 1) hint = 'Easy to guess. Avoid common words, repeats and sequences; a few random words work well.'
  else if (score === 2) hint = 'Okay. Another word or a few more characters make it much stronger.'
  else hint = score === 3 ? 'Hard to guess.' : 'Very hard to guess.'
  return { score, label: LABELS[score], hint, bits }
}

/** The create/change forms accept a password only when this is true. */
export function acceptablePassword(pw: string): boolean {
  return [...pw].length >= MIN_PASSWORD && passwordStrength(pw).score >= 2
}
