# @hub/auth

Auth primitives for the hub (D5). All state goes through `AuthStore`; `MemoryAuthStore` is for tests/dev, the hub should back it with its encrypted store (D4).

- `hashPassword` / `verifyPassword`: Argon2id via `node:crypto.argon2`, PHC-style string.
- `generateTotpSecret`, `totp`, `verifyTotp`, `totpUri`: RFC 6238 (SHA-1, 30 s, +/-1 step).
- `createSession` / `validateSession` / `revokeSession` / `listSessions`: 32-byte random ids, 30-day expiry, per-device label. Put the id in an httpOnly cookie.
- `createPairingCode` (6 digits, 5 min, one use) -> `redeemPairingCode` (returns `{machine, key}`; key is shown once, only its SHA-256 is stored) -> `verifyMachineKey` / `revokeMachine`.
- `startPasskeyRegistration` / `finishPasskeyRegistration` / `startPasskeyAuthentication` / `finishPasskeyAuthentication`: @simplewebauthn/server wrappers; one pending challenge per user and kind, consumed on use, 5 min expiry.

Not here: vault key wrapping / recovery key (D4), rate limiting of password and pairing attempts.
