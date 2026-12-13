# Watch Party (P2P Chrome extension)

Watch YouTube, Netflix, Hotstar, Prime Video, JioCinema, SonyLIV or ZEE5 in sync with one friend, with a video call
and chat beside the player, from a Chrome (or Brave) side panel. Each person plays the title on their own account.
Media, chat and playback sync go directly between the two browsers over WebRTC. A small Cloudflare Worker
introduces the two browsers to each other and then stays out of the way.

- No accounts, no database, no media server.
- A slide-out drawer on the movie page (a tab on the right edge) brings the call and chat over the video, even in
  full screen, and slides away again with one click.
- Camera and microphone are off by default and can be switched on or off at any time without dropping the call.
- The invitation is a single link that works in WhatsApp, Telegram, Discord or any other messaging app.

<p>
  <img src="docs/screenshots/02-invite.png" width="260" alt="Invitation screen with a shareable link" />
  <img src="docs/screenshots/04-room-host.png" width="260" alt="Watch party: friend's video, self view, controls, sync strip and chat" />
</p>

---

## How it works

```
 User A (host)                         Cloudflare                          User B (guest)
 ┌──────────────────┐   WebSocket   ┌───────────────────────┐  WebSocket  ┌──────────────────┐
 │ Side panel       │◀────────────▶│ Worker                │◀───────────▶│ Side panel       │
 │  SignalingClient │  create/join  │  └ Durable Object/room │  join       │  SignalingClient │
 │  PeerSession     │  SDP + ICE    │    (in memory only)    │  SDP + ICE  │  PeerSession     │
 └────────┬─────────┘               └───────────────────────┘             └────────┬─────────┘
          │                 WebRTC: audio, video, RTCDataChannel (chat + sync)       │
          └──────────────────────────────────────────────────────────────────────────┘
 ┌──────────────────┐  runtime Port                                    runtime Port ┌──────────────────┐
 │ YouTube tab      │◀──── content script (play/pause/seek/rate) ────────────────▶│ YouTube tab      │
 └──────────────────┘                                                              └──────────────────┘
```

1. **Create.** The host clicks *Start a watch party*. The side panel opens `wss://…/ws/new`; the Worker mints a
   random room ID and routes the socket to a fresh Durable Object, which issues a 256-bit invitation token and a
   per-participant session token. The panel shows `https://<worker>/join/<roomId>#token=<inviteToken>`.
2. **Invite.** The friend opens the link. The landing page checks the invitation (`POST /api/rooms/:id/invite`),
   detects the extension through `externally_connectable`, and hands the invitation to it. If Chrome lets the
   extension open its side panel, it opens; otherwise the page asks for one click on the toolbar icon.
3. **Connect.** The guest joins over the same Worker. The host creates an `RTCPeerConnection` with audio and video
   transceivers (`sendrecv`, no tracks yet) and a reliable, ordered `RTCDataChannel`, then sends an offer. Offers,
   answers and trickled ICE candidates are relayed by the Durable Object. Nothing else ever passes through it.
4. **Talk and watch.** Turning the camera or microphone on calls `getUserMedia` and attaches the track to the
   existing sender with `replaceTrack()`. Chat and playback sync use the data channel. The YouTube content script
   reports play, pause, seek and rate changes, and the sync engine keeps the guest within the drift thresholds.

### Design decisions

