#!/bin/sh
# Installs the standing trial (owner decision D15 A) as a per-user LaunchAgent and starts it.
# Writes one file outside this repository: ~/Library/LaunchAgents/com.cmsflash.agent-hub-trial.plist.
# Everything the trial stores goes under ~/.agent-hub-trial. Remove it all with uninstall.sh.
set -eu
LABEL=com.cmsflash.agent-hub-trial
HERE=$(cd "$(dirname "$0")" && pwd)
NODE=${AGENT_HUB_TRIAL_NODE:-$HOME/.nvm/versions/node/v24.14.1/bin/node}
TRIAL_HOME=${AGENT_HUB_TRIAL_HOME:-$HOME/.agent-hub-trial}
PLIST=$HOME/Library/LaunchAgents/$LABEL.plist
[ -x "$NODE" ] || { echo "node not found at $NODE (set AGENT_HUB_TRIAL_NODE)"; exit 1; }
mkdir -p "$TRIAL_HOME/logs" && chmod 700 "$TRIAL_HOME" "$TRIAL_HOME/logs"
# launchd creates the log itself otherwise, readable by others (the folder above is private either way).
touch "$TRIAL_HOME/logs/supervisor.log" && chmod 600 "$TRIAL_HOME/logs/supervisor.log"
# claude and codex are started by the daemon, so their folders must be on the service's PATH.
SVC_PATH="$(dirname "$NODE"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array><string>$NODE</string><string>$HERE/supervisor.mjs</string></array>
	<key>EnvironmentVariables</key>
	<dict><key>PATH</key><string>$SVC_PATH</string><key>AGENT_HUB_TRIAL_HOME</key><string>$TRIAL_HOME</string></dict>
	<key>WorkingDirectory</key><string>$HOME</string>
	<key>Umask</key><integer>63</integer>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>15</integer>
	<key>ProcessType</key><string>Background</string>
	<key>StandardOutPath</key><string>$TRIAL_HOME/logs/supervisor.log</string>
	<key>StandardErrorPath</key><string>$TRIAL_HOME/logs/supervisor.log</string>
</dict>
</plist>
PLIST
chmod 600 "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed and started: $LABEL (log: $TRIAL_HOME/logs/supervisor.log)"
