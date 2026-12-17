#!/usr/bin/env bash
# Agent Hub restore of the hub data from an archive made by backup.sh (DB + blobs + vault.json + auth-state.json
# + push.json).
# Usage: restore.sh <agent-hub-<stamp>.tar.gz> [--force] [--allow-no-vault]
#   --force           skip the "is the DB still open" check
#   --allow-no-vault  accept an archive without vault.json (only for data from before encryption)
# Env: HUB_DATA_DIR (default /data), HUB_DB_FILE (default: the name recorded in the archive's MANIFEST)
#
# STOP THE HUB FIRST. Run it as the hub's user, or as root (restored files then go to the data dir's owner).
# The current DB, blobs, vault.json and auth-state.json are moved to $HUB_DATA_DIR/pre-restore-<stamp>/, never
# deleted. The DB and vault.json are restored together: they are a pair.
# The m_hub work folder (gocryptfs ciphertext) is restored separately, see deploy/README.md.
set -euo pipefail
umask 077

die() { echo "restore: $*" >&2; exit 1; }
usage() { echo "usage: restore.sh <archive.tar.gz> [--force] [--allow-no-vault]" >&2; exit 2; }

archive="" force=0 allow_no_vault=0
for a in "$@"; do
  case "$a" in
    --force) force=1 ;;
    --allow-no-vault) allow_no_vault=1 ;;
    -h|--help) usage ;;
    -*) echo "restore: unknown option $a" >&2; usage ;;
    *) [[ -z "$archive" ]] || usage; archive="$a" ;;
  esac
done
[[ -n "$archive" && -f "$archive" ]] || usage
data="${HUB_DATA_DIR:-/data}"
data="${data%/}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

command -v sqlite3 >/dev/null || die "sqlite3 not installed"
work="$(mktemp -d "${TMPDIR:-/tmp}/hub-restore.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# Refuse path traversal and links: backup.sh never writes either. (Listings go to files first: `tar | grep -q`
# under pipefail can report "no match" when grep exits early and tar dies of SIGPIPE.)
tar -tzf "$archive" > "$work/.names"
tar -tvzf "$archive" > "$work/.long"
if grep -Eq '(^/|(^|/)\.\.(/|$))' "$work/.names"; then die "unsafe paths in archive"; fi
if grep -Eq '^[lh]' "$work/.long"; then die "archive contains links; refusing"; fi
tar -C "$work" -xzf "$archive"
src="$(find "$work" -mindepth 1 -maxdepth 1 -type d -name 'agent-hub-*' | head -n1)"
[[ -n "$src" ]] || die "archive has no agent-hub-<stamp>/ directory"
manifest() { sed -n "s/^$1=//p" "$src/MANIFEST" 2>/dev/null | head -n 1; }

dbname="${HUB_DB_FILE:-$(manifest db)}"
if [[ -z "$dbname" ]]; then
  if [[ -f "$src/hub.db" ]]; then dbname=hub.db; else dbname=hub.sqlite; fi
fi
[[ "$dbname" != */* ]] || die "bad DB name: $dbname"
[[ -f "$src/$dbname" ]] || die "archive has no $dbname"
check="$(sqlite3 "$src/$dbname" 'PRAGMA integrity_check;')"
[[ "$check" == "ok" ]] || die "integrity_check failed: $check"

if [[ -s "$src/vault.json" ]]; then has_vault=1
elif [[ "$allow_no_vault" == 1 ]]; then
  has_vault=0
  echo "restore: warning: archive has no vault.json; only a DB from before encryption is readable without it" >&2
else
  die "archive has no vault.json: an encrypted DB cannot be read without it (pass --allow-no-vault only for data from before encryption)"
fi

if [[ -f "$data/$dbname" && "$force" != 1 ]]; then
  if command -v fuser >/dev/null && fuser "$data/$dbname" >/dev/null 2>&1; then
    die "$data/$dbname is open by a process; stop the hub or pass --force"
  fi
fi

mkdir -p "$data"
aside="$data/pre-restore-$stamp"
moved=0
# Everything that belongs to the current state goes aside together, so the result is exactly the archive.
for f in "$dbname" "$dbname-wal" "$dbname-shm" hub.db hub.db-wal hub.db-shm hub.sqlite hub.sqlite-wal hub.sqlite-shm blobs vault.json auth-state.json push.json; do
  if [[ -e "$data/$f" ]]; then
    mkdir -p "$aside"
    mv "$data/$f" "$aside/"
    moved=1
  fi
done
if [[ "$moved" == 1 ]]; then echo "restore: previous data moved to $aside"; fi

cp "$src/$dbname" "$data/$dbname"
chmod 600 "$data/$dbname"
if [[ -d "$src/blobs" ]]; then cp -R "$src/blobs" "$data/blobs"; else mkdir -p "$data/blobs"; fi
if [[ "$has_vault" == 1 ]]; then
  cp "$src/vault.json" "$data/vault.json"
  chmod 600 "$data/vault.json"
fi
# Non-secret {totp, passkeys} hints shown while locked; the hub rewrites them after the first unlock.
if [[ -f "$src/auth-state.json" ]]; then cp "$src/auth-state.json" "$data/auth-state.json"; fi
# Lock-notice key and device subscriptions; without it the hub makes a new key and devices turn notices on again.
if [[ -f "$src/push.json" ]]; then cp "$src/push.json" "$data/push.json"; chmod 600 "$data/push.json"; fi
# Run as root (host side, e.g. against the Docker volume path): hand the files to the data dir's owner, the hub user.
if [[ "$(id -u)" == 0 ]]; then
  own="$(stat -c '%u:%g' "$data" 2>/dev/null || stat -f '%u:%g' "$data")"
  if [[ "$own" != 0:* ]]; then
    for f in "$dbname" blobs vault.json auth-state.json push.json; do
      if [[ -e "$data/$f" ]]; then chown -R "$own" "$data/$f"; fi
    done
  fi
fi

created="$(manifest created)"
echo "restore: restored ${created:-?} into $data"
echo "restore: start the hub. It boots LOCKED: sign in with the password that was current at ${created:-backup time},"
echo "restore: or with the recovery key (it never changes); then change the password if you like."
echo "restore: Review Devices and Machines afterwards: sessions and machine keys revoked after the backup are valid"
echo "restore: again (revoke them again), and machines paired after it must pair again."
