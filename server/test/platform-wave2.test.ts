// Wave 2 platform features: the 004 migration, exposure-limit config, myBundle (real bid cost), device ids,
// "Report this show", web push (subscriptions, sending, dropping dead endpoints) and live reactions.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import webpush from 'web-push';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig, type WebPushConfig } from '../src/config.ts';
import { createTestDb, migrate, MIGRATIONS_DIR } from '../src/db/index.ts';
import { parseDeviceId } from '../src/lib/devices.ts';
import { REACTION_FLUSH_MS } from '../src/realtime/socket.ts';
import { REPORTS_PER_HOUR } from '../src/routes/reports.ts';
import { notifyShowLive } from '../src/services/notifications.ts';
import {
  buildPayload,
  isPushEndpoint,
  MAX_SUBSCRIPTIONS_PER_USER,
  PushService,
  pushHook,
  sendPush,
  type PushTransport,
  type TransportOptions,
} from '../src/services/push.ts';
import { endShow, goLive } from '../src/services/shows.ts';
import { FakeIo, makeApp, makeRealtime } from './realtime-harness.ts';

const tick = (ms = 0) => new Promise((res) => setTimeout(res, ms));

const vapid = (): WebPushConfig => {
  const k = webpush.generateVAPIDKeys();
  return { publicKey: k.publicKey, privateKey: k.privateKey, subject: 'mailto:ops@boli.test' };
};
/** A real browser-like subscription (valid P-256 key and auth secret) on FCM. */
const subscription = (n = randomUUID()) => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${n}`,
    expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
};

interface Delivery {
  endpoint: string;
  payload: any;
  options: TransportOptions;
}
/** A push transport that records deliveries; `answer` decides the push service's reply per endpoint. */
function fakeTransport(answer: (endpoint: string) => number = () => 201) {
  const sent: Delivery[] = [];
  const transport: PushTransport = async (sub, payload, options) => {
    const status = answer(sub.endpoint);
    if (status >= 300) throw Object.assign(new Error(`push service said ${status}`), { statusCode: status });
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), options });
    return { statusCode: status };
  };
  return { sent, transport };
}

// ------------------------------------------------------------------ migration
describe('004_wave_2 migration', () => {
  it('adds every wave-2 table and column, is idempotent, and is mirrored in schema.sql', async () => {
    const db = await createTestDb();
    try {
      await migrate(db);
      const cols = async (table: string) =>
        (await db.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = $1`, [table])).rows.map(
          (r) => r.column_name,
        );
      expect(await cols('users')).toContain('bid_limit_paise');
      expect(await cols('bids')).toContain('device_id');
      expect(await cols('user_devices')).toEqual(expect.arrayContaining(['user_id', 'device_id', 'first_ip', 'last_ip', 'first_seen', 'last_seen']));
      expect(await cols('reports')).toEqual(expect.arrayContaining(['id', 'show_id', 'reporter_id', 'reason', 'details', 'status', 'review_note']));
      expect(await cols('push_subscriptions')).toEqual(
        expect.arrayContaining(['id', 'user_id', 'endpoint', 'p256dh', 'auth', 'created_at', 'last_used_at']),
      );
      expect(await cols('show_push_sent')).toEqual(expect.arrayContaining(['show_id', 'user_id', 'sent_at']));
      // Re-running the file is harmless (every statement is idempotent).
      const sql = readFileSync(join(MIGRATIONS_DIR, '004_wave_2.sql'), 'utf8');
      await db.tx((q) => q.exec(sql));
      // A negative override is refused by the database too.
      const { rows } = await db.query<{ id: string }>(`INSERT INTO users (id, phone, handle) VALUES ($1, '9123456780', 'neg_limit') RETURNING id`, [randomUUID()]);
      await expect(db.query('UPDATE users SET bid_limit_paise = -1 WHERE id = $1', [rows[0].id])).rejects.toThrow();
      // show_push_sent is once per (show, user).
      expect(readFileSync(join(MIGRATIONS_DIR, '..', 'schema.sql'), 'utf8')).toContain(sql.trim());
    } finally {
      await db.close();
    }
  });
});

