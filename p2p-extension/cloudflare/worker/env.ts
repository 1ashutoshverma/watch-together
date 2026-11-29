import type { WatchPartyRoom } from '../durable-objects/room';

export interface Env {
  ROOMS: DurableObjectNamespace<WatchPartyRoom>;
  ASSETS: Fetcher;
  /** Workers Rate Limiting bindings (optional; an in-memory fallback is used when absent). */
  CREATE_LIMITER?: RateLimit;
  JOIN_LIMITER?: RateLimit;

  /** Comma-separated list of allowed WebSocket origins, e.g. `chrome-extension://abcdef...`. `*` = any (dev only). */
  ALLOWED_ORIGINS?: string;
  /** Extension ID. Added to the allowed origins and exposed to the landing page. */
  EXTENSION_ID?: string;
  /** Chrome Web Store URL shown on the landing page when the extension is not installed. */
  EXTENSION_STORE_URL?: string;

  INVITE_TTL_MINUTES?: string;
  ROOM_MAX_LIFETIME_MINUTES?: string;
  MAX_PARTICIPANTS?: string;

  /** Optional managed TURN (Cloudflare Realtime TURN). The API token must be a secret. */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  TURN_CREDENTIAL_TTL_SECONDS?: string;

  /**
   * Alternative: a TURN provider with fixed credentials (e.g. ExpressTURN's free plan).
   * TURN_URLS is a comma-separated list; username and credential are secrets. They are only
   * handed to people who created or joined a room with a valid token.
   */
  TURN_URLS?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
}
