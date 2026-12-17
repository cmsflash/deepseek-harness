# deploy/ — Agent Hub runbook

Everything to run the hub on a VPS, the VPS's own machine `m_hub`, and the daemon (`hubd`) on each other machine.
Round 4: no tokens anywhere. The hub boots **locked** after every restart and the owner unlocks it by signing in
(password, optional TOTP; passkeys once it is unlocked). Machines join with 6-digit pairing codes.

| file | what |
|---|---|
| `Dockerfile` | node:24-slim + pnpm; builds the workspace. Target `hub` (default) runs `apps/server`; target `machine` adds `claude` + `codex` and runs `hubd` |
| `docker/entrypoint.sh` | `hub` / `hubd [run]` / `hubd pair <code>` / `hubctl` dispatcher, also used by the bare-metal units; runs `dist/` or `src/*.ts` via tsx |
| `docker-compose.yml` | `hub` + `caddy` (automatic HTTPS); `--profile machine` adds the m_hub container |
| `Caddyfile` | TLS + reverse proxy; unbuffered `/daemon`, `/ws`, `/mcp`; refuses first-run setup from the public side |
| `.env.example` | domain, ACME email, `HUB_ORIGIN`, `SETUP_ALLOW_IPS`, pay-per-token API keys |
| `workdir-crypt.sh` | gocryptfs work folder for m_hub: `init` / `mount` / `unmount` / `status` |
| `systemd/` | `agent-hub-machine.service` (m_hub on the host, preferred), `hubd.service` (Linux user daemon), `agent-hub.service` (hub without Docker), backup service + timer |
| `launchd/` | macOS LaunchAgent template + `install.sh --pair CODE` |
| `windows/install.ps1` | hubd as a per-user Scheduled Task (`-PairCode`) |
| `backup.sh` / `restore.sh` | DB snapshot + blobs + `vault.json` (+ work-folder ciphertext), rotation, optional rclone / restic |

## What is encrypted at rest
| data | where | protection |
|---|---|---|
| threads, events, raw transcripts, decisions, sessions, machine keys (hashed), TOTP, passkeys | `hub.db` rows / kv | AES-256-GCM with the data key (`@hub/store` cipher) |
| blobs | `blobs/` | same data key |
| the data key | `vault.json` | wrapped by Argon2id(password) and by the recovery key (shown once at setup) |
| locked-screen hints | `auth-state.json` | plain, not secret: `{totp, passkeys}` |
| lock-notice key and device push subscriptions (D6 A) | `push.json` | plain, `0600`: the notice is sent while locked, when the data key is not in memory; holds push endpoints and keys, session handles, delivery times, no thread data |
| m_hub HOME (`~/.claude`, `~/.codex`, plan logins, daemon.json), checkouts, TMPDIR | `/srv/agent-hub/crypt/work` | gocryptfs; its password is typed after each reboot, never stored |
| TLS certificates | `caddy-data` volume | plain (Caddy) |
| provider API keys | `deploy/.env` | plain, `chmod 600` |
| logs (docker, journald), swap | host disk | plain: keep log content small; run without swap or with encrypted swap |
| other machines | their disks | out of scope (FileVault / BitLocker / LUKS) |

No core dumps (`ulimits core 0`, `LimitCORE=0`) because the unlocked hub holds the data key in memory.

## Conventions other packages must match
- Hub: `entrypoint.sh hub` runs `apps/server/src/main.ts` (falls back to `packages/hub/src/main.ts`). It reads
  `HUB_DATA_DIR` (holds `hub.db`, `blobs/`, `vault.json`, `auth-state.json`, `push.json`), `HUB_PORT`, `HUB_HOST`, `HUB_STATIC_DIR`,
  `HUB_ORIGIN`, `HUB_TRUST_PROXY=1`, `HUB_DB` / `HUB_BLOB_DIR`, and for lock notices `HUB_PUSH_SUBJECT` (VAPID contact;
  default `HUB_ORIGIN`), `HUB_PUSH_HOSTS` (extra push services) and `HUB_PUSH=0` (off). The hub sends lock notices to
  fcm.googleapis.com, web.push.apple.com, updates.push.services.mozilla.com and *.notify.windows.com, so it needs
  outbound HTTPS to them. The entrypoint sets `HUB_DB=$HUB_DATA_DIR/hub.db`, maps
  `HUB_WEB_DIR` to `HUB_STATIC_DIR` and `HUB_PUBLIC_URL` to `HUB_ORIGIN` when unset, and removes the old token variables
  from the environment with a warning. `GET /healthz` is 200 even while locked.
