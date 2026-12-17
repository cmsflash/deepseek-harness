# @hub/crypto

Encryption at rest for the hub (decision D4).

- `KeyVault(keyfilePath, {kdf?})`: `init(password) -> {recoveryKey}` creates a random 256-bit data key and stores it in a JSON keyfile (mode 0600) wrapped twice: by Argon2id(password, random salt) (default 64 MiB / 3 passes / 4 lanes, Node 24 `crypto.argon2`) and by the recovery key (256 random bits, shown once as dashed base32; HKDF to a KEK). `unlock(passwordOrRecoveryKey)`, `lock()`, `isLocked()`, `cipher()` (throws while locked), `changePassword(currentOrRecovery, next)`, `fingerprint()`.
- The vault starts locked after every process start; the hub must stay LOCKED until the owner signs in.
- `Cipher(key)`: `encrypt(plaintext, aad?) -> Buffer`, `decrypt(blob, aad?)`, `decryptString`. AES-256-GCM, envelope `[version 0x01][96-bit random nonce][ciphertext][128-bit tag]`; the version byte is authenticated with the AAD. Use the AAD to bind a ciphertext to its location (e.g. table + row id).

Not done yet: recovery-key rotation, keyfile backup, KDF parameter upgrade on unlock.
