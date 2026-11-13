// Real-time handlers (protocol v2: join, bid, chat, Buy Now, clock sync, viewers) exercised through an
// in-memory Socket.IO stand-in, plus the hardening around them: hostile packets, revoked tokens,
// bans reaching open sockets, rate limits and idempotent retries.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goLive } from '../src/services/shows.ts';
import { makeRealtime } from './realtime-harness.ts';

type RT = Awaited<ReturnType<typeof makeRealtime>>;
const tick = (ms = 0) => new Promise((res) => setTimeout(res, ms));

describe('realtime socket handlers', () => {
  let rt: RT;
  let showId: string;
  let lots: any[];
  let sellerId: string;

  beforeEach(async () => {
    rt = await makeRealtime();
    sellerId = await rt.userId('diecast_dada');
    showId = (await rt.db.query(`SELECT id FROM shows WHERE seller_id=$1`, [sellerId])).rows[0].id;
    lots = (await rt.db.query('SELECT id, title, type, buy_now_price_paise FROM lots WHERE show_id=$1 ORDER BY position', [showId])).rows;
    await goLive(rt.ctx, sellerId, showId);
  });
  afterEach(async () => {
    await rt.close();
  });

  const camaro = () => lots.find((l) => l.title.includes('Camaro'));
  const bid = (amount: number, lotId = camaro().id, requestId = randomUUID()) => ({ lotId, amount, requestId });

  it('lets guests watch but not bid or chat', async () => {
    const guest = await rt.io.connect();
    const join = await guest.send('show:join', { showId });
    expect(join.ok).toBe(true);
    expect(join.data).toMatchObject({ status: 'live', viewers: 1 });
    expect(Array.isArray(join.data.chat)).toBe(true);
    expect(typeof join.data.serverNow).toBe('number');
    await rt.engine.startLot(sellerId, camaro().id);
    expect((await guest.send('bid:place', bid(100))).code).toBe('UNAUTHENTICATED');
    expect((await guest.send('chat:send', { showId, text: 'hi' })).code).toBe('UNAUTHENTICATED');
    expect(guest.of('lot:started')).toHaveLength(1);
  });

  it('broadcasts accepted bids to everyone in the room and rejects bad ones', async () => {
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    const priya = await rt.io.connect(await rt.tokenFor('priya_cards'));
    await rohan.send('show:join', { showId });
    await priya.send('show:join', { showId });
    await rt.engine.startLot(sellerId, camaro().id);

    const ok = await rohan.send('bid:place', bid(100));
    expect(ok.ok).toBe(true);
    expect(priya.of('lot:bid').at(-1)).toMatchObject({ price: 100, highBidder: { handle: 'rohan_hw' } });
    const low = await priya.send('bid:place', bid(100));
    expect(low).toMatchObject({ ok: false, code: 'TOO_LOW' });
    expect(low.extra.minNextBid).toBe(1100);
    expect(await priya.send('bid:place', { ...bid(100), amount: 'abc' })).toMatchObject({ ok: false, code: 'BAD_INPUT' });
    expect(await priya.send('bid:place', { lotId: camaro().id, amount: 1100 })).toMatchObject({ ok: false, code: 'BAD_INPUT' }); // no requestId
    await tick(rt.ctx.config.rules.bidThrottleMs + 50);
    // personal outbid alert goes only to the outbid user
    expect((await priya.send('bid:place', bid(1100))).ok).toBe(true);
    expect(rohan.of('outbid')).toHaveLength(1);
    expect(rohan.of('outbid')[0]).toMatchObject({ lotId: camaro().id, price: 1100, showId });
    expect(priya.of('outbid')).toHaveLength(0);
  });

  it('replays a retried bid (same requestId) instead of bidding twice', async () => {
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    await rohan.send('show:join', { showId });
    await rt.engine.startLot(sellerId, camaro().id);
    const tap = bid(100);
    const [a, b] = await Promise.all([rohan.send('bid:place', tap), rohan.send('bid:place', tap)]);
    const c = await rohan.send('bid:place', tap);
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, true]);
    expect(b.data).toEqual(a.data);
    expect(c.data).toEqual(a.data);
    const { rows } = await rt.db.query('SELECT COUNT(*)::int AS n FROM bids WHERE lot_id=$1', [camaro().id]);
    expect(rows[0].n).toBe(1);
  });

  it('moderates chat, enforces join, throttle and host mutes', async () => {
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    expect((await rohan.send('chat:send', { showId, text: 'hello' })).code).toBe('NOT_JOINED');
    await rohan.send('show:join', { showId });
    const r = await rohan.send('chat:send', { showId, text: 'call me on +91 98765 43210' });
    expect(r.ok).toBe(true);
    expect(r.data.text).not.toMatch(/9876|43210/);
    expect((await rohan.send('chat:send', { showId, text: 'again' })).code).toBe('TOO_FAST');
    const rohanId = await rt.userId('rohan_hw');
    await rt.db.query('INSERT INTO show_mutes (show_id, user_id) VALUES ($1,$2)', [showId, rohanId]);
    await tick(rt.ctx.config.rules.chatThrottleMs + 50);
    expect((await rohan.send('chat:send', { showId, text: 'muted?' })).code).toBe('MUTED');
  });

  it('sells Buy Now items over the socket, announces once and never double-charges a retry', async () => {
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    await rohan.send('show:join', { showId });
    const pack = lots.find((l) => l.type === 'buy_now');
    const tap = { lotId: pack.id, qty: 1, expectedPricePaise: pack.buy_now_price_paise, requestId: randomUUID() };
    const r = await rohan.send('buynow:purchase', tap);
    expect(r.ok).toBe(true);
    const again = await rohan.send('buynow:purchase', tap); // e.g. resent after a reconnect
    expect(again).toEqual(r);
    // The announcement goes out after the ack (a chat hiccup must not fail a purchase), so on a networked Postgres it
    // can land a little later: wait for it, then make sure the retry didn't add a second one.
    const announced = () => rohan.of('chat:message').filter((m: any) => m.system && m.text.includes('Buy Now'));
    for (const end = Date.now() + 5000; !announced().length && Date.now() < end; ) await tick(10);
    await tick(100);
    expect(rohan.of('buynow:update').at(-1)).toMatchObject({ lotId: pack.id, remaining: 9 });
    expect(announced()).toHaveLength(1);
    const { rows } = await rt.db.query('SELECT quantity_sold FROM lots WHERE id=$1', [pack.id]);
    expect(rows[0].quantity_sold).toBe(1);
  });

  it('answers clock sync with the server time', async () => {
    const guest = await rt.io.connect();
    const before = Date.now();
    const r = await guest.send('time:sync', { t0: before });
    expect(r.ok).toBe(true);
    expect(r.data.t0).toBe(before);
    expect(r.data.serverNow).toBeGreaterThanOrEqual(before);
    expect((await guest.send('time:sync', undefined)).ok).toBe(true);
  });

  it('reports viewer counts', async () => {
    const a = await rt.io.connect();
    const b = await rt.io.connect();
    await a.send('show:join', { showId });
    await b.send('show:join', { showId });
    await tick(650);
    expect(a.of('viewers').at(-1)).toMatchObject({ showId, count: 2 });
    b.disconnect();
    await tick(650);
    expect(a.of('viewers').at(-1)).toMatchObject({ count: 1 });
  });

  it('caps how many shows one socket can watch', async () => {
    const extra: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      await rt.db.query(
        `INSERT INTO shows (id, seller_id, title, category, scheduled_at, shipping_fee_paise) VALUES ($1,$2,$3,'diecast', now() + interval '1 day', 7900)`,
        [id, sellerId, `Extra ${i}`],
      );
      extra.push(id);
    }
    const s = await rt.io.connect();
    for (const id of [showId, ...extra]) expect((await s.send('show:join', { showId: id })).ok).toBe(true);
    expect(rt.ctx.viewerCount(showId)).toBe(0); // the oldest was left to make room
    expect(extra.map((id) => rt.ctx.viewerCount(id))).toEqual([1, 1, 1]);
  });
});

