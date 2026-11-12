// Wave 2 (X4) pure pieces: device id, the X-Device-Id header, bid-limit maths, Studio start price,
// shill-signal merging, report grouping, push helpers and the service worker itself.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api';
import { DEVICE_ID_KEY, getDeviceId, newUuid, resetDeviceIdMemo } from '../src/lib/device';
import { bidRoom, DEFAULT_BID_LIMIT_PAISE } from '../src/lib/format';
import {
  canRegisterServiceWorker,
  disablePush,
  enablePush,
  pushOffer,
  pushState,
  resetPushForTests,
  snoozePush,
  SNOOZE_MS,
  subscriptionBody,
  syncPushSubscription,
  urlBase64ToUint8Array,
} from '../src/lib/push';
import { shillSignals } from '../src/pages/admin/LiveShows';
import { reportsPerShow, type ShowReport } from '../src/pages/admin/Reports';
import { bidLimitLine } from '../src/pages/admin/Users';
import { startPriceOverride } from '../src/pages/seller/Studio';
import { installPushEnv, removePushEnv } from './push-env';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  localStorage.clear();
  resetDeviceIdMemo();
  resetPushForTests();
  removePushEnv();
  vi.restoreAllMocks();
});

describe('device id (F)', () => {
  it('is a v4 UUID kept in localStorage and reused', () => {
    const a = getDeviceId();
    expect(a).toMatch(UUID_RE);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(a);
    expect(getDeviceId()).toBe(a);
  });

  it('replaces a missing or tampered value', () => {
    localStorage.setItem(DEVICE_ID_KEY, 'not-a-uuid');
    const a = getDeviceId();
    expect(a).toMatch(UUID_RE);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(a);
    localStorage.removeItem(DEVICE_ID_KEY);
    resetDeviceIdMemo();
    const b = getDeviceId();
    expect(b).toMatch(UUID_RE);
    expect(b).not.toBe(a);
  });

  it('keeps one id for the visit when storage is blocked (private mode)', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    const a = getDeviceId();
    expect(a).toMatch(UUID_RE);
    expect(getDeviceId()).toBe(a);
  });

  it('builds a valid UUID without crypto.randomUUID (plain-http LAN testing)', () => {
    const spy = vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('insecure context');
    });
    const ids = new Set(Array.from({ length: 50 }, () => newUuid()));
    expect(spy).toHaveBeenCalled();
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(UUID_RE);
  });

  it('rides on every API request as X-Device-Id, and a token can be passed explicitly', async () => {
    const seen: Headers[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return json(200, { ok: true });
    }) as typeof fetch;
    localStorage.setItem('boli.token', 'stored-token');
    await api('GET', '/me');
    await api('DELETE', '/me/push-subscriptions', { endpoint: 'e' }, { token: 'old-token' });
    await api('GET', '/home', undefined, { token: null });
    const id = getDeviceId();
    expect(seen.map((h) => h.get('x-device-id'))).toEqual([id, id, id]);
    expect(seen.map((h) => h.get('authorization'))).toEqual(['Bearer stored-token', 'Bearer old-token', null]);
  });

  it('a 401 for an explicitly passed old token never signs out the current session', async () => {
    globalThis.fetch = (async () => json(401, { code: 'UNAUTHENTICATED', error: 'Log in' })) as unknown as typeof fetch;
    localStorage.setItem('boli.token', 'new-token');
    await api('DELETE', '/me/push-subscriptions', { endpoint: 'e' }, { token: 'old-token' }).catch(() => undefined);
    expect(localStorage.getItem('boli.token')).toBe('new-token');
  });
});

describe('bid limit maths (A)', () => {
  it('room left = limit − exposure, never negative, with a meter percentage', () => {
    expect(bidRoom({ bidLimitPaise: 25_000_00, exposurePaise: 3_200_00 })).toEqual({ limit: 25_000_00, used: 3_200_00, left: 21_800_00, pct: 13 });
    expect(bidRoom({ bidLimitPaise: 25_000_00, exposurePaise: 30_000_00 })).toEqual({ limit: 25_000_00, used: 30_000_00, left: 0, pct: 100 });
    expect(bidRoom({ bidLimitPaise: 0, exposurePaise: 0 })).toEqual({ limit: 0, used: 0, left: 0, pct: 100 });
    expect(bidRoom({ bidLimitPaise: DEFAULT_BID_LIMIT_PAISE })?.used).toBe(0);
  });

  it('is null when the server sends no limit (older server, logged out)', () => {
    expect(bidRoom(null)).toBeNull();
    expect(bidRoom({})).toBeNull();
    expect(bidRoom({ bidLimitPaise: null, exposurePaise: 10 })).toBeNull();
  });

  it('admin line names overrides and what is in use', () => {
    expect(bidLimitLine({ bidLimitPaise: 50_000_00, effectiveBidLimitPaise: 50_000_00, exposurePaise: 1_200_00 })).toBe('Bid limit ₹50,000 (override) · ₹1,200 in use');
    expect(bidLimitLine({ bidLimitPaise: null, effectiveBidLimitPaise: 25_000_00, exposurePaise: 0 })).toBe('Bid limit ₹25,000');
    expect(bidLimitLine({})).toBe('Bid limit: default rule');
    expect(bidLimitLine({ bidLimitPaise: 0 })).toBe('Bid limit ₹0 (override)');
  });
});

