import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { AuthStore, Machine, PairingCode } from "./store.ts";

export const PAIRING_TTL_MS = 5 * 60 * 1000;
const sha = (s: string) => createHash("sha256").update(s).digest();

export function createPairingCode(store: AuthStore, userId: string, now = Date.now()): PairingCode {
  let code: string;
  do code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  while (store.getPairing(code) && !store.getPairing(code)!.used && store.getPairing(code)!.expiresAt > now);
  const p: PairingCode = { code, userId, expiresAt: now + PAIRING_TTL_MS, used: false };
  store.putPairing(p);
  return p;
}

/** Redeems a code once; returns the machine record and its secret key (shown only here). */
export function redeemPairingCode(store: AuthStore, code: string, machineName: string, now = Date.now()): { machine: Machine; key: string } | undefined {
  const p = store.getPairing(code);
  if (!p || p.used || p.expiresAt <= now) return undefined;
  store.putPairing({ ...p, used: true });
  const id = randomBytes(9).toString("base64url");
  const key = `${id}.${randomBytes(32).toString("base64url")}`;
  const machine: Machine = { id, name: machineName, userId: p.userId, keyHash: sha(key).toString("hex"), createdAt: now, revoked: false };
  store.putMachine(machine);
  return { machine, key };
}

export function verifyMachineKey(store: AuthStore, key: string): Machine | undefined {
  const m = store.getMachine(key.split(".")[0] ?? "");
  if (!m || m.revoked) return undefined;
  return timingSafeEqual(sha(key), Buffer.from(m.keyHash, "hex")) ? m : undefined;
}

export function revokeMachine(store: AuthStore, id: string): boolean {
  const m = store.getMachine(id); if (!m) return false;
  store.putMachine({ ...m, revoked: true }); return true;
}