describe('realtime hardening (REALTIME-1, FLOWS-11, REALTIME-10, SECURITY-12)', () => {
  let rt: RT;
  let showId: string;
  let sellerId: string;
  let lotId: string;

  beforeEach(async () => {
    rt = await makeRealtime({ rules: { ...(await import('../src/config.ts')).loadConfig({}).rules, socketEventsPerWindow: 8, socketWindowMs: 60_000 } });
    sellerId = await rt.userId('diecast_dada');
    showId = (await rt.db.query(`SELECT id FROM shows WHERE seller_id=$1`, [sellerId])).rows[0].id;
    lotId = (await rt.db.query(`SELECT id FROM lots WHERE show_id=$1 AND title LIKE '%Camaro%'`, [showId])).rows[0].id;
    await goLive(rt.ctx, sellerId, showId);
  });
  afterEach(async () => {
    await rt.close();
  });

  it('survives hostile packets: non-function acks, missing acks, garbage payloads', async () => {
    const guest = await rt.io.connect();
    const user = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    const events = ['show:join', 'show:leave', 'time:sync', 'bid:place', 'buynow:purchase', 'autobid:set', 'autobid:clear', 'chat:send'];
    const payloads: unknown[] = [undefined, null, 1, 'x', {}, { showId: { toString: 1 } }, { showId }, { lotId, amount: 100, requestId: 'abcdefgh' }];
    const acks: unknown[] = [undefined, 1, 0, 'x', {}, null];
    for (const s of [guest, user]) {
      for (const ev of events) {
        for (const p of payloads) {
          for (const a of acks) expect(() => s.sendRaw(ev, p, a)).not.toThrow();
        }
      }
    }
    await tick(50); // any unhandled rejection would fail the run here
    // Valid traffic still works afterwards (the token bucket refills slowly in this suite, so use a fresh socket).
    const fresh = await rt.io.connect();
    expect((await fresh.send('show:join', { showId })).ok).toBe(true);
  });

  it('acks a successful event even when the client passed a non-function ack (no crash on the success path)', async () => {
    const s = await rt.io.connect();
    expect(() => s.sendRaw('show:join', { showId }, 1)).not.toThrow();
    await tick(20);
    expect(rt.ctx.viewerCount(showId)).toBe(1);
  });

  it('rejects malformed ids with BAD_INPUT before touching the database', async () => {
    const s = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    expect(await s.send('show:join', { showId: 'x'.repeat(5000) })).toMatchObject({ ok: false, code: 'BAD_INPUT' });
    expect(await s.send('bid:place', { lotId: 'not-a-lot', amount: 100, requestId: randomUUID() })).toMatchObject({ ok: false, code: 'BAD_INPUT' });
    expect(await s.send('chat:send', { showId, text: '' })).toMatchObject({ ok: false, code: 'BAD_INPUT' });
  });

  it('rate limits each socket and disconnects one that keeps flooding', async () => {
    const s = await rt.io.connect();
    const results = [];
    for (let i = 0; i < 12; i++) results.push(await s.send('time:sync', { t0: i }));
    expect(results.filter((r) => r.ok)).toHaveLength(8);
    expect(results.at(-1)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
    for (let i = 0; i < 80 && s.connected; i++) await s.send('time:sync', { t0: i });
    expect(s.connected).toBe(false);
  });

  it('does not crash when the auth lookup fails during the handshake', async () => {
    const token = await rt.tokenFor('rohan_hw');
    const original = rt.db.query;
    rt.db.query = (async () => {
      throw new Error('connection terminated unexpectedly');
    }) as any;
    try {
      await expect(rt.io.connect(token)).rejects.toThrow('AUTH_UNAVAILABLE');
    } finally {
      rt.db.query = original;
    }
    const again = await rt.io.connect(token);
    expect((await again.send('show:join', { showId })).ok).toBe(true);
  });

  it('silences a banned user on an already-open socket, and the ban kicks their sockets', async () => {
    const rohanId = await rt.userId('rohan_hw');
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    await rohan.send('show:join', { showId });
    expect((await rohan.send('chat:send', { showId, text: 'hello' })).ok).toBe(true);
    // Admin ban (S1b route): banned + token_version bump + ctx.disconnectUser.
    await rt.db.query('UPDATE users SET banned = TRUE WHERE id = $1', [rohanId]);
    await tick(rt.ctx.config.rules.chatThrottleMs + 50);
    expect((await rohan.send('chat:send', { showId, text: 'still here?' })).code).toBe('BANNED');
    expect((await rohan.send('bid:place', { lotId, amount: 100, requestId: randomUUID() })).code).toBe('BANNED');
    rt.ctx.disconnectUser(rohanId);
    expect(rohan.connected).toBe(false);
    expect(rt.ctx.viewerCount(showId)).toBe(0);
  });

  it('treats a revoked token (older token_version) as a guest', async () => {
    const rohanId = await rt.userId('rohan_hw');
    const oldToken = await rt.tokenFor('rohan_hw');
    await rt.db.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [rohanId]);
    const s = await rt.io.connect(oldToken);
    await s.send('show:join', { showId });
    expect((await s.send('chat:send', { showId, text: 'hi' })).code).toBe('UNAUTHENTICATED');
    const fresh = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    await fresh.send('show:join', { showId });
    expect((await fresh.send('chat:send', { showId, text: 'hi' })).ok).toBe(true);
  });

  it('refuses money-moving events while the server drains for a restart', async () => {
    const s = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    await rt.engine.startLot(sellerId, lotId);
    rt.realtime.drain();
    expect(await s.send('bid:place', { lotId, amount: 100, requestId: randomUUID() })).toMatchObject({ ok: false, code: 'UPDATING' });
  });
});

