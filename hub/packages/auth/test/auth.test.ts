import { describe, it, expect } from "vitest";
import {
  hashPassword, verifyPassword, hotp, totp, verifyTotp, generateTotpSecret, base32Encode, base32Decode,
  MemoryAuthStore, createSession, validateSession, revokeSession, listSessions, SESSION_TTL_MS,
  createPairingCode, redeemPairingCode, verifyMachineKey, revokeMachine, PAIRING_TTL_MS,
  startPasskeyRegistration, startPasskeyAuthentication, finishPasskeyRegistration,
} from "../src/index.ts";

const FAST = { memory: 1024, passes: 1, parallelism: 1, tagLength: 32 };

describe("password", () => {
  it("hashes with argon2id and verifies", async () => {
    const h = await hashPassword("hunter2", FAST);
    expect(h.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword("hunter2", h)).toBe(true);
    expect(await verifyPassword("hunter3", h)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });
});

describe("totp", () => {
  const secret = Buffer.from("12345678901234567890");
  it("matches RFC 4226 HOTP vectors", () => {
    expect(hotp(secret, 0)).toBe("755224");
    expect(hotp(secret, 9)).toBe("520489");
  });
  it("matches RFC 6238 SHA-1 vectors (8 digits)", () => {
    const b32 = base32Encode(secret);
    expect(totp(b32, 59_000, 8)).toBe("94287082");
    expect(totp(b32, 1111111109_000, 8)).toBe("07081804");
  });
  it("verifies within window and rejects outside", () => {
    const s = generateTotpSecret();
    expect(base32Encode(base32Decode(s))).toBe(s);
    const now = 1_700_000_000_000;
    expect(verifyTotp(s, totp(s, now - 30_000), now)).toBe(true);
    expect(verifyTotp(s, totp(s, now - 120_000), now)).toBe(false);
  });
});

describe("sessions", () => {
  it("creates 30-day sessions, lists, expires and revokes", () => {
    const st = new MemoryAuthStore(); const now = 1000;
    const a = createSession(st, "u", "laptop", now); createSession(st, "u", "phone", now);
    expect(a.id.length).toBeGreaterThan(30);
    expect(a.expiresAt - a.createdAt).toBe(SESSION_TTL_MS);
    expect(validateSession(st, a.id, now + 1)?.deviceLabel).toBe("laptop");
    expect(listSessions(st, "u", now).map((s) => s.deviceLabel).sort()).toEqual(["laptop", "phone"]);
    expect(validateSession(st, a.id, now + SESSION_TTL_MS)).toBeUndefined();
    expect(revokeSession(st, a.id)).toBe(true);
    expect(validateSession(st, a.id, now + 1)).toBeUndefined();
    expect(listSessions(st, "u", now)).toHaveLength(1);
  });
});

describe("pairing", () => {
  it("6-digit, one-use, expiring codes yielding revocable machine keys", () => {
    const st = new MemoryAuthStore(); const now = 5000;
    const p = createPairingCode(st, "u", now);
    expect(p.code).toMatch(/^\d{6}$/);
    const r = redeemPairingCode(st, p.code, "mac", now + 1)!;
    expect(r.machine.userId).toBe("u");
    expect(redeemPairingCode(st, p.code, "mac2", now + 2)).toBeUndefined();
    expect(verifyMachineKey(st, r.key)?.id).toBe(r.machine.id);
    expect(verifyMachineKey(st, r.key + "x")).toBeUndefined();
    revokeMachine(st, r.machine.id);
    expect(verifyMachineKey(st, r.key)).toBeUndefined();
    const late = createPairingCode(st, "u", now);
    expect(redeemPairingCode(st, late.code, "m", now + PAIRING_TTL_MS)).toBeUndefined();
  });
});

describe("webauthn", () => {
  const rp = { rpName: "Agent Hub", rpID: "localhost", origin: "http://localhost:3000" };
  it("generates registration options and stores the challenge once", async () => {
    const st = new MemoryAuthStore();
    st.putCredential({ id: "cred1", userId: "u", publicKey: new Uint8Array([1]), counter: 0 });
    const o = await startPasskeyRegistration(st, rp, "u", "owner");
    expect(o.rp.id).toBe("localhost");
    expect(o.excludeCredentials?.map((c) => c.id)).toEqual(["cred1"]);
    expect(st.challenges.get("u:register")?.challenge).toBe(o.challenge);
    expect(await finishPasskeyRegistration(st, rp, "other", {} as never)).toBe(false);
    expect(st.takeChallenge("u", "register")?.challenge).toBe(o.challenge);
    expect(st.takeChallenge("u", "register")).toBeUndefined();
  });
  it("generates authentication options with allowCredentials", async () => {
    const st = new MemoryAuthStore();
    st.putCredential({ id: "cred1", userId: "u", publicKey: new Uint8Array([1]), counter: 0 });
    const o = await startPasskeyAuthentication(st, rp, "u");
    expect(o.allowCredentials?.map((c) => c.id)).toEqual(["cred1"]);
    expect(st.challenges.get("u:authenticate")?.challenge).toBe(o.challenge);
  });
});
