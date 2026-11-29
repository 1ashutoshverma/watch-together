import { describe, expect, it } from 'vitest';
import {
  buildInviteUrl,
  isWellFormedCandidate,
  isWellFormedSdp,
  parseClientMessage,
  parseInviteUrl,
  parseServerMessage,
} from '../../shared/signaling';
import { generateRoomId, generateToken, isRoomId, isToken, timingSafeEqual } from '../../shared/ids';
import { SAMPLE_CANDIDATE, SAMPLE_SDP } from '../fixtures';

describe('ids', () => {
  it('generates unique, well-formed room IDs and tokens', () => {
    const rooms = new Set(Array.from({ length: 500 }, generateRoomId));
    const tokens = new Set(Array.from({ length: 500 }, generateToken));
    expect(rooms.size).toBe(500);
    expect(tokens.size).toBe(500);
    for (const r of rooms) expect(isRoomId(r)).toBe(true);
    for (const t of tokens) expect(isToken(t)).toBe(true);
  });

  it('compares secrets in constant time semantics', () => {
    const t = generateToken();
    expect(timingSafeEqual(t, t)).toBe(true);
    expect(timingSafeEqual(t, generateToken())).toBe(false);
    expect(timingSafeEqual(t, t.slice(1))).toBe(false);
  });
});

describe('invitation URLs', () => {
  it('round-trips and keeps the token in the fragment', () => {
    const roomId = generateRoomId();
    const token = generateToken();
    const url = buildInviteUrl('https://party.example/', roomId, token);
    expect(url).toBe(`https://party.example/join/${roomId}#token=${token}`);
    expect(parseInviteUrl(url)).toEqual({ roomId, token, origin: 'https://party.example' });
  });

  it('accepts the ?token= form and rejects garbage', () => {
    const roomId = generateRoomId();
    const token = generateToken();
    expect(parseInviteUrl(`https://x.example/join/${roomId}?token=${token}`)?.roomId).toBe(roomId);
    expect(parseInviteUrl('not a url')).toBeNull();
    expect(parseInviteUrl(`https://x.example/join/${roomId}`)).toBeNull();
    expect(parseInviteUrl(`https://x.example/join/short#token=${token}`)).toBeNull();
    expect(parseInviteUrl(`https://x.example/join/${roomId}#token=abc`)).toBeNull();
  });
});

describe('SDP and ICE validation', () => {
  it('accepts real-looking SDP and rejects malformed SDP', () => {
    expect(isWellFormedSdp(SAMPLE_SDP)).toBe(true);
    expect(isWellFormedSdp('')).toBe(false);
    expect(isWellFormedSdp('v=0\r\nhello world\r\n')).toBe(false);
    expect(isWellFormedSdp('v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\n')).toBe(false); // no media section
    expect(isWellFormedSdp(`v=0\r\nm=audio 9 x\r\n${'a=x\r\n'.repeat(10_000)}`)).toBe(false); // too large
  });

  it('accepts host/srflx/relay candidates, mDNS hosts and end-of-candidates', () => {
    expect(isWellFormedCandidate(SAMPLE_CANDIDATE.candidate)).toBe(true);
    expect(
      isWellFormedCandidate('candidate:1 1 udp 2122260223 4c3b2a1f-1234-4abc-9def-0123456789ab.local 54321 typ host generation 0 ufrag abcd network-cost 999'),
    ).toBe(true);
    expect(isWellFormedCandidate('candidate:9 1 udp 41885439 198.51.100.4 3478 typ relay raddr 0.0.0.0 rport 0')).toBe(true);
    expect(isWellFormedCandidate('')).toBe(true);
    expect(isWellFormedCandidate('hello')).toBe(false);
    expect(isWellFormedCandidate('candidate:1 1 udp 1 1.2.3.4 5 typ bogus')).toBe(false);
  });
});

describe('message parsing', () => {
  it('parses client messages and requires exactly one join token', () => {
    const t = generateToken();
    expect(parseClientMessage(JSON.stringify({ type: 'JOIN_ROOM', displayName: 'A', inviteToken: t })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: 'JOIN_ROOM', displayName: 'A' })).ok).toBe(false);
    expect(
      parseClientMessage(JSON.stringify({ type: 'JOIN_ROOM', displayName: 'A', inviteToken: t, sessionToken: t })).ok,
    ).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'CREATE_ROOM', displayName: '' })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'CREATE_ROOM', displayName: 'x'.repeat(50) })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'CREATE_ROOM', displayName: 'a\u0000b' })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'NUKE' })).ok).toBe(false);
  });

  it('parses server messages', () => {
    const msg = { type: 'OFFER', from: 'abc', sdp: SAMPLE_SDP, reset: false };
    expect(parseServerMessage(JSON.stringify(msg))).toEqual({ ok: true, value: msg });
    expect(parseServerMessage('{"type":"OFFER"}').ok).toBe(false);
  });
});