describe('Studio start-price override (E)', () => {
  it('empty means the lot’s own price; valid rupees become exact paise', () => {
    expect(startPriceOverride('')).toEqual({ paise: null, error: null });
    expect(startPriceOverride('  ')).toEqual({ paise: null, error: null });
    expect(startPriceOverride('50')).toEqual({ paise: 50_00, error: null });
    expect(startPriceOverride('0.29')).toEqual({ paise: null, error: 'The start price must be at least ₹1' });
    expect(startPriceOverride('1.50')).toEqual({ paise: 1_50, error: null });
  });

  it('rejects junk, below ₹1 and above ₹1 crore with a message', () => {
    expect(startPriceOverride('.').error).toMatch(/rupees/);
    expect(startPriceOverride('0').error).toMatch(/at least ₹1/);
    expect(startPriceOverride('10000001').error).toMatch(/at most ₹1,00,00,000/);
  });
});

describe('shill signals in the admin live view (F)', () => {
  it('merges device and IP matches per bidder, devices first, with bid counts', () => {
    const out = shillSignals({
      sharedIpBidders: ['zed', { handle: 'alt1' }],
      sharedBidders: [
        { userId: 'u1', handle: 'alt1', bidCount: 4, sharedDevice: true, sharedIp: false },
        { userId: 'u2', handle: 'alt2', bidCount: 1, sharedDevice: false, sharedIp: true },
        { handle: 'alt3', via: ['device', 'ip'] },
      ],
    });
    expect(out).toEqual([
      { handle: 'alt1', device: true, ip: true, bids: 4 },
      { handle: 'alt3', device: true, ip: true },
      { handle: 'alt2', device: false, ip: true, bids: 1 },
      { handle: 'zed', device: false, ip: true },
    ]);
  });

  it('is empty for a clean show or a malformed payload', () => {
    expect(shillSignals({})).toEqual([]);
    expect(shillSignals({ sharedBidders: [null, { handle: '' }] as unknown[] })).toEqual([]);
  });
});

describe('report grouping (F)', () => {
  it('counts reports per show', () => {
    const r = (showId: string) => ({ id: showId + Math.random(), showId, reason: 'other', status: 'open', createdAt: '' }) as ShowReport;
    expect(reportsPerShow([r('a'), r('b'), r('a')])).toEqual({ a: 2, b: 1 });
  });
});

