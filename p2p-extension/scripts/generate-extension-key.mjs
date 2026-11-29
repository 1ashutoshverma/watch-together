// Generates an RSA key pair that pins the unpacked extension's ID during development.
// - Private key: .keys/extension-key.pem (gitignored; never commit or publish it)
// - Public key:  printed as WXT_EXTENSION_KEY for .env
// - Extension ID: printed; put it in cloudflare/.dev.vars (EXTENSION_ID) or wrangler vars.
// The Chrome Web Store assigns its own key/ID for store builds.
import { generateKeyPairSync, createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';

let publicDer;
if (existsSync('.keys/extension-key.pem')) {
  publicDer = createPublicKey(readFileSync('.keys/extension-key.pem')).export({ type: 'spki', format: 'der' });
  console.log('Using existing .keys/extension-key.pem');
} else {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  mkdirSync('.keys', { recursive: true });
  writeFileSync('.keys/extension-key.pem', privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  publicDer = publicKey.export({ type: 'spki', format: 'der' });
}
const hex = createHash('sha256').update(publicDer).digest('hex').slice(0, 32);
const id = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
console.log(`\nWXT_EXTENSION_KEY=${publicDer.toString('base64')}\n`);
console.log(`Extension ID: ${id}`);