- Daemon: `hubd run --config <daemon.json>`; the file holds `hubUrl` and `token` (the machine key), written by
  `hubd pair <code> --hub URL [--name N] [--config PATH]`. Installers pass the code as the argument and on stdin
  (builds that prompt). The hub makes the machine id `m_<slug(name)>`, so `--name hub` gives `m_hub`.
- Mount check: `workdir-crypt.sh status --quiet` exits 0 only for a live `fuse.gocryptfs` mount at `WORKDIR_MOUNT`.

## 1. VPS setup (Docker)
1. Small Linux VPS (2 vCPU / 4 GB; more if m_hub runs agents). DNS `A`/`AAAA` for `hub.example.com` to it.
2. Docker Engine + compose plugin. Open 80 and 443 only (`ufw allow 80,443/tcp; ufw allow 443/udp`).
3. `git clone <repo> /opt/agent-hub && cd /opt/agent-hub/deploy && cp .env.example .env && chmod 600 .env`
4. Fill `.env`: `HUB_DOMAIN`, `ACME_EMAIL`, and only the API keys you pay per token for. `HUB_ORIGIN` defaults to
   `https://$HUB_DOMAIN`: it must be exactly the URL you open, because passkeys are bound to its hostname and the
   session cookie is Secure only for https. Changing it later orphans registered passkeys (sign in with the password
   and register them again). Compose also sets `HUB_TRUST_PROXY=1` so rate limits see client IPs through Caddy.
5. `docker compose up -d --build`. Caddy fetches the certificate; `docker compose logs hub` shows
   `new data dir: open the web app and set the owner password`.

### First run (claim the hub)
Until the owner password exists, whoever calls `POST /api/auth/setup` first owns the hub, and new certificates appear
in public CT logs within minutes. So Caddy refuses that route except from `SETUP_ALLOW_IPS` (default: nobody), and
setup goes through an SSH tunnel to the hub's loopback port:
1. On your laptop: `ssh -N -L 8787:127.0.0.1:8787 you@vps`, then open `http://localhost:8787`.
2. "Set up Agent Hub": choose the owner password ("Create password").
3. "Save your recovery key": it is shown once. Keep it offline (password manager + paper). It unlocks the vault if
   the password is lost and opens restored backups after a password change.
4. Close the tunnel. Open `https://hub.example.com` and sign in. In Settings add a passkey on each device
   (passkeys must be registered on the real origin, not through the tunnel) and, optionally, "Two-factor codes".
Alternative: put your current IP in `SETUP_ALLOW_IPS=203.0.113.7/32`, `docker compose up -d caddy`, and do the
setup at `https://hub.example.com`. Setup answers 409 once a vault exists, so the setting is moot afterwards.

### After every restart (hub locked)
- The hub comes back LOCKED: every `/api` route except `auth/state|login|setup` answers 423, `/daemon` 503.
  Other machines' daemons keep retrying and reconnect by themselves after the unlock.
- Unlock by signing in with the password (+ TOTP) or the recovery key: the PWA "Sign in" screen, or from any
  machine `hubctl unlock https://hub.example.com`. A passkey alone cannot unlock (the password unwraps the key).
- Then mount the m_hub work folder (section 4): `ssh -t you@vps sudo /opt/agent-hub/deploy/workdir-crypt.sh mount`.
- Settings -> "This hub" -> "Lock now" (or `hubctl lock`) drops the data key from memory without a restart.

Without Docker: build in `/opt/agent-hub` (`pnpm install`), create user `agenthub`, install
`systemd/agent-hub.service` with `/etc/agent-hub/hub.env` (`HUB_ORIGIN=https://hub.example.com` + API keys), and
run Caddy from the distro package with the same Caddyfile (`hub:8787` -> `127.0.0.1:8787`).

## 2. Machines: pairing, revoking
Get a code: PWA Settings -> "Pair a machine" (6 digits, one use, 5 minutes) or `hubctl pair-code`. Pairing needs an
unlocked hub. The key goes into `~/.config/agent-hub/daemon.json` (mode 0600; the units also set umask 077).
- **macOS**: `deploy/launchd/install.sh --url https://hub.example.com --pair 123456 [--name mac]`
  (`--dry-run` prints the plist, `--no-load` skips launchctl; without `--pair` an existing daemon.json is reused).
  Logs: `~/Library/Logs/agent-hub/`. Grant Accessibility / Screen Recording to node if you want computer control.
