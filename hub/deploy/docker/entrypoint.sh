#!/usr/bin/env bash
# Entrypoint of the agent-hub images, also used by the bare-metal systemd units:
#   hub                       the hub server (apps/server). It boots LOCKED until the owner signs in.
#   hubd [run] [args]         the machine daemon, reading daemon.json (written by `hubd pair`)
#   hubd pair <code> [args]   pair this machine with the 6-digit code from the PWA (Settings -> Pair a machine);
#                             --hub defaults to $HUB_URL, --config to the daemon.json path below
#   hubd <other>              passed through (help, config-path, install)
#   hubctl ...                the CLI
# Built output (dist/) is preferred; otherwise TypeScript source runs via tsx.
#
# Env bridging:
#   hub:  HUB_DATA_DIR (default /data) -> HUB_DB=$HUB_DATA_DIR/hub.db; blobs/ and vault.json live beside it.
#         HUB_WEB_DIR -> HUB_STATIC_DIR. HUB_ORIGIN (passkey RP, Secure cookie) defaults to the origin of
#         HUB_PUBLIC_URL. Old token variables (HUB_OWNER_TOKEN, HUB_USER_TOKEN, HUB_ADMIN_TOKEN, HUB_MACHINE_TOKEN[S],
#         HUB_TOKEN_FILE) are removed from the environment with a warning: there is no token access any more.
#   hubd: daemon.json = $HUB_DAEMON_CONFIG, else $AGENT_HUB_CONFIG_DIR, $XDG_CONFIG_HOME/agent-hub or ~/.config/agent-hub.
#         HUB_REQUIRE_WORKDIR=<path>: wait until a live gocryptfs mount is at <path> (deploy/workdir-crypt.sh) before
#         starting, so agents never write plaintext to the disk. HUBD_WAIT_FOR_PAIRING=1: wait for daemon.json
#         instead of exiting 2. HUBD_WAIT_TIMEOUT=<s> (default 0 = forever) bounds both waits.
# HUB_ENTRYPOINT_PRINT_ENV=1 prints the resolved environment and command instead of running it (tests).
set -euo pipefail
umask 077
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "${HUB_APP_DIR:-}" ]]; then app="$HUB_APP_DIR"
elif [[ -f "$script_dir/../../package.json" ]]; then app="$(cd "$script_dir/../.." && pwd)"
else app=/app; fi
cd "$app"

warn() { echo "agent-hub: $*" >&2; }
print_mode() { [[ "${HUB_ENTRYPOINT_PRINT_ENV:-}" == 1 ]]; }

# Sets ENTRY=(node ... <file>) for the first candidate file that exists.
resolve_entry() {
  local f
  for f in "$@"; do
    if [[ -f "$f" ]]; then
      case "$f" in
        *.ts) ENTRY=(node --import tsx "$f") ;;
        *) ENTRY=(node "$f") ;;
      esac
      return 0
    fi
  done
  echo "agent-hub entrypoint: none of these exist: $*" >&2
  exit 127
}

# exec ENTRY + args, or print them in print mode.
launch() {
  if print_mode; then
    printf 'exec='; printf '%q ' "${ENTRY[@]}" "$@"; printf '\n'
    exit 0
  fi
  exec "${ENTRY[@]}" "$@"
}

origin_of() { # scheme://host[:port] of a URL
  local re='^([A-Za-z][A-Za-z0-9+.-]*://[^/?#]+)'
  if [[ "$1" =~ $re ]]; then printf '%s' "${BASH_REMATCH[1]}"; fi
}

drop_legacy_tokens() {
  local v
  for v in HUB_OWNER_TOKEN HUB_USER_TOKEN HUB_ADMIN_TOKEN HUB_MACHINE_TOKEN HUB_MACHINE_TOKENS HUB_TOKEN_FILE; do
    if [[ -n "${!v:-}" ]]; then
      warn "ignoring $v: the hub is unlocked by the owner signing in and machines pair with 6-digit codes (deploy/README.md)"
    fi
    unset "$v"
  done
}