// ------------------------------------------------------------------ config
describe('wave 2 config', () => {
  const env = (extra: Record<string, string> = {}) => ({ NODE_ENV: 'test', ...extra });

  it('replaces the new-account caps with exposure limits', () => {
    const c = loadConfig({}, env({ NEW_USER_BID_CAP_PAISE: '1', NEW_USER_DAILY_CAP_PAISE: '1' }));
    expect(c.rules.defaultBidLimitPaise).toBe(25_000_00);
    expect(c.rules.trustedBidLimitPaise).toBe(1_00_000_00);
    expect(c.rules.newUserOrderThreshold).toBe(3);
    expect(c.rules).not.toHaveProperty('newUserBidCapPaise');
    expect(c.rules).not.toHaveProperty('newUserDailyCapPaise');
    const custom = loadConfig({}, env({ DEFAULT_BID_LIMIT_PAISE: '1000000', TRUSTED_BID_LIMIT_PAISE: '5000000' }));
    expect([custom.rules.defaultBidLimitPaise, custom.rules.trustedBidLimitPaise]).toEqual([10_000_00, 50_000_00]);
    expect(() => loadConfig({}, env({ DEFAULT_BID_LIMIT_PAISE: '2500.5' }))).toThrow(/DEFAULT_BID_LIMIT_PAISE/);
    expect(() => loadConfig({}, env({ DEFAULT_BID_LIMIT_PAISE: '5000000', TRUSTED_BID_LIMIT_PAISE: '1000000' }))).toThrow(/TRUSTED_BID_LIMIT_PAISE/);
  });

  it('turns web push on only with a complete, valid VAPID setup', () => {
    const k = webpush.generateVAPIDKeys();
    expect(loadConfig({}, env()).webPush).toBeUndefined();
    const on = loadConfig({}, env({ VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'mailto:ops@boli.in' }));
    expect(on.webPush).toEqual({ publicKey: k.publicKey, privateKey: k.privateKey, subject: 'mailto:ops@boli.in' });
    // The subject falls back to PUBLIC_URL.
    const viaUrl = loadConfig({}, env({ VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, PUBLIC_URL: 'https://boli.in' }));
    expect(viaUrl.webPush?.subject).toBe('https://boli.in');

    const problems = (e: Record<string, string>) => {
      try {
        loadConfig({}, env(e));
        return [];
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        return (err as ConfigError).problems;
      }
    };
    expect(problems({ VAPID_PUBLIC_KEY: k.publicKey }).join()).toMatch(/half configured/);
    expect(problems({ VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey }).join()).toMatch(/VAPID_SUBJECT/);
    expect(problems({ VAPID_PUBLIC_KEY: 'short', VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'mailto:a@b.in' }).join()).toMatch(/VAPID_PUBLIC_KEY/);
    expect(problems({ VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: 'ops@boli.in' }).join()).toMatch(
      /mailto/,
    );
  });
});

// ------------------------------------------------------------------ device ids
describe('device ids (wave 2 F)', () => {
  it('accepts UUID-like tokens only', () => {
    const id = randomUUID();
    expect(parseDeviceId(id)).toBe(id);
    expect(parseDeviceId(id.toUpperCase())).toBe(id);
    expect(parseDeviceId([id])).toBe(id);
    for (const bad of [undefined, null, 42, '', 'short', 'x'.repeat(65), "'; DROP TABLE users; --", '<script>']) {
      expect(parseDeviceId(bad)).toBeNull();
    }
  });

  it('records the device on login (X-Device-Id) and on socket connect, and passes it to the engine with bids', async () => {
    const io = new FakeIo();
    const a = await makeApp({}, { io: io as any, autoTimers: false });
    try {
      const device = randomUUID();
      const r = await a.call('POST', '/api/auth/otp/request', null, { phone: '9000000002' });
      expect(r.status).toBe(200);
      const v = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9000000002', code: '123456' }, {
        headers: { 'x-device-id': device },
        remoteAddress: '203.0.113.7',
      });
      expect(v.status).toBe(200);
      const rohanId = await a.userId('rohan_hw');
      await tick(20); // fire-and-forget write
      const row = async () => (await a.db.query('SELECT * FROM user_devices WHERE user_id = $1 AND device_id = $2', [rohanId, device])).rows[0];
      expect(await row()).toMatchObject({ first_ip: '203.0.113.7', last_ip: '203.0.113.7' });
      const firstSeen = new Date((await row()).first_seen).getTime();

      // A junk header records nothing (and never fails the login).
      const junk = await a.call('POST', '/api/auth/otp/request', null, { phone: '9000000003' });
      expect(junk.status).toBe(200);
      expect((await a.call('POST', '/api/auth/otp/verify', null, { phone: '9000000003', code: '123456' }, { headers: { 'x-device-id': 'nope' } })).status).toBe(
        200,
      );

      // Socket connect with the same device: last_seen moves, first_ip stays.
      await tick(5);
      const sock = await io.connect(v.body.token, { deviceId: device });
      await tick(20);
      const after = await row();
      expect(after.first_ip).toBe('203.0.113.7');
      expect(new Date(after.last_seen).getTime()).toBeGreaterThanOrEqual(firstSeen);
      expect((await a.db.query('SELECT COUNT(*)::int AS n FROM user_devices')).rows[0].n).toBe(1);

      // Bids, Buy Now and auto-bids carry the device id to the engine (stored in bids.device_id).
      const spy = vi.spyOn(a.ctx.engine, 'placeBid').mockResolvedValue({} as any);
      const lotId = randomUUID();
      const out = await sock.send('bid:place', { lotId, amount: 100, requestId: randomUUID() });
      expect(out.ok).toBe(true);
      expect(spy.mock.calls[0][3]).toMatchObject({ deviceId: device, requestId: expect.any(String) });
      const auto = vi.spyOn(a.ctx.engine, 'setAutoBid').mockResolvedValue(null);
      await sock.send('autobid:set', { lotId, maxPaise: 500 });
      expect(auto.mock.calls[0][3]).toMatchObject({ deviceId: device });
    } finally {
      await a.close();
    }
  });
});