- **Linux**: `hubd pair 123456 --hub https://hub.example.com`, then the user unit in the header of `systemd/hubd.service`.
- **Windows**: `powershell -ExecutionPolicy Bypass -File deploy\windows\install.ps1 -HubUrl https://hub.example.com -PairCode 123456`
  (`-WhatIf` to preview, `-Uninstall` to remove; daemon.json gets an owner-only ACL).
- Revoke: Settings -> "Machines" (or `DELETE /api/machines/:id/key`); delete that machine's daemon.json. Re-pair with
  a new code. Old token files (`machine.token`, `HUB_MACHINE_TOKEN[S]`) are ignored; the installers point them out.
- Local tools: list local MCP servers in daemon.json `mcpServers`; they appear as `m_<machine>/mcp.<server>.<tool>`.
  hubd runs as your user (never root) so it reaches your signed-in Chrome and files.

## 3. m_hub on the host (preferred)
The VPS runs native agents as user `m_hub` with HOME, TMPDIR and checkouts inside the gocryptfs view
`/srv/agent-hub/work`; the ciphertext lives in `/srv/agent-hub/crypt/work` (parent root-only, so agents cannot touch
it); the empty mountpoint is root-owned mode 0000, so nothing can write plaintext there while unmounted, and
`mount` refuses to cover files that appeared there anyway.
```sh
sudo apt install gocryptfs fuse3 sqlite3 git     # plus Node 24; then in /opt/agent-hub: corepack enable && pnpm install
sudo npm install -g @anthropic-ai/claude-code @openai/codex
sudo useradd --system --home-dir /srv/agent-hub/work/home --shell /bin/bash m_hub
sudo /opt/agent-hub/deploy/workdir-crypt.sh init    # NEW password, twice; prints the gocryptfs master key ONCE
sudo /opt/agent-hub/deploy/workdir-crypt.sh mount   # asks for it; creates home/ projects/ tmp/ owned by m_hub
sudo cp /opt/agent-hub/deploy/systemd/agent-hub-machine.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo -u m_hub env HOME=/srv/agent-hub/work/home /opt/agent-hub/deploy/docker/entrypoint.sh \
  hubd pair 123456 --hub http://127.0.0.1:8787 --name hub    # code from "Pair a machine"; id becomes m_hub
sudo systemctl start agent-hub-machine
sudo -u m_hub env HOME=/srv/agent-hub/work/home claude      # /login (plan login stays in the encrypted HOME)
sudo -u m_hub env HOME=/srv/agent-hub/work/home codex login --device-auth
```
Keep the gocryptfs master key offline with the hub recovery key (it is the way back if `gocryptfs.conf` is lost or
the password forgotten; see `man gocryptfs`, `-masterkey`). Use a different password from the hub's.
- After a reboot: unlock the hub, then `ssh -t you@vps sudo /opt/agent-hub/deploy/workdir-crypt.sh mount`; it starts
  `agent-hub-machine`. The unit is skipped (not failed) while the folder is unmounted or unpaired
  (`ConditionPathExists` + `ExecCondition=workdir-crypt.sh status --quiet`), and `hubd` itself also waits for the mount.
- `sudo .../workdir-crypt.sh unmount` stops the unit first; `status` shows mount, cipher dir and unit state.
- Use cwd `/srv/agent-hub/work/projects/<repo>` for m_hub threads.

### m_hub in Docker instead (`--profile machine`)
The host still mounts gocryptfs; the container sees it through a bind of `/srv/agent-hub` with `rslave`
propagation, so it needs no FUSE device and no extra capability. Its user is uid 1000, so:
`sudo WORKDIR_OWNER=1000:1000 /opt/agent-hub/deploy/workdir-crypt.sh init`, `... mount`,
`docker compose --profile machine up -d --build`, then
`docker compose --profile machine exec machine hub-entrypoint hubd pair 123456 --name hub`
and `docker compose --profile machine exec -it machine claude` for `/login`. The container waits for the mount and
then for pairing; stop it (`docker compose --profile machine stop machine`) before `unmount`. On the host, uid 1000
(often your admin user) can read the mounted plaintext. Running gocryptfs inside a container instead needs
`devices: [/dev/fuse]`, `cap_add: [SYS_ADMIN]` and on Ubuntu `security_opt: [apparmor:unconfined]`, which gives the
agent container far more power; this deployment does not do that. Choose one m_hub, host or container, not both.

