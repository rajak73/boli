// A random id for this browser, kept in localStorage. The server records it on bids, logins and socket
// connects so Trust & Safety can spot shill accounts bidding from the seller's own phone.
// It is not a fingerprint: clearing site data makes a new one, and it says nothing about the person.
// Shared by the REST client (X-Device-Id header) and the socket (auth.deviceId).

export const DEVICE_ID_KEY = 'boli.deviceId';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id for this page load when storage is blocked (private mode), or the last one read. */
let memo: string | null = null;

/** A v4 UUID. crypto.randomUUID needs a secure context, so plain-http LAN testing falls back. */
export function newUuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') {
    try {
      return c.randomUUID();
    } catch {
      /* insecure context */
    }
  }
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * This browser's device id. Read from localStorage; a missing or malformed value is replaced (with the
 * id already used this page load, if any, so one visit keeps one id). Never throws.
 */
export function getDeviceId(): string {
  try {
    const stored = localStorage.getItem(DEVICE_ID_KEY);
    if (stored && UUID_RE.test(stored)) return (memo = stored);
    const id = memo ?? newUuid();
    localStorage.setItem(DEVICE_ID_KEY, id);
    return (memo = id);
  } catch {
    return (memo ??= newUuid());
  }
}

/** Tests only: forget the id held in memory. */
export function resetDeviceIdMemo() {
  memo = null;
}
