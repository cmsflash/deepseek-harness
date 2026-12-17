#!/usr/bin/env bash
# Install hubd as a macOS LaunchAgent for the current user, pairing the machine first when a code is given.
# Usage: deploy/launchd/install.sh --url https://hub.example.com [--pair CODE] [--name NAME] [--bin PATH]
#                                  [--no-load] [--dry-run]
#   --pair CODE  the 6-digit code from PWA Settings -> "Pair a machine" or hubctl pair-code (one use, 5 min). Runs
#                `hubd pair CODE --hub URL`, which stores this machine's key in ~/.config/agent-hub/daemon.json
#   --name NAME  machine name shown in the hub (default: chosen by hubd)
#   --no-load    write the plist but do not (re)load it with launchctl
#   --dry-run    print the plist (stdout) and the pairing command (stderr); change nothing
# Without --pair an existing daemon.json is reused (re-install / upgrade). daemon.json is forced to mode 0600.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
url="" code="" name="" bin="" dry=0 load=1

need_val() { [[ $# -ge 2 && -n "$2" ]] || { echo "$1 needs a value" >&2; exit 2; }; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) need_val "$@"; url="$2"; shift 2 ;;
    --pair) need_val "$@"; code="$2"; shift 2 ;;
    --name) need_val "$@"; name="$2"; shift 2 ;;
    --bin) need_val "$@"; bin="$2"; shift 2 ;;
    --no-load) load=0; shift ;;
    --dry-run) dry=1; shift ;;
    --token-file|--machine) echo "$1 was removed: machines pair with a 6-digit code now (--pair CODE)" >&2; exit 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$url" ]] || { echo "need --url https://hub.example.com" >&2; exit 2; }
# hubd pair talks http(s); accept the ws(s):// form too.
case "$url" in wss://*) url="https://${url#wss://}" ;; ws://*) url="http://${url#ws://}" ;; esac
local_re='^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/.*)?$'
if [[ "$url" != https://* && ! "$url" =~ $local_re ]]; then
  echo "--url must be https:// (the machine key would otherwise cross the network in clear text)" >&2; exit 2
fi
code_re='^[0-9]{6}$'
if [[ -n "$code" && ! "$code" =~ $code_re ]]; then echo "--pair needs the 6-digit code from the PWA" >&2; exit 2; fi
bin="${bin:-$(command -v hubd || true)}"
[[ -n "$bin" ]] || { echo "hubd not on PATH; pass --bin" >&2; exit 2; }

label=com.agenthub.hubd
dest="$HOME/Library/LaunchAgents/$label.plist"
cfg_dir="$HOME/.config/agent-hub"
cfg="$cfg_dir/daemon.json"
out="$(sed -e "s|__HUBD_BIN__|$bin|g" -e "s|__HOME__|$HOME|g" -e "s|__PATH__|$PATH|g" "$here/$label.plist")"
pair_args=(pair "$code" --hub "$url" --config "$cfg")
if [[ -n "$name" ]]; then pair_args+=(--name "$name"); fi

if [[ $dry -eq 1 ]]; then
  if [[ -n "$code" ]]; then echo "would run: $bin pair <code> --hub $url --config $cfg${name:+ --name $name}" >&2; fi
  printf '%s\n' "$out"
  exit 0
fi

mkdir -p "$cfg_dir" "$HOME/Library/Logs/agent-hub" "$HOME/Library/LaunchAgents"
chmod 700 "$cfg_dir"
if [[ -n "$code" ]]; then
  [[ -x "$bin" ]] || { echo "$bin is not executable" >&2; exit 2; }
  # The code also goes to stdin, for hubd builds that prompt for it instead of taking it as an argument.
  if ! (umask 077 && "$bin" "${pair_args[@]}" <<<"$code"); then
    echo "pairing failed: codes work once and expire after 5 minutes; get a new one in the PWA and retry" >&2
    exit 1
  fi
fi
[[ -f "$cfg" ]] || { echo "not paired: get a code (PWA Settings -> Pair a machine, or hubctl pair-code) and rerun with --pair CODE" >&2; exit 1; }
# The machine key lives in daemon.json (or a *.key file next to it): owner-only.
chmod 600 "$cfg"
for k in "$cfg_dir"/*.key; do
  if [[ -f "$k" ]]; then chmod 600 "$k"; fi
done
if [[ -f "$cfg_dir/machine.token" ]]; then
  echo "note: $cfg_dir/machine.token is an old token file and is no longer used; delete it" >&2
fi
printf '%s\n' "$out" > "$dest"
if [[ $load -eq 1 ]]; then
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$dest"
  launchctl kickstart -k "gui/$(id -u)/$label"
  echo "installed $dest; logs in ~/Library/Logs/agent-hub/"
else
  echo "wrote $dest (not loaded)"
fi
