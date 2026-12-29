# Agent Note: view-owned composer modes

Status: implemented

English | [中文](2026-12-02-composer-modes.zh.md)

## Problem

A view outside `ui-conversation` can need the resident editor and its key handling, layout, persistence and failure reporting with a send operation that is not a Session prompt. Replacing the composer through the ordinary takeover chain forces the view to reproduce those behaviors or keep a second implementation aligned with them. Outside plugins also reload independently of the package, so an elected input must not retain the previous instance after disposal and re-registration.

## Decision

`ctx.conversation.composerModes` accepts `{ id, view, priority, placeholder, send, reuseInput }`. By default, while the main Conversation selects the registered view, a package-owned chain entry renders `ModeComposer`, which reuses `InputBar` with `plain` presentation and a second input shell. Its draft is separate per mode and Session under `dsh.conversation.mode-draft.v1`, while the chat draft, prompt pipeline, attachments, references and model controls stay with Chat. `reuseInput: true` instead keeps the resident `conversation.composer.bar`: its input face delegates to the mode's shell, so the mode's draft, placeholder and sender apply while the bar's toolbar activity (targeted at the mode's draft) and session-level model, permission and plan controls stay available and its chat-only attachment, command and reference surfaces stay hidden. The mode supplies its placeholder and sender, receives the exact typed text, and returns the ordinary submit outcome.

Selected-View sources remain private to `ui-conversation`: the Factory gives only `ComposerChainProps.view` to the main occurrence and `undefined` to embedded occurrences. No public `ctx.conversation.views` service exists. With no mode elected, `plain` is false and the normal Chat composer is unchanged.

`register()` returns a disposer. Disposal removes the chain entry, drops the mode's cached shell and unbinds draft persistence. Re-registration restores the persisted draft and uses the new sender. A Session-binding teardown applies the same cleanup. The registry has a disposal test that counts persistence subscriptions and requires the replacement sender to run.

## Alternatives considered

**A second copy of the composer in the owning view.** It would reproduce the editor, queue, focus, attachment and accessibility behavior, drift from the shared component, and leave document-level actions duplicated.

**One editor shared between Chat and the mode.** One Session cannot have two editable roots with independent drafts, selections and submit machines. Switching their contents would lose the chat draft a user left behind.

**A public selected-View publisher.** The outside plugin elects the mode only through `composerModes`; the selected-view value has no consumer beyond the package's chain. Publishing it would add state and lifecycle obligations without a current client.

**Keep the first shell after re-registration.** The shell closes over the old sender, so a hot-swapped plugin would deliver into its old Remote handle. The cache is therefore invalidated on disposal rather than bound to the first sender for the page lifetime.

## Consequences

Outside views reuse the resident composer without owning another editable implementation. Chat behavior stays unchanged when no mode matches. Each mode's draft survives switching views and re-registration but has an intentional local-storage lifetime independent of the chain entry's lifetime. The Decisions Q&A view uses `reuseInput` so its question input keeps the Session's model, permission and plan controls.

The new service is intentionally narrow. Its public type exports are types only, no new runtime value is exported, and the generated slot catalog records `ModeComposer` as an occupant. This is additive across versions and needs no upgrade guide.
