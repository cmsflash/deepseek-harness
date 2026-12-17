#!/usr/bin/env bash
# Agent Hub backup. Writes $BACKUP_DIR/agent-hub-<UTC stamp>.tar.gz holding
#   <db>        consistent SQLite snapshot (sqlite3 .backup); rows are encrypted at rest by the hub
#   blobs/      blob files, encrypted at rest
#   vault.json  the data key, wrapped by the owner's password and by the recovery key: without it the DB is unreadable
#   auth-state.json  (if present) the non-secret {totp, passkeys} hints the hub shows while locked
#   push.json   (if present) the lock-notice VAPID key and device subscriptions (D6 A; readable while locked, 0600)
#   MANIFEST    key=value summary, no secrets
# and, when WORKDIR_CIPHER_DIR is set, the gocryptfs CIPHERTEXT of the m_hub work folder
# (agent-hub-workdir-<stamp>.tar, or a restic snapshot when RESTIC_REPOSITORY is set).
# It never reads a gocryptfs plaintext view: a source that is, contains or lies inside WORKDIR_MOUNT or any mounted
# fuse.gocryptfs filesystem is refused. Archives are mode 0600; everything sensitive in them is already encrypted.
#
# Env:
#   HUB_DATA_DIR        hub data dir: DB, blobs/, vault.json                 (default /data)
#   HUB_DB_FILE         DB file name in HUB_DATA_DIR          (default hub.db, else hub.sqlite if only that exists)
#   BACKUP_DIR          where archives go                                    (default $HUB_DATA_DIR/backups)
#   BACKUP_KEEP         archives of each kind kept locally                   (default 14)
#   WORKDIR_CIPHER_DIR  optional gocryptfs cipher dir to back up, e.g. /srv/agent-hub/crypt/work (needs root)
#   WORKDIR_MOUNT       plaintext mountpoint that is never read              (default /srv/agent-hub/work)
#   RCLONE_REMOTE       optional, e.g. "b2:my-bucket/agent-hub" -> rclone copy of each new archive
#   RESTIC_REPOSITORY (+ RESTIC_PASSWORD[_FILE])  optional -> restic backup of the archive and of the cipher dir
#   BACKUP_DRY_RUN=1    print what would be uploaded, upload nothing
#   BACKUP_ALLOW_NO_VAULT=1  accept a DB without vault.json beside it (only for data from before encryption)
#   BACKUP_STAMP        override the UTC stamp (YYYYMMDDTHHMMSSZ), for tests
# Docker: docker compose exec -T hub /app/deploy/backup.sh (archives land in the hub-data volume), or run it on the
# host as root against the volume path (systemd/agent-hub-backup.service), which can also reach the cipher dir.
set -euo pipefail
umask 077

die() { echo "backup: $*" >&2; exit 1; }

data="${HUB_DATA_DIR:-/data}"
data="${data%/}"
out_dir="${BACKUP_DIR:-$data/backups}"
keep="${BACKUP_KEEP:-14}"
stamp="${BACKUP_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
mounts_file="${WORKDIR_MOUNTS_FILE:-/proc/self/mounts}"
plain_mnt="${WORKDIR_MOUNT:-/srv/agent-hub/work}"
dry="${BACKUP_DRY_RUN:-0}"
stamp_re='^[0-9]{8}T[0-9]{6}Z$'
keep_re='^[0-9]+$'

command -v sqlite3 >/dev/null || die "sqlite3 not installed"
[[ "$keep" =~ $keep_re && "$keep" -ge 1 ]] || { echo "backup: BACKUP_KEEP must be >= 1" >&2; exit 2; }
[[ "$stamp" =~ $stamp_re ]] || { echo "backup: BACKUP_STAMP must look like 20261126T033000Z" >&2; exit 2; }
[[ -d "$data" ]] || die "no database: $data does not exist"