// ------------------------------------------------------------------ myBundle
describe('myBundle: the real cost of a bid (wave 2 C)', () => {
  it('is null for guests and before the first win, then counts the parcel in the show page and the join ack', async () => {
    const io = new FakeIo();
    const a = await makeApp({}, { io: io as any, autoTimers: false });
    try {
      const rohan = await a.login('9000000002');
      const rohanId = await a.userId('rohan_hw');
      const sellerId = await a.userId('diecast_dada');
      const show = (await a.db.query('SELECT id, shipping_fee_paise FROM shows WHERE seller_id=$1', [sellerId])).rows[0];
      const lots = (await a.db.query('SELECT id, type, buy_now_price_paise FROM lots WHERE show_id=$1 ORDER BY position', [show.id])).rows;
      await goLive(a.ctx, sellerId, show.id);

      const guestView = await a.call('GET', `/api/shows/${show.id}`);
      expect(guestView.body.myBundle).toBeNull();
      const before = await a.call('GET', `/api/shows/${show.id}`, rohan);
      expect(before.body).toMatchObject({ myBundle: null, shippingFeePaise: show.shipping_fee_paise });

      const sock = await io.connect(rohan);
      expect((await sock.send('show:join', { showId: show.id })).data.myBundle).toBeNull();

      const auction = lots.find((l) => l.type !== 'buy_now');
      await a.ctx.engine.startLot(sellerId, auction.id);
      await a.ctx.engine.placeBid(rohanId, auction.id, 150_00, { requestId: randomUUID() });
      const won = (await a.ctx.engine.finalizeNow(auction.id)) as { orderId: string };
      expect(won.orderId).toBeTruthy();

      const pack = lots.find((l) => l.type === 'buy_now');
      await a.ctx.engine.buyNow(rohanId, pack.id, 1, pack.buy_now_price_paise, { requestId: randomUUID() });

      const expected = {
        orderId: won.orderId,
        itemCount: 2,
        itemsTotalPaise: 150_00 + pack.buy_now_price_paise,
        shippingPaid: true,
        status: 'paid',
        open: true,
      };
      expect((await a.call('GET', `/api/shows/${show.id}`, rohan)).body.myBundle).toEqual(expected);
      const sock2 = await io.connect(rohan);
      expect((await sock2.send('show:join', { showId: show.id })).data.myBundle).toEqual(expected);
      // Someone else's bundle is never shown.
      const priya = await a.login('9000000003');
      expect((await a.call('GET', `/api/shows/${show.id}`, priya)).body.myBundle).toBeNull();
    } finally {
      await a.close();
    }
  });
});

