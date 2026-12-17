#!/bin/sh
# Opens the trial harness in the default browser with its current sign-in link (the link changes on every restart
# of the harness and is only in its log, which is readable by you alone).
set -eu
LOG=${AGENT_HUB_TRIAL_HOME:-$HOME/.agent-hub-trial}/logs/harness.log
URL=$(grep -o 'http://127\.0\.0\.1:[0-9]*/?token=[A-Za-z0-9_-]*' "$LOG" | tail -1)
[ -n "$URL" ] || { echo "no sign-in link in $LOG yet; is the trial running?"; exit 1; }
open "$URL"
