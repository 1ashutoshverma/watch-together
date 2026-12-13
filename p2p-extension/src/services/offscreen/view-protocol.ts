/**
 * Side panel ⇄ offscreen document (where the call lives).
 *
 * The side panel is only a view: it gets the room snapshot (plain data) over a runtime Port, calls
 * RoomSession methods remotely, and receives the call video over a local loopback
 * RTCPeerConnection (MediaStreams cannot cross extension contexts). Closing the panel closes the
 * Port and nothing else.
 */
import type { RoomSnapshot } from '../room/room-session';
import type { MediaSnapshot } from '../media/media-controller';

export const VIEW_PORT_NAME = 'watch-party-view';
/** Side panel → background: create the offscreen document if it is not running. */
export const ENSURE_SESSION_MESSAGE = 'WP_ENSURE_SESSION';

/** Methods the side panel may call on the RoomSession (and its MediaController). */
export const VIEW_METHODS = [
  'create',
  'join',
  'leave',
  'backToHome',
  'retry',
  'reconnect',
  'dismissError',
  'dismissSuggestion',
  'dismissToast',
  'notify',
  'openPeerVideo',
  'openYouTube',
  'resync',
  'setSharedControls',
  'toggleCamera',
  'toggleMic',
  'turnMicOff',
  'sendChat',
  'attachActiveTab',
  'setPreferences',
  'bindTab',
  'media.enableCamera',
  'media.enableMic',
  'media.queryPermission',
  'media.refreshDevices',
  'media.switchCamera',
  'media.switchMic',
] as const;
export type ViewMethod = (typeof VIEW_METHODS)[number];

export interface DeviceInfo {
  deviceId: string;
  label: string;
  kind: string;
  groupId: string;
}

/** RoomSnapshot without live objects (streams, MediaDeviceInfo). */
export type WireSnapshot = Omit<RoomSnapshot, 'remoteStream' | 'media'> & {
  media: Omit<MediaSnapshot, 'localStream' | 'cameras' | 'mics'> & { cameras: DeviceInfo[]; mics: DeviceInfo[] };
};

export type SdpMessage = { type: 'sdp'; description: { type: 'offer' | 'answer'; sdp: string } };
export type IceMessage = { type: 'ice'; candidate: RTCIceCandidateInit };

export type HostToView = { type: 'snap'; snap: WireSnapshot } | { type: 'result'; id: number; ok: boolean; value?: unknown; error?: string } | SdpMessage | IceMessage;

export type ViewToHost = { type: 'call'; id: number; method: ViewMethod; args: unknown[] } | SdpMessage | IceMessage;

/** Loopback video tracks: transceiver order. */
export const LOOPBACK_SLOTS = ['peer', 'self'] as const;

const device = (d: MediaDeviceInfo): DeviceInfo => ({ deviceId: d.deviceId, label: d.label, kind: d.kind, groupId: d.groupId });

export function toWire(snap: RoomSnapshot): WireSnapshot {
  const { remoteStream: _r, media, ...rest } = snap;
  const { localStream: _l, cameras, mics, ...m } = media;
  return { ...rest, media: { ...m, cameras: cameras.map(device), mics: mics.map(device) } };
}
