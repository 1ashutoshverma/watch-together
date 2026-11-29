/**
 * Cryptographically secure identifiers. Uses Web Crypto, which exists in browsers,
 * Cloudflare Workers and Node 19+.
 */

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Room IDs: 16 base62 chars ≈ 95 bits of entropy. */
export const ROOM_ID_LENGTH = 16;
export const ROOM_ID_PATTERN = /^[A-Za-z0-9]{16}$/;

/** Tokens: 32 random bytes, base64url without padding = 43 chars (256 bits). */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function randomBase62(length: number): string {
  // Rejection sampling avoids modulo bias: 248 = 62 * 4.
  const out: string[] = [];
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const b of bytes) {
      if (b < 248) out.push(BASE62[b % 62]!);
      if (out.length === length) break;
    }
  }
  return out.join('');
}

export function generateRoomId(): string {
  return randomBase62(ROOM_ID_LENGTH);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateToken(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function isRoomId(value: unknown): value is string {
  return typeof value === 'string' && ROOM_ID_PATTERN.test(value);
}

export function isToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** Constant-time string comparison (for equal-length secrets). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Short random id for messages/participants (not a secret). */
export function shortId(): string {
  return randomBase62(12);
}