| Decision | Why |
| --- | --- |
| Side panel owns the WebSocket and the `RTCPeerConnection` | MV3 service workers are suspended when idle. The side panel is the long-lived context during a party; the background worker stays stateless. |
| Slide-out drawer mirrors the side panel instead of hosting the call | Chrome hides the side panel in full screen and it cannot float over the page. The drawer (an extension page in an iframe on the movie page) gets room state and actions over a runtime Port and the call video over a local loopback `RTCPeerConnection`; the call and its audio stay in the side panel. In full screen the drawer is moved into the full-screen element with `moveBefore()` (no iframe reload). |
| Transceivers negotiated up front, tracks added with `replaceTrack()` | The call connects with both cameras off, and toggling devices never renegotiates or reconnects. |
| Mute (`track.enabled = false`) is separate from off (track stopped) | Mute is instant and keeps the device; off releases the camera/mic so the hardware light turns off. |
| Perfect negotiation (host impolite, guest polite) | ICE restarts and simultaneous offers resolve without races. |
| Token in the URL fragment (`#token=`) | Fragments are never sent to servers, so the token stays out of access logs and referrers. `?token=` is also accepted. |
| Durable Object in-memory state, no `ctx.storage` | Rooms are ephemeral by design. When the last connection goes and the object is evicted, the room is gone. |
| Sync runs on the user's own YouTube tab (HTML5 `<video>`), not an embedded IFrame player | Each person watches signed in, with their own preferences and quality. The IFrame Player API would have meant a tiny player inside the side panel. |
| Host-authoritative playback, optional shared controls | One clock source avoids feedback loops; the host can let the guest control playback too. |

### Sync engine

- The host broadcasts `PLAYBACK_STATE` every 2 s and `PLAY` / `PAUSE` / `SEEK` / `RATE` / `VIDEO_CHANGED` when it acts.
- Clock offset is estimated NTP-style from data-channel heartbeats, so positions are latency-compensated.
- Drift (configurable in Settings): under 0.3 s nothing happens; 0.3–1.0 s the guest's `playbackRate` is nudged by ±5 %
  until caught up; above 1.0 s the guest seeks.
- Loop prevention: the adapter suppresses events caused by its own programmatic changes, every peer message has a
  unique ID and duplicates are dropped, and remote commands are applied but never re-broadcast.
- Ads (YouTube shares one `<video>` element for ads) are detected and excluded; the viewer catches up afterwards and
  the other person sees "An ad started playing for …".
- In host-only mode a guest's own play/pause/seek is reverted; a guest who navigates to a different video is
  "diverged" and can jump back with one click.

---

## Repository layout

```
p2p-extension/
├── src/                        Chrome extension (WXT + React + TypeScript + Tailwind)
│   ├── entrypoints/
│   │   ├── background.ts       stateless service worker: panel behaviour, landing-page bridge
│   │   ├── sidepanel/          the app (React)
│   │   ├── overlay/            the slide-out drawer's content (iframe on the movie page)
│   │   ├── drawer.content.ts   slide-out drawer on the movie page (tab button, full-screen handling)
│   │   ├── permissions/        one-time camera/mic permission page (side panels cannot prompt)
│   │   ├── youtube.content.ts  YouTube player bridge
│   │   ├── streaming.content.ts Netflix/Hotstar/Prime/JioCinema/SonyLIV/ZEE5 player bridge
│   │   └── netflix-player.content.ts  page-world helper for Netflix's player API
│   ├── adapters/               site list, Html5VideoAdapter, YouTubeAdapter, StreamingSiteAdapter (Netflix, Hotstar…)
│   ├── services/
│   │   ├── signaling/          SignalingClient (heartbeat, backoff, session resume)
│   │   ├── webrtc/             PeerSession (transceivers, perfect negotiation, ICE restart)
│   │   ├── media/              MediaController (camera/mic lifecycle, replaceTrack, errors)
│   │   ├── datachannel/        typed protocol, validation, dedup, outbox
│   │   ├── synchronization/    SyncEngine, ClockSync
│   │   ├── room/               RoomSession: the state machine the UI renders
│   │   └── extension/          storage, runtime message schemas, PlayerBridge
│   ├── components/             room screens, video tiles, controls, chat
│   └── styles/
├── shared/                     signaling protocol + validation used by both extension and Worker
├── cloudflare/
│   ├── worker/                 router, origin checks, rate limiting, TURN credentials
│   ├── durable-objects/        RoomState (pure, unit-tested) + Durable Object wrapper
│   ├── landing-page/           static invitation page (served by the Worker)
│   └── wrangler.jsonc
├── tests/
│   ├── unit/                   Vitest: room state, protocol, sync, media, data channel, adapter, peer session
│   ├── integration/            Vitest against the real Worker in workerd (`wrangler dev`)
│   └── e2e/                    Playwright: two Chromium profiles, real WebRTC, fake camera/mic
└── docs/                       manual test checklist, screenshots
```

