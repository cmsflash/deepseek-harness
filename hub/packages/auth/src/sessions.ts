import { randomBytes } from "node:crypto";
import type { AuthStore, Session } from "./store.ts";

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export function createSession(store: AuthStore, userId: string, deviceLabel: string, now = Date.now()): Session {
  const s: Session = { id: randomBytes(32).toString("base64url"), userId, deviceLabel, createdAt: now, expiresAt: now + SESSION_TTL_MS, revoked: false };
  store.putSession(s);
  return s;
}
export function validateSession(store: AuthStore, id: string, now = Date.now()): Session | undefined {
  const s = store.getSession(id);
  return s && !s.revoked && s.expiresAt > now ? s : undefined;
}
export function revokeSession(store: AuthStore, id: string): boolean {
  const s = store.getSession(id); if (!s) return false;
  store.putSession({ ...s, revoked: true }); return true;
}
export function listSessions(store: AuthStore, userId: string, now = Date.now()): Session[] {
  return store.listSessions(userId).filter((s) => !s.revoked && s.expiresAt > now);
}
