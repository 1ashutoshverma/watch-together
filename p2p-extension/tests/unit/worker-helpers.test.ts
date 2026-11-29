import { describe, expect, it } from 'vitest';
import { normalizeIceServers, staticTurnServers } from '../../cloudflare/worker/turn';
import { RateLimiter, isOriginAllowed } from '../../cloudflare/worker/security';

describe('worker helpers', () => {
  it('normalizes TURN responses and drops port 53', () => {
    expect(
      normalizeIceServers({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
          { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp'], username: 'u', credential: 'c' },
        ],
      }),
    ).toEqual([
      { urls: ['stun:stun.cloudflare.com:3478'] },
      { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' },
    ]);
    expect(normalizeIceServers({ iceServers: { urls: 'turn:a:3478', username: 'u', credential: 'c' } })).toHaveLength(1);
    expect(normalizeIceServers(null)).toEqual([]);
  });

  it('validates WebSocket origins', () => {
    const env = { ALLOWED_ORIGINS: 'chrome-extension://aaaa', EXTENSION_ID: 'bcdefghijklmnopabcdefghijklmnopa' } as never;
    expect(isOriginAllowed('chrome-extension://aaaa', env)).toBe(true);
    expect(isOriginAllowed('chrome-extension://bcdefghijklmnopabcdefghijklmnopa', env)).toBe(true);
    expect(isOriginAllowed('https://evil.example', env)).toBe(false);
    expect(isOriginAllowed(null, env)).toBe(false);
    expect(isOriginAllowed('https://anything', { ALLOWED_ORIGINS: '*' } as never)).toBe(true);
  });

  it('rate limits per key with a fixed window', async () => {
    let now = 0;
    const limiter = new RateLimiter(3, 1000, () => now);
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await limiter.check('ip'));
    expect(results).toEqual([true, true, true, false, false]);
    expect(await limiter.check('other-ip')).toBe(true);
    now = 1001;
    expect(await limiter.check('ip')).toBe(true);
  });
});

describe('static TURN credentials', () => {
  it('builds one ICE server from TURN_URLS + username/credential, ignoring bad URLs', () => {
    expect(
      staticTurnServers({
        TURN_URLS: 'turn:relay1.example.com:3478, turn:relay1.example.com:3478?transport=tcp, http://nope',
        TURN_USERNAME: 'u',
        TURN_CREDENTIAL: 'p',
      } as never),
    ).toEqual([{ urls: ['turn:relay1.example.com:3478', 'turn:relay1.example.com:3478?transport=tcp'], username: 'u', credential: 'p' }]);
    expect(staticTurnServers({ TURN_URLS: 'turn:x:3478' } as never)).toEqual([]);
  });
});
