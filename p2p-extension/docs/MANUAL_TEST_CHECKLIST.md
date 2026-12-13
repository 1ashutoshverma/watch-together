# Manual test checklist

Run these before a release. Automated tests cover the logic and a full two-profile flow in Chromium; these cover
what automation cannot: real YouTube, real devices, real networks and the deployed Worker.

Record for each run: date, Chrome versions, OS, network type of each side, Worker URL, pass/fail and notes.

## A. Two Chrome profiles, one computer (local Worker)

Setup: `npm run worker:dev`, `npm run build`, load `dist/chrome-mv3` unpacked in Profile 1 and Profile 2.

- [ ] Profile 1: click the toolbar icon. The side panel opens on the home screen.
- [ ] Enter a name, click **Start a watch party**. The invitation link appears within ~1 s with a **Copy link** button.
- [ ] Copy the link, paste it in Profile 2's address bar. The landing page says "<name> invited you to watch together".
- [ ] Click **Join watch party**. Either the side panel opens, or the page asks for a toolbar click and the icon shows
      a **JOIN** badge. Clicking the icon opens the panel with the invitation.
- [ ] Profile 2: enter a name, join. Both panels show **Connected** within ~5 s, both cameras off.
- [ ] Send chat both ways. Messages appear instantly; your own message shows a double check when delivered.
- [ ] Profile 2: **Turn camera on**. First time: *Allow access* appears → permission tab → allow → tab closes →
      turn camera on again. Profile 1 sees live video. Camera light on.
- [ ] Profile 2: **Turn camera off**. Profile 1 shows the avatar placeholder. Camera light off. Call still connected.
- [ ] Repeat camera on/off 5× quickly. No disconnects, no stuck camera light.
- [ ] Profile 1: **Turn microphone on**, speak; Profile 2 hears it. **Mute**: Profile 2 shows the muted badge, hears
      nothing. **Unmute**. Chevron menu → **Turn microphone off**: badge shows mic off, mic indicator in macOS/Windows
      goes away.
- [ ] Switch camera and microphone via the chevron menus (needs two devices).
- [ ] Unplug a USB camera/mic during the call: "Your camera was disconnected" banner; call continues.
- [ ] Deny camera permission in the permission tab: the panel shows a clear message, the call continues.

## B. YouTube sync (real youtube.com)

- [ ] Host: **Open YouTube** (or **Use current tab** on a YouTube tab), open a video. Guest sees "<host> is watching
      on YouTube. Watch along". Click it: the video opens near the host's position.
- [ ] Host plays, pauses, seeks forward/backward, changes speed to 1.5×. Guest follows each within ~1 s and the chat
      shows "<host> started playing", "paused at …", "jumped to …", "set speed to 1.5×".
- [ ] Sync strip on the guest shows **In sync** most of the time; the two playheads overlap.
- [ ] Guest presses pause / seeks (host-only mode): the change is reverted with "<host> controls playback".
- [ ] Host enables **Shared controls**. Guest pause/seek now applies to the host too. Disable again.
- [ ] Host navigates to a different video (click a recommendation). Guest's tab follows.
- [ ] Guest navigates to a different video: "You're watching a different video" with **Back to their video**.
- [ ] Ad on either side: the other side sees "An ad started playing for …"; after the ad, the viewer catches up.
- [ ] Throttle the guest's network (DevTools → Slow 4G) on the YouTube tab: buffering does not cause seek loops.
- [ ] Late join: host starts a video before the guest joins. After joining, the guest gets **Watch along** and lands
      at the right time.

## B2. Slide-out drawer over the movie

- [ ] During a party, a small Watch Party tab sits on the right edge of the movie tab. It is not there before the
      party starts or after it ends.
- [ ] Click the tab: the drawer slides in over the video (friend's video, your video, camera and mic, chat). Click
      again: it slides out. The tab stays on screen either way.
- [ ] Drawer closed and the friend sends a message: the tab shows an unread count, cleared when the drawer opens.
- [ ] Typing in the drawer chat does not pause the video or toggle full screen (Space, F, K).
- [ ] YouTube, Netflix and Hotstar full screen (the site's own button or F): the tab is still visible and the drawer
      opens over the full-screen video; the call keeps going and the drawer does not reload.
- [ ] A site that puts the bare video in full screen (generic site, native controls): the video still fills the
      screen and the drawer opens over it.
- [ ] Mic and camera buttons in the drawer change the call exactly like the side panel's.

## C. Resilience

- [ ] Reload the guest side panel (right-click → Reload). It reconnects to the same party automatically.
- [ ] Reload the host side panel. It reconnects; the guest sees a brief "Reconnecting".
- [ ] Close the host side panel and reopen within 30 s: the party resumes. Wait longer than 30 s: the guest sees
      "The host disconnected".
- [ ] Turn Wi-Fi off for 5 s on one side and back on: "Connection unstable — reconnecting…", then **Connected**.
- [ ] Switch networks (Wi-Fi → phone hotspot) mid-call: ICE restart reconnects, or a clear failure with **Try again**.
- [ ] Guest leaves: host sees "<guest> left the watch party" and the re-share banner; the same link admits a new guest.
- [ ] Host leaves: guest sees "The host ended the watch party". The link now shows "This watch party has ended".
- [ ] Open the link in a third profile while two are connected: "This watch party is full".
- [ ] Tamper with the token in the link: "This invitation is not valid".
- [ ] Wait past the invitation lifetime (or set `INVITE_TTL_MINUTES=5` locally): "This invitation has expired".

## D. Two computers, two different networks (deployed Worker)

Setup: `npm run worker:deploy`, build with `WXT_SIGNALING_URL=https://…workers.dev`, install on both computers.

- [ ] Home Wi-Fi ↔ another home Wi-Fi: connects; connection pill tooltip says media is direct.
- [ ] Home Wi-Fi ↔ phone hotspot (mobile carrier, often symmetric NAT): note whether STUN alone connects.
- [ ] Corporate / university network: expect failure without TURN; the failure screen offers **Add a TURN server**.
- [ ] With TURN configured (Worker `TURN_KEY_ID` + secret): the previously failing pair connects and shows
      **Connected via relay**.
- [ ] Settings → **Always relay through TURN**: connects via relay on any network.
- [ ] Measure: time from clicking the link to **Connected** (target < 5 s on good networks).
- [ ] 30-minute session: audio/video stay in sync, drift stays under 0.3 s most of the time, no memory growth in
      the side panel (Task Manager).

## E. Security spot checks

- [ ] `wscat -c wss://<worker>/ws/new` without the extension origin → HTTP 403.
- [ ] Worker logs (`npx wrangler tail`) contain no SDP, ICE candidates or tokens.
- [ ] The landing page loads no third-party resources (DevTools → Network).
- [ ] `chrome://extensions` → details: permissions are only side panel, storage and youtube.com.
