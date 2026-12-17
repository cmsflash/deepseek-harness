# @hub/web

Installable PWA client for Agent Hub (Vite + Preact, no CSS framework). Talks only to the hub REST API and `/ws`
as specified in `@hub/protocol` and the round-4 auth contract [B]. Same-origin only: the hub serves this app, every
fetch sends `credentials: 'same-origin'`, and the httpOnly `hub_session` cookie authenticates REST and `/ws`.
No token is stored in the browser (the pre-round-4 `hub.session` localStorage token is deleted on start).

Build: `cd apps/web && npx vite build` -> `dist/` (the hub serves it as static files). Dev: `npx vite` (proxies
`/api` and `/ws` to `localhost:8787`). For passkeys in dev, start the hub with `HUB_ORIGIN=http://localhost:5173`
(WebAuthn checks the page origin). `@hub/protocol` is resolved by a vite alias and tsconfig `paths`.

## Owner sign-in (round 4, contract [B])
The screen comes from `GET /api/auth/state` (`AuthController` in `src/auth.ts`):
- **First run** (`initialized: false`): create-password screen with confirmation, show/hide and a strength meter
  (`src/password.ts`; requires 12+ characters and at least "Fair"), `POST /api/auth/setup`. Then the one-time
  recovery key screen: "Save this now. It is shown only once.", Copy button, "I saved my recovery key" checkbox
  gating Continue, and a leave-page warning while the key is on screen. The key lives only in memory.
