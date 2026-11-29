import { defineContentScript } from 'wxt/utils/define-content-script';

/**
 * Runs in Netflix's own page JS world (not the isolated content-script world) so it can call
 * Netflix's player API. Netflix errors out when the <video> element's currentTime is changed
 * directly. Accepts only play / pause / seek requests from the same window.
 */
export default defineContentScript({
  matches: ['https://www.netflix.com/*'],
  world: 'MAIN',
  runAt: 'document_idle',
  main() {
    const TAG = '__watchPartyNetflix';
    type NetflixPlayer = { play(): void; pause(): void; seek(ms: number): void };

    const player = (): NetflixPlayer | null => {
      try {
        const vp = (window as any).netflix.appContext.state.playerApp.getAPI().videoPlayer;
        const ids: string[] = vp.getAllPlayerSessionIds();
        const id = ids.find((s) => s.startsWith('watch')) ?? ids[0];
        return id ? vp.getVideoPlayerBySessionId(id) : null;
      } catch {
        return null;
      }
    };

    window.addEventListener('message', (event) => {
      const data = event.data as { [TAG]?: boolean; cmd?: string; value?: unknown } | null;
      if (event.source !== window || !data || data[TAG] !== true) return;
      const p = player();
      const video = document.querySelector('video');
      if (data.cmd === 'play') p ? p.play() : void video?.play();
      else if (data.cmd === 'pause') p ? p.pause() : video?.pause();
      else if (data.cmd === 'seek' && typeof data.value === 'number' && Number.isFinite(data.value) && data.value >= 0) {
        if (p) p.seek(data.value);
        else if (video) video.currentTime = data.value / 1000;
      }
    });
  },
});