describe('push helpers (G)', () => {
  it('decodes the VAPID key from base64url', () => {
    expect(Array.from(urlBase64ToUint8Array('AQID_-8'))).toEqual([1, 2, 3, 255, 239]);
  });

  it('registers the service worker only on https or localhost', () => {
    installPushEnv();
    expect(canRegisterServiceWorker({ protocol: 'https:', hostname: 'boli.in' })).toBe(true);
    expect(canRegisterServiceWorker({ protocol: 'http:', hostname: 'localhost' })).toBe(true);
    expect(canRegisterServiceWorker({ protocol: 'http:', hostname: '192.168.1.5' })).toBe(false);
    removePushEnv();
    expect(canRegisterServiceWorker({ protocol: 'https:', hostname: 'boli.in' })).toBe(false);
  });

  describe('with a push-capable browser', () => {
    let calls: { method: string; path: string; body: any; auth: string | null }[];
    let key: unknown;
    beforeEach(() => {
      calls = [];
      key = { enabled: true, publicKey: 'AQID' };
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
        const method = init?.method ?? 'GET';
        calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init?.headers).get('authorization') });
        if (path === '/push/key') return key instanceof Response ? key : json(200, key);
        return json(200, { ok: true });
      }) as typeof fetch;
      localStorage.setItem('boli.token', 't1');
    });

    it('unsupported browser: every call is a no-op', async () => {
      expect(await pushState()).toBe('unsupported');
      expect(await enablePush()).toBe('unsupported');
      expect(await pushOffer()).toBeNull();
      await disablePush();
      await syncPushSubscription();
      expect(calls).toEqual([]);
    });

    it('server without VAPID keys: disabled, nothing is asked', async () => {
      const env = installPushEnv();
      key = { enabled: false, publicKey: null };
      expect(await pushState()).toBe('disabled');
      expect(await pushOffer()).toBeNull();
      expect(await enablePush()).toBe('disabled');
      expect(env.notification.requestPermission).not.toHaveBeenCalled();
    });

    it('a 404 from an old server counts as disabled; a network failure is retried later', async () => {
      installPushEnv();
      key = json(404, { code: 'NOT_FOUND', error: 'nope' });
      expect(await pushState()).toBe('disabled');
      resetPushForTests();
      globalThis.fetch = (async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch;
      expect(await pushState()).toBe('disabled');
      globalThis.fetch = (async () => json(200, { enabled: true, publicKey: 'AQID' })) as unknown as typeof fetch;
      expect(await pushState()).toBe('off');
    });

    it('enable: asks the browser, subscribes with the server key, saves {endpoint, keys}', async () => {
      const env = installPushEnv({ answer: 'granted' });
      expect(await pushState()).toBe('off');
      expect(await enablePush()).toBe('on');
      expect(env.notification.requestPermission).toHaveBeenCalledTimes(1);
      expect(env.subscribeCalls).toHaveLength(1);
      expect(env.subscribeCalls[0].userVisibleOnly).toBe(true);
      expect(Array.from(env.subscribeCalls[0].applicationServerKey as Uint8Array)).toEqual([1, 2, 3]);
      const saved = calls.filter((c) => c.method === 'POST' && c.path === '/me/push-subscriptions');
      expect(saved).toHaveLength(1);
      expect(saved[0].body).toEqual({ endpoint: env.sub!.endpoint, keys: { p256dh: 'BKey', auth: 'AuthKey' } });
      expect(await pushState()).toBe('on');
    });

    it('enable: a blocked or dismissed prompt subscribes nothing', async () => {
      installPushEnv({ answer: 'denied' });
      expect(await enablePush()).toBe('denied');
      expect(calls.some((c) => c.path === '/me/push-subscriptions')).toBe(false);
      removePushEnv();
      installPushEnv({ answer: 'default' });
      expect(await enablePush()).toBe('off');
      expect(calls.some((c) => c.path === '/me/push-subscriptions')).toBe(false);
    });

    it('enable: replaces a subscription made with an old server key', async () => {
      const env = installPushEnv({ permission: 'granted', subscribed: true });
      const old = env.sub!;
      env.failNextSubscribe = true;
      // An existing subscription is reused as-is (no new subscribe call)…
      expect(await enablePush()).toBe('on');
      expect(env.subscribeCalls).toHaveLength(0);
      // …but when subscribing throws (key mismatch), the old one is dropped and it retries once.
      await old.unsubscribe();
      env.sub = null;
      env.failNextSubscribe = true;
      expect(await enablePush()).toBe('on');
      expect(env.subscribeCalls).toHaveLength(2);
    });

    it('disable: unsubscribes in the browser and deletes this endpoint only, optionally opting out', async () => {
      const env = installPushEnv({ permission: 'granted', subscribed: true });
      const endpoint = env.sub!.endpoint;
      await disablePush({ optOut: true });
      expect(env.sub).toBeNull();
      const del = calls.filter((c) => c.method === 'DELETE');
      expect(del).toEqual([{ method: 'DELETE', path: '/me/push-subscriptions', body: { endpoint }, auth: 'Bearer t1' }]);
      // Opted out: a later Follow never re-subscribes silently.
      expect(await pushOffer()).toBeNull();
    });

    it('disable at logout uses the closing session’s token', async () => {
      installPushEnv({ permission: 'granted', subscribed: true });
      localStorage.removeItem('boli.token');
      await disablePush({ token: 'closing-token' });
      expect(calls.find((c) => c.method === 'DELETE')?.auth).toBe('Bearer closing-token');
    });

    it('offer: ask when undecided, silent when already allowed, never when blocked, snoozed or subscribed', async () => {
      let env = installPushEnv();
      expect(await pushOffer()).toBe('ask');
      snoozePush(Date.now());
      expect(await pushOffer()).toBeNull();
      expect(await pushOffer(Date.now() + SNOOZE_MS + 1)).toBe('ask');
      removePushEnv();
      env = installPushEnv({ permission: 'granted' });
      expect(await pushOffer()).toBe('silent');
      env.sub = env.makeSub();
      expect(await pushOffer()).toBeNull();
      removePushEnv();
      installPushEnv({ permission: 'denied' });
      expect(await pushOffer()).toBeNull();
    });

    it('sync re-saves an existing subscription for the account now logged in', async () => {
      const env = installPushEnv({ permission: 'granted', subscribed: true });
      await syncPushSubscription();
      expect(calls.filter((c) => c.method === 'POST')).toEqual([
        { method: 'POST', path: '/me/push-subscriptions', body: subscriptionBody(env.sub as unknown as PushSubscription), auth: 'Bearer t1' },
      ]);
    });
  });
});

