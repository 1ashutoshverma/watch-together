# Watch Together

Two ways to watch something with someone who isn't in the room. They share a goal and are otherwise independent:
separate code, separate dependencies, run either one on its own.

| | [`self-hosted/`](self-hosted/) | [`p2p-extension/`](p2p-extension/) |
| --- | --- | --- |
| **What it is** | A private watch room served from your Mac | A Chrome extension with a side panel next to YouTube |
| **Who can join** | Anyone with the link and the room password: phone or laptop, any browser | One friend on desktop Chrome with the extension installed |
| **What you watch** | Files on your Mac, YouTube and most video sites (streamed by your Mac), a shared browser tab, and Netflix/Hotstar/Prime/JioCinema through its companion extension | YouTube, in each person's own YouTube tab |
| **Calls** | Chat (text, emoji, GIFs, photos) | Video call, voice and chat |
| **Where the video comes from** | Your Mac converts and streams it to everyone | Each browser plays YouTube itself; only playback commands are exchanged |
| **Server** | Your Mac runs Node.js; a Cloudflare tunnel gives it a public HTTPS link | A Cloudflare Worker introduces the two browsers; media, chat and sync then go directly between them |
| **Stays running while** | Your Mac is on and `npm start` is running | Both people keep the side panel open |
| **Accounts / storage** | Room password; history and uploads in temp storage, deleted on exit | None; nothing is stored anywhere |

**Pick `self-hosted`** for a movie from your own disk, for watching on phones, or for a group with a password.
**Pick `p2p-extension`** for a face-to-face call with one friend while you both watch YouTube, without keeping a
computer running as a server.

---

## `self-hosted/` — your Mac is the server

```
 Phone / laptop browsers                        Your Mac
 ┌──────────────┐   HTTPS + Socket.IO   ┌──────────────────┐   ┌────────────────────────────────┐
 │ web client   │◀─────────────────────▶│ Cloudflare tunnel │──▶│ Node.js (Express + Socket.IO)  │
 │ (player,     │   HLS video segments  │ (random URL per   │   │  auth: password, rate limits   │
 │  chat, sync) │◀─────────────────────│  session)         │   │  room: playback state, chat    │
 └──────────────┘                       └──────────────────┘   │  media: yt-dlp + ffmpeg → HLS  │
                                                                │  library: ~/Movies              │
 Netflix / Hotstar tab + companion extension ── Socket.IO ────▶ │  history: resume points        │
                                                                └────────────────────────────────┘
```

How it works:

1. `npm start` launches the server on `127.0.0.1` and starts `cloudflared`, which prints a fresh public HTTPS link and
   QR code. The Mac is kept awake while it runs.
2. Participants open the link and sign in with a display name and the room password (rate-limited, two people max).
3. The host picks something to play:
   - **A link** (YouTube or most video sites): `yt-dlp` fetches it on the Mac and `ffmpeg` repackages it as HLS,
     which every participant streams from the Mac. Ads never reach the viewers.
   - **A local file**: streamed from the library folder, converted on the fly when the format needs it (MKV, HEVC…).
   - **A browser tab**: shared peer-to-peer from a laptop (non-DRM tabs only).
   - **A subscription service**: DRM content can't be relayed, so each person plays it on their own account and the
     companion extension in [`self-hosted/extension/`](self-hosted/extension/) keeps everyone's player in step.
4. The server holds the single source of truth for play/pause/position and broadcasts it over Socket.IO, so late
   joiners and page refreshes land at the current position. Chat, emoji, GIF search and photo sharing run over the
   same connection.
5. `Ctrl+C` stops everything and deletes temporary files. Nothing is logged.

Quick start (macOS):

```bash
brew install node ffmpeg yt-dlp cloudflared
cd self-hosted
npm install
cp .env.example .env      # set ROOM_PASSWORD
npm start                 # or `npm run local` for http://localhost:3000 without a tunnel
```

Full guide: [self-hosted/README.md](self-hosted/README.md).

---

## `p2p-extension/` — browsers talk to each other directly

```
 Friend A (host)                       Cloudflare (signaling only)                  Friend B (guest)
 ┌──────────────────┐  WebSocket  ┌────────────────────────────┐  WebSocket  ┌──────────────────┐
 │ Chrome side panel │◀──────────▶│ Worker + Durable Object     │◀──────────▶│ Chrome side panel │
 │                   │ create/join │ one per room, memory only   │ join        │                   │
 │                   │ SDP + ICE   │ invitation landing page     │ SDP + ICE   │                   │
 └─────────┬─────────┘             └────────────────────────────┘             └─────────┬─────────┘
           │      WebRTC (direct): camera + mic, data channel for chat and playback sync     │
           └─────────────────────────────────────────────────────────────────────────────────┘
 ┌──────────────────┐                                                         ┌──────────────────┐
 │ YouTube tab       │◀── content script reports and applies play/pause/seek ─▶│ YouTube tab       │
 └──────────────────┘                                                         └──────────────────┘
```

How it works:

1. The host clicks **Start a watch party** in the side panel. The Worker creates a temporary room and returns an
   invitation link (`https://<worker>/join/<room>#token=<secret>`).
2. The friend opens the link. The landing page checks the invitation and hands it to their installed extension,
   which opens its side panel (or asks for one click on the toolbar icon).
3. Both side panels exchange WebRTC offers, answers and network candidates through the Worker, then connect
   directly. From here on the Worker sees nothing — no video, audio, chat or playback data.
4. Cameras and microphones start **off**. Each person turns them on or off, or mutes, whenever they like; the call
   doesn't reconnect when they do.
5. Each person watches YouTube in their own tab. The host's play, pause, seek, speed and video changes are sent over
   the data channel, and the guest's player follows within about a second (small drift is corrected by
   nudging playback speed, large drift by seeking). The host can turn on shared controls.
6. When the host leaves, the room ends. Rooms also expire on their own; nothing is kept.

**Live now** (free Cloudflare plan, no Chrome Web Store fee):

- Service and invite pages: `https://watch-party-signaling.p2p-watch-party.workers.dev`
- Extension download: `https://watch-party-signaling.p2p-watch-party.workers.dev/watch-party-extension.zip`

Install (each person, once):

1. Download the zip above and unzip it.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the unzipped folder.
3. Pin **Watch Party** from the puzzle-piece menu. Click it to open the side panel.

Then: **Start a watch party** → send the link → your friend opens it and clicks **Join watch party**.

Ship an update after changing code: `cd p2p-extension && npm run deploy`, then everyone re-downloads the zip and
clicks reload on the extension in `chrome://extensions`.

Local development, deploying your own copy, TURN for strict networks, security model and tests:
[p2p-extension/README.md](p2p-extension/README.md).

---

## Repository layout

```
watch-together/
├── self-hosted/        Node.js server, web client, companion OTT-sync extension, tests (node:test)
└── p2p-extension/      WXT/React Chrome extension, Cloudflare Worker + Durable Object, landing page,
                        tests (Vitest, wrangler dev, Playwright)
```

Each folder has its own `package.json`, `node_modules`, `.env` and tests. Run commands from inside the folder.
