# Agent Note: Versioned projection delivery

Status: implemented

English | [中文](2026-11-30-versioned-projection-delivery.zh.md)

## Problem

The Host sent every projection value whole wherever it sent one. A Session's turn list (`turnOutline`, one entry per turn) changes up to three times per turn, and `session/control` sent each change whole to every connected page: for a thread of 2,275 turns, 506 KB per change and 1.52 MB per turn to each page, about 62 MB a day after compression for a page connected all day (Nov 27 and Nov 30, 2026). Every `session/follow` opening also carried every projection value, 508 KB of that thread's return to the screen, although the control stream already keeps the page's values current for every Session the Host holds live.

## Decision

A Session's projection values are versioned by `(asOfSeq, link)`: the values the Host computes at `asOfSeq` from the log whose [chain link](2026-11-03-resumable-session-follow.md) there is `link`. The same pair already identifies the log prefix a resumed follow continues and the checkpoint a control baseline retains.

The Host records, per live Session and projection key, the seq of the last change it observed in this process (`since`), and for an array the value that change produced (`ProjectionChanges`, fed only by the projection change feed and dropped on `session/disposed`). On a change of an array value it compares the new value with the recorded one element by element. When they share leading elements, a control stream opened with `delta` receives the event's change frame with a splice entry — `{ key, base, length, start, items }` in place of the whole-value entry — instead of the whole value: keep the first `start` elements of the value the key had from `base` on, then append `items`. Each change frame carries the chain link at its event's seq, so a page that received it holds every change through that seq, and no frame of a Session the reader's access withheld something of on that stream does.

A requester names the version it holds: `projections` on a follow request, `known` on a control request. When the Host's chain has that link at that seq, the answering block lists in `retained`, and leaves out of `values`, every key at the same cut, and otherwise each key whose recorded `since` is at or before the held seq. A key with no record was not seen changing in this process, so it is retained only at the same cut. A control baseline keeps listing a Session retained at the same cut by identity.

The Client's projection store keeps the version whose values it holds. A linked block sets it, and a linked frame above it moves it; a frame never creates one. A refused splice or a retained key the store lacks clears it, and the manager then reads the Session's projections whole once. Control openings send `delta`, and every follow (re)opening offers the store's current version. Offline replay folds recorded splices and retained keys into the record it replays.

## Alternatives considered

**Content hashes per key.** The page could name a hash of each value it holds and the Host compare. Both sides would then hash every value at each opening, Big Run's turn list included, and the log position the follow and the control stream already exchange would go unused.

**Leave the turn list out of the control stream, or send pointers only.** The turn rail shows turns outside the loaded window from this list; removing it, or keeping only `{ turn, seq }`, breaks or degrades a feature the Web client already ships.

**Send the list only to the page that shows the thread.** A page that switches threads would wait for a whole list at every switch, and the rail would be empty until it arrived.

**Link apart from change frames.** Upstream's per-event frame grouping already commits one frame per event, so every change frame can carry its link; a page that received it holds every change through that seq. (On `zhuoran`'s per-key frames only the last frame of an event carried the link, because a page receiving an earlier one might miss the rest.)

**Let the page's version lag one event.** It closes the same gap without the last-frame rule, but an idle thread's version would then sit one event behind its last change, and every return would resend the turn list.

**Track only a Session-wide last change.** A page whose version is behind a change of a small value, such as its title, would get every value again, the turn list included.

## Consequences

Each turn of a large thread sends the turn list as three splices of a few hundred bytes instead of three whole lists, and a return to a thread whose values the page holds sends a projections block of a few hundred bytes. Measured numbers are in the change's validation.

The Host keeps one copy of every array value a live Session changed in this process, and compares each change with it element by element, linear in the array's length. The first change of each array value in a Host process is sent whole, and a value the process has not seen change is retained only at the same cut, so after a Host restart pages get whole values until each value changes once. A value computed by an earlier Host process or build is kept only at the same cut, as control baselines already did.

A page running an earlier build sends neither `delta` nor `projections` and gets whole values, so the Host may be updated before its open pages reload. A page whose splice is refused, or that lacks a retained key, reads the Session's projections again; if that read fails, its version stays cleared and its next control and follow openings receive whole values. A projection definition replaced in place during development, without a change notification, is not detected.