# Physical absolute path of an existing file or directory.
phys() {
  if [[ -d "$1" ]]; then (cd -P -- "$1" && pwd)
  else printf '%s/%s\n' "$(cd -P -- "$(dirname -- "$1")" && pwd)" "$(basename -- "$1")"; fi
}
under() { [[ "$1" == "$2" || "$1" == "$2"/* ]]; } # under PATH DIR: PATH is DIR or inside it

# Mountpoints of gocryptfs filesystems (their plaintext views), one per line.
gocryptfs_mountpoints() {
  [[ -r "$mounts_file" ]] || return 0
  awk '$3 ~ /^fuse\.gocryptfs/ { m = $2; gsub(/\\040/, " ", m); gsub(/\\011/, "\t", m); gsub(/\\134/, "\\", m); print m }' "$mounts_file"
}

if [[ -d "$plain_mnt" ]]; then plain_mnt="$( (cd -P -- "$plain_mnt" 2>/dev/null && pwd) || printf '%s' "$plain_mnt")"; fi

# refuse_plaintext PATH LABEL: PATH must not be, contain, or lie inside a gocryptfs plaintext view.
refuse_plaintext() {
  local p m
  p="$(phys "$1")"
  while IFS= read -r m; do
    [[ -n "$m" ]] || continue
    m="${m%/}"
    if under "$p" "$m" || under "$m" "$p"; then
      die "refusing to back up $2 ($p): it overlaps the gocryptfs plaintext view $m; back up the cipher dir (WORKDIR_CIPHER_DIR) instead"
    fi
  done < <(printf '%s\n' "$plain_mnt"; gocryptfs_mountpoints)
}

if [[ -n "${HUB_DB_FILE:-}" ]]; then dbname="$HUB_DB_FILE"
elif [[ -f "$data/hub.db" ]]; then dbname=hub.db
elif [[ -f "$data/hub.sqlite" ]]; then dbname=hub.sqlite
else die "no database in $data (expected hub.db)"; fi
[[ "$dbname" != */* ]] || die "HUB_DB_FILE must be a file name, not a path"
[[ -f "$data/$dbname" ]] || die "no database at $data/$dbname"
for f in "$data/$dbname" "$data/blobs" "$data/vault.json" "$data/auth-state.json" "$data/push.json"; do
  [[ ! -L "$f" ]] || die "$f is a symlink; refusing (point HUB_DATA_DIR at the real directory)"
done
refuse_plaintext "$data" "HUB_DATA_DIR"

if [[ -f "$data/vault.json" ]]; then vault=present
elif [[ "${BACKUP_ALLOW_NO_VAULT:-0}" == 1 ]]; then
  vault=absent
  echo "backup: warning: no vault.json in $data; this archive only works for a DB from before encryption" >&2
else
  die "no vault.json in $data: an encrypted DB cannot be restored without it. If this data predates encryption, set BACKUP_ALLOW_NO_VAULT=1; otherwise the live hub cannot unlock after a restart either: restore vault.json from an older backup now"
fi

cipher_src="" workdir=none
if [[ -n "${WORKDIR_CIPHER_DIR:-}" ]]; then
  cipher_src="${WORKDIR_CIPHER_DIR%/}"
  [[ -d "$cipher_src" ]] || die "WORKDIR_CIPHER_DIR=$cipher_src is not a readable directory (the default layout needs root)"
  [[ ! -L "$cipher_src" ]] || die "WORKDIR_CIPHER_DIR=$cipher_src is a symlink; give the real path"
  [[ -f "$cipher_src/gocryptfs.conf" ]] ||
    die "WORKDIR_CIPHER_DIR=$cipher_src has no gocryptfs.conf: not a gocryptfs cipher dir, refusing (it could be plaintext)"
  refuse_plaintext "$cipher_src" "WORKDIR_CIPHER_DIR"
  cipher_src="$(phys "$cipher_src")"
  if [[ -n "${RESTIC_REPOSITORY:-}" ]]; then workdir=restic; else workdir="agent-hub-workdir-$stamp.tar"; fi
fi

mkdir -p "$out_dir"
name="agent-hub-$stamp"
archive="$out_dir/$name.tar.gz"
wd_archive=""
work="$(mktemp -d "${TMPDIR:-/tmp}/hub-backup.XXXXXX")"
cleanup() { rm -rf "$work" "$archive.partial"; if [[ -n "$wd_archive" ]]; then rm -f "$wd_archive.partial"; fi; }
trap cleanup EXIT
mkdir -p "$work/$name"

# Online, consistent copy even while the hub is writing (WAL-safe).
sqlite3 "$data/$dbname" ".timeout 10000" ".backup '$work/$name/$dbname'"
if [[ "$(id -u)" == 0 ]]; then
  # Run as root (host-side backup): never leave root-owned -wal/-shm files the hub could not open.
  own="$(stat -c '%u:%g' "$data/$dbname" 2>/dev/null || stat -f '%u:%g' "$data/$dbname")"
  for f in "$data/$dbname-wal" "$data/$dbname-shm"; do
    if [[ -e "$f" ]]; then chown "$own" "$f" 2>/dev/null || true; fi
  done
fi
check="$(sqlite3 "$work/$name/$dbname" 'PRAGMA integrity_check;')"
[[ "$check" == "ok" ]] || die "integrity_check failed: $check"

if [[ -d "$data/blobs" ]]; then
  # blobs are content-addressed and immutable, so a plain copy after the DB snapshot is safe
  cp -R "$data/blobs" "$work/$name/blobs"
else
  mkdir -p "$work/$name/blobs"
fi
vault_created=""
if [[ "$vault" == present ]]; then
  cp "$data/vault.json" "$work/$name/vault.json"
  chmod 600 "$work/$name/vault.json"
  vault_created="$(sed -n 's/.*"createdAt"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$data/vault.json" | head -n 1)"
