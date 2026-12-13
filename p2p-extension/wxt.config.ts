import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { loadEnv } from 'vite';

/**
 * Build-time configuration.
 *
 * WXT_SIGNALING_URL   Base URL of the Cloudflare Worker (signaling + invitation landing page).
 * WXT_EXTENSION_KEY   Optional public key (base64 DER) that pins the extension ID during
 *                     development so the landing page and the Worker's origin allow-list
 *                     can reference a stable chrome-extension://<id>. Generate with `npm run keygen`.
 */
const env = { ...loadEnv(process.env.NODE_ENV ?? 'development', process.cwd(), 'WXT_'), ...process.env };
const signalingUrl = new URL(env.WXT_SIGNALING_URL || 'http://localhost:8787');

// Chrome match patterns ignore ports, so match on scheme + host only.
const landingMatch = `${signalingUrl.protocol}//${signalingUrl.hostname}/*`;

export default defineConfig({
  srcDir: 'src',
  // Visible folder name: macOS hides dot-folders like .output in Finder and Chrome's file picker.
  outDir: 'dist',
  modules: ['@wxt-dev/module-react'],
  imports: false,
  vite: () => ({
    plugins: [tailwindcss()],
  }),
  hooks: {
    // WXT registers sidepanel.html as the window-wide default panel; we enable it per tab instead.
    'build:manifestGenerated': (_wxt, manifest) => {
      delete (manifest as { side_panel?: unknown }).side_panel;
    },
  },
  manifest: {
    name: 'Watch Party — P2P',
    short_name: 'Watch Party',
    description:
      'Watch YouTube together with a friend. Peer-to-peer video call, chat and synced playback. No accounts.',
    minimum_chrome_version: '116',
    permissions: ['sidePanel', 'storage', 'scripting'],
    // Other websites are enabled one at a time, at the user's request ("Use current tab").
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    action: { default_title: 'Open Watch Party' },
    // No default side panel: it is enabled per tab by the background script, so the party stays
    // in the tab where you watch instead of following you to every tab.
    externally_connectable: { matches: [landingMatch] },
    // The slide-out drawer shown over the movie page loads this page in an iframe.
    web_accessible_resources: [{ resources: ['overlay.html'], matches: ['https://*/*', 'http://*/*'] }],
    ...(env.WXT_EXTENSION_KEY ? { key: env.WXT_EXTENSION_KEY } : {}),
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
  },
});
