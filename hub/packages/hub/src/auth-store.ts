// packages/auth's AuthStore on top of the store's key-value API (contract [A]: kvGet/kvSet/kvDelete/kvList; values are
// JSON, encrypted at rest with aad "kv:<ns>:<key>"). Keys are stored in plaintext, so no secret is ever used as a key:
// sessions are keyed by sha256(session token) (the "handle", safe to show in session lists), machines by the key id
// (the public part of "<id>.<secret>"), passkeys by credential id.
import { createHash } from 'node:crypto'
import type { AuthStore, Challenge, Machine, PairingCode, PasskeyCredential, Session } from '../../auth/src/index.ts'

export interface KvLike {
  kvGet(ns: string, key: string): unknown | undefined
  kvSet(ns: string, key: string, value: unknown): void
  kvDelete(ns: string, key: string): boolean
  kvList(ns: string): { key: string; value: unknown }[]
}

/** In-memory KvLike for tests (deep-copies values like a JSON store would). */
export class MemoryKv implements KvLike {
  data = new Map<string, Map<string, string>>()
  kvGet(ns: string, key: string) { const v = this.data.get(ns)?.get(key); return v === undefined ? undefined : JSON.parse(v) }
  kvSet(ns: string, key: string, value: unknown) {
    let m = this.data.get(ns); if (!m) this.data.set(ns, (m = new Map()))
    m.set(key, JSON.stringify(value))
  }
  kvDelete(ns: string, key: string) { return this.data.get(ns)?.delete(key) ?? false }
  kvList(ns: string) { return [...(this.data.get(ns) ?? new Map<string, string>())].map(([key, v]) => ({ key, value: JSON.parse(v) })) }
}

export const NS = {
  user: 'auth.user',
  sessions: 'auth.sessions',
  passkeys: 'auth.passkeys',
  machines: 'auth.machines',
  pairing: 'auth.pairing',
  challenges: 'auth.challenges',
} as const

export const OWNER_ID = 'owner'

/** The single owner: password hash (Argon2id PHC string) and TOTP state. */
export interface OwnerRecord {
  passwordHash?: string
  createdAt: number
  passwordChangedAt?: number
  totp?: { secret: string; enabledAt: number; lastStep: number }
  totpPending?: { secret: string; createdAt: number }
}

export type StoredSession = Omit<Session, 'id'> & { lastSeen?: number }
export type SessionRecord = Session & { lastSeen?: number } // id = handle (sha256 of the token)
export type MachineRecord = Machine & { hubMachineId?: string; revokedAt?: number }
export type PasskeyRecord = PasskeyCredential & { label?: string; createdAt?: number; lastUsedAt?: number }

export const sessionHandle = (token: string) => createHash('sha256').update(token).digest('hex')

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64url')
const unb64 = (s: unknown) => new Uint8Array(Buffer.from(String(s ?? ''), 'base64url'))

export class KvAuthStore implements AuthStore {
  constructor(public kv: KvLike) {}

  // ---- owner ----
  owner(): OwnerRecord | undefined { return this.kv.kvGet(NS.user, OWNER_ID) as OwnerRecord | undefined }
  saveOwner(o: OwnerRecord) { this.kv.kvSet(NS.user, OWNER_ID, o) }

