# @hub/store

SQLite persistence for the hub on Node's built-in `node:sqlite` (`DatabaseSync`, WAL). No extra deps.

```ts
import { HubStore, StoreError } from '@hub/store'
// Round 4: construct only after the vault is unlocked, with its cipher.
const store = new HubStore({ dbPath: '/data/hub.db', blobDir: '/data/blobs', cipher }) // dbPath defaults to ':memory:'; `now` injectable for tests
```

- At rest encryption: pass `cipher: Cipher` (`{encrypt(buf, aad), decrypt(buf, aad)}`, synchronous Buffers) in the options. Then
  thread titles, event bodies, raw chunk data, blob files, decision/Q&A JSON and kv values are encrypted (aad = `table:id...`,
  e.g. `events:<threadId>:<seq>`, `blobs:<sha256>`, `kv:<ns>:<key>`); text columns are stored as `enc:<base64>`. Ids, seq,
  offsets, timestamps, state, raw file names, kv namespaces and kv keys stay plaintext; event idempotency keys are stored only
  as sha256 digests. With a cipher, `listThreads({q})` filters titles after decryption. Reading encrypted rows with no cipher throws.

## Public API (class `HubStore`)
- Schema: `PRAGMA user_version` migrations array (v1 base, v2 = `kv` table + `events.key` column with a unique
  `(thread_id, key)` index for non-null keys, v3 (D12 B) = `threads.archived` and `threads.activity_at`).
  `schemaVersion()` (3), `tx(fn)` (BEGIN IMMEDIATE, nestable), `close()` (idempotent).
- Threads: `createThread(NewThread)`, `getThread`, `findByNative(harness, nativeId, machineId?)`, `updateThread(id, patch)`
  (pass a key as `undefined` to clear it), `deleteThread` (cascades events/raw/queue/decisions/qa/lock),
  `listThreads({state, machineId, harness, origin, parentId (null = top level), q (title LIKE), includeArchived, archived, limit})`,
  newest activity first (`COALESCE(activity_at, updated_at)`). `archived` filters on `Thread.archived` (archived in the
  native app); `includeArchived` is about state 'archived' (migrated away). `updatedAt` still moves on every append.
  Unique index on (native harness, nativeId, machineId); a violation throws `StoreError('conflict')`.
  Explicit `undefined` fields in `createThread` input fall back to defaults (title 'Untitled', state 'idle', origin 'hub').
- Events: `appendEvents(threadId, (EventBody | NewEventInput)[])`, `NewEventInput = {body, at?, nativeOffset?, key?}`.
  Assigns gapless seq in one transaction and updates `thread.lastSeq`. An input whose `key` is already stored for that thread
  (or repeats a key earlier in the same batch) is skipped silently; the result holds **only the newly appended events**. A batch
  that is all duplicates changes nothing (no `lastSeq` / `updatedAt` bump). `key` `undefined`/`null`/`''` = no key (never
  deduplicated). Keys are per thread. `listEvents(threadId, after = 0, limit = 500)`.
- Raw native bytes: `appendRaw(RawChunk)` -> `'appended' | 'duplicate'`; byte offsets (utf8). Throws `StoreError`
  code `raw_gap` (start > stored end) or `raw_overlap` (overlapping, different bytes). Exact replay of any already-stored
  range (even spanning several chunks) is `'duplicate'`; a replay whose stored prefix matches and that extends past the
  stored end appends only the new tail (`'appended'`). Negative/non-integer offsets -> `invalid`.
  `readRaw(threadId, file, from)` -> Buffer; `readRawIter(threadId, file, from = 0, chunkBytes = 1 MiB)` -> `Generator<Buffer>`
  streams the same bytes without one big Buffer: pieces of exactly `chunkBytes` (the last may be shorter); each step is its own
  indexed point query, so no statement stays open across yields (the caller may write to the store between steps; rows appended
  meanwhile are included, a `deleteRaw` ends the stream). `rawEnd`, `rawFiles`, `deleteRaw(threadId, file?)` (after native truncation).
- Key/value (auth state, sessions, settings): `kvGet(ns, key)` -> parsed JSON or `undefined`, `kvSet(ns, key, value)` (JSON;
  `undefined`, functions, BigInt, cycles -> `StoreError('invalid')`), `kvDelete(ns, key)` -> boolean, `kvList(ns)` ->
  `{key, value}[]` ordered by key. ns and key must be strings. **ns and key are plaintext: never use a secret (session id,
  token, pairing code) as a key; hash it first.**
- Machines: `upsertMachine`, `setPresence(id, online)`, `getMachine`, `listMachines`, `markAllOffline()` (on hub boot).
- Queue: `enqueue(threadId, machineId, content, model?)`, `peek(threadId)`, `ack(id)`, `pendingForThread`,
  `pendingForMachine` (replay on reconnect), `retargetQueue(threadId, machineId)` (migration).
- Decisions: `upsertDecision` (number omitted -> next = max(all ever, incl. decided/deleted) + 1; a counter table keeps
  numbers from being reused after delete), `getDecision`, `listDecisions(threadId, status?)`, `answerDecision(threadId, n, answer)`
  (sets decided + decidedAt), `deleteDecision`, `nextDecisionNumber`. Validates >= 2 options.
- Q&A: `addQuestion(threadId, question, {followUpOf?, dispatchedTo?})` numbers "4" or "3.2"; `upsertQA`, `getQA`,
  `answerQA`, `listQA` (follow-up of a missing Q throws `not_found`) (numeric order 1, 1.1, 1.2, 2, ..., 10), `nextQANumber`.
- Providers: `upsertProvider`, `getProvider`, `listProviders`, `deleteProvider`, `seedProviders` (does not overwrite edits).
- Blobs: `putBlob(data, mediaType?)` -> `{id: sha256, size}` stored at `<blobDir>/<id[0:2]>/<id>` (atomic rename, dedup),
  `getBlob`, `blobInfo`. Ids validated (no path traversal).
- Tokens: `createToken(kind 'user'|'machine', subject, label?)` returns plaintext once (prefix `hu_`/`hm_`), stores sha256
  only; `verifyToken(token, kind?)`, `revokeToken`, `revokeTokensFor(subject)`, `listTokens`.
- Writer lock: `acquireLock(threadId, machineId, ttlMs)` (acquire or renew; false if another holder is unexpired),
  `releaseLock(threadId, machineId?)`, `lockHolder(threadId)`.

## Tests
`npx vitest run packages/store` (48 tests, temp dirs only; `test/round4.test.ts` covers the v1 -> v3 upgrade in place, event
keys, kv with and without a cipher, `readRawIter` and `close`). Typecheck: `npx tsc --noEmit -p packages/store`
(tsconfig maps `@hub/protocol` to its source via `paths`).

## Not done / next
- Queue rows are kept after ack (no pruning job); no event retention/compaction.
- No blob garbage collection; no multi-process locking beyond SQLite's.
- `readRaw` still builds one Buffer (kept for small reads and `appendRaw`'s overlap check); use `readRawIter` for whole files.
- Event keys are kept as long as their events (no expiry); a key is a position or request id, not content, so a rewritten
  native file whose new lines land on old offsets produces keys the store already has (those events are skipped).
- Upserting a decision with an explicit number of a deleted decision re-creates it (needed for event replay).
- Future schema changes: append SQL to `MIGRATIONS`.
