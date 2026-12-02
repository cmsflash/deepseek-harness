# Native iOS wrapper: sharing into DSH

This note is for a thin native iOS app around DSH Web, if one is started. It describes how such an app could give the iPhone an entry in every app's share sheet and home-screen shortcuts, which iPhone web apps cannot have. Nothing here is built or tried on iOS.

## Where things stand

Safari supports neither the web app manifest's `share_target` nor its `shortcuts` for home-screen web apps (MDN browser-compat-data 8.1.11). The iPhone therefore has no share entry for DSH: text and links go in by Copy and paste, photos and screenshots through the composer's Image row. Without a native app, the only other route is an Apple Shortcut that calls the Host, either uploading to a share inbox on the Host or sending to a session with a token that can do everything the sign-in token can.

An Android version for the installed web app was built and then set aside on Dec 2, 2026, to wait for native apps. It stays on the unmerged fork branch `share-target` and is the reference for the parts below:

- The manifest's `share_target` posts the shared title, text, URL and files as `multipart/form-data` to `./share-target` beside the page.
- A small service worker script, imported by the offline-shell worker, keeps the share in one Cache Storage cache and redirects to the page with `303`.
- A client plugin opens a "Share to a session" dialog: a preview of the share, a search field, a new session per workspace, then the open sessions. The chosen session's composer receives the text and the files, unsent.
- Draft initialization accepts files, so opening a session with a prompt can also attach files the way the composer's own file intake does.
- A "New session" shortcut opens `./#new-session`; the page removes the fragment and starts a new session in the current or most recent workspace.

## What the wrapper adds

| Need | iOS mechanism | What it drives in DSH |
|---|---|---|
| An entry in every app's share sheet | A Share Extension (`com.apple.share-services`) receiving `NSItemProvider` items: text, URLs, images, files | A share of title, text, URL and files, as on Android |
| Home-screen shortcuts | `UIApplicationShortcutItem` quick actions on the app icon | A new session, as the `#new-session` shortcut does |
| The DSH page | A `WKWebView` loading the Host's tailnet URL | DSH Web, unchanged |

## Getting a share to the page

A share extension runs in its own process and cannot open its containing app, so the share reaches the page in two steps:

1. The extension copies the items into an App Group container, with a small manifest of title, text, URL, file names and types, and finishes.
2. The next time the app comes to the foreground, it finds the pending share and delivers it to the page.

With the Android version merged, delivery can reuse its path: the app loads a multipart `POST` to `./share-target` in the web view, the service worker keeps the share, and the dialog opens. `WKWebView` runs service workers only for App-Bound Domains (`WKAppBoundDomains` in `Info.plist`, iOS 14 and later), so the tailnet host has to be the app's bound domain. Not verified: whether a `POST` started with `WKWebView.load(_:)` reaches the service worker.

If it does not, the app passes the share's fields and files to the page through a `WKScriptMessageHandler` bridge, and the share dialog opens from that bridge instead of Cache Storage.

An extension that uploads straight to the Host, without waiting for the app, needs a share inbox on the Host and a credential the extension can read, such as a Keychain item in an access group shared with the app.

## Sign-in, distribution and alerts

- `WKWebView` keeps cookies in its own `WKWebsiteDataStore`, apart from Safari, so the wrapper signs in once with the stable sign-in token.
- An installable build needs an Apple Developer Program membership, for TestFlight or ad hoc distribution. DSH Go's iOS notes say a free Apple ID's builds last 7 days and may lose the share extension.
- Web Push for home-screen web apps (iOS 16.4 and later) is not expected to work inside `WKWebView` (not checked), so alerts from a wrapper would come through APNs.
