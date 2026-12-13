# Slide-out drawer over the movie

## Why

Chrome's side panel cannot float over the page, slide, or change width, and Chrome hides it while a
video is in full screen. So during a party you either lose part of the screen to the panel, or go full
screen and lose the call and chat. The user wants the movie full screen, with the party controls in a
drawer that slides in from the right edge over the video and slides back out, at any time.

## Goals

- A small tab button that is **always visible** on the right edge of the watched tab during a party,
  in normal view and in full screen. Clicking it slides the drawer in; clicking it again slides it out.
- The drawer shows: the friend's video (large), your own video (small), mic and camera buttons,
  connection state, and chat (read and send).
- Works on every synced site (YouTube, Netflix, Hotstar, Prime, JioCinema, SonyLIV, ZEE5, generic sites).

## Non-goals

- Settings, invite link, sync strip, leave, and device pickers stay in the side panel only.
- Moving the call out of the side panel.

## Anti-goals

- The call must never drop because the drawer opens, closes, or the page enters or leaves full screen.
- No double audio: the friend's voice keeps playing from the side panel only.
- Typing in the drawer chat must not trigger site shortcuts (space = pause, f = full screen).

## Approaches considered

1. **Drawer on the movie page, call stays in the side panel (picked).** The side panel keeps the
   WebRTC call and mirrors state, chat and video into a drawer on the page.
2. Move the whole app into the page and drop the side panel. Rejected: full page reloads (Netflix
   episode changes) would drop the call, and the camera prompt would name the movie site.
3. Window full screen plus the player stretched to fill the tab, with the side panel left beside it.
   Rejected: the panel still takes width and cannot slide.

## Design

**Pieces**

- `drawer.content.ts`: a new content script, top frame only, on the built-in sites. For generic sites
  `PlayerBridge` also injects it (frame 0) next to `generic.js`. It stays inert until the side panel
  says this tab hosts the party.
- `overlay.html`: a new extension page (React), listed in `web_accessible_resources` with
  `use_dynamic_url`. It is the drawer's UI, loaded in an iframe inside the drawer.
- Side panel: a new `OverlayHost` service next to `RoomSession`.

**Staying visible in full screen.** In current Chrome (tested on 159), a popover outside the full-screen
element is drawn underneath it, even if it is shown again afterwards. Only content inside the
full-screen element is drawn on top. So on every `fullscreenchange`:

- The host, a `popover="manual"` element with a shadow root, is moved into `document.fullscreenElement`
  with `moveBefore()`, which keeps the iframe alive. It is then hidden and shown again, so it is the
  newest entry in the top layer. When full screen ends, it moves back to `<html>`.
- If the full-screen element is a bare `<video>` (or another element that cannot hold children), the
  drawer leaves full screen and enters it again on the video's parent. It does this only while the
  user's click still counts as user activation. The video gets an attribute that stretches it to fill
  the screen. Switching straight to the parent without leaving first would keep the video stacked
  underneath the parent.

**Layout.** The drawer is 360 px wide (at most 92% of the screen), full height, and pinned to the right edge. It slides with a
`transform` transition and covers the video without resizing it. The tab button is attached to the
drawer's left edge, vertically centred, half-transparent when idle and solid on hover. It shows an
unread-chat badge while the drawer is closed. The open or closed state is remembered per browser.

**Enable and disable.** The side panel sends `chrome.tabs.sendMessage(partyTab, {type:
'WP_DRAWER', enabled}, {frameId: 0})` when the party starts or ends. The content script also asks once
on load (`WP_DRAWER_HELLO`), so the drawer survives page reloads and navigation.

**State and actions.** The overlay iframe opens a `chrome.runtime.connect({name: 'watch-party-overlay'})`
port. The side panel accepts it only if `port.sender.tab.id` is the party tab. Over this port:

- The side panel sends a serializable view state: peer name, mic/camera states, own mic/camera
  state, connection label, chat items, and channel open.
- The overlay sends actions: toggle mic, toggle camera, send chat.

**Video.** `MediaStream` cannot cross extension contexts, so the side panel opens a local loopback
`RTCPeerConnection` to the overlay. It has no ICE servers and is signalled over the same port. It sends
the friend's video track and your own camera track, video only. When a track changes, the side panel
calls `replaceTrack`. The remote audio keeps playing in the side panel.

**Keyboard.** Focus inside the iframe keeps keystrokes away from the page, so site shortcuts do not
fire while typing.

## Verified

`tests/e2e/drawer.spec.ts` checks the whole flow with two real Chromium profiles:

- tab button, slide in and out, and the unread badge;
- chat both ways, live friend video in the drawer, and mic control;
- full screen of a bare video and of a player box, with the drawer on top and the iframe not reloaded;
- the drawer is removed when the party ends.

Site CSP did not block the extension iframe.

## Left to the builder

The exact visuals, which follow the existing panel styles; reusing `ChatPanel`, `VideoTile` and
`MediaControls` where they fit; and the message schemas, validated with zod like the existing ones.
