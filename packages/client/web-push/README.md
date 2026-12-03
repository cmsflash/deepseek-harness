---
description: "Web Push notifications about threads for installed Web apps: decisions, answers, failures, questions and approvals, answers from notification buttons, progress, and per-device settings."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-web-push

English | [中文](README.zh.md)

## Summary

The Host sends a Web Push notification to every subscribed browser when a thread raises a decision, answers the user's question, fails, asks a question or needs an approval, even while the app is closed or the phone locked. Finished turns notify only browsers that switch them on. Where notifications show buttons (Chrome on Android and desktop), the buttons answer questions and approvals, and a running thread keeps one silent notification that updates in place. On an iPhone or iPad Home Screen app, a tap opens the thread. Settings → Notifications turns notifications on and chooses their kinds.

## Table of Contents

- [Use this package](#use-this-package)
- [Which events notify](#which-events-notify)
- [Notifications on each device](#notifications-on-each-device)
- [Answering from a notification](#answering-from-a-notification)
- [Storage and delivery](#storage-and-delivery)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

The Web bundle mounts this plugin as the `web-push` row. Its Host half needs `storageDomain` and reads the optional `decisions`, `sessions`, `sessionTitle`, `sessionStatus`, `workspaceRegistry`, `agents` and `jobs` services when they are composed. Its Client half adds the Notifications section to Settings and opens the thread a notification names. The Desktop window has no service worker and shows no section.

A browser can subscribe only from a secure context: an HTTPS address such as a `tailscale serve` front, or `localhost`. Safari on iPhone and iPad subscribes only inside a Home Screen app; in a Safari tab the section asks the user to add the app to the Home Screen first. Turning notifications on asks for the browser's permission, registers the subscription on the Host, and sends a test notification. Each browser keeps its own notification kinds:

| Kind | On when turned on | Sent when |
|---|---|---|
| Decisions | yes | a thread raises a decision, or one becomes the user's move again |
| Answers | yes | a thread answers a question or follow-up asked in its Q&A or Decisions view |
| Questions | yes | a thread asks with `ask_user_question` |
| Approvals | yes | a tool call needs approval |
| Failed | yes | a turn ends with an error or at the output limit |
| Finished | no | a turn ends normally |
| Progress | where notifications show buttons | a turn runs longer than `progressDelayMs` |

Progress is offered only where notifications show buttons, because only those browsers replace a notification in place. Decisions and Answers are offered only when the Host has a decision store.

| Field | Default | Meaning |
|---|---|---|
| `scope` | `waiting` | Threads whose turn ends and progress notify: `waiting` notifies for top-level threads once nothing works for them any more, `top-level` for every turn end of a top-level thread, `all` for every thread |
| `quietMs` | 60000 | Milliseconds after a turn ends before notifications about it are sent |
| `interactionDelayMs` | 3000 | Milliseconds between a question or approval and its notification |
| `progressDelayMs` | 60000 | Milliseconds a turn runs before its first progress notification |
| `progressIntervalMs` | 30000 | Milliseconds between progress checks of one running turn |
| `alertTtlSeconds` | 86400 | Seconds a push service keeps a notification for a device it cannot reach |
| `subject` | the app's origin | VAPID contact sent to push services, a `mailto:` address or an `https:` URL |
| `sendTimeoutMs` | 15000 | Milliseconds one push service request may take |

## Which events notify

Decisions and answers come from the decision store, the `decisions` service of the external plugin [`@dsh-external/dsh-decisions`](https://github.com/cmsflash/dsh-decisions). This plugin follows the store's `follow` stream, reads each changed item with `item`, validates the fields it uses, and stores nothing of them. A decision notifies when a thread raises it, or when it becomes the user's move again because the Report it waited on finished or the thread reopened it; a decision the user restored, or whose answer he retracted, does not. An answer notifies when a thread answers a question or follow-up from the Q&A or Decisions view. What a thread produces during a turn waits until that turn ends, plus `quietMs`, and goes out as one notification per thread; a later turn of the same thread does not delay it. A decision the user answered meanwhile, a Q&A answer whose view he opened since, and anything from a turn a visible, focused page acknowledged reading are dropped.

A turn that ends `completed` notifies as finished; `error` and `max-tokens` notify as failed. A stop the user asked for, a Host shutdown and crash repair notify nobody. The notification waits `quietMs`: a new turn of the same thread inside that window cancels it, and a visible, focused page that acknowledged reading the turn meanwhile drops it. Subagents and side conversations never notify.

A top-level thread is one not nested under another thread in the sidebar, or nested but marked as reporting to the user directly. Under `waiting`, a turn end of a top-level thread notifies only when none of its attached Reports or subagents has a running turn and none of its or their background jobs runs, so a Manager that ends a turn while its Reports work stays silent until the last of them reports back. Archived threads never notify about turn ends. Questions and approvals notify from every thread after `interactionDelayMs`, and nothing is sent when a page answered them first.

## Notifications on each device

A thread's turn, progress, question and approval notifications carry the tag `dsh:<sessionId>`, and its decision and answer notifications `dsh:<sessionId>:decisions`, so a progress update never replaces a decision. A decision shows its label and title, such as `D3. Ship the rollout`, and the recommended option; an answer shows its label, such as `Q2` or `D3.1`, and the start of the answer; several in one notification take one line each. A finished notification shows a plain-text excerpt of the turn's last answer; a failed one shows the error; a question shows its text and options; an approval names the tool and its command. Progress shows the step number and the latest tool call, without sound, and is replaced by the turn's final notification or closed when none follows; when closing would leave the app no notification while no page of it is visible, the service worker shows a silent "The turn ended." instead, because Chrome shows its own notification after a push that leaves none. The service worker skips progress while a page of the app is visible and focused. Opening a thread in a visible page closes that browser's notifications of it.

Subscriptions at Apple's push service receive Declarative Web Push messages, which iOS shows without starting the service worker and opens at `?session=<id>` on a tap. Every other push service receives this package's JSON message, which the app's service worker (`apps/web/public/sw.js`) shows; a tap focuses an open window of the app or opens one at `?session=<id>`. The page opens the thread once its Session list lists it.

## Answering from a notification

A question with one single-choice item offers one button per option, up to `Notification.maxActions` (2 in Chrome); an approval offers Allow and Reject. A button posts the answer to `webPush/answer` from the service worker with the browser's sign-in cookie. The answer settles the waiting thread through the same answerer chain a page uses: this plugin answers ahead of the page and withdraws the request it had forwarded to pages, and the first answer wins. A question with several items or multiple choice, and a request object that does not accept the withdrawal signal, get a notification without buttons. If the answer cannot be delivered, the notification is replaced by one that asks the user to open the thread.

## Storage and delivery

The `web_push` storage domain keeps the Host's VAPID key pair, created on first use and kept for the life of the home, and one record per subscribed browser: its endpoint and keys, button count, language, label, app scope and notification kinds. Every message is encrypted for its browser (RFC 8291), so push services see only its size and timing. Messages to one browser leave in order; a queued progress update is replaced by a newer one for the same thread. A push service answer of 404 or 410 deletes the browser's record; other failures are kept on the record and shown in Settings. The `webPush` Remote namespace serves `status`, `register`, `update`, `unregister`, `test` and `answer` to the owner only.

## Further Exploration

- [User approval subsystem](../../../docs/subsystems/approval.md) — the approval answerer chain this plugin joins.
- [User interaction subsystem](../../../docs/subsystems/user-questions.md) — the question answerer chain.
- [Session status](../ui-session-status/README.md) — the reading records that drop notifications for threads already read.
- [dsh-decisions](https://github.com/cmsflash/dsh-decisions) — the external decision store whose decisions and answers notify.

## Model Experience

None, as this package sends notifications about Sessions and contributes no model input.

#### KV Cache effect

None; this package neither assembles nor sends model requests.

## Known Limitations and Deferred Work

- iOS shows every notification separately: it ignores tags, buttons, silent replacement and closing, so an iPhone gets no progress and no buttons, and an answered question's notification stays until dismissed.
- A tap on a decision or answer notification opens the thread on the view it last showed; `ui-conversation` has no call that selects its Decisions or Q&A view.
- Decisions and answers produced while the decision store's plugin reloads send nothing.
- A timed `ask_user_question` (tool-ask-user `mode: timed`) that outlives its foreground wait becomes continued; its notification is withdrawn at that moment and the question is then answerable only in a page.
- Reading a thread on one device does not close its notifications on the other devices.
- Chrome may show its own "This site has been updated in the background" notification when a question or approval answered elsewhere was the app's only notification.
- A notification button works only while the phone can reach the Host, for example over the tailnet.

### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