// ------------------------------------------------------------------ report this show
describe('POST /api/shows/:id/report (wave 2 F)', () => {
  let a: Awaited<ReturnType<typeof makeApp>>;
  let showId: string;
  beforeEach(async () => {
    a = await makeApp();
    const sellerId = await a.userId('diecast_dada');
    showId = (await a.db.query('SELECT id FROM shows WHERE seller_id=$1 LIMIT 1', [sellerId])).rows[0].id;
  });
  afterEach(async () => {
    await a.close();
  });

  it('needs a login, a known show and a valid reason; sellers cannot report themselves', async () => {
    expect((await a.call('POST', `/api/shows/${showId}/report`, null, { reason: 'abuse' })).status).toBe(401);
    const rohan = await a.login('9000000002');
    expect((await a.call('POST', `/api/shows/${randomUUID()}/report`, rohan, { reason: 'abuse' })).status).toBe(404);
    expect((await a.call('POST', `/api/shows/not-a-uuid/report`, rohan, { reason: 'abuse' })).status).toBe(404);
    const bad = await a.call('POST', `/api/shows/${showId}/report`, rohan, { reason: 'spam' });
    expect(bad).toMatchObject({ status: 400, body: { code: 'VALIDATION' } });
    const other = await a.call('POST', `/api/shows/${showId}/report`, rohan, { reason: 'other', details: ' ' });
    expect(other.status).toBe(400);
    expect(other.body.error).toMatch(/details/);
    const tooLong = await a.call('POST', `/api/shows/${showId}/report`, rohan, { reason: 'abuse', details: 'x'.repeat(1001) });
    expect(tooLong.status).toBe(400);
    const dada = await a.login('9000000001');
    expect((await a.call('POST', `/api/shows/${showId}/report`, dada, { reason: 'abuse' })).body.code).toBe('OWN_SHOW');
  });

  it('stores the report, answers a repeat with the same report, and limits each account to 5 an hour', async () => {
    const rohan = await a.login('9000000002');
    const rohanId = await a.userId('rohan_hw');
    const first = await a.call('POST', `/api/shows/${showId}/report`, rohan, { reason: 'fake_bidding', details: '  Same two accounts keep bidding  ' });
    expect(first).toMatchObject({ status: 201, body: { ok: true, duplicate: false } });
    const row = (await a.db.query('SELECT * FROM reports WHERE id = $1', [first.body.id])).rows[0];
    expect(row).toMatchObject({ show_id: showId, reporter_id: rohanId, reason: 'fake_bidding', details: 'Same two accounts keep bidding', status: 'open' });

    const again = await a.call('POST', `/api/shows/${showId}/report`, rohan, { reason: 'fake_bidding' });
    expect(again).toMatchObject({ status: 200, body: { id: first.body.id, duplicate: true } });

    // Parallel requests (all different show + reason pairs) can't slip past the hourly limit.
    const shows = (await a.db.query('SELECT id FROM shows ORDER BY id = $1 DESC', [showId])).rows.map((r) => r.id);
    const pairs = shows
      .flatMap((id) => (['counterfeit', 'abuse', 'misleading', 'other', 'fake_bidding'] as const).map((reason) => ({ id, reason })))
      .filter((p) => !(p.id === showId && p.reason === 'fake_bidding'))
      .slice(0, 6);
    expect(pairs).toHaveLength(6);
    const results = await Promise.all(
      pairs.map(({ id, reason }, i) => a.call('POST', `/api/shows/${id}/report`, rohan, { reason, details: `Report number ${i}` })),
    );
    const created = results.filter((r) => r.status === 201).length;
    const limited = results.filter((r) => r.status === 429);
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM reports WHERE reporter_id = $1', [rohanId])).rows[0].n).toBe(REPORTS_PER_HOUR);
    expect(created + 1).toBe(REPORTS_PER_HOUR);
    expect(limited).toHaveLength(6 - created);
    expect(limited[0].body.code).toBe('RATE_LIMITED');
    expect(Number(limited[0].headers['retry-after'])).toBeGreaterThan(0);
  });

  it('alerts every admin once when three different viewers report the same show', async () => {
    const admin = await a.userId('boli_admin');
    const alerts = async () =>
      (await a.db.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND kind = 'ops_alert' AND title LIKE 'Show reported%'`, [admin]))
        .rows[0].n;
    for (const phone of ['9000000002', '9000000003']) {
      expect((await a.call('POST', `/api/shows/${showId}/report`, await a.login(phone), { reason: 'counterfeit' })).status).toBe(201);
    }
    expect(await alerts()).toBe(0);
    expect((await a.call('POST', `/api/shows/${showId}/report`, await a.login('9000000004'), { reason: 'misleading' })).status).toBe(201);
    expect(await alerts()).toBe(1);
    expect((await a.call('POST', `/api/shows/${showId}/report`, await a.login('9999999999'), { reason: 'abuse' })).status).toBe(201);
    expect(await alerts()).toBe(1);
  });
});

// ------------------------------------------------------------------ web push
describe('web push service (wave 2 G)', () => {
  it('only accepts endpoints of real browser push services', () => {
    for (const ok of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://wns2-pn1p.notify.windows.com/w/?token=abc',
      'https://web.push.apple.com/QAbc',
    ]) {
      expect(isPushEndpoint(ok)).toBe(true);
    }
    for (const bad of [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/x',
      'https://fcm.googleapis.com.evil.in/x',
      'https://evilfcm.googleapis.com/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      `https://fcm.googleapis.com/${'a'.repeat(1100)}`,
      'not a url',
      42,
    ]) {
      expect(isPushEndpoint(bad)).toBe(false);
    }
  });

  it('builds payloads the web-push library accepts (encryption, VAPID, TTL, urgency, topic)', () => {
    const v = vapid();
    const payload = buildPayload({ title: 'x'.repeat(300), body: 'b', link: '//evil.example', tag: 'outbid:lot-1', kind: 'outbid' }, 1);
    expect(payload).toMatchObject({ url: '/', link: '/', tag: 'outbid:lot-1', kind: 'outbid', icon: '/icon-192.png', ts: 1 });
    expect(payload.title.length).toBeLessThanOrEqual(120);
    const details = webpush.generateRequestDetails(subscription(), JSON.stringify(payload), {
      TTL: 120,
      urgency: 'high',
      topic: 'q3J4m0T2b9r6sLhKZ8Xb1A2c3d4e5f6g',
      vapidDetails: v,
    });
    expect(details.headers).toMatchObject({ TTL: 120, Urgency: 'high', Topic: 'q3J4m0T2b9r6sLhKZ8Xb1A2c3d4e5f6g' });
    expect(String(details.headers.Authorization)).toMatch(/^vapid t=/);
  });

  it('is a no-op without VAPID keys and through a Ctx without a push service', async () => {
    const off = new PushService({ db: { query: vi.fn() } as any, config: {} });
    expect(off.enabled).toBe(false);
    off.enqueue('u1', { title: 't' });
    await off.idle();
    expect(await off.send('u1', { title: 't' })).toEqual({ sent: 0, failed: 0, removed: 0 });
    expect(await sendPush({}, ['u1'], { title: 't' })).toEqual({ sent: 0, failed: 0, removed: 0 });
  });

  it('pushHook pushes show-live/won/shipped notifications once each, and outbid only to users with no socket', async () => {
    const enqueue = vi.fn();
    const push = { enabled: true, enqueue } as unknown as PushService;
    const online = new Set(['on']);
    const hook = pushHook(push, (u) => online.has(u));
    const n = (kind: string, id = randomUUID()) => ({ id, kind, title: `T ${kind}`, body: 'B', link: '/x', showId: 's1', lotId: 'l1' });
    const live = n('show_live');
    hook('u1', 'notify', live);
    hook('u1', 'notify', live); // the same notification pushed again (re-push after a late commit)
    hook('u1', 'notify', n('won'));
    hook('u1', 'notify', n('shipped'));
    hook('u1', 'notify', n('withdrawal_paid'));
    hook('u1', 'lot:bid', { price: 1 });
    hook('on', 'outbid', { lotId: 'l1', showId: 's1', title: 'Camaro', price: 1100 });
    hook('off', 'outbid', { lotId: 'l1', showId: 's1', title: 'Camaro', price: 1100 });
    hook('off', 'outbid', null);
    expect(enqueue.mock.calls.map(([u, m]) => [u, m.kind])).toEqual([
      ['u1', 'show_live'],
      ['u1', 'won'],
      ['u1', 'shipped'],
      ['off', 'outbid'],
    ]);
    expect(enqueue.mock.calls[3][1]).toMatchObject({ link: '/show/s1', tag: 'outbid:l1', urgency: 'high', body: expect.stringContaining('₹11') });
  });
});

