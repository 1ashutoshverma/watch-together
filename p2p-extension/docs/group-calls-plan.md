# Plan: watch parties with up to 6 people

Status: not started. Version 0.8.0 is still two people per party.

## Goal

Up to 6 people in one party. Everyone sees and hears everyone, chats together and stays in sync with the
host. The host keeps control of playback, as today; "shared controls" still lets guests control it too.

## Approach: full mesh, peer to peer

Every person keeps one `RTCPeerConnection` to every other person. That is 15 connections for 6 people,
and each person uploads their camera up to 5 times.

- Why: there is no media server today, and adding one (an SFU) would add cost and a service to run.
- Limit: 6. Beyond that, uploading the camera to everyone stutters on home internet. Chat and sync
  alone would scale further.
- Video: above 3 people, cap each outgoing video at about 360p and 15 fps (`RTCRtpSender.setParameters`).

## Changes

### Signaling Worker (`cloudflare/`, `shared/signaling.ts`)

- `room.ts`: raise the clamp on `MAX_PARTICIPANTS` from `(2, 2)` to `(2, 6)`, and set the default to 6 in
  `wrangler.jsonc`.
- `room-state.ts`: relay offers, answers and ICE to one named participant (`to: participantId`)
  instead of "the other one". Each relayed message carries `from`. `participant-joined` and
  `participant-left` events already exist; add the full participant list to the welcome message.
- Invitation: the same link admits up to `MAX_PARTICIPANTS - 1` guests. The landing page text changes
  from "one guest".
- Who sends the offer for each pair: the participant with the lower id is impolite and offers. Perfect
  negotiation stays as it is per pair.

### Extension: the session (`src/services/room/room-session.ts`)

- Replace `peerSession` / `peer` / `remoteStream` with
  `peers: Map<participantId, { info, session: PeerSession, channel: PeerChannel, stream }>`.
- `RoomSnapshot.peer` becomes `peers: PeerInfo[]`, and `remoteStream` becomes
  `remoteStreams: Record<id, MediaStream>`. The UI and the offscreen view protocol follow.
- `MediaController`: today it holds one `Senders` pair. It needs a sender pair per peer, and
  `replaceTrack` on all of them. Mute and camera on/off apply to every peer.
- Chat: send to every open channel. Dedup by message id already exists. "Delivered" means delivered to
  at least one person.
- Server fallback (no direct connection): relay chat and sync through the Worker to everyone, as today
  but broadcast.
- Recovery and ICE restart: per peer. One bad link must not tear down the others.

### Extension: sync (`src/services/synchronization/`)

- The host broadcasts `PLAYBACK_STATE` and the play/pause/seek/rate/video events to every guest. Each
  guest syncs to the host only, so the clock offset is per guest↔host link.
- Host UI: drift is shown per guest, with "N people in sync" in the strip.
- If the host leaves, the party ends, as today. Host hand-over is not in scope.

### Extension: offscreen view (`src/services/offscreen/`)

- Loopback slots become `self` plus one per peer id. ViewHost adds transceivers as peers join and
  renegotiates the loopback. The RemoteSession maps tracks to peers by transceiver mid.
- Remote audio in the offscreen document: one `<audio>` per peer.

### Extension: UI

- Call grid: 2 columns, and 3 columns for 5 or 6 people, with your own tile last. Collapsed mode shows
  avatars plus mic state for everyone.
- Header pill: "Connected · 4 people".
- System lines: "Sam joined", "Sam left" (the party continues), "Party is full".

## Tests

- Unit: room-state targeted relay, full at 6, and a leave keeps the others connected.
- Unit: a RoomSession with 3 fake peers: chat reaches both others, and the host's play reaches both.
- e2e: three Chromium profiles (host plus 2 guests). All connected, a chat reaches everyone, the host
  pauses and both guests pause. One guest leaves and the other two stay connected. A seventh person
  joining sees "This watch party is full" (unit test only; 7 browsers is too heavy).
- Screenshots of all three panels for review.

## Order

1. Worker: targeted relay and the higher limit. This is backward compatible if two-person rooms still work.
2. Session and MediaController: peers map, with 2 people still passing all current e2e tests.
3. Sync broadcast.
4. Offscreen loopback, then the UI grid.
5. Three-person e2e test, then screenshots, then publish.
