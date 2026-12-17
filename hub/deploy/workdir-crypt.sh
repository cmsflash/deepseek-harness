#!/usr/bin/env bash
# Encrypted work folder (gocryptfs) for the VPS's own machine m_hub.
#
# Native agents on m_hub keep their checkouts, HOME (~/.claude, ~/.codex, plan logins, daemon.json with the
# machine key) and TMPDIR inside the plaintext view WORKDIR_MOUNT. Only ciphertext (WORKDIR_CIPHER) reaches the disk.
#
#   sudo deploy/workdir-crypt.sh init              create the volume: asks for a NEW password (twice) and prints the
#                                                  gocryptfs master key ONCE (write it down offline)
#   sudo deploy/workdir-crypt.sh mount             asks for the password, mounts, creates home/ projects/ tmp/,
#                                                  then starts WORKDIR_SERVICE (the host m_hub daemon) if installed
#   sudo deploy/workdir-crypt.sh unmount           stops WORKDIR_SERVICE, then unmounts
#        deploy/workdir-crypt.sh status [--quiet]  exit 0 = mounted (gocryptfs, alive), 3 = not mounted
#
# The password is never stored. gocryptfs reads it from the terminal, or from stdin when stdin is not a terminal
# (for a future unlock hook). This script never reads it and never puts it in argv, the environment or a file.
#
# Env (default):
#   WORKDIR_CIPHER       /srv/agent-hub/crypt/work   ciphertext (back this up); init makes its parent root-only
#   WORKDIR_MOUNT        /srv/agent-hub/work         plaintext view (never back this up); root-owned mode 0000
#                                                    while unmounted, so nothing can write plaintext under it
#   WORKDIR_OWNER        m_hub                       user[:group] or uid:gid that owns the plaintext
#                                                    (Docker `machine` container: 1000:1000)
#   WORKDIR_SERVICE      agent-hub-machine.service   started after mount, stopped before unmount; "" = none
#   WORKDIR_ROOTLESS     0                           1 = run as a normal user (user FUSE mount, no -allow_other);
#                                                    for dev boxes and tests, the mountpoint stays writable
#   WORKDIR_MOUNTS_FILE  /proc/self/mounts           mount table to read
set -euo pipefail
umask 077

prog=workdir-crypt
cipher="${WORKDIR_CIPHER:-/srv/agent-hub/crypt/work}"
mnt="${WORKDIR_MOUNT:-/srv/agent-hub/work}"
owner="${WORKDIR_OWNER:-m_hub}"
service="${WORKDIR_SERVICE-agent-hub-machine.service}"
rootless="${WORKDIR_ROOTLESS:-0}"
mounts_file="${WORKDIR_MOUNTS_FILE:-/proc/self/mounts}"
subdirs="home projects tmp"
num_re='^[0-9]+$'

die() { echo "$prog: $1" >&2; exit "${2:-1}"; }
say() { echo "$prog: $*"; }

usage() {
  cat <<EOF
usage: $0 init | mount | unmount | status [--quiet]
  init      create the gocryptfs volume in $cipher (new password; prints the master key once)
  mount     mount it at $mnt (asks for the password), then start ${service:-no service}
  unmount   stop ${service:-no service}, then unmount
  status    show state; exit 0 = mounted, 3 = not mounted (--quiet: exit code only)
EOF
}

# "<fstype> <source>" of the top mount at $mnt; fails when nothing is mounted there or the table is unreadable.
mount_info() {
  [[ -r "$mounts_file" ]] || return 1
  T="$mnt" awk '
    BEGIN { t = ENVIRON["T"] }
    { m = $2; gsub(/\\040/, " ", m); gsub(/\\011/, "\t", m); gsub(/\\012/, "\n", m); gsub(/\\134/, "\\", m) }
    m == t { typ = $3; src = $1 }
    END { if (typ == "") exit 1; print typ, src }' "$mounts_file"
}

# A FUSE mount whose gocryptfs process died answers "Transport endpoint is not connected".
mount_dead() {
  local err
  if err="$(LC_ALL=C stat -- "$mnt" 2>&1 >/dev/null)"; then return 1; fi
  [[ "$err" == *"not connected"* ]]
}

# Number of entries directly inside a directory; fails when it cannot be read.
entries() {
  local list
  list="$(find "$1" -mindepth 1 -maxdepth 1 2>/dev/null)" || return 1
  if [[ -z "$list" ]]; then echo 0; else printf '%s\n' "$list" | wc -l | tr -d ' '; fi
}

gocryptfs_mounted() {
  local info
  info="$(mount_info)" || return 1
  [[ "$info" == "fuse.gocryptfs "* ]] || return 1
  ! mount_dead
}

need_root() {
  [[ "$rootless" == 1 ]] && return 0
  [[ "$(id -u)" == 0 ]] || die "run as root (sudo $0 $cmd), or set WORKDIR_ROOTLESS=1 for a user FUSE mount" 2
}

need_gocryptfs() {
  command -v gocryptfs >/dev/null 2>&1 || die "gocryptfs is not installed (Debian/Ubuntu: sudo apt install gocryptfs fuse3)"
}

