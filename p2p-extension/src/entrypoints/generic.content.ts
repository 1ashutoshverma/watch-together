import { defineContentScript } from 'wxt/utils/define-content-script';
import { StreamingSiteAdapter } from '../adapters/streaming-adapter';
import { genericSiteForUrl } from '../adapters/sites';
import { runPlayerHost } from '../services/extension/player-host';

/**
 * Player bridge for any other website. Not in the manifest: injected and registered at runtime,
 * per site, only after the user clicks "Use current tab" and grants access to that site.
 */
export default defineContentScript({
  matches: ['https://*/*', 'http://*/*'],
  registration: 'runtime',
  allFrames: true,
  main(ctx) {
    if ((window as unknown as { __watchPartyGeneric?: boolean }).__watchPartyGeneric) return;
    (window as unknown as { __watchPartyGeneric?: boolean }).__watchPartyGeneric = true;
    const site = genericSiteForUrl(window.location.href);
    if (!site) return;
    runPlayerHost(ctx, new StreamingSiteAdapter(site, window), { onlyWithVideo: true });
  },
});