describe('join/leave ordering, viewer counts, durable Buy Now idempotency (REALTIME-12, PROD-7, PROD-17)', () => {
  let rt: RT;
  let showId: string;
  let sellerId: string;

  beforeEach(async () => {
    rt = await makeRealtime();
    sellerId = await rt.userId('diecast_dada');
    showId = (await rt.db.query(`SELECT id FROM shows WHERE seller_id=$1`, [sellerId])).rows[0].id;
    await goLive(rt.ctx, sellerId, showId);
  });
  afterEach(async () => {
    await rt.close();
  });

  it('a leave that overtakes an in-flight join wins, and the next join still works (StrictMode remount)', async () => {
    const s = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    const acks: any[] = [];
    // Mount 1 joins, its cleanup leaves before the join's DB lookup finished, mount 2 joins again.
    s.sendRaw('show:join', { showId }, (r: unknown) => acks.push(r));
    s.sendRaw('show:leave', { showId }, () => undefined);
    const second = await s.send('show:join', { showId });
    await tick(20);
    expect(acks[0]).toMatchObject({ ok: false, code: 'LEFT' }); // so the cancelled mount sends no extra leave
    expect(second.ok).toBe(true);
    expect(rt.ctx.viewerCount(showId)).toBe(1);
    expect((await s.send('chat:send', { showId, text: 'still in the room' })).ok).toBe(true);
  });

  it('ignores a stale leave that carries an older joinSeq than the latest join', async () => {
    const s = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    const first = await s.send('show:join', { showId });
    expect(typeof first.data.joinSeq).toBe('number');
    await s.send('show:leave', { showId }); // mount 1 cleanup
    const second = await s.send('show:join', { showId }); // mount 2
    expect(second.data.joinSeq).toBeGreaterThan(first.data.joinSeq);
    // Mount 1's late ack arrives after unmount and it sends a leave tagged with ITS join.
    const stale = await s.send('show:leave', { showId, joinSeq: first.data.joinSeq });
    expect(stale).toEqual({ ok: true, data: { ignored: true } });
    expect(rt.ctx.viewerCount(showId)).toBe(1);
    expect((await s.send('chat:send', { showId, text: 'not evicted' })).ok).toBe(true);
    // A leave for the current join (or without joinSeq) still leaves.
    expect((await s.send('show:leave', { showId, joinSeq: second.data.joinSeq })).ok).toBe(true);
    expect(rt.ctx.viewerCount(showId)).toBe(0);
  });

  it('replays a Buy Now from the database after a restart instead of buying twice', async () => {
    const pack = (await rt.db.query(`SELECT id, buy_now_price_paise FROM lots WHERE show_id=$1 AND type='buy_now' ORDER BY position LIMIT 1`, [showId])).rows[0];
    const tap = { lotId: pack.id, qty: 1, expectedPricePaise: pack.buy_now_price_paise, requestId: randomUUID() };
    const rohan = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    const first = await rohan.send('buynow:purchase', tap);
    expect(first.ok).toBe(true);

    // A fresh process (empty in-memory replay cache) gets the retry with the same requestId.
    const { FakeIo } = await import('./realtime-harness.ts');
    const { attachRealtime } = await import('../src/realtime/socket.ts');
    const io2 = new FakeIo();
    const restarted = attachRealtime(io2 as any, rt.ctx);
    try {
      const again = await (await io2.connect(await rt.tokenFor('rohan_hw'))).send('buynow:purchase', tap);
      expect(again).toMatchObject({ ok: true, data: { orderId: first.data.orderId, replay: true } });
      const { rows } = await rt.db.query('SELECT quantity_sold FROM lots WHERE id=$1', [pack.id]);
      expect(rows[0].quantity_sold).toBe(1);
      const items = await rt.db.query('SELECT COUNT(*)::int AS n FROM order_items WHERE lot_id=$1', [pack.id]);
      expect(items.rows[0].n).toBe(1);
    } finally {
      restarted.stop();
    }
  });

  it('logs unexpected handler errors as JSON with the socket, user and event', async () => {
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    const realQuery = rt.ctx.db.query;
    try {
      const s = await rt.io.connect(await rt.tokenFor('rohan_hw'));
      (rt.ctx.db as any).query = async () => {
        throw new Error('db exploded');
      };
      const r = await s.send('show:join', { showId });
      expect(r).toMatchObject({ ok: false, code: 'SERVER_ERROR' });
    } finally {
      (rt.ctx.db as any).query = realQuery;
      console.error = orig;
    }
    const entry = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x?.error === 'db exploded');
    expect(entry).toMatchObject({ level: 'error', scope: 'socket', event: 'show:join', user: await rt.userId('rohan_hw') });
  });
});