hub_env() {
  : "${HUB_DATA_DIR:=/data}"
  export HUB_DATA_DIR
  export HUB_DB="${HUB_DB:-$HUB_DATA_DIR/${HUB_DB_FILE:-hub.db}}"
  if [[ -z "${HUB_STATIC_DIR:-}" && -n "${HUB_WEB_DIR:-}" && -d "${HUB_WEB_DIR}" ]]; then export HUB_STATIC_DIR="$HUB_WEB_DIR"; fi
  if [[ -z "${HUB_ORIGIN:-}" && -n "${HUB_PUBLIC_URL:-}" ]]; then
    HUB_ORIGIN="$(origin_of "$HUB_PUBLIC_URL")"
    export HUB_ORIGIN
  fi
  local local_re='^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?$'
  if [[ -z "${HUB_ORIGIN:-}" ]]; then
    warn "HUB_ORIGIN is not set: passkeys only work at http://localhost:${HUB_PORT:-8787}; set it to the URL you open (https://...)"
  elif [[ "$HUB_ORIGIN" != https://* && ! "$HUB_ORIGIN" =~ $local_re ]]; then
    warn "HUB_ORIGIN=$HUB_ORIGIN is not https: browsers refuse passkeys there and the session cookie is not Secure"
  fi
  drop_legacy_tokens
  mkdir -p "$HUB_DATA_DIR/blobs" "$(dirname "$HUB_DB")"
  chmod 700 "$HUB_DATA_DIR" 2>/dev/null || true
}

daemon_cfg_path() {
  local dir="${AGENT_HUB_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/agent-hub}"
  printf '%s' "${HUB_DAEMON_CONFIG:-$dir/daemon.json}"
}

# HUB_REQUIRE_WORKDIR: block until the encrypted work folder is mounted (and alive).
wait_for_workdir() {
  local mnt="${HUB_REQUIRE_WORKDIR:-}" waited=0 max="${HUBD_WAIT_TIMEOUT:-0}"
  [[ -n "$mnt" ]] || return 0
  until WORKDIR_MOUNT="$mnt" WORKDIR_SERVICE="" bash "$app/deploy/workdir-crypt.sh" status --quiet; do
    if (( waited % 300 == 0 )); then
      warn "hubd: waiting for the encrypted work folder $mnt (on the VPS: sudo /opt/agent-hub/deploy/workdir-crypt.sh mount)"
    fi
    if (( max > 0 && waited >= max )); then warn "hubd: $mnt is not mounted; giving up"; exit 3; fi
    sleep 1
    waited=$((waited + 1))
  done
  mkdir -p "$HOME"
  if [[ -n "${TMPDIR:-}" ]]; then mkdir -p "$TMPDIR"; fi
}

# daemon.json holds this machine's key: it must exist (or appear, with HUBD_WAIT_FOR_PAIRING=1) and stay 0600.
need_daemon_cfg() {
  local cfg="$1" waited=0 max="${HUBD_WAIT_TIMEOUT:-0}"
  local hint="not paired yet: get a code (PWA Settings -> Pair a machine, or hubctl pair-code), then run: hubd pair <code> --hub <hub URL>"
  if [[ ! -f "$cfg" ]]; then
    if [[ "${HUBD_WAIT_FOR_PAIRING:-0}" != 1 ]]; then warn "hubd: no $cfg; $hint"; exit 2; fi
    warn "hubd: $hint (container: docker compose --profile machine exec machine hub-entrypoint hubd pair <code> --name hub)"
    until [[ -f "$cfg" ]]; do
      if (( max > 0 && waited >= max )); then warn "hubd: still no $cfg; giving up"; exit 2; fi
      sleep 1
      waited=$((waited + 1))
    done
  fi
  chmod 600 "$cfg" 2>/dev/null || true
}

hubd_entry() { resolve_entry apps/cli/dist/hubd.js apps/cli/bin/hubd.js apps/cli/src/hubd.ts; }

hubd_pair() {
  local code="${1:-}" cfg a has_hub=0 has_cfg=0 hub_url="${HUB_URL:-}" code_re='^[0-9]{6}$'
  [[ "$code" =~ $code_re ]] || { warn "usage: hubd pair <6-digit code from the PWA> [--hub URL] [--name NAME]"; exit 2; }
  shift
  for a in "$@"; do
    case "$a" in
      --hub|--hub=*) has_hub=1 ;;
      --config|--config=*|-c) has_cfg=1 ;;
    esac
  done
  cfg="$(daemon_cfg_path)"
  # The hub is reached over http(s); ws(s):// forms are accepted for convenience.
  case "$hub_url" in wss://*) hub_url="https://${hub_url#wss://}" ;; ws://*) hub_url="http://${hub_url#ws://}" ;; esac
  local args=(pair "$code")
  if [[ "$has_hub" == 0 ]]; then
    [[ -n "$hub_url" ]] || { warn "hubd pair: pass --hub URL or set HUB_URL"; exit 2; }
    args+=(--hub "$hub_url")
  fi
  if [[ "$has_cfg" == 0 ]]; then args+=(--config "$cfg"); fi
  args+=("$@")
  hubd_entry
  if print_mode; then
    printf 'exec='; printf '%q ' "${ENTRY[@]}" "${args[@]}"; printf '\n'
    exit 0
  fi
  mkdir -p "$(dirname "$cfg")"
  chmod 700 "$(dirname "$cfg")" 2>/dev/null || true
  # The code also goes to stdin, for hubd builds that prompt for it instead of taking it as an argument.
  "${ENTRY[@]}" "${args[@]}" <<<"$code"
  if [[ "$has_cfg" == 0 && -f "$cfg" ]]; then chmod 600 "$cfg"; fi
}

cmd="${1:-hub}"
if [[ $# -gt 0 ]]; then shift; fi
case "$cmd" in
  hub)
    hub_env
    if print_mode; then
      env | grep -E '^HUB_(DATA_DIR|DB|STATIC_DIR|ORIGIN|PUBLIC_URL|OWNER_TOKEN|USER_TOKEN|ADMIN_TOKEN|MACHINE_TOKENS?)=' | sort || true
    fi
    resolve_entry apps/server/dist/main.js apps/server/src/main.ts packages/hub/dist/main.js packages/hub/src/main.ts
    launch "$@"
    ;;
  hubd)
    sub="${1:-run}"
    if [[ $# -gt 0 ]]; then shift; fi
    case "$sub" in
      run)
        if [[ -n "${HUB_MACHINE_TOKEN:-}${HUB_TOKEN_FILE:-}" ]]; then
          warn "hubd: ignoring HUB_MACHINE_TOKEN/HUB_TOKEN_FILE: pair the machine with a 6-digit code (hubd pair <code>)"
        fi
        unset HUB_MACHINE_TOKEN HUB_TOKEN_FILE
        wait_for_workdir
        cfg="$(daemon_cfg_path)"
        need_daemon_cfg "$cfg"
        if print_mode; then echo "config=$cfg"; fi
        hubd_entry
        launch run --config "$cfg" "$@"
        ;;
      pair)
        hubd_pair "$@"
        ;;
      *)
        hubd_entry
        launch "$sub" "$@"
        ;;
    esac
    ;;
  hubctl)
    resolve_entry apps/cli/dist/hubctl.js apps/cli/bin/hubctl.js apps/cli/src/hubctl.ts
    launch "$@"
    ;;
  *)
    exec "$cmd" "$@"
    ;;
esac