---

## Live deployment

| | |
| --- | --- |
| Signaling service + invite pages | `https://watch-party-signaling.p2p-watch-party.workers.dev` |
| Extension download (zip) | `https://watch-party-signaling.p2p-watch-party.workers.dev/watch-party-extension.zip` |
| Extension ID (pinned by the key in `.env`) | `dgafnccjpcfpnibhigfnohnbcibnbfce` |
| Cloudflare account | free Workers plan, `workers.dev` subdomain `p2p-watch-party` |
| TURN relay | ExpressTURN free plan (1000 GB/month, `free.expressturn.com:3478`), credentials stored as Worker secrets `TURN_USERNAME` / `TURN_CREDENTIAL`; `TURN_URLS` in `wrangler.jsonc` |
| Cost | free (Workers Free plan; ExpressTURN free plan; no Chrome Web Store fee because the extension is shared as a zip) |

Invite links look like `https://watch-party-signaling.p2p-watch-party.workers.dev/join/<roomId>#token=<secret>`.

---

## Installing the extension (free, no Chrome Web Store)

The extension is shared as a zip and installed in Chrome's developer mode. Each person does this once:

1. Download `https://watch-party-signaling.p2p-watch-party.workers.dev/watch-party-extension.zip`
   (the invitation page also shows a **Download extension** button when the extension is missing).
2. Unzip it. You get a folder.
3. Open `chrome://extensions` and turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder.
5. Click the puzzle-piece icon in the toolbar and pin **Watch Party** so it is always visible.

Keep the folder where it is: Chrome loads the extension from it. Chrome may sometimes show a notice about
developer-mode extensions; keep the extension enabled.

Because the zip contains the pinned public key, the extension ID is the same on every computer. That is what lets
the signaling service accept connections from everyone's copy.

### Using it

1. On the tab where you want to watch, click the **Watch Party** icon. The side panel opens **for that tab only**:
   other tabs don't show it, and the call keeps running while you look at them. Clicking the icon on another tab
   during a party takes you back to the party tab.
2. Enter your name and click **Start a watch party**. Copy the link and send it to your friend.
3. Your friend opens the link in Chrome and clicks **Join watch party** (or the toolbar icon if asked).
4. You are connected with cameras and mics off. Turn them on when you like and chat.
5. Start a video on any website in the same window. YouTube, Netflix, Hotstar, Prime Video, JioCinema, SonyLIV and
   ZEE5 connect automatically (if the tab was open before you installed or updated the extension, reload it once).
   For any other site, click **Use current tab**. The first time only, the browser asks to let Watch Party work on
   websites; after that every site syncs with one click. Switch to another tab during a party and the panel offers
   **Sync this tab instead?**. Your friend sees "… is watching on Hotstar" and clicks **Watch along**. Both need
   their own subscription for paid services.
6. Drag the small handle under the video to make the call area bigger or smaller (double-click it to reset).

**Camera and microphone permission.** Browsers cannot ask for permission inside a side panel, so the first time you
turn the camera or mic on, a small window opens and asks once for both. To avoid being asked again, choose
**Forever** in Brave's prompt, or **Allow on every visit** in Chrome. The device turns on automatically afterwards.

**Chat** survives a side panel reload during a party (kept in the browser's memory, cleared when the browser
closes; never sent to the server).

### Shipping an update

```bash
cd p2p-extension
npm run deploy        # builds the zip against WXT_SIGNALING_URL in .env, copies it to the
                      # landing page and redeploys the Worker
```

Then everyone downloads the zip again, replaces their folder with the new one and clicks the reload icon on the
extension card in `chrome://extensions`. (The Chrome Web Store would update automatically, but costs a one-time
$5 developer fee.)

---

## Local development

Requirements: Node 20+ and Google Chrome 116+. Playwright's Chromium is needed only for E2E tests.