- **Locked** (`locked: true`): "Hub restarted and is locked" ("Hub is locked" after this device's Lock now),
  password field, TOTP field when `state.totp` (or when a login 401 mentions TOTP, or via a link after a failed
  try), "Use recovery key" link. `POST /api/auth/login {password | recoveryKey, totp?, deviceLabel}` unlocks.
  No passkey button here (a passkey cannot unlock the vault; passkey login 423 also lands here with a note).
- **Sign-in** (unlocked, not signed in): "Sign in with a passkey" (only when `passkeys > 0` and WebAuthn exists;
  `/api/auth/passkey/login/options` -> `startAuthentication` -> `/verify`) plus the same password/TOTP/recovery form.
- After a **recovery-key sign-in** the app opens Settings on "Set a new password" (`POST /api/auth/password` with
  the recovery key as `current`).
- `deviceLabel` is derived from the user agent ("Safari on iPhone").

Errors: `HubApi` reports 401/423 from ordinary calls to the controller: 401 -> sign-in screen ("Your session ended")
and the service worker's cached thread data is cleared; 423 -> locked screen. Sign-in/credential forms
(`flow` requests) handle their own 401s. 429 shows "Too many attempts. Try again in m:ss" from `Retry-After`
(seconds or HTTP date) with a live countdown, and the submit button stays disabled until then.

Live socket: one `LiveSocket` (owned by the app) runs while the screen is the app or locked. `{t:'hub_state',
locked:true}` switches to the locked screen; the thread UI stays mounted but hidden, so unlocking returns to the
same place. If the page is hidden and notification permission is granted, a system notification
"Agent Hub is locked — sign in to unlock" is shown (once per lock episode; through the service worker
registration when there is one, which Android requires; click focuses or opens the app). With the app closed, the
hub's Web Push lock notice does the same (D6 A; `public/sw.js` shows fixed text for `{t:'locked', reason}`); lock
notices still on screen are closed once the app sees the hub usable again. Close code 4001
reconnects immediately (no backoff) and re-checks the state; `hub_state` unlocked also re-checks. A connection
that never opens triggers a throttled state check (session revoked, hub down). Visibility/online events re-check.
If the hub is unreachable and this device was signed in before, the app opens on cached copies with an offline
banner; otherwise an "unreachable" screen retries with backoff.

Settings tab (`src/settings.tsx`): pair a machine (`POST /api/pairing-codes`, big 6-digit code, live
"Expires in m:ss", `hubd pair --hub <origin>` with Copy), machines with Revoke (`DELETE /api/machines/:id/key`),
signed-in devices (this device first; revoke others; revoking this one signs out), passkeys (list, add with a
name defaulting to the device label via `startRegistration`, remove), two-factor codes (setup shows a QR code of
the otpauth URI, the URI as text, the grouped secret and an "open in authenticator app" link; enable/disable with a
6-digit code), change password, lock notifications (Web Push where the browser has it: Turn on lock notices / Send a
test / Turn off; otherwise the page notification; iPhone/iPad Safari outside a Home Screen app gets a hint; permission
is requested only from these buttons), Lock now, Sign out. After each sign-in the app re-sends this device's push
subscription (`syncPush`); signing out or a session ending unsubscribes the browser. Destructive actions need a second tap within 4 s.

QR codes: `src/qr.ts` is a dependency-free encoder (byte mode/UTF-8, versions 1-40, ECC L/M/Q/H, mask by penalty),
rendered as an SVG path, always dark on white.

## Thread UI (unchanged behaviour)
- Thread list: tree by `parentId` (Reports nested under Managers, orphans as roots), state badges, harness and
  machine, machine filter, search (keeps ancestors of matches), "New thread" (harness incl. `dsh`, machine, model).
  Ordered by last activity (`activityAt ?? updatedAt`: a mirrored session's own time, not when its history was uploaded).
- Archived (D12 B): threads archived in their app (Codex) and threads that migrated away sit in a collapsed "Archived"
  section under the list. The main list asks `/api/threads?archived=0`; the archived ones are fetched when the section is
  first opened (`archived=1&limit=10000`), drawn 200 at a time ("Show more"), each with its last-activity date, and then
  kept current by the live index like the rest. A thread archived in Codex shows an "archived in Codex" badge and, above
  the message box, that sending a message unarchives it in Codex first.
- Thread view: loads `/events?after=`, then live events over `/ws` (`subscribe` with `afterSeq`); reconnects with
  exponential backoff and resubscribes from the last contiguous seq. Messages, thinking (collapsed), tool calls with
  results (collapsed, machine-prefixed), permission requests with Allow/Deny, report/migrate notes, turn errors, Stop.
- Model chip + picker (server threads; `usage: 'any'` providers), composer (Cmd/Ctrl+Enter), queued/offline notes,
  Decisions & Q&A panel, Machines & Tools panel, Migrate dialog.
- PWA: manifest, SVG icon, `sw.js` (app shell cache-first, navigations network-first, thread lists/events
  network-first with offline fallback, `/__offline/thread/<id>` copy of the last-viewed thread, `clear-data`
  message, `notificationclick`). Dark mode via `prefers-color-scheme`; mobile layout (list/thread toggle under
  760px, 16px inputs so iOS does not zoom, 40px touch targets, safe-area insets). Checked at 375px: no horizontal
  scroll on any auth screen, settings or thread view.
- Seq handling is gap-safe: `applyEvents` applies only contiguous seqs and holds later ones; the app refills a gap
  with `HubApi.allEvents`; `LiveSocket` resumes from the last contiguous seq (plus `ack`).

## Files / API
- `src/api.ts`: `HubApi` (REST incl. all contract [B] auth calls, `ApiError {status, code, retryAfter}`,
  `onAuthError`), `LiveSocket` (`listen`, `start/stop/restart`, `onHubState`, `onClose {code, opened}`, 4001),
  `wsUrlFor`, `CLOSE_UNLOCKED`.
- `src/auth.ts`: `AuthController` (screens, socket lifecycle, actions `setup/confirmRecoverySaved/login/passkeyLogin/
  logout/lockNow`), `LockNotifier`, `errorText`, `needsTotp`.
- `src/app.tsx` (`App`, `createCore`), `src/auth-screens.tsx`, `src/settings.tsx`, `src/shell.tsx` (thread UI),
  `src/ui.tsx` (meter, rate limit, confirm button, QR), `src/deps.ts` (`AppDeps`: everything taken from the browser),
  `src/browser.ts` (real deps), `src/format.ts`, `src/password.ts`, `src/qr.ts`, `src/reducer.ts`, `src/main.tsx`.

## Tests
`npx vitest run apps/web` (64 tests); `npx tsc --noEmit -p apps/web`.
- `api.test.ts`: same-origin credentials, no bearer/X-Hub-Client header, every [B] path/method/body, 401/423 hook
  (not for sign-in forms), Retry-After (seconds and date), network -> status 0, 4001 immediate reconnect, close info.
- `auth.test.ts`: controller against `test/fake-hub.ts` (a fake hub implementing [B]) and a fake WebSocket: screen
  choice, setup -> recovery -> app, TOTP/recovery unlock, hub_state + notification rules, 4001 return, 401/423,
  passkey 423, logout, Lock now, offline/unreachable retry.
- `components.test.ts`: renders the real `App` into `test/dom.ts` (a minimal DOM for Preact; the workspace has no
  jsdom) and clicks through first run, locked screen (wrong password, TOTP, 429 countdown, recovery key, new
  password), passkey sign-in, session end, settings (pairing countdown/expiry, revoke, TOTP QR, passkeys, machine
  revoke, notifications only from the button, lock now, sign out) and the thread view with live events.
- `qr.test.ts`: standard constants, the "HELLO WORLD" Reed-Solomon example, and an independent reader that decodes
  generated codes (versions 1-40, all ECC levels, UTF-8). `password.test.ts`, `reducer.test.ts`, `seq.test.ts`.
- Also verified once by hand (not in CI): 165 generated codes (v1-40 x L/M/Q/H at full capacity) decoded by macOS
  CoreImage, and the rendered TOTP QR decoded by the browser's `BarcodeDetector`; every screen viewed at 375x812
  against a mock hub.

## Assumptions about the hub (contract [B] details it leaves open)
- `GET /api/auth/state` reports `totp` truthfully while locked; if not, the form still recovers (see above).
- A login 401 for a missing/wrong code has an `error` mentioning "totp" (e.g. `totp_required`, `bad_totp`).
- `POST /api/auth/password` accepts the recovery key as `current` (KeyVault.changePassword allows it).
- Session times may be ISO strings or epoch ms; passkey items are `{id, label?|name?, createdAt?, lastUsed?}`.
- `DELETE /api/machines/:id/key` takes `MachineInfo.id`, and `GET /api/machines` lists paired machines (a paired
  machine that never connected cannot be revoked from the UI unless the hub lists it).
- Lock now / unlock: the hub either sends `hub_state` to open sockets or closes them (4001); both are handled.

## Not done
- Web Push is verified end to end only against Mozilla's push service, from a Node stand-in for the browser. Not yet
  on a real phone or desktop browser (FCM, Apple, WNS). The in-app preview browser cannot register service workers, so
  the push flow in the page was checked with unit tests and the fake DOM, and `sw.js`'s handlers with a fake worker scope.
- No passkey autofill (conditional UI), no renaming of sessions/passkeys, no recovery-key rotation (crypto has none).
- `@simplewebauthn/browser` resolves from the root `package.json`; declaring it in `apps/web/package.json` needs a
  lockfile update (`pnpm install`), which this builder did not run.
- From earlier rounds: no markdown rendering, images are placeholders, no virtualized list, no provider editor,
  SVG icon only (some platforms want PNG 192/512).
