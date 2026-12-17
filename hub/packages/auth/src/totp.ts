import { createHmac, randomBytes } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(buf: Uint8Array): string {
  let bits = 0, val = 0, out = "";
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  let bits = 0, val = 0; const out: number[] = [];
  for (const c of s.toUpperCase().replace(/=+$/, "").replace(/\s/g, "")) {
    const i = B32.indexOf(c); if (i < 0) throw new Error("invalid base32");
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string { return base32Encode(randomBytes(20)); }

/** RFC 4226 HOTP with SHA-1, 6 digits. */
export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", secret).update(msg).digest();
  const off = h[h.length - 1]! & 0xf;
  const code = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(code % 10 ** digits).padStart(digits, "0");
}

/** RFC 6238 TOTP, 30 s step. */
export function totp(secretB32: string, nowMs = Date.now(), digits = 6): string {
  return hotp(base32Decode(secretB32), Math.floor(nowMs / 30000), digits);
}

/** Accepts codes within +/- `window` steps. */
export function verifyTotp(secretB32: string, code: string, nowMs = Date.now(), window = 1): boolean {
  const key = base32Decode(secretB32); const step = Math.floor(nowMs / 30000);
  for (let w = -window; w <= window; w++) if (hotp(key, step + w, code.length) === code) return true;
  return false;
}

export function totpUri(secretB32: string, account: string, issuer = "Agent Hub"): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}`;
}
