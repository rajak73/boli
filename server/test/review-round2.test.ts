// Review round 2 (server): regression tests for the bugs fixed in docs/review-round-2-server.md.
// Each describe block names the item it proves.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import webpush from 'web-push';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type WebPushConfig } from '../src/config.ts';
import { uid } from '../src/lib/util.ts';
import { handleRazorpayEvent } from '../src/routes/wallet.ts';
import { runJobsOnce, startJobs } from '../src/services/jobs.ts';
import { completeOrder, markDelivered } from '../src/services/orders.ts';
import type { PushTransport } from '../src/services/push.ts';
import { creditTopup, walletSummary } from '../src/services/wallet.ts';
import { assertInvariants, faultDb, makeCtx, makeFixture, type Fixture } from './helpers.ts';
import { FakeIo, makeApp, makeRealtime } from './realtime-harness.ts';

const tick = (ms = 0) => new Promise((res) => setTimeout(res, ms));

const vapid = (): WebPushConfig => {
  const k = webpush.generateVAPIDKeys();
  return { publicKey: k.publicKey, privateKey: k.privateKey, subject: 'mailto:ops@boli.test' };
};
/** A browser-like subscription (valid P-256 key and auth secret) on FCM. */
const subscription = (n = randomUUID()) => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${n}`,
    expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
};

// ------------------------------------------------------------------ push after "log out of all devices"
describe('logout-all switches browser push off on every device', () => {
  let a: Awaited<ReturnType<typeof makeApp>>;
  const sent: string[] = [];
  const transport: PushTransport = async (sub) => {
    sent.push(sub.endpoint);
    return { statusCode: 201 };
  };
  beforeEach(async () => {
    sent.length = 0;
    a = await makeApp({ webPush: vapid() }, { io: new FakeIo() as any, autoTimers: false, pushTransport: transport });
  });
  afterEach(async () => {
    await a.close();
  });

  it('a lost phone stops getting pushes once the owner logs out everywhere', async () => {
    const token = await a.login('9000000002');
    const userId = await a.userId('rohan_hw');
    const lostPhone = subscription();
    const laptop = subscription();
    for (const s of [lostPhone, laptop]) expect((await a.call('POST', '/api/me/push-subscriptions', token, s)).status).toBe(200);

    // Before: a "won" notification reaches both browsers.
    a.ctx.emit.toUser(userId, 'notify', { id: randomUUID(), kind: 'won', title: 'You won Hot Wheels!', body: 'b', link: '/orders/x' });
    await a.ctx.push!.idle();
    expect(sent.sort()).toEqual([lostPhone.endpoint, laptop.endpoint].sort());

    expect((await a.call('POST', '/api/auth/logout-all', token)).status).toBe(200);
    expect((await a.db.query('SELECT 1 FROM push_subscriptions WHERE user_id = $1', [userId])).rows).toHaveLength(0);

    sent.length = 0;
    a.ctx.emit.toUser(userId, 'notify', { id: randomUUID(), kind: 'won', title: 'You won another one!', body: 'b', link: '/orders/y' });
    await tick(30);
    await a.ctx.push!.idle();
    expect(sent).toEqual([]);

    // The device still in use turns it back on after logging in again.
    const fresh = await a.login('9000000002');
    expect((await a.call('POST', '/api/me/push-subscriptions', fresh, laptop)).status).toBe(200);
    expect((await a.call('GET', '/api/me/push-subscriptions', fresh)).body).toEqual({ enabled: true, count: 1 });
  });
});

// ------------------------------------------------------------------ settlement vs a drained wallet
describe('a win is not booked against a wallet a gateway refund has drained', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
  });
  afterEach(async () => {
    try {
      await assertInvariants(f.db);
    } finally {
      await f.db.close();
    }
  });

  /** A Razorpay top-up credited to the wallet (so the refund webhook can find and reverse it). */
  async function razorpayTopup(userId: string, paise: number) {
    const id = uid();
    const orderId = `order_${id.slice(0, 12)}`;
    await f.db.query(
      `INSERT INTO topups (id, user_id, amount_paise, provider, provider_order_id) VALUES ($1,$2,$3,'razorpay',$4)`,
      [id, userId, paise, orderId],
    );
    await f.db.tx((q) => creditTopup(q, id, `pay_${id.slice(0, 12)}`));
    return { orderId, paymentId: `pay_${id.slice(0, 12)}` };
  }

  it('voids the sale (nothing charged, hold released) when the top-up behind the hold was refunded mid-lot', async () => {
    const alice = await f.addUser('alice');
    const t = await razorpayTopup(alice, 10_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(alice, lot, 100);
    expect(await walletSummary(f.db, alice)).toMatchObject({ balance: 10_000, held: 100 + 7900 });

    // Ops refund the top-up to the card from the Razorpay dashboard while Alice is the top bidder.
    await handleRazorpayEvent(makeCtx(f), {
      event: 'refund.created',
      payload: { refund: { entity: { id: 'rfnd_1', payment_id: t.paymentId, amount: 10_000 } }, payment: { entity: { order_id: t.orderId } } },
    });
    expect(await walletSummary(f.db, alice)).toMatchObject({ balance: 0, held: 8000, available: -8000 });

    const ended = await f.engine.finalizeNow(lot);
    expect(ended).toMatchObject({ result: 'cancelled', reason: 'settlement_failed' });
    expect((await f.db.query('SELECT COUNT(*)::int AS n FROM orders WHERE buyer_id = $1', [alice])).rows[0].n).toBe(0);
    // Not charged: the wallet is where the refund left it, and nothing stays reserved.
    expect(await walletSummary(f.db, alice)).toMatchObject({ balance: 0, held: 0 });
  });

  it('still books a normal fully-held win', async () => {
    const alice = await f.addUser('alice');
    await razorpayTopup(alice, 10_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(alice, lot, 100);
    expect(await f.engine.finalizeNow(lot)).toMatchObject({ result: 'sold' });
    expect(await walletSummary(f.db, alice)).toMatchObject({ balance: 10_000 - 8000, held: 0 });
  });
});

// ------------------------------------------------------------------ socket join/leave bookkeeping stays bounded
describe('a socket that joins and leaves junk show ids does not grow memory', () => {
  let rt: Awaited<ReturnType<typeof makeRealtime>>;
  beforeEach(async () => {
    rt = await makeRealtime({ rules: { ...loadConfig({ pgliteDir: 'memory://' }).rules, socketEventsPerWindow: 10_000 } });
  });
  afterEach(async () => {
    await rt.close();
  });

  const sizes = (s: { data: Record<string, any> }) => {
    const j = s.data.joinState as { leaveEpoch: Map<string, number>; latestJoin: Map<string, number>; pendingJoins: Map<string, number> };
    return { leaveEpoch: j.leaveEpoch.size, latestJoin: j.latestJoin.size, pendingJoins: j.pendingJoins.size };
  };

  it('keeps entries only for shows the socket is in', async () => {
    const s = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    for (let i = 0; i < 200; i++) {
      expect(await s.send('show:leave', { showId: randomUUID(), joinSeq: i })).toMatchObject({ ok: true });
      expect(await s.send('show:join', { showId: randomUUID() })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    }
    expect(sizes(s)).toEqual({ leaveEpoch: 0, latestJoin: 0, pendingJoins: 0 });

    // Real shows: one entry per show the socket is in; leaving (or being evicted past 3 shows) frees it.
    const sellerId = (await rt.db.query<{ seller_id: string }>('SELECT seller_id FROM shows LIMIT 1')).rows[0].seller_id;
    for (let i = 0; i < 4; i++) {
      await rt.db.query(
        `INSERT INTO shows (id, seller_id, title, category, scheduled_at, shipping_fee_paise) VALUES ($1,$2,'Extra','diecast',now(),7900)`,
        [randomUUID(), sellerId],
      );
    }
    const { rows } = await rt.db.query<{ id: string }>('SELECT id FROM shows ORDER BY created_at LIMIT 4');
    expect(rows.length).toBe(4);
    for (const r of rows) expect((await s.send('show:join', { showId: r.id })).ok).toBe(true);
    expect(sizes(s).latestJoin).toBe(3); // MAX_JOINED: the oldest was left
    const joined = await s.send('show:join', { showId: rows[3].id });
    expect(await s.send('show:leave', { showId: rows[3].id, joinSeq: joined.data.joinSeq })).toEqual({ ok: true });
    expect(sizes(s).latestJoin).toBe(2);
  });

  it('still lets a leave overtake a pending join, and ignores a stale leave (REALTIME-12)', async () => {
    const s = await rt.io.connect(await rt.tokenFor('rohan_hw'));
    const showId = (await rt.db.query<{ id: string }>('SELECT id FROM shows ORDER BY created_at LIMIT 1')).rows[0].id;
    // Leave overtakes the join it was meant to undo: the join reports LEFT and the socket is not in the room.
    const pending = s.send('show:join', { showId });
    expect(await s.send('show:leave', { showId })).toEqual({ ok: true });
    expect(await pending).toMatchObject({ ok: false, code: 'LEFT' });
    expect(rt.io.roomsMap.get(`show:${showId}`)?.has(s as any) ?? false).toBe(false);
    // A newer join, then a stale leave from an older mount: ignored, still in the room.
    const first = await s.send('show:join', { showId });
    expect(await s.send('show:leave', { showId, joinSeq: first.data.joinSeq })).toEqual({ ok: true });
    const second = await s.send('show:join', { showId });
    expect(await s.send('show:leave', { showId, joinSeq: first.data.joinSeq })).toEqual({ ok: true, data: { ignored: true } });
    expect(rt.io.roomsMap.get(`show:${showId}`)?.has(s as any)).toBe(true);
    expect(second.ok).toBe(true);
    expect(sizes(s)).toMatchObject({ latestJoin: 1, pendingJoins: 0 });
  });
});

// ------------------------------------------------------------------ undo start drops every start-time override
describe('undo start puts the lot back exactly as listed', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
  });
  afterEach(async () => {
    try {
      await assertInvariants(f.db);
    } finally {
      await f.db.close();
    }
  });

  it('restores the listed type and timer too, so the next plain start runs as listed', async () => {
    const lot = await f.addLot({ type: 'auction', start: 2_000, timer: 30 });
    // The Studio started it as a 10 s sudden-death run at ₹1, then the seller pulled it.
    await f.engine.startLot(f.sellerId, lot, { type: 'sudden_death', timerSeconds: 10, startPricePaise: 100 });
    await f.engine.cancelUnbidLot(f.sellerId, lot);
    const { rows } = await f.db.query('SELECT status, type, timer_seconds, start_price_paise FROM lots WHERE id = $1', [lot]);
    expect(rows[0]).toEqual({ status: 'pending', type: 'auction', timer_seconds: 30, start_price_paise: 2_000 });

    // "Start next" without overrides: a normal auction with anti-snipe, its own timer and price.
    const st = await f.engine.startLot(f.sellerId, lot);
    expect(st).toMatchObject({ type: 'auction', timerSeconds: 30, startPrice: 2_000 });
    await f.engine.cancelActive(f.showId);
  });
});

// ------------------------------------------------------------------ "starts in 15 minutes" after a reschedule
describe('a rescheduled show gets its "starts in 15 minutes" push again', () => {
  let a: Awaited<ReturnType<typeof makeApp>>;
  const sent: { endpoint: string; payload: any }[] = [];
  const transport: PushTransport = async (sub, payload) => {
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    return { statusCode: 201 };
  };
  beforeEach(async () => {
    sent.length = 0;
    a = await makeApp({ webPush: vapid() }, { io: new FakeIo() as any, autoTimers: false, pushTransport: transport });
  });
  afterEach(async () => {
    await a.close();
  });

  it('pushes before the new time, but a small nudge does not send a duplicate', async () => {
    const dada = await a.login('9000000001');
    const rohanId = await a.userId('rohan_hw'); // follows diecast_dada in the demo data
    await a.db.query(`UPDATE shows SET scheduled_at = now() + interval '2 days' WHERE status = 'scheduled'`);
    await a.db.query(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,'k','a')`, [
      uid(), rohanId, 'https://fcm.googleapis.com/fcm/send/rohan-phone',
    ]);
    const created = await a.call('POST', '/api/seller/shows', dada, {
      title: 'Sunday drop', category: 'diecast', scheduledAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    expect(created.status).toBe(200);
    const showId = created.body.id as string;
    const pushesFor = () => sent.filter((p) => p.payload.link === `/show/${showId}`);

    expect((await runJobsOnce(a.ctx)).showStartingPushes).toBe(1);
    expect(pushesFor()).toHaveLength(1);

    // Nudged by 5 minutes: the reminder already sent still fits, nothing is sent again.
    expect((await a.call('PATCH', `/api/seller/shows/${showId}`, dada, { scheduledAt: new Date(Date.now() + 15 * 60_000).toISOString() })).status).toBe(200);
    expect((await runJobsOnce(a.ctx)).showStartingPushes).toBe(0);

    // Moved to tonight: when tonight comes, followers are reminded again.
    expect((await a.call('PATCH', `/api/seller/shows/${showId}`, dada, { scheduledAt: new Date(Date.now() + 5 * 3_600_000).toISOString() })).status).toBe(200);
    expect((await runJobsOnce(a.ctx)).showStartingPushes).toBe(0); // not yet
    await a.db.query(`UPDATE shows SET scheduled_at = now() + interval '8 minutes' WHERE id = $1`, [showId]); // ...hours later
    expect((await runJobsOnce(a.ctx)).showStartingPushes).toBe(1);
    expect(pushesFor()).toHaveLength(2);
    expect(pushesFor()[1].payload.title).toMatch(/goes live in 8 min$/);
  });
});