```bash
cd p2p-extension
npm install
npx playwright install chromium   # only for E2E tests

cp cloudflare/.dev.vars.example cloudflare/.dev.vars
#   EXTENSION_ID=<your extension id>, ALLOWED_ORIGINS=chrome-extension://<id>  (or * for quick experiments)

npm run worker:dev                                           # local Worker on http://localhost:8787
WXT_SIGNALING_URL=http://localhost:8787 npm run build        # extension → dist/chrome-mv3
```

Load `p2p-extension/dist/chrome-mv3` with **Load unpacked**. A build that points at localhost shows a red
"Test build" warning on the invite screen, because such links only work on the same computer.

To try both sides on one machine, use two Chrome profiles (each with the extension loaded).

### Environment

| File | Variable | Purpose |
| --- | --- | --- |
| `.env` | `WXT_SIGNALING_URL` | Worker URL baked into the extension build. Currently the live URL. |
| `.env` | `WXT_EXTENSION_KEY` | Public key that pins the extension ID. Generated by `npm run keygen`; the private key stays in `.keys/` (gitignored). |
| `cloudflare/.dev.vars` | `ALLOWED_ORIGINS`, `EXTENSION_ID`, `TURN_*` | Local Worker settings (gitignored). |
| `cloudflare/wrangler.jsonc` | `vars` | Deployed Worker settings (see the table below). |

---

## Deploying your own copy

You need a free Cloudflare account. The Workers Free plan is enough; SQLite-backed Durable Objects are free-tier
compatible and this project never writes to their storage.

```bash
cd p2p-extension
npx wrangler login                         # browser opens → Allow
npm run keygen                             # once: pins the extension ID; paste WXT_EXTENSION_KEY into .env
# cloudflare/wrangler.jsonc → vars.EXTENSION_ID = the ID printed by keygen
npx wrangler deploy --config cloudflare/wrangler.jsonc
```

The first deploy asks you to register a `workers.dev` subdomain (answer yes, pick a name). It prints the Worker
URL. Put it in `.env` as `WXT_SIGNALING_URL`, then build and publish the zip:

```bash
npm run deploy
```

The build writes the Worker's host into `externally_connectable`, so the invite page can talk to the extension.
If you later publish to the Chrome Web Store, the store assigns its own extension ID: build without
`WXT_EXTENSION_KEY`, put the store ID in `EXTENSION_ID` and the listing URL in `EXTENSION_STORE_URL`, and redeploy.

### TURN for restrictive networks (recommended)

Dashboard path: **Realtime → TURN Server → Create**. Copy the *Turn Token ID* into `vars.TURN_KEY_ID` and store the
API token with `npx wrangler secret put TURN_KEY_API_TOKEN --config cloudflare/wrangler.jsonc`, then
`npm run worker:deploy`. When a connection fails, the error screen now says which side's network blocked the direct
path and whether a relay was available.

**Free alternative without a card (used by the live deployment): ExpressTURN.** Sign up at expressturn.com
(free plan, 1000 GB/month), then:

```bash
# wrangler.jsonc → vars.TURN_URLS = "turn:free.expressturn.com:3478,turn:free.expressturn.com:3478?transport=tcp"
npx wrangler secret put TURN_USERNAME --config cloudflare/wrangler.jsonc     # dashboard "Username"
npx wrangler secret put TURN_CREDENTIAL --config cloudflare/wrangler.jsonc   # dashboard "Password"
npm run worker:deploy
```

If you click **Refresh Credentials** in the ExpressTURN dashboard, the old password stops working: update the
`TURN_CREDENTIAL` secret.

#### Details

STUN (`stun:stun.l.google.com:19302` by default) is enough on most home networks, but it does **not** guarantee a
connection. Symmetric NATs, some mobile carriers and corporate firewalls block direct peer-to-peer traffic; the panel
then shows "Could not connect to your friend" with a link to Settings. Two options:

1. **Managed TURN via the Worker (recommended).** Create a TURN key in Cloudflare Realtime, then:
   ```bash
   # wrangler.jsonc → vars.TURN_KEY_ID = "<key id>"
   npx wrangler secret put TURN_KEY_API_TOKEN --config cloudflare/wrangler.jsonc
   npm run worker:deploy
   ```
   The Durable Object fetches short-lived credentials (`TURN_CREDENTIAL_TTL_SECONDS`, default 1 h) when someone
   creates or joins a room. The API token never leaves the Worker.