## 4. Backups and restore
`backup.sh` writes `agent-hub-<UTC stamp>.tar.gz` (0600): a consistent `sqlite3 .backup` of `hub.db`, `blobs/`,
`vault.json`, `auth-state.json`, `push.json` and a MANIFEST. DB rows and blobs are already encrypted; `vault.json` is what makes
them readable again (with the password current at backup time or the recovery key). It refuses to run without
`vault.json` unless `BACKUP_ALLOW_NO_VAULT=1` (pre-encryption data), and refuses any source that is, contains or lies
inside a gocryptfs plaintext view (`WORKDIR_MOUNT` or any mounted `fuse.gocryptfs`). With
`WORKDIR_CIPHER_DIR=/srv/agent-hub/crypt/work` it also saves the work folder's **ciphertext** (`agent-hub-workdir-<stamp>.tar`,
or a restic snapshot when `RESTIC_REPOSITORY` is set); restoring that needs the gocryptfs password or master key.
- Nightly on the host (works for Docker and bare metal; needs root for the cipher dir):
  `sudo cp systemd/agent-hub-backup.{service,timer} /etc/systemd/system/ && sudo systemctl enable --now agent-hub-backup.timer`,
  settings in `/etc/agent-hub/backup.env` (see the unit header; Docker: `HUB_DATA_DIR=/var/lib/docker/volumes/agent-hub_hub-data/_data`).
  Quick local copy instead: `docker compose exec -T hub /app/deploy/backup.sh` (lands in the hub-data volume).
- Off-site: `RESTIC_REPOSITORY` + `RESTIC_PASSWORD_FILE` (restic encrypts again; recommended) or `RCLONE_REMOTE`
  (use an rclone `crypt` remote). A stolen archive can be attacked offline only through the Argon2id password wrap
  in vault.json, so use a strong password. Retention: `BACKUP_KEEP` local archives of each kind; restic keeps 14 daily
  + 8 weekly per kind (grouped by tag). rclone copies are not pruned.

