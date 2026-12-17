# @hub/daemon

Machine agent. Connects out to the hub (`ws(s)://hub/daemon`, `Authorization: Bearer <machine key>`),
runs native harness turns through `HarnessDriver`s, serves this machine's tools, and mirrors native transcripts.

## Public API
- `new Daemon({hubUrl, token, machineName?, machineId?, drivers, toolsConfig?, converter?, mirror?, backoff?, fetch?, log?, maxQueued?})`
  - `start()` / `stop()` (awaits the checkpoint flush), `send(msg)` (buffers while offline), `sendNow(msg)` (no buffering,
    returns false when offline), `setResume(threadId, seq)`, `driverFor(harness, native?)`, `mirror`, `tools`,
    `machineId` (default `m_<slug(name)>`), `connected`, `locked`.
  - `mirror`: `{intervalMs = 2000, discoverEveryMs = 30000, checkpointPath, maxChunkBytes = 256 KiB, maxInFlightBytes = 4 MiB,
    useWatch = true, maxWatched = 64, resetQuietMs = 5000, cacheDir, maxOpenCompressed = 2, disabled}`.
- `daemonFromConfig(drivers, {configPath?, overrides?})` reads `~/.config/agent-hub/daemon.json`
  (`AGENT_HUB_CONFIG_DIR` overrides the dir; env `AGENT_HUB_URL`, `AGENT_HUB_TOKEN`, `AGENT_HUB_MACHINE_NAME/ID` win).
