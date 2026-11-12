// Live video through LiveKit (open source WebRTC SFU, sub-second latency - needed for fair bidding).
// Dev: run `livekit-server --dev` (key "devkey", secret "secret") or use LiveKit Cloud.
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { randomBytes } from 'node:crypto';
import type { AppConfig } from '../config.ts';

export const videoEnabled = (c: AppConfig) => Boolean(c.livekit.url && c.livekit.apiKey && c.livekit.apiSecret);

export const videoRoom = (showId: string) => `show-${showId}`;

export interface VideoTokenOptions {
  showId: string;
  role: 'host' | 'viewer';
  /** Only the host can ever publish, and only while the show is live. */
  canPublish: boolean;
  /** Shown to other participants (host only; viewers are anonymous and hidden). */
  name?: string;
}

/**
 * Room tokens. Every token gets a fresh random identity, so a second tab or device joins as a new
 * participant instead of kicking the first one (LiveKit drops duplicate identities). Viewers are
 * hidden: other participants can't list who is watching. Tokens are short-lived; LiveKit refreshes
 * them for participants that are already connected.
 */
export async function videoToken(c: AppConfig, opts: VideoTokenOptions) {
  if (!videoEnabled(c)) return { enabled: false as const };
  const suffix = randomBytes(6).toString('hex');
  const identity = opts.role === 'host' ? `host-${suffix}` : `viewer-${suffix}`;
  const at = new AccessToken(c.livekit.apiKey, c.livekit.apiSecret, {
    identity,
    name: opts.role === 'host' ? opts.name : undefined,
    ttl: '1h',
    metadata: JSON.stringify({ role: opts.role }),
  });
  at.addGrant({
    room: videoRoom(opts.showId),
    roomJoin: true,
    canPublish: opts.role === 'host' && opts.canPublish,
    canSubscribe: true,
    canPublishData: false,
    hidden: opts.role === 'viewer',
  });
  return { enabled: true as const, url: c.livekit.url!, token: await at.toJwt(), identity, canPublish: opts.role === 'host' && opts.canPublish };
}

/**
 * Closes the LiveKit room of a show (show ended or stopped by Trust & Safety), disconnecting the host
 * and every viewer even if they hold an unexpired token. Never throws: video is not the source of truth.
 */
export async function closeVideoRoom(c: AppConfig, showId: string): Promise<boolean> {
  if (!videoEnabled(c)) return false;
  try {
    await new RoomServiceClient(c.livekit.url!, c.livekit.apiKey, c.livekit.apiSecret).deleteRoom(videoRoom(showId));
    return true;
  } catch (err) {
    // 404 = the room was never created or is already gone.
    if ((err as { status?: number })?.status !== 404) console.error('[video] could not close room', videoRoom(showId), err);
    return false;
  }
}