**Restore the hub data** (`restore.sh` moves the current DB, blobs, vault.json and hints to
`pre-restore-<stamp>/`, never deletes them, and restores the archive's DB and vault.json together):
```sh
docker compose stop hub
sudo HUB_DATA_DIR=/var/lib/docker/volumes/agent-hub_hub-data/_data /opt/agent-hub/deploy/restore.sh \
  /var/backups/agent-hub/agent-hub-20261126T033000Z.tar.gz     # bare metal: HUB_DATA_DIR=/var/lib/agent-hub
docker compose start hub
```
Run as root, it hands the files to the data dir's owner. The restored hub is LOCKED: sign in with the password that
was current when the backup was made, or the recovery key, then change the password if you like. Sessions and machine
keys revoked after the backup are valid again: review "Signed-in devices" and "Machines" and revoke them again;
machines paired after the backup must pair again.

**Restore the work folder** (m_hub):
```sh
sudo systemctl stop agent-hub-machine && sudo /opt/agent-hub/deploy/workdir-crypt.sh unmount
sudo mv /srv/agent-hub/crypt/work /srv/agent-hub/crypt/work.pre-restore
sudo tar -C /srv/agent-hub/crypt -xf /var/backups/agent-hub/agent-hub-workdir-20261126T033000Z.tar
#   restic: restic restore latest --tag agent-hub-workdir --target /srv/agent-hub/restore, then move
#   /srv/agent-hub/restore/srv/agent-hub/crypt/work into place
sudo /opt/agent-hub/deploy/workdir-crypt.sh mount   # the gocryptfs password as of that backup
```
The tar of a live folder is per-file consistent at best (GNU tar exit 1 "file changed" is kept with a warning);
stop `agent-hub-machine` around the backup if agents are busy at night.

## 5. Unlock hook (design only; not implemented in the hub)
Goal: one sign-in after a reboot unlocks the hub and mounts the work folder.
1. The owner stores the work-folder password once in the PWA; the hub keeps it in its encrypted kv
   (`kvSet('workdir', 'gocryptfs', ...)`, wrapped by the vault data key, never plaintext on disk).
2. A root systemd socket unit on the host, `agent-hub-unlock.socket` (`ListenStream=/run/agent-hub/unlock.sock`,
   `SocketMode=0660`, a dedicated group, `Accept=yes`), runs `agent-hub-unlock@.service` with
   `StandardInput=socket` and `ExecStart=/opt/agent-hub/deploy/workdir-crypt.sh mount`. gocryptfs reads the password
   from stdin because it is not a terminal; the script then starts `agent-hub-machine`.
3. The socket is bind-mounted into the hub container; after a successful unlock the hub writes the password plus a
   newline and closes. On `POST /api/auth/lock` it could call a second socket that runs `unmount`.
The hub already holds the data key, so this adds no new trust, but a compromised unlocked hub could then mount the
folder; the password only crosses a local unix socket. Alternative without storage: derive the gocryptfs password
from the data key (HKDF); re-initializing the vault would then need `gocryptfs -passwd`.

## 6. Subscription logins per machine: credentials stay on machines
Plan credentials (Claude Pro/Max, ChatGPT/Codex, Kimi Code, Z Code / GLM Coding Plan, OpenCode plans) are **only**
used by the official CLI on a machine. The hub never receives, stores, or proxies them; the server runtime refuses
any profile with `usage: 'cli-only'`. To use a plan from a server thread, migrate the thread to a native harness on a
logged-in machine (m_hub counts).
| plan | log in on that machine |
|---|---|
| Claude subscription | `claude` then `/login`; stored in `~/.claude` |
| ChatGPT / Codex | `codex login` (headless VPS: `codex login --device-auth`); stored in `~/.codex` |
| Kimi Code | `kimi` then `/login` (Kimi CLI, driven over ACP) |
| Z Code / GLM Coding Plan | its official CLI login, or point Claude Code at Z.ai per Z.ai docs on that machine only |
| OpenCode | `opencode auth login` |
On m_hub these live in the encrypted HOME (section 3); the backup includes them only as gocryptfs ciphertext.

## 7. Tailscale option (no public ports)
Install Tailscale on the VPS and every machine, drop the `caddy` service, publish the hub with
`tailscale serve --bg --https=443 http://127.0.0.1:8787` (compose already binds 8787 on loopback), set
`HUB_ORIGIN=https://<vps>.<tailnet>.ts.net` in `.env` (passkeys and cookies follow it). `HUB_TRUST_PROXY=1` can stay:
without an X-Forwarded-For header the hub uses the socket address. Pair machines with
`--hub https://<vps>.<tailnet>.ts.net`. First-run setup is then reachable from the whole tailnet: do it right away.

## Status
- Tested (`npx vitest run -c deploy/vitest.config.ts`: 44 pass, 1 skipped without `docker compose`; `npx tsc --noEmit -p deploy`;
  shellcheck 0.11 clean at every severity): `bash -n` on every script; workdir-crypt.sh init / mount / status / unmount
  against stub gocryptfs, fusermount3 and systemctl (password only on stdin and never in argv, logs or files; master key
  shown; leak refusal; dead / foreign mounts; service start after mount and stop before unmount; layout and root
  checks); backup -> mutate -> restore round trip with vault.json and hints; stamp-ordered rotation per kind; ciphertext
  archive and restic path; refusals (no vault, plaintext view by path and by mount table, non-gocryptfs dir, symlink,
  links in archives, legacy archive); entrypoint env bridging, token removal, workdir and pairing waits, `pair` argument
  building and a real pair run against a fake CLI (code as argument and on stdin, daemon.json forced to 0600);
  launchd dry-run + `plutil -lint`, pairing via stub hubd with `--no-load`, option refusals; unit/compose/Caddy/Dockerfile/PowerShell structure.
- Not verified (no VPS, no root, no FUSE, no compose plugin, no Windows here): real gocryptfs init/mount as root with
  `-allow_other` (ownership of new files, mode-0000 mountpoint), FUSE propagation into the container (`rslave`),
  systemd `ExecCondition` / `ConditionPathExists` behaviour, Caddy parsing of the setup guard, `docker build` /
  `docker compose config`, TLS issuance, real restic/rclone uploads, the root-only branches (chown of restored files
  and of `-wal`/`-shm` after a root backup), install.ps1, and pairing against the running round-4 hub.
- Gaps: provider API keys stay plain in `.env`; with `HUB_TRUST_PROXY=1` a process on the VPS that talks to the loopback
  port directly can set its own X-Forwarded-For (per-IP limits; the global 20 / 15 min limit still applies, and anyone
  can use it to delay the owner's sign-in); restore of the work folder is manual; rclone copies are not pruned;
  `pnpm-workspace.yaml` still has a placeholder `allowBuilds: esbuild` value that may break `pnpm install
  --frozen-lockfile` in the image; the runtime image copies the whole built workspace.

## Needs install
Nothing for tests (shellcheck and plutil are used when present). On the VPS: `gocryptfs` + `fuse3` (m_hub work
folder), `sqlite3` (host-side backups), optionally `restic` or `rclone`.