- `ToolHost(config, connector?)`: builtins `shell.exec` (cwd, timeoutMs, stdin, output cap, dangerous), `fs.read`
  (offset/length), `fs.write` (append, dangerous), `fs.list`; MCP stdio servers from `mcpServers`
  (same shape as Claude's `.mcp.json`) exposed as `mcp.<server>.<tool>` via `@modelcontextprotocol/sdk`.
- `Mirror` (`bind`, `unbind`, `turnEnded`, `materialized`, `onWelcome`, `onRawAck`, `onRawNack`, `onDisconnect`, `tick`,
  `getOffset`, `inFlight`, `divergedReason`, `setOffset`, `setEventFloor`), `Converter`, `markerConverter`, `harnessConverter`,
  `rawFileName`, `CheckpointStore` / `FileCheckpoint` (the checkpoint file), `readLines` (deprecated standalone helper).

Config file example:
```json
{ "hubUrl": "wss://hub.example/daemon", "machineName": "Mac",
  "mcpServers": { "chrome-agent": { "command": "node", "args": ["/path/to/server.js"] } },
  "shell": { "defaultTimeoutMs": 120000, "maxOutputBytes": 200000 } }
```

## Wire behaviour
- On open: `hello` (machine info, each driver kind once, tool list, `resume` map). Frames passed to `send` before `welcome`
  or while offline are buffered (bounded, `maxQueued`, oldest dropped) and flushed after `welcome`. Mirror `raw`/`events`
  frames are never buffered (see below). Reconnect: exponential backoff with jitter.
- Locked hub: an upgrade answered 423 or **503** (round 4 hubs refuse `/daemon` with 503 while the vault is locked) sets
  `locked`, retries every `backoff.lockedMs` (15 s, jittered), and keeps the mirror offline, so no offset moves.
- `run_turn` -> immediate `ack {reqId, ok, data:{accepted}}`, events streamed as `events` frames (one per emit), each with
  idempotency key **`<reqId>#<n>`** (n = 0, 1, ... per turn, including the daemon's own `turn_end` on error/abort), then
  `ack {reqId: "<reqId>:done", ok, data:{native}}`. Cross-package convention the hub must follow: the `:done` ack suffix.
- Driver routing (`driverFor`): by `kind`, so harness `'dsh'` goes to the driver whose kind is `'dsh'`. A session that
  round-3 driver-dsh recorded as harness `'acp'` with `native.agent === 'dsh'` goes to a `'dsh'` driver when one is loaded
  (else to the `'acp'` driver). No driver -> `ack ok:false "no driver for <harness>"`.
- `interrupt` aborts the turn's AbortController (pending permission prompts resolve deny). `permission_response`
  resolves the matching `sink.requestPermission`. `tool_call` -> `tool_result`. `ping` -> `pong`. `thread_bind` binds the mirror.
- `materialize`: GETs each `fromSeqRawUrl` (relative URLs resolved against the hub's http(s) origin) with the bearer,
  calls `driver.materialize`, then `mirror.materialized(...)`: the file counts as confirmed up to its local size and, if the
  driver changed its length (driver-claude rewrites `cwd`), an offset base `{local, hub}` maps later local offsets onto the
  hub's copy, so appended lines continue it at hub offsets. Then `materialized` + `ack`.
- `release`: aborts any running turn, unbinds the mirror, acks.

## Compressed transcripts (`.jsonl.zst`)
- Codex keeps idle rollouts only as `<name>.jsonl.zst`, while `thread/list` reports `<name>.jsonl` (71 of 74 sessions on the
  owner's Mac, Nov 26). When the plain file is missing and `<path>.zst` exists, the mirror decompresses it (every frame:
  `@hub/tail`'s `decompressZstFile`) into `cacheDir` (`~/.config/agent-hub/cache` from daemon.json; mode 0600 files in a
  0700 dir) and mirrors that copy with the plain file's name and byte offsets, so the hub's copy is the same bytes either way.
- At most `maxOpenCompressed` copies exist at a time; a copy is deleted once the hub has confirmed all of it, and the
  checkpoint records the `.zst` (size, mtime, plain size) so restarts do not decompress finished files again. A changed
  `.zst` (Codex appended and compressed again), a plain file that reappears (Codex resumed the session) and a plain file that
  gets compressed while being mirrored all continue at the confirmed offset after a probe line the hub compares.
  A welcome whose hub end differs from the checkpoint waits until the copy exists. `start()` removes copies left by a crash
  (only this mirror's file names); `stop()` removes the rest, and no new decompression starts after it.
- Live check (Nov 26): all 74 Codex sessions on this Mac, 105.8 MB uncompressed, mirrored into a local test store in about
  2.3 s; every stored copy was byte-identical to an independent decompression.

## Extra files of a session
- A driver may list a session's other transcript files (`extraFiles`: Claude subagent transcripts as `subagents/...`,
  further Codex rollout files of one thread under their own names). Each is mirrored raw under that name in the same hub
  thread, with its own checkpoint, and produces no events (the thread's events come from its own transcript). Files that
  appear later (a new subagent) are picked up on the next pass after discovery; they do not resend `native_discovered`.

## Send backlog cap
- The daemon passes its hub socket's `bufferedAmount` (bytes written but not yet handed to the network) to the mirror.
  At `maxBacklogBytes` (default 16 MiB; daemon.json `"mirror": {"maxBacklogBytes": ...}`; Infinity turns it off) no
  file sends more; the check runs right before each send, so files started together (a welcome starts them all) see what
  the others queued. Waiting files resume in the order they stopped, 8 per 25 ms, once the backlog is under half the cap.
- Why: per-file windows alone let every file queue 4 MiB at once (537 Claude files on the owner's Mac), so a slow
  uplink held up to gigabytes in memory during the first pairing. Test: a hub that stops reading left 1.21 MiB unsent
  with a 1 MiB cap and 21.89 MiB without it (`test/daemon-backlog.test.ts`).
- One chunk can be one very long line (Claude transcripts have lines of several MB), so the backlog can pass the cap by
  about one such line.
- Live check (Nov 26, 9:15 PM): every Claude Code transcript on the owner's Mac (70 sessions, 537 files of which 467
  subagent transcripts, 3.83 GB) through the real daemon into a hub reading 25 MB/s: done in 162 s, at most 24.4 MB
  unsent, process RSS at most 577 MB, all 537 files byte-identical at the hub. With the cap off, 730 MB was waiting
  unsent after 20 s and RSS had grown by 839 MB (stopped there).

## Archived and moved sessions (D12 B)
- Discovery passes on a driver's `archived` mark (`native_discovered.archived`, always a boolean) and sends the entry
  again when only the mark or the file's folder changed.
- Codex moves a rollout between `sessions/YYYY/MM/DD/` and `archived_sessions/` when it is archived or unarchived (same
  file name and bytes). When a bound thread's file shows up under another folder, its mirror state and checkpoint move
  along: nothing is sent again, and a compressed file that was mirrored completely and is unchanged (a rename keeps size
  and mtime) is not decoded again. The first read after a move resends the line ending at the confirmed offset so the hub
  compares it; a file with no line end there stops mirroring with a reason (the hub keeps its copy).
- Moved while the daemon was stopped: a checkpoint of the same thread and file name under another folder is taken over.
- Live check (Nov 26): a real hub (encrypted store, scratch data dir, localhost) and this daemon with the real Codex driver
  mirrored all 1,815 Codex sessions on the owner's Mac (1,741 archived), 7.23 GB uncompressed, in 282 s. Every copy read back
  through `GET /api/threads/:id/raw` matched the `zstd` CLI's decode byte for byte; peak RSS 1.2 GB for hub and daemon in one
  process; at most 396 MB of decompressed copies on disk, none left after. The hub's data dir took 9.36 GB.
  Again after extra files (Nov 26, 9:10 PM): every Codex rollout file on disk, 1,841 files (1,839 sessions, 24 of them
  found on disk because Codex does not list them, plus 2 extra files of one thread), 7.31 GB, in 277 s; all 1,841
  byte-identical through the API; hub data 9.45 GB.
- A transcript that is missing in both forms (moved and not rediscovered yet, or deleted) is left alone: its position and
  the hub's copy stay; a file that comes back replaced is caught by its inode, as before. (It used to count as a reset,
  which would have sent the whole session again after every archive.)

## Mirror delivery (round 4)
- Every `intervalMs` (and right away after an ack, a resume, or an fs.watch change) each bound transcript is tailed through
  `@hub/tail`'s `JsonlTailer` in pull mode (complete lines only, truncation and inode replacement detected). Per chunk
  (<= `maxChunkBytes`, at least one line) the daemon sends the chunk's `events` frame **first**, then its `raw` frame. The hub
  handles a connection's frames in order, so a `raw_ack` for a chunk also means its events were handled.
- Event keys: **`<file>@<lineStartOffset>#<n>`** (hub offset of the line, n = index among that line's events; a converter
  event without `nativeOffset` uses the chunk start). Same lines -> same keys on every resend, restart and rewind.
  `nativeOffset` is also in hub offsets.
- Checkpoint = per file the highest offset the hub confirmed: `raw_ack` endOffset (only a chunk end this connection sent, or a
  verified line boundary), a `welcome.rawEnds` entry, or a `raw_nack.expected`. Sending never moves it. At most
  `maxInFlightBytes` of unconfirmed raw per file (plus one chunk); then that file waits for acks.
- Unconfirmed bytes are tracked by offset, not kept in memory: after a reconnect or restart they are re-read from the file and
  resent (transcripts are append-only; a rewrite is caught by the tailer's truncation / inode checks). `raw`/`events` go out only
  on an open, welcomed socket (`sendNow`); a failed write stops the pass and the bytes are resent after the next welcome, so the
  outbox never replays stale mirror frames behind the resend.
- `welcome.rawEnds` (hub end E per thread and file; a listed thread without the file means E = 0; an unlisted thread means
  "unknown", use the checkpoint): E equal to the checkpoint -> resume there. Otherwise, if E is a line boundary of the local
  file, resume at E (E below the checkpoint: the hub holds less, e.g. restored or re-created thread; E above: stored but its ack
  was lost); the one line ending at E is resent first as a probe, so the hub compares it with its copy (one deduped line).
  E past the local file's end -> treated as a truncated file (re-mirrored from 0). E inside a line -> the hub's copy differs:
  the file stops (see below). Apart from that probe line, bytes before E are not resent; bytes after E are never skipped.
- `raw_nack {expected, error}`: rewind to `expected` (same probe rule) and resend. Nacks that answer chunks sent before that
  rewind (same `expected`) are ignored, so one gap costs one rewind. `error` containing `overlap` (`raw_overlap`), or an
  `expected` inside a line, means the hub's copy differs from the local file: that file stops mirroring with one log line
  (`divergedReason(path)`) and is retried after the next reconnect, re-bind or restart. No resend loop.
- Rewritten file (truncated / replaced / removed): mirrored again from 0 in "verify" mode (persisted): never jumps ahead to a
  hub offset until the hub has confirmed the whole new file. If chunks of the old content were unconfirmed at that moment,
  the file pauses `resetQuietMs` so late answers about the old bytes are not taken for answers about the new ones.
- While a hub-driven turn runs, and for lines written before its end (event floor, now checkpointed so it survives a
  restart), raw is shipped but events are not converted (the driver emitted them, keyed `<reqId>#<n>`).
- Checkpoint file (`mirror-offsets.json`): `{[path]: {offset, inode?, threadId?, base?, floor?, verify?, updatedAt}}`, written
  atomically (temp + fsync + rename, mode 0600). Reads round-1 (`{path: offset}`) and round-2 (`OffsetStore`) files. Binding a
  path to a different thread than its checkpoint starts that thread from 0.
- fs.watch: the `maxWatched` most recently active transcripts (new lines in the last 10 min) are watched and shipped at once;
  everything else is polled. A per-file watch on every session would cost one fd per file on macOS (kqueue), and Claude/Codex
  machines have thousands of sessions.

### Tailer decision
The mirror already reads through `@hub/tail`'s `JsonlTailer` (since round 2); the inline `readLines` is no longer used and is
kept only as a deprecated export. Its push mode (`start()` + fs.watch + `lines` events) was **not** adopted: the tailer then owns
the read position and emits regardless of the ack window, rewinds (nack / rawEnds) and online gating that the mirror must
control, and it would watch every bound file. Instead the mirror stays in pull mode and adds the bounded fs.watch hot set above.

## Tests
`npx vitest run packages/daemon` (70 tests; `test/converter-time.test.ts` checks that a mirrored event carries its
transcript line's own time, not the upload time; `test/mirror-archive.test.ts` covers archived and moved sessions;
`test/daemon-defer-new.test.ts` covers sessions created by a hub-started turn: while such a turn runs, the mirror does not
announce sessions it has never announced for that harness (`deferNew`), so the hub learns the session from the turn's
`:done` ack and binds it to its own thread instead of opening a second one; found live Nov 27). `test/mirror-acks.test.ts` runs the daemon against a fake hub that stores with
the real `@hub/store` `HubStore` and answers `raw_ack` / `raw_nack` like the round 4 hub: socket dropped after a raw frame
before its ack (daemon restart and plain reconnect: the chunk is resent, the checkpoint never passed it, keys identical and
deduped), ack lost after storing (rawEnds resume with a one-line probe; without rawEnds a whole resend the store dedupes),
nack rewind, stale nacks ignored, rawEnds below the checkpoint, a differing hub copy (stops, no loop), the in-flight window,
a rewrite with unconfirmed chunks, and materialize offset mapping. `test/round4.test.ts`: dsh routing, turn keys, 503 locked,
fs.watch fast path, checkpointed event floor, re-bind to another thread. Typecheck: `npx tsc --noEmit -p packages/daemon`.

## Not done / assumptions
- Assumed (matches the hub source read on 2026-11-26): the hub handles one daemon connection's frames strictly in order,
  answers each stored/duplicate `raw` with `raw_ack` whose `endOffset` is the chunk end, and puts the store error code
  (`raw_gap` / `raw_overlap`) in `raw_nack.error`. Raw from a machine that does not hold the writer lock gets no answer: that
  file then simply stalls at the window until `release` arrives.
- Out-of-order events: only when the hub reports no rawEnds for a thread and holds less raw than the daemon's checkpoint, the
  events of the first rejected chunk are stored before the gap is refilled.
- Turn events, acks and tool results written to a socket that dies silently are lost (no hub ack for them). The `<reqId>#<n>`
  keys make a replay after reconnect safe, but no replay buffer or daemon-side dead-socket watchdog is implemented yet.
- Event keys are positions: after a genuine rewrite of a transcript (different content), lines that land on offsets used before
  reuse old keys and the hub drops their events. Claude Code and Codex transcripts are append-only.
- A session's other files are tailed only when its driver lists them (`extraFiles`); they are mirrored raw, without events.
  Claude's `.json` side files next to subagent transcripts are not mirrored. The `resume` map is whatever callers set via `setResume`.
- No permission gating on dangerous tools at the daemon level (hub is expected to gate); no computer-control tools yet.
- MCP servers are connected once at start; no restart on crash, no tool-list refresh / re-hello.

## History
- Round 1-3 QA fixes (kept): mirror gated on `online()`; event floor cleared on truncation; `release` mid-turn not undone by
  the turn's rebind; `requestPermission` after abort resolves deny; `shell.exec` timeout kills the process group; stdin EPIPE
  no longer crashes. Regression tests in `test/qa.test.ts`.
- Round 2: mirror on `JsonlTailer` + checkpoints, exact-byte raw chunks capped at `maxChunkBytes`, `harnessConverter` default.
- Round 4 (this file's mirror section): ack-gated checkpoints, resend, nack rewind, rawEnds resume, event keys, materialize
  offset base, dsh routing, 503 = locked, own checkpoint store (OffsetStore drops the extra fields).
