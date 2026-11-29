import { defineContentScript } from 'wxt/utils/define-content-script';
import { YouTubeAdapter } from '../adapters/youtube-adapter';
import { runPlayerHost } from '../services/extension/player-host';

/** YouTube player bridge (handles YouTube ads and SPA navigation). */
export default defineContentScript({
  matches: ['https://www.youtube.com/*'],
  runAt: 'document_idle',
  main(ctx) {
    runPlayerHost(ctx, new YouTubeAdapter(window));
  },
});
