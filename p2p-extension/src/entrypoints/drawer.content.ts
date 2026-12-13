import { defineContentScript } from 'wxt/utils/define-content-script';
import { SITES } from '../adapters/sites';
import { mountDrawer } from '../services/extension/drawer';

/**
 * Slide-out Watch Party drawer over the movie page (top frame only). Inert until the side panel says
 * a party is running in this tab. Other websites get it injected by the side panel when synced.
 */
export default defineContentScript({
  matches: SITES.flatMap((s) => s.matches),
  runAt: 'document_idle',
  main(ctx) {
    const w = window as unknown as { __watchPartyDrawer?: boolean };
    if (w.__watchPartyDrawer || window.top !== window) return;
    w.__watchPartyDrawer = true;
    const drawer = mountDrawer();
    ctx.onInvalidated(() => {
      drawer.destroy();
      w.__watchPartyDrawer = false;
    });
  },
});
