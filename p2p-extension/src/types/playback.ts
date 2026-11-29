import { z } from 'zod';
import { LIMITS } from '../../shared/limits';

/** Point-in-time playback state reported by a platform adapter. */
export const playbackSnapshotSchema = z.object({
  platform: z.enum(['youtube', 'netflix', 'hotstar', 'prime', 'jiocinema', 'sonyliv', 'zee5', 'web']),
  /** Identifies "the same title" across both participants (e.g. YouTube id, `netflix:81234567`). */
  videoId: z.string().max(200).nullable(),
  url: z.string().max(LIMITS.MAX_URL_LENGTH).nullable(),
  title: z.string().max(300).nullable(),
  /** Seconds. */
  time: z.number().finite().min(0).max(1e7),
  duration: z.number().finite().min(0).max(1e7).nullable(),
  paused: z.boolean(),
  rate: z.number().finite().min(0.0625).max(16),
  buffering: z.boolean(),
  /** An ad is playing (YouTube). Sync is suspended until it ends. */
  ad: z.boolean(),
  /** Sender wall clock (ms) when the snapshot was taken. */
  at: z.number().finite(),
});
export type PlaybackSnapshot = z.infer<typeof playbackSnapshotSchema>;

export type PlaybackState = PlaybackSnapshot;

export type PlaybackEventKind = 'play' | 'pause' | 'seek' | 'ratechange' | 'video' | 'buffering' | 'ad' | 'state';

export interface PlaybackEvent {
  kind: PlaybackEventKind;
  snapshot: PlaybackSnapshot;
}

export type PlaybackEventCallback = (event: PlaybackEvent) => void;

/** Contract every streaming platform integration implements (runs in the content script). */
export interface StreamingPlatformAdapter {
  readonly platform: PlaybackSnapshot['platform'];
  detect(): boolean;
  getVideoUrl(): string | null;
  getCurrentTime(): number;
  play(): Promise<void> | void;
  pause(): void;
  seekTo(seconds: number): void;
  setPlaybackRate?(rate: number): void;
  getPlaybackState(): PlaybackState | null;
  /** Emits user-initiated events only; programmatic changes made through this adapter are suppressed. */
  subscribe(callback: PlaybackEventCallback): () => void;
  destroy(): void;
}
