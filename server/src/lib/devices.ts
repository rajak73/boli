// Client device ids (trust signals, wave 2 F).
//
// The web app keeps a random UUID in localStorage and sends it as the socket auth `deviceId` and as the
// `X-Device-Id` header. It is NOT proof of anything (clearing site data makes a new one, and a hostile
// client can send any value), so it only ever feeds review signals for admins ("this bidder uses the
// seller's phone"); it never gates a bid or a login.
import type { Queryable } from '../db/index.ts';

/** What we accept as a device id: a UUID, or any 8-64 char token of the same alphabet (older clients). */
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** The device id from an untrusted value (header or socket auth), normalised, or null. */
export function parseDeviceId(raw: unknown): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return DEVICE_ID_RE.test(s) ? s.toLowerCase() : null;
}

/** IPs are stored as given by Express/socket (already resolved through the trusted proxies), capped in length. */
const ipOf = (ip: string | null | undefined) => (ip ? ip.slice(0, 64) : null);

/**
 * Records that this account used this device (and IP) now. One upsert; first_ip/first_seen are kept from the
 * first sighting, last_ip/last_seen move forward. Callers fire and forget: never worth failing a login over.
 */
export async function recordDevice(q: Queryable, userId: string, deviceId: string | null, ip: string | null | undefined): Promise<void> {
  if (!deviceId) return;
  await q.query(
    `INSERT INTO user_devices (user_id, device_id, first_ip, last_ip, first_seen, last_seen)
     VALUES ($1, $2, $3, $3, now(), now())
     ON CONFLICT (user_id, device_id) DO UPDATE SET
       last_ip = COALESCE(EXCLUDED.last_ip, user_devices.last_ip),
       first_ip = COALESCE(user_devices.first_ip, EXCLUDED.first_ip),
       last_seen = now()`,
    [userId, deviceId, ipOf(ip)],
  );
}
