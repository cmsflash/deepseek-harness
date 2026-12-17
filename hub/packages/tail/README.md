# @hub/tail

Incremental JSONL tailing for the daemon's mirror loop.

## What works

- `JsonlTailer(path, { startOffset, inode, chunkSize = 4 MiB, pollIntervalMs, useWatch, maxLinesPerBatch })`
  - Pull: `readAvailable(limit?) -> { lines: {line, offset, endOffset}[], reset? }`.
  - Push: `start()` / `stop()` / `idle()`, events `lines`, `reset`, `error`. Uses `fs.watch` plus a polling loop that is always on as a fallback; the watch is re-attached after rotation.
  - Only lines ending in `\n` are delivered; the partial tail is held until its newline arrives. Text is decoded per complete line, so multibyte UTF-8 split across chunks or writes is safe. A trailing `\r` is stripped.
  - `offset` is always at a line boundary, so it is safe to save. Reads go in bounded chunks, so a 1 GB file is never loaded whole; `maxLinesPerBatch` limits each emitted batch.
  - Reset (restart from 0) on: a changed inode (`replaced`), a file smaller than the read position (`truncated`), or a file that disappeared after it had been seen (`missing`).
- `DirectoryWatcher(root, { match, pollIntervalMs, useWatch, maxDepth })`: finds `*.jsonl` files recursively and emits `add` / `remove`. It uses a recursive `fs.watch` plus periodic rescans, and the root does not need to exist yet. `scan()` runs one pass by hand.
- `OffsetStore(file, { flushDelayMs })`: stores `{path: {offset, inode, updatedAt}}`. It writes a temp file in the same directory, fsyncs it, then renames it over the old file. Saves are debounced, and `flush()` / `close()` force a save. A corrupt file loads as empty.

Tests: `npx vitest run packages/tail`. There are 21 tests, covering split writes, byte-by-byte multibyte UTF-8 with 3-byte chunks, truncation, truncation into a held partial line, replacement, inode mismatch, a missing file, a ~5 MB file, a line longer than the chunk size, push mode with watch and polling only, the directory watcher, and the offset store.

## Known gaps / next

- If a file is truncated and then grows past the old offset between two polls, while keeping the same inode, this is not detected. A fix would store a hash of the first N bytes as a fingerprint.
- A partial line is buffered in memory with no size cap. A runaway line with no newline grows without bound. A cap could be added that skips the line and emits an error.
- No glob or ignore lists in `DirectoryWatcher` beyond the `match(name)` predicate.

## Needs install

Nothing. It uses Node built-ins only.

## QA review (2026-11-25)

- Fixed: `readAvailable()` is now serialized internally. Before, a pull call racing the push-mode drain (or another pull) shared `readPos`/partial state and could emit duplicate or garbled lines.
- Fixed: a failed debounced `OffsetStore` flush is now retried, so the last checkpoint is not lost when no further `set()` arrives.
- Fixed: `OffsetStore` uses null-prototype maps, so keys such as `__proto__` and `constructor` behave as plain paths.
- Known gap: a copytruncate that regrows the file past the old offset before the next poll (same inode) is not detected. Claude Code and Codex logs are append-only, so this does not affect them.
- Known gap: `maxLinesPerBatch` is only checked between chunks. One 4 MiB chunk of tiny lines can go past it, though memory stays bounded by the chunk size.
