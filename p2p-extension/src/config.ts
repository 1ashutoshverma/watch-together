/** Build-time configuration (see .env.example). */
export const SIGNALING_URL: string = (import.meta.env.WXT_SIGNALING_URL as string | undefined) || 'http://localhost:8787';

export const DEFAULT_STUN_URLS = ['stun:stun.l.google.com:19302'];

/** True when the extension was built against a signaling service on this computer. */
export const IS_LOCAL_SIGNALING: boolean = (() => {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(SIGNALING_URL).hostname);
  } catch {
    return false;
  }
})();