describe('viewer counts count people, not sockets (REALTIME-12)', () => {
  it('counts a user with several tabs once and never counts the host', async () => {
    const { FakeIo, makeApp } = await import('./realtime-harness.ts');
    const { signToken } = await import('../src/lib/auth.ts');
    const io = new FakeIo();
    const a = await makeApp({}, { io: io as any, autoTimers: false });
    try {
      const token = async (handle: string) => {
        const { rows } = await a.db.query('SELECT id, token_version FROM users WHERE handle=$1', [handle]);
        return signToken(a.ctx.config.jwtSecret, rows[0].id, rows[0].token_version);
      };
      const sellerId = await a.userId('diecast_dada');
      const showId = (await a.db.query('SELECT id FROM shows WHERE seller_id=$1', [sellerId])).rows[0].id;
      const sockets = [
        await io.connect(await token('diecast_dada')), // the host's Studio
        await io.connect(await token('diecast_dada')), // ...and "View as buyer"
        await io.connect(await token('rohan_hw')),
        await io.connect(await token('rohan_hw')), // second tab
        await io.connect(await token('priya_cards')),
        await io.connect(), // a guest
      ];
      for (const s of sockets) expect((await s.send('show:join', { showId })).ok).toBe(true);
      expect(a.ctx.viewerCount(showId)).toBe(3); // rohan, priya, the guest
      sockets[3].disconnect();
      expect(a.ctx.viewerCount(showId)).toBe(3);
      sockets[2].disconnect();
      expect(a.ctx.viewerCount(showId)).toBe(2);
    } finally {
      await a.close();
    }
  });
});