describe('web push end to end (wave 2 G)', () => {
  let a: Awaited<ReturnType<typeof makeApp>>;
  let io: FakeIo;
  let deliveries: ReturnType<typeof fakeTransport>;
  let status: Map<string, number>;
  let v: WebPushConfig;

  beforeEach(async () => {
    io = new FakeIo();
    status = new Map();
    deliveries = fakeTransport((e) => status.get(e) ?? 201);
    v = vapid();
    a = await makeApp({ webPush: v }, { io: io as any, autoTimers: false, pushTransport: deliveries.transport });
  });
  afterEach(async () => {
    await a.close();
  });

  /** Lets fire-and-forget work (go-live notifications) run, then waits for the pushes it queued. */
  const settle = async () => {
    await tick(50);
    await a.ctx.push!.idle();
  };
  const subscribe = async (token: string, sub = subscription()) => {
    const r = await a.call('POST', '/api/me/push-subscriptions', token, sub);
    expect(r.status).toBe(200);
    return sub;
  };

  it('serves the public key and manages subscriptions', async () => {
    expect((await a.call('GET', '/api/push/key')).body).toEqual({ enabled: true, publicKey: v.publicKey });
    const rohan = await a.login('9000000002');
    const rohanId = await a.userId('rohan_hw');
    expect((await a.call('POST', '/api/me/push-subscriptions', null, subscription())).status).toBe(401);
    const sub = await subscribe(rohan);
    // Idempotent; also accepts the {subscription} wrapper.
    expect((await a.call('POST', '/api/me/push-subscriptions', rohan, { subscription: sub })).status).toBe(200);
    expect((await a.call('GET', '/api/me/push-subscriptions', rohan)).body).toEqual({ enabled: true, count: 1 });

    const ssrf = { ...subscription(), endpoint: 'https://169.254.169.254/latest' };
    expect((await a.call('POST', '/api/me/push-subscriptions', rohan, ssrf)).status).toBe(400);
    expect((await a.call('POST', '/api/me/push-subscriptions', rohan, { ...sub, keys: { p256dh: 'a b', auth: 'x' } })).status).toBe(400);

    // The same browser signing in as someone else takes the subscription along.
    const priya = await a.login('9000000003');
    await subscribe(priya, sub);
    expect((await a.db.query('SELECT user_id FROM push_subscriptions WHERE endpoint = $1', [sub.endpoint])).rows).toEqual([
      { user_id: await a.userId('priya_cards') },
    ]);

    // At most MAX_SUBSCRIPTIONS_PER_USER browsers per account: the oldest goes.
    const subs = [];
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_USER + 2; i++) {
      subs.push(await subscribe(rohan));
      await a.db.query(`UPDATE push_subscriptions SET created_at = now() - ($2::int * interval '1 minute') WHERE endpoint = $1`, [
        subs[i].endpoint,
        100 - i,
      ]);
    }
    const kept = (await a.db.query('SELECT endpoint FROM push_subscriptions WHERE user_id = $1', [rohanId])).rows.map((r) => r.endpoint);
    expect(kept).toHaveLength(MAX_SUBSCRIPTIONS_PER_USER);
    expect(kept).not.toContain(subs[0].endpoint);
    expect(kept).toContain(subs.at(-1)!.endpoint);

    // Off for one browser, then for all.
    expect((await a.call('DELETE', '/api/me/push-subscriptions', rohan, { endpoint: subs.at(-1)!.endpoint })).body).toEqual({ ok: true, removed: 1 });
    expect((await a.call('DELETE', '/api/me/push-subscriptions', rohan, { endpoint: sub.endpoint })).body.removed).toBe(0); // priya's now
    expect((await a.call('DELETE', '/api/me/push-subscriptions', rohan)).body.removed).toBe(MAX_SUBSCRIPTIONS_PER_USER - 1);
    expect((await a.call('GET', '/api/me/push-subscriptions', rohan)).body.count).toBe(0);
  });

  it('pushes "LIVE now" to followers, "You won" and "shipped" to the buyer, and outbid only when the app is closed', async () => {
    const rohan = await a.login('9000000002');
    const priya = await a.login('9000000003');
    const rohanId = await a.userId('rohan_hw');
    const priyaId = await a.userId('priya_cards');
    const rohanSub = await subscribe(rohan);
    const priyaSub = await subscribe(priya);
    const sellerId = await a.userId('diecast_dada');
    const show = (await a.db.query('SELECT id, title FROM shows WHERE seller_id=$1', [sellerId])).rows[0];
    const lot = (await a.db.query(`SELECT id, title FROM lots WHERE show_id=$1 AND type <> 'buy_now' ORDER BY position LIMIT 1`, [show.id])).rows[0];

    // card_wali follows nobody: her subscription must not hear about Diecast Dada.
    const sana = await subscribe(await a.login('9000000004'));
    await goLive(a.ctx, sellerId, show.id);
    await settle();
    // rohan and priya follow Diecast Dada.
    expect(deliveries.sent.map((d) => [d.endpoint, d.payload.kind]).sort()).toEqual(
      [[rohanSub.endpoint, 'show_live'], [priyaSub.endpoint, 'show_live']].sort(),
    );
    expect(deliveries.sent.map((d) => d.endpoint)).not.toContain(sana.endpoint);
    expect(deliveries.sent[0].payload).toMatchObject({ title: 'Diecast Dada is LIVE now', body: show.title, url: `/show/${show.id}` });
    expect(deliveries.sent[0].options).toMatchObject({ urgency: 'high', vapidDetails: v });
    deliveries.sent.length = 0;

    // Outbid: rohan has the app open (socket connected), priya doesn't.
    const rohanSock = await io.connect(rohan);
    await a.ctx.engine.startLot(sellerId, lot.id);
    await a.ctx.engine.placeBid(priyaId, lot.id, 100, { requestId: randomUUID() });
    await a.ctx.engine.placeBid(rohanId, lot.id, 1100, { requestId: randomUUID() });
    await settle();
    expect(deliveries.sent.map((d) => [d.endpoint, d.payload.kind])).toEqual([[priyaSub.endpoint, 'outbid']]);
    expect(deliveries.sent[0].payload).toMatchObject({ title: 'You’ve been outbid', url: `/show/${show.id}` });
    expect(deliveries.sent[0].options.topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    deliveries.sent.length = 0;
    rohanSock.disconnect();
    await tick(a.ctx.config.rules.bidThrottleMs + 50);
    await a.ctx.engine.placeBid(priyaId, lot.id, 2100, { requestId: randomUUID() });
    await settle();
    expect(deliveries.sent.map((d) => [d.endpoint, d.payload.kind])).toEqual([[rohanSub.endpoint, 'outbid']]);
    deliveries.sent.length = 0;

    // Won.
    const won = (await a.ctx.engine.finalizeNow(lot.id)) as { orderId: string };
    await settle();
    expect(deliveries.sent.map((d) => [d.endpoint, d.payload.kind])).toEqual([[priyaSub.endpoint, 'won']]);
    expect(deliveries.sent[0].payload).toMatchObject({ url: `/orders/${won.orderId}`, title: expect.stringContaining(lot.title) });
    deliveries.sent.length = 0;

    // Shipped (after the show ends).
    await endShow(a.ctx, sellerId, show.id);
    const dada = await a.login('9000000001');
    const ship = await a.call('POST', `/api/seller/orders/${won.orderId}/ship`, dada, { carrier: 'Delhivery', trackingNumber: 'DL123456789IN' });
    expect([ship.status, ship.body?.code]).toEqual([200, undefined]);
    await settle();
    expect(deliveries.sent.map((d) => [d.endpoint, d.payload.kind])).toEqual([[priyaSub.endpoint, 'shipped']]);
    expect(deliveries.sent[0].payload).toMatchObject({ url: `/orders/${won.orderId}`, body: expect.stringContaining('Delhivery') });
    expect((await a.db.query('SELECT last_used_at FROM push_subscriptions WHERE endpoint = $1', [priyaSub.endpoint])).rows[0].last_used_at).not.toBeNull();
  });

  it('drops subscriptions the push service says are gone (404/410), keeps them on other errors, and skips banned users', async () => {
    const rohan = await a.login('9000000002');
    const rohanId = await a.userId('rohan_hw');
    const gone = await subscribe(rohan);
    const expired = await subscribe(rohan);
    const flaky = await subscribe(rohan);
    const fine = await subscribe(rohan);
    status.set(gone.endpoint, 410).set(expired.endpoint, 404).set(flaky.endpoint, 500);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await sendPush(a.ctx, rohanId, { title: 'Starts in 15 minutes', link: '/show/x', kind: 'show_starting' });
      expect(result).toEqual({ sent: 1, failed: 1, removed: 2 });
    } finally {
      errors.mockRestore();
    }
    const left = (await a.db.query('SELECT endpoint FROM push_subscriptions WHERE user_id = $1', [rohanId])).rows.map((r) => r.endpoint);
    expect(left.sort()).toEqual([flaky.endpoint, fine.endpoint].sort());

    await a.db.query('UPDATE users SET banned = TRUE WHERE id = $1', [rohanId]);
    deliveries.sent.length = 0;
    expect(await sendPush(a.ctx, [rohanId, rohanId], { title: 'x' })).toEqual({ sent: 0, failed: 0, removed: 0 });
    expect(deliveries.sent).toHaveLength(0);
  });

  it('never blocks the request or transaction that triggered it', async () => {
    const hanging = new PushService({
      db: a.db,
      config: { webPush: v },
      transport: () => new Promise(() => undefined), // a push service that never answers
    });
    const rohan = await a.login('9000000002');
    await subscribe(rohan);
    const sellerId = await a.userId('diecast_dada');
    const show = (await a.db.query('SELECT id, seller_id, title FROM shows WHERE seller_id=$1', [sellerId])).rows[0];
    const ctx = { ...a.ctx, push: hanging };
    const emit = { toShow: () => undefined, toUser: pushHook(hanging, () => false) };
    const started = Date.now();
    const told = await notifyShowLive(a.db, emit, show, 'Diecast Dada');
    expect(told).toBe(2); // rohan and priya follow the seller
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(ctx.push.enabled).toBe(true);
    hanging.stop();
  });
});