// ---------------------------------------------------------------- public/sw.js
type Listener = (e: any) => void;
function loadServiceWorker(windows: { url: string; focus?: () => Promise<any>; navigate?: (u: string) => Promise<any> }[] = []) {
  const listeners: Record<string, Listener> = {};
  const shown: { title: string; options: any }[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: 'https://boli.in' },
    addEventListener: (type: string, fn: Listener) => (listeners[type] = fn),
    skipWaiting: vi.fn(),
    registration: { showNotification: async (title: string, options: any) => void shown.push({ title, options }) },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: async () => windows,
      openWindow: async (u: string) => void opened.push(u),
    },
  };
  const src = readFileSync(join(__dirname, '../public/sw.js'), 'utf8');
  new Function('self', src)(self);
  const dispatch = async (type: string, event: any) => {
    let wait: Promise<unknown> = Promise.resolve();
    listeners[type]({ ...event, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
  };
  return { listeners, shown, opened, dispatch };
}
const pushData = (v: unknown) => ({ json: () => (typeof v === 'string' ? JSON.parse(v) : v), text: () => String(v) });

describe('service worker (G)', () => {
  it('shows the notification with a same-origin deep link and a replace tag', async () => {
    const sw = loadServiceWorker();
    await sw.dispatch('push', { data: pushData({ title: 'Diecast Dada is live', body: 'Treasure Hunt Tuesday', url: '/show/s1', tag: 'live:s1' }) });
    expect(sw.shown).toEqual([
      {
        title: 'Diecast Dada is live',
        options: { body: 'Treasure Hunt Tuesday', icon: '/icon-192.png', badge: '/favicon-32.png', data: { url: '/show/s1' }, tag: 'live:s1', renotify: true },
      },
    ]);
  });

  it('never deep-links off site and survives a non-JSON payload', async () => {
    const sw = loadServiceWorker();
    await sw.dispatch('push', { data: pushData({ title: 'x', url: 'https://evil.example/phish' }) });
    await sw.dispatch('push', { data: pushData({ title: 'x', link: '//evil.example' }) });
    await sw.dispatch('push', { data: { json: () => { throw new Error('bad'); }, text: () => 'plain text' } });
    await sw.dispatch('push', { data: null });
    expect(sw.shown.map((s) => s.options.data.url)).toEqual(['/', '/', '/', '/']);
    expect(sw.shown[2]).toMatchObject({ title: 'Boli', options: { body: 'plain text' } });
  });

  it('click: focuses the tab already on that page', async () => {
    const focus = vi.fn(async () => undefined);
    const sw = loadServiceWorker([{ url: 'https://boli.in/', focus }, { url: 'https://boli.in/orders/o1', focus }]);
    const close = vi.fn();
    await sw.dispatch('notificationclick', { notification: { close, data: { url: '/orders/o1' } } });
    expect(close).toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(sw.opened).toEqual([]);
  });

  it('click: reuses another Boli tab, or opens a window when none is open', async () => {
    const navigate = vi.fn(async () => undefined);
    const tab = { url: 'https://boli.in/', focus: vi.fn(async () => tab), navigate };
    const sw = loadServiceWorker([tab]);
    await sw.dispatch('notificationclick', { notification: { close() {}, data: { url: '/show/s9' } } });
    expect(navigate).toHaveBeenCalledWith('https://boli.in/show/s9');

    const none = loadServiceWorker([]);
    await none.dispatch('notificationclick', { notification: { close() {}, data: { url: 'javascript:alert(1)' } } });
    expect(none.opened).toEqual(['https://boli.in/']);
  });
});
