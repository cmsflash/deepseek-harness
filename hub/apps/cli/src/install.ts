// Service-unit generators for `hubd install`. Pure string builders; nothing is written or run.
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface InstallOpts {
  platform: NodeJS.Platform
  node: string // absolute node binary
  hubdPath: string // absolute path to bin/hubd.js
  home?: string
  label?: string
  user?: string // linux system unit user
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export function launchdPlist(o: InstallOpts): string {
  const home = o.home ?? homedir()
  const label = o.label ?? 'dev.agent-hub.hubd'
  const log = join(home, 'Library', 'Logs', 'agent-hub')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(o.node)}</string>
    <string>--experimental-strip-types</string>
    <string>--no-warnings</string>
    <string>${xml(o.hubdPath)}</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${xml(home)}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${xml(join(home, '.local', 'bin'))}</string>
  </dict>
  <key>StandardOutPath</key><string>${xml(join(log, 'hubd.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(log, 'hubd.err.log'))}</string>
</dict>
</plist>
`
}

export function systemdUnit(o: InstallOpts): string {
  return `[Unit]
Description=Agent Hub daemon (hubd)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${o.node} --experimental-strip-types --no-warnings ${o.hubdPath} run
Restart=always
RestartSec=5
Environment=NODE_ENV=production
${o.user ? `User=${o.user}\n` : ''}
[Install]
WantedBy=${o.user ? 'multi-user.target' : 'default.target'}
`
}

export function windowsCommands(o: InstallOpts): string {
  const task = o.label ?? 'AgentHubDaemon'
  const tr = `"${o.node}" --experimental-strip-types --no-warnings "${o.hubdPath}" run`
  return [
    `REM Run in an elevated or user cmd.exe. Starts at logon, restarts are handled by hubd's own reconnect loop.`,
    `schtasks /Create /TN "${task}" /SC ONLOGON /RL LIMITED /F /TR "${tr.replace(/"/g, '\\"')}"`,
    `schtasks /Run /TN "${task}"`,
    `REM remove: schtasks /Delete /TN "${task}" /F`,
  ].join('\n')
}

// Human-readable instructions + file content for the current (or requested) platform.
export function installInstructions(o: InstallOpts): string {
  const home = o.home ?? homedir()
  if (o.platform === 'darwin') {
    const label = o.label ?? 'dev.agent-hub.hubd'
    const dest = join(home, 'Library', 'LaunchAgents', `${label}.plist`)
    return `# macOS (launchd). Save the plist below to:\n#   ${dest}\n# then:\n#   mkdir -p ${sq(join(home, 'Library', 'Logs', 'agent-hub'))}\n#   launchctl bootstrap gui/$(id -u) ${sq(dest)}\n#   launchctl kickstart -k gui/$(id -u)/${label}\n# remove: launchctl bootout gui/$(id -u)/${label}\n\n${launchdPlist(o)}`
  }
  if (o.platform === 'win32') return `# Windows (Task Scheduler)\n${windowsCommands(o)}\n`
  const userUnit = !o.user
  const dest = userUnit ? join(home, '.config', 'systemd', 'user', 'hubd.service') : '/etc/systemd/system/hubd.service'
  const ctl = userUnit ? 'systemctl --user' : 'sudo systemctl'
  return `# Linux (systemd${userUnit ? ' user unit' : ''}). Save the unit below to:\n#   ${dest}\n# then:\n#   ${ctl} daemon-reload && ${ctl} enable --now hubd\n${userUnit ? '#   loginctl enable-linger $USER   # keep running after logout (VPS)\n' : ''}# logs: journalctl ${userUnit ? '--user ' : ''}-u hubd -f\n\n${systemdUnit(o)}`
}
