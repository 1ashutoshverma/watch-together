import { defineContentScript } from 'wxt/utils/define-content-script';
import { StreamingSiteAdapter } from '../adapters/streaming-adapter';
import { STREAMING_MATCHES, siteForUrl } from '../adapters/sites';
import { runPlayerHost } from '../services/extension/player-host';

/** Player bridge for Netflix, Hotstar, Prime Video, JioCinema, SonyLIV and ZEE5. */
export default defineContentScript({
  matches: STREAMING_MATCHES,
  runAt: 'document_idle',
  main(ctx) {
    const site = siteForUrl(window.location.href);
    if (!site || site.platform === 'youtube') return;
    runPlayerHost(ctx, new StreamingSiteAdapter(site, window));
  },
});