// ------------------------------------------------------------------ live reactions
describe('live reactions (wave 2 H)', () => {
  let rt: Awaited<ReturnType<typeof makeRealtime>>;
  let showId: string;
  beforeEach(async () => {
    rt = await makeRealtime();
    const sellerId = await rt.userId('diecast_dada');
    showId = (await rt.db.query('SELECT id FROM shows WHERE seller_id=$1', [sellerId])).rows[0].id;
    await goLive(rt.ctx, sellerId, showId);
  });
  afterEach(async () => {
    await rt.close();
  });

  it('accepts the five emoji from people in the room, one per second each, and broadcasts aggregated counts', async () => {
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    const priya = await rt.io.connect(await rt.tokenFor('priya_cards'));
    const guest = await rt.io.connect();
    const outsider = await rt.io.connect(await rt.tokenFor('card_wali'));

    expect(await outsider.send('reaction', { showId, emoji: '🔥' })).toMatchObject({ ok: false, code: 'NOT_JOINED' });
    for (const s of [rohan, priya, guest]) expect((await s.send('show:join', { showId })).ok).toBe(true);

    expect(await rohan.send('reaction', { showId, emoji: '💩' })).toMatchObject({ ok: false, code: 'BAD_INPUT' });
    expect(await rohan.send('reaction', { showId, emoji: '🔥' })).toEqual({ ok: true });
    expect(await rohan.send('reaction', { showId, emoji: '😍' })).toMatchObject({ ok: false, code: 'TOO_FAST' });
    expect(await priya.send('reaction', { showId, emoji: '🔥' })).toEqual({ ok: true });
    expect(await guest.send('reaction', { showId, emoji: '👏' })).toEqual({ ok: true });
    expect(rohan.of('reactions')).toHaveLength(0); // not yet: aggregated

    await tick(REACTION_FLUSH_MS + 100);
    expect(rohan.of('reactions')).toEqual([{ showId, counts: { '🔥': 2, '👏': 1 } }]);
    expect(guest.of('reactions')).toHaveLength(1);
    expect(outsider.of('reactions')).toHaveLength(0);

    // A second later the same person may react again; a quiet show sends nothing.
    await tick(1_000 - REACTION_FLUSH_MS);
    expect(await rohan.send('reaction', { showId, emoji: '💸' })).toEqual({ ok: true });
    await tick(REACTION_FLUSH_MS + 100);
    expect(rohan.of('reactions').at(-1)).toEqual({ showId, counts: { '💸': 1 } });
    await tick(REACTION_FLUSH_MS + 100);
    expect(rohan.of('reactions')).toHaveLength(2);
  });

  it('frantic tapping never uses up the budget a bid needs, and banned users cannot react', async () => {
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    await rohan.send('show:join', { showId });
    const results = await Promise.all(Array.from({ length: 40 }, () => rohan.send('reaction', { showId, emoji: '🔥' })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.some((r) => r.code === 'TOO_FAST')).toBe(true);
    // The bid is refused for its own reason (no live lot), not RATE_LIMITED.
    const lotId = (await rt.db.query('SELECT id FROM lots WHERE show_id = $1 ORDER BY position LIMIT 1', [showId])).rows[0].id;
    const bid = await rohan.send('bid:place', { lotId, amount: 100, requestId: randomUUID() });
    expect(bid.code).not.toBe('RATE_LIMITED');

    await rt.db.query(`UPDATE users SET banned = TRUE WHERE handle = 'priya_cards'`);
    const priyaToken = await rt.tokenFor('priya_cards');
    const priya = await rt.io.connect(priyaToken);
    await priya.send('show:join', { showId });
    expect(await priya.send('reaction', { showId, emoji: '🔥' })).toMatchObject({ ok: false, code: 'BANNED' });
  });
});
