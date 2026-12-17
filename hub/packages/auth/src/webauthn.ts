import {
  generateRegistrationOptions, generateAuthenticationOptions, verifyRegistrationResponse, verifyAuthenticationResponse,
  type RegistrationResponseJSON, type AuthenticationResponseJSON, type AuthenticatorTransport,
} from "@simplewebauthn/server";
import type { AuthStore } from "./store.ts";

export interface RpConfig { rpName: string; rpID: string; origin: string }
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export async function startPasskeyRegistration(store: AuthStore, rp: RpConfig, userId: string, userName: string, now = Date.now()) {
  const opts = await generateRegistrationOptions({
    rpName: rp.rpName, rpID: rp.rpID, userName, userID: new TextEncoder().encode(userId),
    excludeCredentials: store.listCredentials(userId).map((c) => ({ id: c.id, transports: c.transports as AuthenticatorTransport[] })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
  });
  store.putChallenge({ userId, challenge: opts.challenge, kind: "register", expiresAt: now + CHALLENGE_TTL_MS });
  return opts;
}

export async function finishPasskeyRegistration(store: AuthStore, rp: RpConfig, userId: string, response: RegistrationResponseJSON, now = Date.now()): Promise<boolean> {
  const ch = store.takeChallenge(userId, "register");
  if (!ch || ch.expiresAt <= now) return false;
  const v = await verifyRegistrationResponse({ response, expectedChallenge: ch.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID });
  if (!v.verified || !v.registrationInfo) return false;
  const c = v.registrationInfo.credential;
  store.putCredential({ id: c.id, userId, publicKey: c.publicKey, counter: c.counter, transports: c.transports });
  return true;
}

export async function startPasskeyAuthentication(store: AuthStore, rp: RpConfig, userId: string, now = Date.now()) {
  const opts = await generateAuthenticationOptions({
    rpID: rp.rpID, userVerification: "preferred",
    allowCredentials: store.listCredentials(userId).map((c) => ({ id: c.id, transports: c.transports as AuthenticatorTransport[] })),
  });
  store.putChallenge({ userId, challenge: opts.challenge, kind: "authenticate", expiresAt: now + CHALLENGE_TTL_MS });
  return opts;
}

export async function finishPasskeyAuthentication(store: AuthStore, rp: RpConfig, userId: string, response: AuthenticationResponseJSON, now = Date.now()): Promise<boolean> {
  const ch = store.takeChallenge(userId, "authenticate");
  if (!ch || ch.expiresAt <= now) return false;
  const cred = store.listCredentials(userId).find((c) => c.id === response.id);
  if (!cred) return false;
  const v = await verifyAuthenticationResponse({
    response, expectedChallenge: ch.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID,
    credential: { id: cred.id, publicKey: cred.publicKey as Uint8Array<ArrayBuffer>, counter: cred.counter, transports: cred.transports as AuthenticatorTransport[] },
  });
  if (!v.verified) return false;
  store.putCredential({ ...cred, counter: v.authenticationInfo.newCounter });
  return true;
}