# Sets OWNER_UID / OWNER_GID from WORKDIR_OWNER.
owner_ids() {
  local u="${owner%%:*}" g=""
  if [[ "$owner" == *:* ]]; then g="${owner#*:}"; fi
  if [[ "$u" =~ $num_re ]]; then OWNER_UID="$u"
  else
    OWNER_UID="$(id -u "$u" 2>/dev/null)" ||
      die "no user '$u': create it (sudo useradd --system --home-dir $mnt/home --shell /bin/bash $u) or set WORKDIR_OWNER" 2
  fi
  if [[ -z "$g" ]]; then
    if [[ "$u" =~ $num_re ]]; then OWNER_GID="$u"; else OWNER_GID="$(id -g "$u")"; fi
  elif [[ "$g" =~ $num_re ]]; then OWNER_GID="$g"
  else
    OWNER_GID="$(getent group "$g" 2>/dev/null | cut -d: -f3)"
    [[ -n "$OWNER_GID" ]] || die "no group '$g'" 2
  fi
}

systemctl_() { if [[ "$rootless" == 1 ]]; then systemctl --user "$@"; else systemctl "$@"; fi; }
have_service() {
  [[ -n "$service" ]] && command -v systemctl >/dev/null 2>&1 && systemctl_ cat "$service" >/dev/null 2>&1
}

make_subdirs() {
  local d
  if [[ "$rootless" == 1 ]]; then
    for d in $subdirs; do mkdir -p "$mnt/$d"; chmod 700 "$mnt/$d"; done
  else
    # Same owner as the cipher dir, which init gave to WORKDIR_OWNER (so mount needs no WORKDIR_OWNER).
    local ids
    ids="$(stat -c '%u:%g' "$cipher" 2>/dev/null || stat -f '%u:%g' "$cipher")"
    OWNER_UID="${ids%%:*}"
    OWNER_GID="${ids#*:}"
    for d in $subdirs; do
      [[ -d "$mnt/$d" ]] || install -d -m 0700 -o "$OWNER_UID" -g "$OWNER_GID" "$mnt/$d"
    done
  fi
}

cmd_init() {
  need_root
  need_gocryptfs
  [[ ! -f "$cipher/gocryptfs.conf" ]] || die "$cipher is already initialized (gocryptfs.conf exists); move it away to start over"
  if [[ -d "$cipher" && "$(entries "$cipher" || echo unreadable)" != 0 ]]; then die "$cipher is not empty; refusing to initialize over existing files"; fi
  if mount_info >/dev/null; then die "something is already mounted at $mnt"; fi
  if [[ -d "$mnt" && "$(entries "$mnt" || echo unreadable)" != 0 ]]; then
    die "$mnt is not empty; move its contents away first (they are unencrypted and would be hidden under the mount)"
  fi
  if [[ "$rootless" == 1 ]]; then
    mkdir -p "$cipher" "$mnt"
    chmod 700 "$cipher" "$mnt"
  else
    owner_ids
    local base parent mode
    base="$(dirname "$mnt")"
    parent="$(dirname "$cipher")"
    [[ -d "$base" ]] || install -d -m 0755 -o 0 -g 0 "$base"
    if [[ -d "$parent" ]]; then
      mode="$(stat -c %a "$parent" 2>/dev/null || stat -f %Lp "$parent")"
      if [[ "${mode: -2}" != "00" ]]; then
        echo "$prog: warning: $parent (mode $mode) is reachable by other users; agents could delete the ciphertext" >&2
      fi
    else
      install -d -m 0700 -o 0 -g 0 "$parent" # root-only: agents cannot reach the ciphertext
    fi
    install -d -m 0700 -o "$OWNER_UID" -g "$OWNER_GID" "$cipher" # its owner and mode become the plaintext root's
    install -d -m 0000 -o 0 -g 0 "$mnt"                            # unwritable while unmounted
  fi
  say "creating the gocryptfs volume in $cipher: choose a NEW password (it is never stored)"
  gocryptfs -init "$cipher" || die "gocryptfs -init failed"
  if [[ "$rootless" != 1 ]]; then chown -R "$OWNER_UID:$OWNER_GID" "$cipher"; fi
  say "done. Keep the master key printed above offline, next to the hub recovery key: it is the only way back"
  say "if gocryptfs.conf is lost or the password is forgotten. Next: sudo $0 mount"
}