// ------------------------------------------------------------------ "outbid" only for people still outbid
describe('"outbid" goes only to bidders who are still outbid after the max bids answered', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
  });
  afterEach(async () => {
    try {
      await assertInvariants(f.db);
    } finally {
      await f.db.close();
    }
  });
  const outbidFor = (userId: string) => f.emit.of('outbid').filter((e) => e.room === `user:${userId}`).map((e) => e.payload);

  it('a max bid that takes the lead straight back means no "outbid" (no false push / toast)', async () => {
    const alice = await f.addUser('alice', 100_000);
    const bob = await f.addUser('bob', 100_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.setAutoBid(alice, lot, 50_000); // alice leads at ₹1 with a ₹500 max
    f.emit.clear();

    const st = await f.engine.placeBid(bob, lot, 2_000);
    expect(st.highBidder?.id).toBe(alice); // her proxy answered at once
    expect(outbidFor(alice)).toEqual([]);
    expect(outbidFor(bob)).toEqual([{ lotId: lot, title: 'Lot 1', price: st.price, showId: f.showId }]);

    // Past her max: now she really is outbid, at the price that beat her.
    f.emit.clear();
    f.clock.advance(1_000);
    const st2 = await f.engine.placeBid(bob, lot, 60_000);
    expect(st2.highBidder?.id).toBe(bob);
    expect(outbidFor(alice)).toEqual([{ lotId: lot, title: 'Lot 1', price: 60_000, showId: f.showId }]);
    await f.engine.cancelActive(f.showId);
  });
});

