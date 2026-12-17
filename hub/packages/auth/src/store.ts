export interface Session { id: string; userId: string; deviceLabel: string; createdAt: number; expiresAt: number; revoked: boolean }
export interface PairingCode { code: string; userId: string; expiresAt: number; used: boolean }
export interface Machine { id: string; name: string; userId: string; keyHash: string; createdAt: number; revoked: boolean }
export interface PasskeyCredential { id: string; userId: string; publicKey: Uint8Array; counter: number; transports?: string[] }
export interface Challenge { userId: string; challenge: string; kind: "register" | "authenticate"; expiresAt: number }

/** Storage boundary; the hub supplies an encrypted, persistent implementation. */
export interface AuthStore {
  putSession(s: Session): void; getSession(id: string): Session | undefined; listSessions(userId: string): Session[];
  putPairing(p: PairingCode): void; getPairing(code: string): PairingCode | undefined;
  putMachine(m: Machine): void; getMachine(id: string): Machine | undefined; listMachines(userId: string): Machine[];
  putCredential(c: PasskeyCredential): void; listCredentials(userId: string): PasskeyCredential[];
  putChallenge(c: Challenge): void; takeChallenge(userId: string, kind: Challenge["kind"]): Challenge | undefined;
}

export class MemoryAuthStore implements AuthStore {
  sessions = new Map<string, Session>(); pairings = new Map<string, PairingCode>();
  machines = new Map<string, Machine>(); creds = new Map<string, PasskeyCredential>(); challenges = new Map<string, Challenge>();
  putSession(s: Session) { this.sessions.set(s.id, { ...s }); }
  getSession(id: string) { const s = this.sessions.get(id); return s && { ...s }; }
  listSessions(userId: string) { return [...this.sessions.values()].filter((s) => s.userId === userId).map((s) => ({ ...s })); }
  putPairing(p: PairingCode) { this.pairings.set(p.code, { ...p }); }
  getPairing(code: string) { const p = this.pairings.get(code); return p && { ...p }; }
  putMachine(m: Machine) { this.machines.set(m.id, { ...m }); }
  getMachine(id: string) { const m = this.machines.get(id); return m && { ...m }; }
  listMachines(userId: string) { return [...this.machines.values()].filter((m) => m.userId === userId).map((m) => ({ ...m })); }
  putCredential(c: PasskeyCredential) { this.creds.set(c.id, { ...c }); }
  listCredentials(userId: string) { return [...this.creds.values()].filter((c) => c.userId === userId); }
  putChallenge(c: Challenge) { this.challenges.set(`${c.userId}:${c.kind}`, { ...c }); }
  takeChallenge(userId: string, kind: Challenge["kind"]) {
    const k = `${userId}:${kind}`; const c = this.challenges.get(k); this.challenges.delete(k); return c;
  }
}