2. **Per user.** Enter TURN URLs and credentials in the extension's Settings. They stay in `chrome.storage.local`
   on that device. Use short-lived credentials from your provider.

With TURN, media is relayed through the TURN server only when a direct path is impossible; the connection pill
shows "Connected via relay" in that case.

### Worker configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `ALLOWED_ORIGINS` | empty | Extra allowed WebSocket origins, comma-separated. `*` allows any (local dev only). |
| `EXTENSION_ID` | empty | Adds `chrome-extension://<id>` to the allowed origins and tells the landing page which extension to talk to. |
| `EXTENSION_STORE_URL` | empty | "Add to Chrome" link on the landing page. |
| `INVITE_TTL_MINUTES` | 360 | Invitation validity. |
| `ROOM_MAX_LIFETIME_MINUTES` | 720 | Hard room lifetime. |
| `MAX_PARTICIPANTS` | 2 | Clamped to 2 in v1 (the room state machine supports a configurable limit). |
| `TURN_KEY_ID` / `TURN_KEY_API_TOKEN` (secret) | empty | Cloudflare Realtime TURN. |
| `TURN_CREDENTIAL_TTL_SECONDS` | 3600 | TURN credential lifetime. |

Rate limits use Workers Rate Limiting bindings (`CREATE_LIMITER` 10/min, `JOIN_LIMITER` 60/min per IP), with an
in-memory fallback in local development.

---

## Security

- **Tokens.** Room IDs are 16 random base62 characters; invitation and session tokens are 256-bit random values,
  compared in constant time. Roles are assigned by the server: only a socket opened on `/ws/new` can create a room,
  and the Worker rebuilds the internal request so clients cannot inject the internal headers.
- **Invitations** expire (6 h by default), stop working when the host leaves, and admit one guest. Three wrong
  tokens close the socket.
- **Origins.** WebSockets are accepted only from the configured `chrome-extension://` origin. The invitation API
  only accepts same-origin requests from the landing page. The extension only accepts external messages from the
  configured landing-page origin, and validates them.
- **Validation and limits.** Every signaling message, data-channel message and content-script message is validated
  with zod. SDP must be well-formed and under 32 KB; ICE candidates must match the candidate grammar; signaling frames
  are capped at 64 KB, data-channel messages at 16 KB, chat at 2,000 characters. Per-socket token buckets rate-limit
  message floods.
- **Fallback relay.** Only when no direct connection is possible, data-channel messages (chat, sync) are forwarded
  through the room's Durable Object over the participants' authenticated WebSockets: size-limited, rate-limited, never
  stored or logged. Video and audio are never relayed through the Worker.
- **Privacy.** The Worker logs only coarse events (room created, participant joined/left) with a truncated room ID.
  It never logs SDP, ICE candidates or tokens (covered by a unit test). Chat history lives in the side panel's memory
  only.
- **Least privilege.** Permissions: `sidePanel`, `storage`, `scripting`. Host access on the built-in streaming sites
  via content scripts. Other sites use optional host permissions that are requested once, on the user's click, and
  only used to inject the player bridge into the tab the user chose to sync. A peer can make your
  tab open a sanitized URL on a built-in site or the same site you're synced with; other sites only on your click.
- **Landing page.** Strict CSP (`script-src 'self'`, no inline scripts), `Referrer-Policy: no-referrer`,
  `frame-ancestors 'none'`.
- **No DRM bypass.** Adapters only call the standard media element API (play, pause, `currentTime`,
  `playbackRate`). They never read media data.

---

## Testing

```bash
npm run typecheck       # extension + Worker
npm test                # unit + integration (integration starts wrangler dev on a random port)
npm run test:e2e        # builds against localhost, then two Chromium profiles + local Worker (port 8787)
npm run check           # all of the above

# Smoke test against the deployed Worker (needs a build made with the live URL, e.g. after `npm run package`):
LIVE_URL=https://watch-party-signaling.p2p-watch-party.workers.dev npx playwright test live
```

