# Historical trial setup

This layout assumes an older, patched harness and mirrors real sessions.

## What runs
One LaunchAgent, `com.cmsflash.agent-hub-trial`, runs `supervisor.mjs`, which starts and restarts three processes:

| Process | Address | Code |
|---|---|---|
| Hub | `http://127.0.0.1:18500` | this repository, `apps/server` |
| Daemon ("mac") | connects to the hub | this repository, `apps/cli` (`hubd`), drivers `claude-code` and `codex` |
| Trial harness | `http://127.0.0.1:3090` | `~/programs/dsh-fork-threads` (branch `native-threads`), plugin `plugins/dsh-native-threads` |

All three listen on this Mac only. The supervisor unlocks the hub by itself after every start and renews the
plugin's hub session twice a day.

## Where things are
- `~/.agent-hub-trial/` (private to you): `hub-data/` is the hub's encrypted store with a copy of every mirrored
  session; `daemon/` the machine key and mirror checkpoints; `dsh-home/` the trial harness's data, with a stand-in
  folder per group of native threads; `logs/`; `run/hub-session` the plugin's current hub session.
- Login Keychain, service `agent-hub-trial`: account `owner` is the hub's owner password, account `recovery` its
  recovery key. Both were generated on first run and are stored nowhere else. To sign in to the hub's own web app at
  `http://127.0.0.1:18500`, read the password in Keychain Access.
- `~/Library/LaunchAgents/com.cmsflash.agent-hub-trial.plist`.

## What it does not touch
Your own harness (port 3080, `~/dsh-fork/deepseek-harness`, `~/.dsh-fork`), the fork's `zhuoran` branch, and the
contents of `~/.claude` and `~/.codex` as far as setup and mirroring go: the daemon only reads them. A message you
send to a native thread in the trial harness does run a real turn in that session, with that machine's own Claude
Code or Codex settings deciding what needs approval.

No model is set up for harness threads in the trial; it is for native threads.

## Use
```sh
deploy/trial/open.sh                     # open the trial harness in the browser, signed in
tail -f ~/.agent-hub-trial/logs/supervisor.log
launchctl kickstart -k gui/$(id -u)/com.cmsflash.agent-hub-trial   # restart everything
deploy/trial/uninstall.sh                # stop and remove the LaunchAgent, keep the data
deploy/trial/uninstall.sh --data         # also delete ~/.agent-hub-trial and the two Keychain items
deploy/trial/install.sh                  # install and start again
```
The harness's sign-in link changes each time the harness restarts, so use `open.sh` again after a restart.

After changing the plugin, run `node build.mjs` in `plugins/dsh-native-threads` and restart; after changing the fork
copy, rebuild the changed package there and restart.

## Known rough edges
- New Session shows the harness's "Get started" dialog (sign in or add an API key), because no model is set up in
  the trial. Close it; a native thread needs no model.
- Folders under `/private/tmp` and `/private/var` that some sessions ran in show up as groups too.
- While a large first mirror runs, the hub answers slowly and the list fills in over minutes.
- The first mirror of all sessions uses somewhat more disk than the sessions themselves.
- The repository path is written into the LaunchAgent; moving the repository means running `install.sh` again.
- If the hub's password is deleted from the Keychain, the hub can no longer be unlocked except with the recovery key.
