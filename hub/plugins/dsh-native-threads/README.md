# dsh-native-threads

A DeepSeek Harness plugin that makes Agent Hub's native threads (Claude Code, Codex) first-class threads in the
harness: the same list, the same conversation view, and nothing wrapped around the native session. First slice,
written and checked live on Nov 27.

## How it works
- **The native session is the thread.** For each native thread the hub knows, started anywhere (hub, CLI, official
  apps), the plugin puts one live thread into the harness's thread store (`ctx.sessions`), built from the native
  transcript the hub mirrors. The harness lists and displays live threads it did not create, so the thread appears in
  the normal list and opens in the normal Chat and Trajectory views, tool calls included.
- **Nothing of the harness is added.** No harness agent runs for the thread, no harness prompt, tools or model are
  involved, no title is generated, and the harness stores no copy: these threads are never handed to its persistence
  and are rebuilt from the hub when the harness starts.
- **Every thread is listed.** The 30 most recent are loaded in full at start. Each older one (archived ones
  excepted) is listed with only the end of its transcript, which keeps memory small, and is replaced by its full
  transcript when it is opened.
- **New transcript entries show up as they reach the hub** (the hub is asked every 2 s), whoever made the turn.
- **Sending** a message in the harness posts it to the hub, which runs a real turn in that native session on its
  machine. **Stop** asks the hub to interrupt the turn.
- **History that arrives late** (the first upload of a session, or turns made while its daemon was off) is not
  appended, because the harness would stamp it with the present time: the thread is rebuilt from the hub once the
  upload has stopped for a few seconds.
- **Approvals.** When a native turn asks for approval, the harness shows its own approval prompt in that thread
  (tool, command or file, Reject / Allow once) and the answer goes to the hub. If nobody has the thread open the
  request waits; it is shown when the thread is next opened, and can still be answered in the hub's own app.
- **The message box** of a native thread shows what runs it ("Claude Code on mac") where a harness thread shows its
  model picker, and no permission picker.
- **Starting** a thread: threads are grouped by machine, folder and kind, for example "mac: ~/programs (Claude
  Code)". "New Session" with such a group chosen makes an empty native thread; its first message creates the native
  session on that machine in that folder, and the same thread then follows that session.

| File | Role |
|---|---|
| `src/convert.ts` | Pure converter from the hub's events to the harness's thread events (turns and steps are inferred) |
| `src/views.ts` | Keeps the live threads: loads, appends new entries, closes quiet turns, groups by machine and folder |
| `src/index.ts` | Hub client, settings, and the send/stop hand-over |
| `fork-patch/` | The one change this needs in the harness (below) |

## What it needs from the harness
These historical patches are included in `fork-patch/`. They need porting before use with the current harness.

| Commit | What it adds |
|---|---|
| `6cfc706032` | `registerExternalThreads(owner)`: `prompt` and `cancel` for the owner's threads go to the owner instead of a harness agent |
| `fc4b6fade2` | the owner's optional `create`: `session.create` offers each new thread to the owner, which starts it when the request's folder is one of its groups |
| `a7b397d5e9` | the owner's optional `prepare`: awaited before a thread's history is read, so the owner can load the full transcript then; a thread replaced during that call is not reported to browsers as removed |
| `a490a6f2a7` | docs only: the fork's generated API catalogs brought up to date for the three commits above |
| `b63c606ac3` | every list entry of an owned thread carries `external` with the owner's label; the message box's model seat shows that label and its permission seat shows nothing (also touches `ui-model-selection`, `ui-permission-presets` and the client's thread service) |
| `3216af0f9f` | `requestExternalApproval(sessionId, request)`: puts one action of an owned thread to the people who have it open, through the harness's approval prompt, and returns their decision |

Each feature commit has its tests (11 cases in `tests/external-threads.host.spec.ts`, plus cases in the two seat
packages), its README text in both languages and the regenerated catalogs. The fork's full type check passes; its
documentation checks pass except "repository references", which fails the same way on `zhuoran`; the tests of the
affected packages pass (2,487 across five packages at the fourth commit); the commit checks passed. The fork's
whole test suite was not run. The same six commits are in `fork-patch/` as patch files, and the working copy they
were made in is `~/programs/dsh-fork-threads`. On a harness without them the plugin logs a warning; native threads
are then read-only, older ones show only the end of their transcript, the pickers stay and approvals stay in the hub.

## Build and load
```sh
node build.mjs
cd <harness checkout>
DSH_HOME=<data folder> node apps/cli/lib/bin.js plugin --profile web add link:<this folder>
```
The plugin needs a hub session id: either in the environment variable named by `sessionEnv` (default `HUB_SESSION`),
or in a file named by `sessionFile`, which is read on every request so the session can be renewed while the harness
runs (hub sessions last 30 days). `cordis.patch.yml` holds the hub URL. Settings: `harnesses`, `maxThreads` (30 loaded in full at start), `maxListed` (5000 more listed),
`maxEvents` (3000 per thread in full), `listedEvents` (40 per listed thread), `pollMs` (2000), `quietMs` (20000).
esbuild comes from the Agent Hub workspace, so this folder needs no install.

## Not done yet
- **Starting a native thread in a folder that has no thread yet.** A group exists only once the hub knows a thread
  for that machine, folder and kind, so a new folder cannot be chosen from the harness.
- **A thread started in the harness changes its address after a harness restart**: it is then rebuilt under the id
  derived from its hub thread, so an open browser tab on the old address stops working.
- **New Session shows the harness's "Get started" dialog** when the harness has no model set up, although a native
  thread needs none.
- **A thread holds at most its latest 3,000 hub events**, and a thread loaded in full stays in memory until the
  harness restarts. The check used 8 threads; a list of thousands was not tried (new threads are opened 40 per pass,
  so a long list fills in over some minutes after start).
- **Archived threads are not listed** (the hub marks Codex sessions archived in the Codex app).
- **Approvals are once only**: there is no "always allow" from the harness, and the prompt shows the command or
  file but not a diff. The other controls of the message box (attachments, `/` commands, the mode menu on a harness
  thread) are untouched: attachments are refused when sent, and commands that address a harness agent fail.
- **Rename, archive, pin, queue edits and attachments** from the harness do not reach the native session; only text
  can be sent, and images in a transcript show as "[image]".
- **Groups use stand-in folders.** The harness requires a workspace to be a folder on the server, so each
  group gets an empty folder under `$DSH_HOME/native-threads/` holding a small marker file that says what it stands
  for; a workspace's tooltip shows that server path.
- **Turn ends are inferred** for turns made outside the hub: a turn with no end mark shows as running until 20 s pass
  without new entries.
- **The running mark in the list** is not set for native threads.
- **Codex**: viewing was checked live (two existing Codex sessions listed under "(Codex)" groups; one opened with its
  4 turns in Trajectory). Sending to and starting a Codex thread from the harness take the same path as Claude Code
  but were not exercised, to avoid running Codex turns. A Codex session with no messages yet does not show.
- **Search and subthreads** were not tried.
- The hub session comes from an environment variable; a real version needs the harness's credential store.
