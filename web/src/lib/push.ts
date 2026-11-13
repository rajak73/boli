// Web push: the service worker (public/sw.js), the browser permission, and this device's subscription
// on the server (POST/DELETE /api/me/push-subscriptions). Push is optional everywhere: when the browser
// can't do it, or the server has no VAPID key (GET /api/push/key answers no key), every call is a no-op.
import { api, get, post, tokenStore } from './api';

export type PushState =
  /** This browser has no service worker / Push API (e.g. iOS Safari outside an installed app). */
  | 'unsupported'
  /** The server has push turned off (no VAPID keys). */
  | 'disabled'
  /** The person blocked notifications for this site. */
  | 'denied'
  /** Allowed (or not asked yet) but this device isn't subscribed. */
  | 'off'
  | 'on';

/** Set when the person turned push off in Me: we never re-subscribe on our own after that. */
const OPT_OUT_KEY = 'boli.push.optOut';
/** When the pre-permission sheet was last dismissed with "Not now" (ms). */
const SNOOZE_KEY = 'boli.push.snoozedAt';
export const SNOOZE_MS = 7 * 86_400_000;
const SW_URL = '/sw.js';

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode: lasts for this visit only */
  }
}
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export const optedOut = () => read(OPT_OUT_KEY) === '1';
export const snoozedUntil = () => Number(read(SNOOZE_KEY) || 0) + SNOOZE_MS;
export const snoozePush = (now = Date.now()) => store(SNOOZE_KEY, String(now));

export function pushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  );
}

/** iPhone / iPad (iPadOS reports itself as a Mac with a touch screen). */
export function isIos(nav: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'> = navigator): boolean {
  return /iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1);
}

/** Opened from the Home Screen as an installed app (the only way iOS allows web push). */
export function isStandalone(): boolean {
  try {
    if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
  } catch {
    /* old browsers */
  }
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** The service worker is only allowed on https (and localhost for development). */
export function canRegisterServiceWorker(loc: Pick<Location, 'protocol' | 'hostname'> = window.location): boolean {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  return loc.protocol === 'https:' || loc.hostname === 'localhost' || loc.hostname === '127.0.0.1' || loc.hostname === '[::1]';
}

/** Registers /sw.js after the page has loaded (so it never competes with the first paint). Never throws. */
export function registerServiceWorker() {
  if (!canRegisterServiceWorker()) return;
  const go = () => {
    // updateViaCache 'none': the server caches static files for an hour; a new sw.js must not wait for that.
    navigator.serviceWorker.register(SW_URL, { updateViaCache: 'none' }).catch(() => undefined);
  };
  if (document.readyState === 'complete') go();
  else window.addEventListener('load', go, { once: true });
}

// ---------------------------------------------------------------- server key
let keyCache: string | null | undefined;
let keyInFlight: Promise<string | null> | null = null;

/** The VAPID public key, or null when push is off on the server. A network failure isn't cached. */
export function pushKey(): Promise<string | null> {
  if (keyCache !== undefined) return Promise.resolve(keyCache);
  keyInFlight ??= get<{ enabled?: boolean; publicKey?: string | null; key?: string | null } | null>('/push/key')
    .then((r) => {
      const k = r?.enabled === false ? null : (r?.publicKey ?? r?.key ?? null);
      keyCache = typeof k === 'string' && k.trim() ? k.trim() : null;
      return keyCache;
    })
    .catch((e: { status?: number }) => {
      // 404/501/503: this server has no push. Anything else (offline): ask again next time.
      if (e?.status && e.status >= 400) keyCache = null;
      return null;
    })
    .finally(() => {
      keyInFlight = null;
    });
  return keyInFlight;
}

/** Tests only. */
export function resetPushForTests() {
  keyCache = undefined;
  keyInFlight = null;
}

/** "BEl6…" (base64url) -> the bytes PushManager.subscribe wants. */
export function urlBase64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const padded = (b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------- subscription
const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (!existing) await navigator.serviceWorker.register(SW_URL, { updateViaCache: 'none' });
    // ready never settles if the worker failed to install: don't hang the button.
    return await withTimeout(navigator.serviceWorker.ready, 10_000);
  } catch {
    return null;
  }
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    return (await reg?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

/** What the server stores: {endpoint, keys: {p256dh, auth}}. */
export function subscriptionBody(sub: PushSubscription) {
  const j = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  return { endpoint: j.endpoint ?? sub.endpoint, keys: { p256dh: j.keys?.p256dh ?? '', auth: j.keys?.auth ?? '' } };
}

/** Where push stands on this device right now (no prompts, no network except the cached key). */
export async function pushState(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  if (!(await pushKey())) return 'disabled';
  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission !== 'granted') return 'off';
  return (await currentSubscription()) ? 'on' : 'off';
}

/**
 * Turns push on: asks the browser for permission if needed (call it from a tap), subscribes this device
 * and saves the subscription on the server. Returns the resulting state; throws only when the server
 * refused to save it (the caller shows the error).
 */
export async function enablePush(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  const key = await pushKey();
  if (!key) return 'disabled';
  let perm = Notification.permission;
  if (perm === 'default') {
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = Notification.permission;
    }
  }
  if (perm === 'denied') return 'denied';
  if (perm !== 'granted') return 'off'; // the prompt was dismissed: ask again another time
  const reg = await registration();
  if (!reg) throw new Error('Couldn’t set up notifications on this browser. Please try again.');
  const appKey = urlBase64ToUint8Array(key);
  let sub = await reg.pushManager.getSubscription();
  try {
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
  } catch {
    // A subscription made with an older server key blocks a new one: replace it once.
    await sub?.unsubscribe().catch(() => undefined);
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
  }
  await post('/me/push-subscriptions', subscriptionBody(sub));
  store(OPT_OUT_KEY, null);
  return 'on';
}

