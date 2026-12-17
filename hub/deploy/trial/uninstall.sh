#!/bin/sh
# Stops the standing trial and removes its LaunchAgent. With --data it also deletes everything the trial stored:
# ~/.agent-hub-trial (the hub's copy of your sessions, logs, the trial harness's data) and its two Keychain items.
# Your ~/.claude and ~/.codex sessions, your own harness and the repositories are not touched.
set -eu
LABEL=com.cmsflash.agent-hub-trial
TRIAL_HOME=${AGENT_HUB_TRIAL_HOME:-$HOME/.agent-hub-trial}
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "stopped and removed the LaunchAgent"
if [ "${1:-}" = "--data" ]; then
  case "$TRIAL_HOME" in "$HOME"/.agent-hub-trial*) rm -rf "$TRIAL_HOME";; *) echo "refusing to delete $TRIAL_HOME"; exit 1;; esac
  security delete-generic-password -s agent-hub-trial -a owner >/dev/null 2>&1 || true
  security delete-generic-password -s agent-hub-trial -a recovery >/dev/null 2>&1 || true
  echo "deleted $TRIAL_HOME and the Keychain items"
else
  echo "data kept in $TRIAL_HOME (run again with --data to delete it)"
fi