cmd_mount() {
  need_root
  need_gocryptfs
  if gocryptfs_mounted; then
    say "$mnt is already mounted"
  else
    local info leftovers
    if info="$(mount_info)"; then
      [[ "$info" != "fuse.gocryptfs "* ]] || die "the mount at $mnt is dead (gocryptfs exited): run '$0 unmount', then mount again"
      die "something else is mounted at $mnt (${info%% *}); refusing"
    fi
    [[ -r "$mounts_file" ]] || die "cannot read the mount table $mounts_file (Linux only)"
    [[ -f "$cipher/gocryptfs.conf" ]] || die "$cipher is not initialized (run: $0 init)"
    [[ -d "$mnt" ]] || die "$mnt does not exist (run: $0 init)"
    leftovers="$(entries "$mnt")" || die "cannot read $mnt"
    if [[ "$leftovers" != 0 ]]; then
      die "$mnt holds $leftovers entries on the plain disk: something wrote there while the volume was not mounted, so they are NOT encrypted. Move them out, mount, copy them back in, then shred the copies."
    fi
    local opts=()
    # As root: -allow_other lets the m_hub user (or the machine container) in; gocryptfs then also gives new files
    # to the user who creates them and enforces normal permissions (default_permissions).
    if [[ "$rootless" != 1 ]]; then opts+=(-allow_other); fi
    gocryptfs ${opts[@]+"${opts[@]}"} "$cipher" "$mnt" ||
      die "gocryptfs failed (wrong password? inside a container it needs /dev/fuse and CAP_SYS_ADMIN: mount on the host instead)"
    gocryptfs_mounted || die "gocryptfs returned, but $mnt is not mounted"
    say "mounted $mnt"
  fi
  make_subdirs
  if have_service; then
    systemctl_ start "$service" || die "mounted, but starting $service failed (journalctl -u $service)"
    say "started $service"
  fi
}

cmd_unmount() {
  need_root
  if have_service && systemctl_ is-active --quiet "$service"; then
    systemctl_ stop "$service"
    say "stopped $service"
  fi
  if ! mount_info >/dev/null; then say "$mnt is not mounted"; return 0; fi
  { command -v fusermount3 >/dev/null 2>&1 && fusermount3 -u "$mnt"; } ||
    { command -v fusermount >/dev/null 2>&1 && fusermount -u "$mnt"; } ||
    umount "$mnt" 2>/dev/null || true
  if mount_info >/dev/null; then
    die "could not unmount $mnt (busy?). See who uses it: sudo fuser -vm $mnt. A Docker m_hub must stop first: docker compose --profile machine stop machine"
  fi
  say "unmounted $mnt"
}

cmd_status() {
  local quiet=0 state=3 info cst listing
  case "${1:-}" in
    -q|--quiet) quiet=1 ;;
    "") ;;
    *) die "unknown status option: $1" 2 ;;
  esac
  if gocryptfs_mounted; then state=0; fi
  if [[ "$quiet" == 1 ]]; then exit "$state"; fi
  if [[ -f "$cipher/gocryptfs.conf" ]]; then cst="initialized"
  elif [[ -d "$(dirname "$cipher")" && ! -x "$(dirname "$cipher")" ]]; then cst="not readable as $(id -un); try sudo"
  else cst="NOT initialized (run: sudo $0 init)"; fi
  echo "cipher dir : $cipher ($cst)"
  if info="$(mount_info)"; then
    if [[ "$state" == 0 ]]; then echo "plaintext  : $mnt mounted (${info%% *} from ${info#* })"
    elif [[ "$info" == "fuse.gocryptfs "* ]]; then echo "plaintext  : $mnt DEAD mount (gocryptfs exited): run unmount, then mount"
    else echo "plaintext  : $mnt has a non-gocryptfs mount (${info%% *}): data there is not protected by this volume"; fi
  elif [[ ! -r "$mounts_file" ]]; then
    echo "plaintext  : $mnt unknown (cannot read $mounts_file)"
  else
    echo "plaintext  : $mnt NOT mounted"
    if [[ -d "$mnt" ]]; then
      if listing="$(entries "$mnt")"; then
        if [[ "$listing" != 0 ]]; then
          echo "WARNING    : $listing entries on the plain disk under $mnt (written while unmounted: NOT encrypted)"
        fi
      else
        echo "underlying : not readable (mode 0000 from init: nothing can write plaintext there)"
      fi
    fi
  fi
  if [[ -n "$service" ]] && command -v systemctl >/dev/null 2>&1; then
    echo "service    : $service $(systemctl_ is-active "$service" 2>/dev/null || true)"
  fi
  exit "$state"
}

cmd="${1:-}"
if [[ $# -gt 0 ]]; then shift; fi
case "$cmd" in
  -h|--help|help) usage; exit 0 ;;
  init|mount|unmount|umount|status) ;;
  *) usage >&2; exit 2 ;;
esac

cipher="${cipher%/}"
mnt="${mnt%/}"
case "$cipher" in /?*) ;; *) die "WORKDIR_CIPHER must be an absolute path: $cipher" 2 ;; esac
case "$mnt" in /?*) ;; *) die "WORKDIR_MOUNT must be an absolute path: $mnt" 2 ;; esac
if [[ "$cipher" == "$mnt" || "$cipher" == "$mnt"/* || "$mnt" == "$cipher"/* ]]; then
  die "WORKDIR_CIPHER ($cipher) and WORKDIR_MOUNT ($mnt) must not contain each other" 2
fi
if [[ "$cmd" != status && $# -gt 0 ]]; then die "unexpected arguments: $*" 2; fi

case "$cmd" in
  init) cmd_init ;;
  mount) cmd_mount ;;
  unmount|umount) cmd_unmount ;;
  status) cmd_status "$@" ;;
esac