fi
if [[ -f "$data/auth-state.json" ]]; then cp "$data/auth-state.json" "$work/$name/auth-state.json"; fi
if [[ -f "$data/push.json" ]]; then cp "$data/push.json" "$work/$name/push.json"; chmod 600 "$work/$name/push.json"; fi

{
  echo "format=2"
  echo "created=$stamp"
  echo "db=$dbname"
  echo "db_bytes=$(wc -c < "$work/$name/$dbname" | tr -d ' ')"
  echo "blob_files=$(find "$work/$name/blobs" -type f | wc -l | tr -d ' ')"
  echo "vault=$vault"
  if [[ -n "$vault_created" ]]; then echo "vault_created=$vault_created"; fi
  echo "workdir=$workdir"
  echo "host=$(hostname)"
} > "$work/$name/MANIFEST"

tar -C "$work" -czf "$archive.partial" "$name"
mv "$archive.partial" "$archive"
chmod 600 "$archive"
echo "backup: wrote $archive"

if [[ "$workdir" == agent-hub-workdir-* ]]; then
  wd_archive="$out_dir/$workdir"
  # Ciphertext only; --one-file-system never descends into a mount below the cipher dir.
  set +e
  tar --one-file-system -cf "$wd_archive.partial" -C "$(dirname "$cipher_src")" "$(basename "$cipher_src")"
  st=$?
  set -e
  # GNU tar exits 1 when files changed while being read (agents still working): keep the archive, warn.
  [[ $st -eq 0 || $st -eq 1 ]] || die "tar of $cipher_src failed (exit $st)"
  if [[ $st -eq 1 ]]; then echo "backup: warning: files changed while archiving $cipher_src; stop the m_hub daemon for a quiet snapshot" >&2; fi
  mv "$wd_archive.partial" "$wd_archive"
  chmod 600 "$wd_archive"
  echo "backup: wrote $wd_archive (gocryptfs ciphertext of $cipher_src)"
fi

# Rotate: keep the newest $keep of each kind. Names embed a sortable UTC stamp.
rotate() {
  find "$out_dir" -maxdepth 1 -type f -name "$1" | sort -r | tail -n +"$((keep + 1))" | while IFS= read -r old; do
    rm -f -- "$old"; echo "backup: rotated out $old"
  done
}
rotate 'agent-hub-[0-9]*.tar.gz'
rotate 'agent-hub-workdir-[0-9]*.tar'

if [[ -n "${RCLONE_REMOTE:-}" ]]; then
  for f in "$archive" ${wd_archive:+"$wd_archive"}; do
    if [[ "$dry" == 1 ]]; then echo "backup: would rclone copy $f $RCLONE_REMOTE"
    else rclone copy "$f" "$RCLONE_REMOTE"; echo "backup: uploaded $f to $RCLONE_REMOTE"; fi
  done
fi
if [[ -n "${RESTIC_REPOSITORY:-}" ]]; then
  if [[ "$dry" == 1 ]]; then
    echo "backup: would restic backup $archive"
    if [[ "$workdir" == restic ]]; then echo "backup: would restic backup $cipher_src (gocryptfs ciphertext, tag agent-hub-workdir)"; fi
  else
    restic backup --tag agent-hub "$archive"
    if [[ "$workdir" == restic ]]; then restic backup --tag agent-hub-workdir --one-file-system "$cipher_src"; fi
    # Group by tags: every archive has a new file name, so the default host+paths grouping would never forget any.
    restic forget --tag agent-hub --tag agent-hub-workdir --group-by host,tags --keep-daily 14 --keep-weekly 8 --prune
  fi
fi
