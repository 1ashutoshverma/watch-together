// Copies the zip produced by `wxt zip` to the landing page assets, so the deployed Worker
// serves it at /watch-party-extension.zip for friends to download.
import { copyFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const out = 'dist';
const zips = readdirSync(out)
  .filter((f) => f.endsWith('-chrome.zip'))
  .map((f) => path.join(out, f))
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
if (!zips.length) throw new Error('No chrome zip in dist — run `wxt zip` first');
const target = 'cloudflare/landing-page/watch-party-extension.zip';
copyFileSync(zips[0], target);
console.log(`Copied ${zips[0]} → ${target} (${(statSync(target).size / 1024).toFixed(0)} KB)`);
