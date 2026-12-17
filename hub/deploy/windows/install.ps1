<#
.SYNOPSIS
  Install the Agent Hub daemon (hubd) on Windows as a per-user Scheduled Task that starts at logon
  and restarts on failure. Runs as YOU so it sees your Claude Code / Codex logins and local MCP servers.
  With -PairCode it first pairs this machine (`hubd pair <code>`), which stores the machine key in
  %USERPROFILE%\.config\agent-hub\daemon.json; that file is then restricted to your user (the 0600 equivalent).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\windows\install.ps1 -HubUrl https://hub.example.com -PairCode 123456 -Name win
.EXAMPLE
  ... -HubUrl https://hub.example.com            (re-install with the existing daemon.json)
.EXAMPLE
  ... -Uninstall
#>
[CmdletBinding()]
param(
  [string]$HubUrl,
  [string]$PairCode,
  [string]$Name,
  [string]$HubdPath,
  [string]$TokenFile,
  [switch]$Uninstall,
  [switch]$WhatIf
)
$ErrorActionPreference = 'Stop'
$TaskName = 'AgentHub-hubd'
$ConfigDir = Join-Path $env:USERPROFILE '.config\agent-hub'
$LogDir = Join-Path $env:LOCALAPPDATA 'agent-hub\logs'
$daemonCfg = Join-Path $ConfigDir 'daemon.json'

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed scheduled task $TaskName (config in $ConfigDir kept)."
  return
}
if ($TokenFile) { throw '-TokenFile was removed: machines pair with the 6-digit code from the web app (-PairCode 123456)' }
if (-not $HubUrl) { throw 'Need -HubUrl https://hub.example.com' }
# hubd pair talks http(s); accept the ws(s):// form too.
$HubUrl = $HubUrl -replace '^wss://', 'https://' -replace '^ws://', 'http://'
if ($HubUrl -notmatch '^https://' -and $HubUrl -notmatch '^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(/.*)?$') {
  throw '-HubUrl must be https:// (the machine key would otherwise cross the network in clear text)'
}
if ($PairCode -and $PairCode -notmatch '^\d{6}$') { throw '-PairCode must be the 6-digit code from the web app (Settings > Pair a machine, or hubctl pair-code)' }

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js >= 24 is required (winget install OpenJS.NodeJS)' }
$major = [int]((& node -p 'process.versions.node.split(".")[0]'))
if ($major -lt 24) { throw "Node $major found; need >= 24" }

if (-not $HubdPath) {
  $cmd = Get-Command hubd -ErrorAction SilentlyContinue
  if (-not $cmd) { throw 'hubd not found on PATH; install the CLI (pnpm -C apps/cli link --global) or pass -HubdPath' }
  $HubdPath = $cmd.Source
}

function Protect-UserOnly([string]$Path) {
  # Owner-only ACL: drop inherited entries, grant only the current user.
  icacls $Path /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
}

# Launcher script: runs hubd with daemon.json and appends logs.
$launcher = Join-Path $ConfigDir 'run-hubd.cmd'
$launcherBody = @"
@echo off
"$HubdPath" run --config "$daemonCfg" >> "$(Join-Path $LogDir 'hubd.log')" 2>&1
"@

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$launcher`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$pairArgs = @('pair', $PairCode, '--hub', $HubUrl, '--config', $daemonCfg)
if ($Name) { $pairArgs += @('--name', $Name) }

if ($WhatIf) {
  if ($PairCode) { Write-Host "Would run: $HubdPath pair <code> --hub $HubUrl --config $daemonCfg" }
  Write-Host "Would write $launcher :`n$launcherBody"
  Write-Host "Would register task $TaskName running $launcher at logon"
  return
}

New-Item -ItemType Directory -Force -Path $ConfigDir, $LogDir | Out-Null
if ($PairCode) {
  # The code also goes to stdin, for hubd builds that prompt for it instead of taking it as an argument.
  $PairCode | & $HubdPath @pairArgs
  if ($LASTEXITCODE -ne 0) { throw "hubd pair failed (exit $LASTEXITCODE): codes work once and expire after 5 minutes; get a new one" }
}
if (-not (Test-Path $daemonCfg)) { throw "Not paired: get a code in the web app (Settings > Pair a machine) and rerun with -PairCode" }
Protect-UserOnly $daemonCfg
Get-ChildItem -Path $ConfigDir -Filter '*.key' -File -ErrorAction SilentlyContinue | ForEach-Object { Protect-UserOnly $_.FullName }
if (Test-Path (Join-Path $ConfigDir 'machine.token')) {
  Write-Warning "$ConfigDir\machine.token is an old token file and is no longer used; delete it"
}

Set-Content -Path $launcher -Value $launcherBody -Encoding ASCII
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Installed $TaskName. Logs: $LogDir\hubd.log"