/**
 * Turns push off for this device: unsubscribes in the browser (the push service then rejects the
 * endpoint, so nothing can arrive even if the server never hears) and tells the server.
 * `token` lets logout clean up with the session that is being closed.
 */
export async function disablePush(opts: { optOut?: boolean; token?: string | null } = {}): Promise<void> {
  if (opts.optOut) store(OPT_OUT_KEY, '1');
  const token = opts.token !== undefined ? opts.token : tokenStore.get();
  const sub = await currentSubscription();
  if (!sub) return;
  const endpoint = sub.endpoint;
  await sub.unsubscribe().catch(() => false);
  if (!token) return;
  await api('DELETE', '/me/push-subscriptions', { endpoint }, { token }).catch(() => undefined);
}

/**
 * After login or on app start: a device that is already allowed and subscribed re-registers with the
 * server (idempotent upsert; the server may have dropped it or it may belong to another account here).
 */
export async function syncPushSubscription(): Promise<void> {
  if (!pushSupported() || optedOut() || Notification.permission !== 'granted') return;
  if (!(await pushKey())) return;
  const sub = await currentSubscription();
  if (sub) await post('/me/push-subscriptions', subscriptionBody(sub)).catch(() => undefined);
}

/**
 * iPhone/iPad Safari can't push until Boli is added to the Home Screen. After a "Remind me"/"Follow", should we
 * explain that step? Same rules as pushOffer: the server has push, no opt-out, no recent "Not now".
 */
export async function iosInstallOffer(now = Date.now()): Promise<boolean> {
  if (pushSupported() || typeof navigator === 'undefined' || !isIos() || isStandalone() || optedOut()) return false;
  if (now < snoozedUntil()) return false;
  return !!(await pushKey());
}

/**
 * Should a "Remind me"/"Follow" success offer push? Only when the browser can still ask (permission
 * not decided), the server has push, the person didn't opt out, and they didn't say "Not now" lately.
 * 'silent' = already allowed but not subscribed: subscribe without a sheet.
 */
export async function pushOffer(now = Date.now()): Promise<'ask' | 'silent' | null> {
  if (!pushSupported() || optedOut()) return null;
  if (Notification.permission === 'denied') return null;
  if (!(await pushKey())) return null;
  if (Notification.permission === 'granted') return (await currentSubscription()) ? null : 'silent';
  return now >= snoozedUntil() ? 'ask' : null;
}