  // ---- sessions: putSession/getSession take the TOKEN; listSessions returns records whose id is the handle ----
  putSession(s: Session) {
    const { id, ...rest } = s
    const prev = this.kv.kvGet(NS.sessions, sessionHandle(id)) as StoredSession | undefined
    this.kv.kvSet(NS.sessions, sessionHandle(id), { ...prev, ...rest })
  }
  getSession(token: string): Session | undefined {
    const r = this.kv.kvGet(NS.sessions, sessionHandle(token)) as StoredSession | undefined
    return r ? { ...r, id: token } : undefined
  }
  listSessions(userId: string): SessionRecord[] {
    return this.kv.kvList(NS.sessions).map(({ key, value }) => ({ ...(value as StoredSession), id: key })).filter(s => s.userId === userId)
  }
  getSessionByHandle(handle: string): SessionRecord | undefined {
    const r = this.kv.kvGet(NS.sessions, handle) as StoredSession | undefined
    return r ? { ...r, id: handle } : undefined
  }
  touchSession(handle: string, at: number) {
    const r = this.kv.kvGet(NS.sessions, handle) as StoredSession | undefined
    if (r) this.kv.kvSet(NS.sessions, handle, { ...r, lastSeen: at })
  }
  deleteSession(handle: string): boolean { return this.kv.kvDelete(NS.sessions, handle) }
  /** Drops expired and revoked sessions. */
  pruneSessions(now: number): number {
    let n = 0
    for (const { key, value } of this.kv.kvList(NS.sessions)) {
      const s = value as StoredSession
      if (s.revoked || s.expiresAt <= now) { this.kv.kvDelete(NS.sessions, key); n++ }
    }
    return n
  }

  // ---- pairing codes (6 digits, 5 min, one use) ----
  putPairing(p: PairingCode) { this.kv.kvSet(NS.pairing, p.code, p) }
  getPairing(code: string): PairingCode | undefined { return this.kv.kvGet(NS.pairing, code) as PairingCode | undefined }
  prunePairings(now: number) {
    for (const { key, value } of this.kv.kvList(NS.pairing)) {
      const p = value as PairingCode
      if (p.used || p.expiresAt <= now) this.kv.kvDelete(NS.pairing, key)
    }
  }

  // ---- machines (auth id = public part of the key; hubMachineId = the hub's "m_<slug>") ----
  putMachine(m: Machine) {
    const prev = this.kv.kvGet(NS.machines, m.id) as MachineRecord | undefined
    this.kv.kvSet(NS.machines, m.id, { ...prev, ...m })
  }
  getMachine(id: string): MachineRecord | undefined { return this.kv.kvGet(NS.machines, id) as MachineRecord | undefined }
  listMachines(userId: string): MachineRecord[] { return this.allMachines().filter(m => m.userId === userId) }
  allMachines(): MachineRecord[] { return this.kv.kvList(NS.machines).map(({ value }) => value as MachineRecord) }
  activeMachinesFor(hubMachineId: string): MachineRecord[] { return this.allMachines().filter(m => !m.revoked && m.hubMachineId === hubMachineId) }

  // ---- passkeys (publicKey kept as base64url in JSON) ----
  putCredential(c: PasskeyCredential) {
    const prev = this.kv.kvGet(NS.passkeys, c.id) as Record<string, unknown> | undefined
    this.kv.kvSet(NS.passkeys, c.id, { ...prev, ...c, publicKey: b64(c.publicKey) })
  }
  listCredentials(userId: string): PasskeyRecord[] {
    return this.kv.kvList(NS.passkeys).map(({ value }) => {
      const v = value as Record<string, unknown>
      return { ...(v as unknown as PasskeyRecord), publicKey: unb64(v.publicKey) }
    }).filter(c => c.userId === userId)
  }
  updateCredential(id: string, patch: Partial<Pick<PasskeyRecord, 'label' | 'createdAt' | 'lastUsedAt'>>): boolean {
    const v = this.kv.kvGet(NS.passkeys, id) as Record<string, unknown> | undefined
    if (!v) return false
    this.kv.kvSet(NS.passkeys, id, { ...v, ...patch })
    return true
  }
  deleteCredential(id: string): boolean { return this.kv.kvDelete(NS.passkeys, id) }

  // ---- WebAuthn challenges (one pending per user and kind) ----
  putChallenge(c: Challenge) { this.kv.kvSet(NS.challenges, `${c.userId}:${c.kind}`, c) }
  takeChallenge(userId: string, kind: Challenge['kind']): Challenge | undefined {
    const k = `${userId}:${kind}`
    const c = this.kv.kvGet(NS.challenges, k) as Challenge | undefined
    if (c) this.kv.kvDelete(NS.challenges, k)
    return c
  }
}
