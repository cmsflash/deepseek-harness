# Agent Note: Phone view stack with platform back actions

Status: implemented

English | [中文](2026-11-26-phone-view-stack.zh.md)

## Problem

The shell's modal sidebar drawer keeps the thread list over a conversation below 768px. On a phone-sized viewport, a drawer is a temporary panel rather than a messaging app's list screen, and the platform's back actions have no view to leave. The fork's earlier phone-only drawer constants and solver cannot be replayed without discarding upstream's newer drawer, folded-landscape handling, and window-chrome behavior.

## Decision

At or below `MOBILE_MAX` (640px) in a browser tab or an installed web app, the frame stacks three full-screen views: the thread list, the conversation, and the fullscreen right panel. The list and thread page share one grid track, while the thread page slides over the list. The existing `narrowExpanded` flag selects the list; a fresh phone page starts there. Upstream's ordinary `computeColumns` solver and modal drawer remain intact, with the drawer breakpoint at 641px instead of upstream's 768px: from 641px a browser shows the sidebar as a column with its 56px rail, and only the desktop app uses the drawer below 641px. The desktop app keeps its window layout at every width: its Electron preload marks the root element with `data-platform`, a browser tab or installed web app never carries that marker, and a narrow macOS or Linux window keeps the drawer with its window-control clearance and drag regions.

Each view above the list owns one browser history entry, marked with its depth in `history.state`. `phone-history.ts` reconciles entries with the views on transitions only: a rise in the on-screen depth pushes entries, and a fall rewinds the entries above it. A popstate below the on-screen depth asks the views to close and leaves the entries alone while they catch up, because the right panel reports its closing a render later. Android's back action, Safari's edge swipe, and the browser's forward action all use this path.

iOS needs no gesture code: Safari and home-screen apps both turn a swipe from the left edge into a history traversal and animate it with a snapshot of the destination entry. A frame-owned swipe was built first, on the belief that home-screen apps have no such gesture, and on an iPhone both ran at once: the page slid under the finger while the frame slid its own view inside it. Because iOS has already shown the destination when `popstate` arrives, the frame marks the root element for 300ms around a traversal-driven view change, and the frame and right panel skip their slide while the mark is set. The mark is set only where `navigator.standalone` is defined, which identifies iOS WebKit; Android's back action shows no preview, so the slide stays there.

Closing the right panel belongs to ui-sidebar-right, which owns its expanded state. The panel registers a dismiss callback through `ctx.layout.registerRightbarDismiss`; ui-layout calls it for a back action from the panel and imports nothing from that package. The frame passes `phoneView` to the rightbar owner so every phone-width panel is fullscreen without changing the separate below-600px automatic fullscreen rule.

## Alternatives considered

**URL routes per thread.** A route would give each thread a shareable address, but the client has no router and Session selection does not live in the URL. Depth markers in `history.state` give the back actions without changing how Sessions are opened.

**A frame-owned edge-swipe handler.** iOS and Android already turn edge gestures into history traversals; a second handler runs beside the platform's own animation.

**Restore the fork's overlay solver everywhere below 768px.** That would remove upstream's modal drawer and its non-phone behavior. Restricting the stack to the commits' 640px definition preserves both models. Device detection through `isMobileDevice` would instead change behavior when a desktop window narrows or a phone unfolds; viewport width is the deliberate test here.

## Testing

`phone-history.client.spec.ts` drives an in-memory history with asynchronous traversal: pushes and rewinds, platform back from each level, a panel that reports its closing late, a two-level jump, forward, a reload that restores its views, and the column layout. `app-frame.client.spec.tsx` covers the inert views and back control, and `apply.client.spec.ts` the traversal mark; `apps/web/tests/mobile-viewport.e2e.ts` covers full-width views, the back control, and browser back from the conversation and right panel. The desktop app's drawer below 641px keeps its existing specs, and `app-frame.client.spec.tsx` covers the 673px column with its rail.

## Consequences

A fresh phone page opens on the list; a reload restores the conversation when its history entry belongs to one, and the right panel restores itself, so the first read pushes entries but never rewinds them. Selecting another thread before an earlier rewind's popstate arrives can return to the list once; the window is one task long. iOS gesture behavior needs verification on a real device because Chromium cannot reproduce the home-screen gesture.