// ------------------------------------------------------------------ graceful shutdown waits for a job run
describe('stopping the jobs waits for the run in progress', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
  });
  afterEach(async () => {
    await f.db.close();
  });

  it('the stop function resolves only after the current run has finished its steps', async () => {
    // An old Buy Now request id: the run's cleanup step deletes it, and that step is slow today.
    const lotId = await f.addLot({ type: 'buy_now', buyNow: 100 });
    const oldRequest = (requestId: string) =>
      f.db.query(
        `INSERT INTO purchase_requests (user_id, request_id, lot_id, qty, result, created_at)
         VALUES ($1, $2, $3, 1, '{}'::jsonb, now() - interval '30 days')`,
        [f.sellerId, requestId, lotId],
      );
    await oldRequest('req-old-123');
    const slow = faultDb(f.db);
    slow.faults.delayQuery(/DELETE FROM purchase_requests/, 300);
    const ctx = makeCtx(f, { db: slow, config: { ...f.config, jobsIntervalMs: 10 } });
    const stop = startJobs(ctx);
    await tick(80); // a run has started and is inside its steps
    const t0 = Date.now();
    await stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    // The run got to its cleanup step before stop() returned (old code: stop() returned at once, mid-run).
    expect((await f.db.query(`SELECT 1 FROM purchase_requests WHERE request_id = 'req-old-123'`)).rows).toHaveLength(0);
    // And no new run starts after stop.
    await oldRequest('req-old-456');
    await tick(60);
    expect((await f.db.query(`SELECT 1 FROM purchase_requests WHERE request_id = 'req-old-456'`)).rows).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ engine refusals carry the right HTTP status
describe('engine refusals on seller routes use the HTTP status of their kind', () => {
  let a: Awaited<ReturnType<typeof makeApp>>;
  beforeEach(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterEach(async () => {
    await a.close();
  });

  it('404 unknown lot and someone else\'s lot (round 4 B7), 409 not running; validation stays 400', async () => {
    const dada = await a.login('9000000001');
    const cardWali = await a.login('9000000004');
    const cardWaliId = await a.userId('card_wali');
    expect((await a.db.query('SELECT status FROM sellers WHERE user_id = $1', [cardWaliId])).rows[0]?.status).toBe('approved');
    const { rows } = await a.db.query(
      `SELECT l.id FROM lots l JOIN shows s ON s.id = l.show_id JOIN users u ON u.id = s.seller_id
       WHERE u.handle = 'diecast_dada' AND l.type <> 'buy_now' LIMIT 1`,
    );
    const lotId = rows[0].id as string;

    const unknown = await a.call('POST', `/api/seller/lots/${randomUUID()}/start`, dada, {});
    expect([unknown.status, unknown.body.code]).toEqual([404, 'NOT_FOUND']);
    const notMine = await a.call('POST', `/api/seller/lots/${lotId}/start`, cardWali, {});
    expect([notMine.status, notMine.body.code]).toEqual([404, 'NOT_FOUND']);
    const notRunning = await a.call('POST', `/api/seller/lots/${lotId}/undo-start`, dada);
    expect([notRunning.status, notRunning.body.code]).toEqual([409, 'NOT_LIVE']);
    const badPrice = await a.call('POST', `/api/seller/lots/${lotId}/start`, dada, { startPricePaise: 50 });
    expect(badPrice.status).toBe(400);
  });
});

// ------------------------------------------------------------------ escrow release / delivery notify after COMMIT
describe('escrow release and courier delivery notify only after their transaction commits', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
  });
  afterEach(async () => {
    try {
      await assertInvariants(f.db);
    } finally {
      await f.db.close();
    }
  });

  async function shippedOrder() {
    const alice = await f.addUser('alice', 100_000);
    const lot = await f.addLot({ type: 'auction', start: 30_000 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(alice, lot, 30_000);
    const { orderId } = (await f.engine.finalizeNow(lot)) as { orderId: string };
    await f.db.query(`UPDATE shows SET status = 'ended', ended_at = now() WHERE id = $1`, [f.showId]);
    await f.db.query(`UPDATE orders SET status = 'shipped', shipped_at = now() - interval '30 days' WHERE id = $1`, [orderId]);
    return { alice, orderId };
  }
  const notifies = (userId: string) => f.emit.of('notify').filter((e) => e.room === `user:${userId}`);

  it('a rolled-back delivery or release tells nobody', async () => {
    const { alice, orderId } = await shippedOrder();
    f.emit.clear();
    await expect(
      f.db.tx(async (q) => {
        await markDelivered(q, f.emit, orderId, 'courier');
        throw new Error('the transaction fails after the delivery was written');
      }),
    ).rejects.toThrow('fails after');
    expect(notifies(alice)).toHaveLength(0);

    await f.db.query(`UPDATE orders SET status = 'delivered', delivered_at = now() - interval '30 days' WHERE id = $1`, [orderId]);
    await expect(
      f.db.tx(async (q) => {
        await completeOrder(q, f.emit, f.config, orderId);
        throw new Error('the transaction fails after the release was written');
      }),
    ).rejects.toThrow('fails after');
    expect(notifies(f.sellerId)).toHaveLength(0);
    expect((await f.db.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0].status).toBe('delivered');
  });

  it('the jobs still tell the buyer (delivered) and the seller (payout ready) once committed', async () => {
    const { alice, orderId } = await shippedOrder();
    f.emit.clear();
    const ctx = makeCtx(f);
    expect((await runJobsOnce(ctx)).autoDelivered).toBe(1);
    expect(notifies(alice).map((e) => e.payload.kind)).toContain('delivered');
    await f.db.query(`UPDATE orders SET delivered_at = now() - interval '30 days' WHERE id = $1`, [orderId]);
    expect((await runJobsOnce(ctx)).completed).toBe(1);
    expect(notifies(f.sellerId).map((e) => e.payload.kind)).toContain('payout_ready');
  });
});