What the automated tests cover:

- **Unit (Vitest):** room creation, invitation generation and validation, joining, duplicate and simultaneous joins,
  capacity, relay targeting, malformed SDP/ICE rejection, rate limiting, grace periods, host-leaves-ends-room,
  inactivity and lifetime expiry, no sensitive logging; signaling/data-channel schemas, dedup and outbox;
  camera/mic enable, disable, mute, device switch, unplug, permission errors and `replaceTrack` behaviour;
  perfect negotiation, trickle-ICE buffering, ICE restart limits, relay policy; sync-engine drift handling, latency
  compensation, loop prevention, host-only revert, shared controls, ads, late joiners, video changes; the YouTube
  adapter's echo suppression, scrub debouncing, ad and SPA-navigation detection.
- **Integration (Vitest + `wrangler dev`):** the real Worker and Durable Object over real WebSockets: origin checks,
  landing page and CSP, create → invite check → join → SDP/ICE relay → room full → leave, session resume after a
  dropped socket, and `SignalingClient` reconnecting transparently.
- **End-to-end (Playwright, real Chromium WebRTC):** host creates a party; guest opens the invitation link on the
  landing page and joins; the call connects with both cameras off; chat with delivery receipts; guest turns the
  camera on (host receives frames) and off; host mic on, mute, unmute as seen by the guest; YouTube sync (play,
  seek, guest-pause revert, pause) against a local stand-in for youtube.com; host leaves and the guest sees the
  party end; reloading either side panel resumes the same party and reconnects.

- **Live smoke test (Playwright):** two Chromium profiles with the production build connect through the deployed
  Worker: create, real invite page, join, chat, camera video received, host leaves.

Not covered automatically — see [docs/MANUAL_TEST_CHECKLIST.md](docs/MANUAL_TEST_CHECKLIST.md): real youtube.com
pages, two computers on different networks, TURN relay, the camera/mic permission page (Playwright auto-grants
permissions) and opening the side panel from the landing page in regular Chrome.

---

## Known limitations

- **No direct connection (VPN, strict networks):** chat and playback sync automatically continue through the
  signaling Worker (forwarded, never stored) and the panel shows "Chat & sync only"; the video call is paused. The
  host retries a direct connection every minute, and the **Reconnect** button (header) retries immediately. Turning
  off a VPN usually restores the direct connection and the video call. A TURN relay (see Deploying) makes the video
  call work on every network.
- **Keep the side panel open.** It holds the connection. If it is closed, or the network drops, each person's place
  is held for 5 minutes: reopen the panel (or get back online) and the party resumes automatically, with chat. A
  connection that drops after being established repairs itself in the background with a "Reconnecting" notice.
- **Opening the panel from the invitation page.** Chrome only opens a side panel in response to a user gesture.
  When it refuses, the landing page asks the guest to click the toolbar icon, and the panel picks up the
  invitation (the icon shows a "JOIN" badge).
- **Camera/mic permission.** Chrome cannot show permission prompts inside a side panel. The first time, the panel
  offers *Allow access*, which opens a small extension tab that asks once.
- **Durable Object eviction** discards a room that has had no connections for a while. This is intentional:
  rooms are ephemeral.
- **Supported sites:** built in: YouTube, Netflix, Hotstar/JioHotstar, Prime Video (primevideo.com and amazon.*
  /gp/video), JioCinema, SonyLIV, ZEE5. Any other site with an HTML5 video works after **Use current tab** (one-time
  optional website access; the player bridge is injected only into the tab being synced, never into other tabs).
  A friend's panel opens such a site only when they click **Watch along**. Sync uses the page's standard media element (Netflix: its own player API, because
  Netflix rejects direct seeking). Nothing touches media data or DRM. Ads are detected on YouTube only; on other
  sites an ad break shows up as drift and is corrected afterwards.
- Site players and page structure change without notice; a site update can break its sync until the adapter is
  adjusted.
- Works in Chrome and Brave (tested by hand in Brave). Other Chromium browsers are untested.
- The side panel's width is set by the browser (Chrome lets you drag its edge); the panel only controls the height
  of its own video area.
