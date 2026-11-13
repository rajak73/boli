// Round 3, S3b: account and wallet contracts 7-10 (docs/round-3.md), the central zod error map, and the
// authz/IDOR + PII sweep regressions (docs/round-3-s3b.md). Real HTTP app, requests injected (no ports).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import webpush from 'web-push';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { WebPushConfig } from '../src/config.ts';
import { uid } from '../src/lib/util.ts';
import { fieldLabel, plainMessage } from '../src/lib/validation.ts';
import { stripPngMetadata, stripWebpMetadata } from '../src/routes/uploads.ts';
import { handleRazorpayEvent } from '../src/routes/wallet.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import type { PushTransport } from '../src/services/push.ts';
import { FakeIo, makeApp } from './realtime-harness.ts';

type App = Awaited<ReturnType<typeof makeApp>>;

const vapid = (): WebPushConfig => {
  const k = webpush.generateVAPIDKeys();
  return { publicKey: k.publicKey, privateKey: k.privateKey, subject: 'mailto:ops@boli.test' };
};

// ------------------------------------------------------------------ contract 7: wallet withdrawable fields
describe('GET /api/wallet: withdrawablePaise, coolingPaise, nextReleaseAt (contract 7)', () => {
  let a: App;
  beforeEach(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterEach(async () => {
    await a.close();
  });

  it('shows the same maximum the withdrawal request enforces, and when cooling money frees up', async () => {
    const rohan = await a.login('9000000002'); // seeded with a ₹10,000 top-up just now
    const rohanId = await a.userId('rohan_hw');
    const fresh = await a.call('GET', '/api/wallet', rohan);
    expect(fresh.status).toBe(200);
    expect(fresh.body).toMatchObject({ balance: 10_000_00, held: 0, available: 10_000_00, withdrawablePaise: 0, coolingPaise: 10_000_00 });
    const release = Date.parse(fresh.body.nextReleaseAt);
    expect(Math.abs(release - (Date.now() + 7 * 86_400_000))).toBeLessThan(5 * 60_000);
    // The request is refused with the same numbers.
    const refused = await a.call('POST', '/api/wallet/withdrawals', rohan, { amountPaise: 500_00, upiId: 'rohan@okhdfcbank' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'TOPUP_COOLING', withdrawable: 0, coolingPaise: 10_000_00 });

    // Eight days later the top-up has cooled; a newer ₹500 top-up is still cooling.
    await a.db.query(
      `UPDATE ledger_txns SET created_at = now() - interval '8 days'
       WHERE ref_type = 'topup' AND ref_id IN (SELECT id FROM topups WHERE user_id = $1)`,
      [rohanId],
    );
    expect((await a.call('POST', '/api/wallet/topups', rohan, { amountPaise: 500_00 })).status).toBe(200);
    const later = await a.call('GET', '/api/wallet', rohan);
    expect(later.body).toMatchObject({ balance: 10_500_00, withdrawablePaise: 10_000_00, coolingPaise: 500_00 });
    expect(later.body.nextReleaseAt).toEqual(expect.any(String));
    // Exactly that maximum is accepted, one paisa more is not.
    const over = await a.call('POST', '/api/wallet/withdrawals', rohan, { amountPaise: 10_000_01, upiId: 'rohan@okhdfcbank' });
    expect(over.body.code).toBe('TOPUP_COOLING');
    expect((await a.call('POST', '/api/wallet/withdrawals', rohan, { amountPaise: 10_000_00, upiId: 'rohan@okhdfcbank' })).status).toBe(200);
    const after = await a.call('GET', '/api/wallet', rohan);
    expect(after.body).toMatchObject({ balance: 500_00, withdrawablePaise: 0, coolingPaise: 500_00 });

    // Nothing cooling: nextReleaseAt is null.
    const priya = await a.login('9000000003');
    const priyaId = await a.userId('priya_cards');
    await a.db.query(
      `UPDATE ledger_txns SET created_at = now() - interval '30 days'
       WHERE ref_type = 'topup' AND ref_id IN (SELECT id FROM topups WHERE user_id = $1)`,
      [priyaId],
    );
    const p = await a.call('GET', '/api/wallet', priya);
    expect(p.body).toMatchObject({ withdrawablePaise: 5_000_00, coolingPaise: 0, nextReleaseAt: null });
  });

  it('a top-up below the minimum is refused in a sentence', async () => {
    const rohan = await a.login('9000000002');
    const r = await a.call('POST', '/api/wallet/topups', rohan, { amountPaise: 50_00 });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ code: 'VALIDATION', error: 'You can add at least ₹100' });
  });
});

// ------------------------------------------------------------------ contract 10: in-app "show starting"
describe('"starts in 15 minutes" also writes an in-app notification (contract 10)', () => {
  const pushed: { endpoint: string; payload: any }[] = [];
  const transport: PushTransport = async (sub, payload) => {
    pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    return { statusCode: 201 };
  };
  afterEach(() => {
    pushed.length = 0;
  });

  async function soonShow(a: App) {
    const dadaId = await a.userId('diecast_dada');
    await a.db.query(`UPDATE shows SET scheduled_at = now() + interval '2 days' WHERE status = 'scheduled'`);
    const showId = uid();
    await a.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise)
       VALUES ($1,$2,'Treasure Hunt night','diecast',now() + interval '9 minutes 30 seconds','scheduled',7900)`,
      [showId, dadaId],
    );
    return { showId, dadaId };
  }
  const notesFor = async (a: App, userId: string, showId: string) =>
    (await a.db.query(`SELECT kind, title, body, link FROM notifications WHERE user_id = $1 AND kind = 'show_starting' AND link = $2`, [
      userId, `/show/${showId}`,
    ])).rows;

  it('everyone (push or not) gets it once per show; only push holders get the push; banned users and the seller get nothing', async () => {
    const a = await makeApp({ webPush: vapid() }, { io: new FakeIo() as any, autoTimers: false, pushTransport: transport });
    try {
      const { showId, dadaId } = await soonShow(a);
      const rohanId = await a.userId('rohan_hw'); // follows dada, has push
      const priyaId = await a.userId('priya_cards'); // follows dada, no push
      const cardWaliId = await a.userId('card_wali'); // reminder holder, banned
      const adminId = await a.userId('boli_admin'); // reminder holder
      await a.db.query('INSERT INTO show_reminders (user_id, show_id) VALUES ($1,$3),($2,$3),($4,$3)', [cardWaliId, adminId, showId, dadaId]);
      await a.db.query('UPDATE users SET banned = TRUE WHERE id = $1', [cardWaliId]);
      await a.db.query(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ($1,$2,'https://fcm.googleapis.com/fcm/send/r','k','a')`, [
        uid(), rohanId,
      ]);
      // priya has the app open: she gets the live 'notify' event too.
      const priyaToken = await a.login('9000000003');
      const io = a.built.io as unknown as FakeIo;
      const priyaSocket = await io.connect(priyaToken);

      const stats = await runJobsOnce(a.ctx);
      expect(stats.showStartingNotified).toBe(3); // rohan, priya, admin
      expect(stats.showStartingPushes).toBe(1); // rohan
      await a.ctx.push!.idle();
      expect(pushed.map((p) => p.endpoint)).toEqual(['https://fcm.googleapis.com/fcm/send/r']);
      expect(pushed[0].payload).toMatchObject({ kind: 'show_starting', link: `/show/${showId}` });

      for (const id of [rohanId, priyaId, adminId]) {
        const rows = await notesFor(a, id, showId);
        expect(rows).toHaveLength(1);
        expect(rows[0].title).toMatch(/^Diecast Dada goes live in 10 min$/);
        expect(rows[0].body).toBe('Treasure Hunt night');
      }
      expect(await notesFor(a, cardWaliId, showId)).toHaveLength(0);
      expect(await notesFor(a, dadaId, showId)).toHaveLength(0);
      const live = priyaSocket.of('notify').filter((n) => n.kind === 'show_starting');
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ link: `/show/${showId}`, showId });
      // GET /api/me/notifications lists it.
      const list = await a.call('GET', '/api/me/notifications', priyaToken);
      expect(list.body.items.some((n: any) => n.kind === 'show_starting' && n.link === `/show/${showId}`)).toBe(true);

      // The next run tells nobody again.
      const again = await runJobsOnce(a.ctx);
      expect(again.showStartingNotified).toBe(0);
      expect(again.showStartingPushes).toBe(0);
      expect(await notesFor(a, priyaId, showId)).toHaveLength(1);
    } finally {
      await a.close();
    }
  });

  it('works with web push switched off (no VAPID keys)', async () => {
    const a = await makeApp({ webPush: undefined }, { io: new FakeIo() as any, autoTimers: false });
    try {
      expect(a.ctx.push?.enabled ?? false).toBe(false);
      const { showId } = await soonShow(a);
      const stats = await runJobsOnce(a.ctx);
      expect(stats.showStartingNotified).toBe(2); // rohan + priya follow dada
      expect(stats.showStartingPushes).toBe(0);
      expect(await notesFor(a, await a.userId('rohan_hw'), showId)).toHaveLength(1);
    } finally {
      await a.close();
    }
  });
});

// ------------------------------------------------------------------ central zod error map
describe('validation errors read as plain sentences (central zod error map)', () => {
  const msg = (schema: z.ZodType, value: unknown) => {
    const r = schema.safeParse(value);
    if (r.success) throw new Error('expected a failure');
    return r.error.issues.map((i) => i.message);
  };

  it('names the field and says what to do', () => {
    expect(fieldLabel(['address', 'pincode'])).toBe('Pincode');
    expect(fieldLabel(['startPricePaise'])).toBe('Start price');
    expect(fieldLabel(['upiId'])).toBe('UPI ID');
    expect(fieldLabel(['evidenceUrls', 2])).toBe('Evidence links');
    expect(fieldLabel([])).toBe('');
    const form = z.object({
      name: z.string().min(2).max(60),
      handle: z.string().regex(/^[a-z0-9_]{3,20}$/),
      startPricePaise: z.number().int().min(100),
      buyNowPricePaise: z.number().int().positive(),
      qty: z.number().int().max(50),
      tags: z.array(z.string()).max(2),
      kind: z.enum(['auction', 'buy_now']),
      confirm: z.literal('DELETE'),
      title: z.string(),
      upiId: z.string().trim().min(1),
    });
    expect(
      msg(form, {
        name: 'A', handle: 'No Spaces!', startPricePaise: 50, buyNowPricePaise: 0, qty: 1.5, tags: ['a', 'b', 'c'],
        kind: 'raffle', confirm: 'yes', upiId: '   ',
      }),
    ).toEqual([
      'Name must be at least 2 characters.',
      'Enter a valid handle.',
      'Start price must be at least ₹1.',
      'Buy now price must be more than ₹0.',
      'Qty must be a whole number.',
      'Tags can have at most 2 items.',
      'Kind must be one of: auction, buy_now.',
      'Confirm must be "DELETE".',
      'Title is required.',
      'UPI ID is required.',
    ]);
    expect(msg(z.string().max(3), 'abcd')).toEqual(['This value can be at most 3 characters.']);
    expect(msg(z.object({ a: z.string() }), undefined)).toEqual(['Some details are missing. Please check the form and try again.']);
    // A message written on the schema always wins.
    expect(msg(z.string().min(3, 'Enter the UTR'), 'x')).toEqual(['Enter the UTR']);
    expect(plainMessage({ code: 'something_new' })).toBeUndefined();
  });

  it('reaches HTTP responses as "<path>: <sentence>" (the web shows the sentence)', async () => {
    const a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
    try {
      const rohan = await a.login('9000000002');
      const r = await a.call('PATCH', '/api/me', rohan, { name: 'R' });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ code: 'VALIDATION', error: 'name: Name must be at least 2 characters.' });
      const addr = await a.call('PATCH', '/api/me', rohan, {
        address: { name: 'Rohan', phone: '12345', line1: '12 MG Road', city: 'Pune', state: 'MH', pincode: '411001' },
      });
      expect(addr.body.error).toBe('address.phone: Enter a valid 10-digit mobile number for the courier');
      const city = await a.call('PATCH', '/api/me', rohan, {
        address: { name: 'Rohan', phone: '9876543210', line1: '12 MG Road', city: 'P', state: 'MH', pincode: '411001' },
      });
      expect(city.body.error).toBe('address.city: City must be at least 2 characters.');
    } finally {
      await a.close();
    }
  });
});

// ------------------------------------------------------------------ shared fixtures for contracts 8 and 9
/** An ended show of `sellerId` with one sold lot, and `buyerId`'s order for it (shipping address = the buyer's). */
async function addOrder(a: App, o: { buyerId: string; sellerId: string; status: string; title?: string; pricePaise?: number }) {
  const showId = uid();
  const lotId = uid();
  const orderId = uid();
  const price = o.pricePaise ?? 1_500_00;
  await a.db.query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, ended_at, shipping_fee_paise)
     VALUES ($1,$2,'Ended show','diecast',now() - interval '2 days','ended',now() - interval '2 days',now() - interval '2 days',7900)`,
    [showId, o.sellerId],
  );
  await a.db.query(
    `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, status, winner_id, final_price_paise)
     VALUES ($1,$2,1,$3,'auction',100,'sold',$4,$5)`,
    [lotId, showId, o.title ?? 'Skyline R34', o.buyerId, price],
  );
  await a.db.query(
    `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, commission_bps, shipping_address)
     VALUES ($1,$2,$3,$4,$5,$6,7900,$7,800,(SELECT address FROM users WHERE id = $3))`,
    [orderId, showId, o.buyerId, o.sellerId, o.status, price, price + 7900],
  );
  await a.db.query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,$4,$5,'auction')`, [
    uid(), orderId, lotId, o.title ?? 'Skyline R34', price,
  ]);
  return { showId, lotId, orderId };
}

/** Moves a wallet's whole balance out (as if withdrawn and paid), so the wallet is empty. */
async function emptyWallet(a: App, userId: string) {
  const { rows } = await a.db.query<{ b: number }>(`SELECT COALESCE(SUM(amount_paise),0)::float8 AS b FROM ledger_entries WHERE account = $1`, [
    `wallet:${userId}`,
  ]);
  if (!rows[0].b) return;
  const txn = uid();
  await a.db.query(`INSERT INTO ledger_txns (id, kind, ref_type, ref_id) VALUES ($1,'test_drain','test',$1)`, [txn]);
  await a.db.query(`INSERT INTO ledger_entries (txn_id, account, amount_paise) VALUES ($1,$2,$3),($1,'external:payouts',$4)`, [
    txn, `wallet:${userId}`, -rows[0].b, rows[0].b,
  ]);
}

// ------------------------------------------------------------------ contract 8: GET /api/me/export
describe('GET /api/me/export (contract 8)', () => {
  let a: App;
  beforeEach(async () => {
    a = await makeApp({ rateLimit: true }, { io: new FakeIo() as any, autoTimers: false });
  });
  afterEach(async () => {
    await a.close();
  });

  it('is a JSON attachment with the user’s own data and nobody else’s', async () => {
    const rohan = await a.login('9000000002');
    const rohanId = await a.userId('rohan_hw');
    const priyaId = await a.userId('priya_cards');
    const dadaId = await a.userId('diecast_dada');
    const { showId, lotId, orderId } = await addOrder(a, { buyerId: rohanId, sellerId: dadaId, status: 'completed', title: 'Camaro STH' });
    await a.db.query(`INSERT INTO bids (id, lot_id, user_id, amount_paise, ip, device_id) VALUES ($1,$2,$3,1400,'10.0.0.9','dev-priya-1'),($4,$2,$5,1500,'10.0.0.2','dev-rohan-1')`, [
      uid(), lotId, priyaId, uid(), rohanId,
    ]);
    await a.db.query(`INSERT INTO chat_messages (id, show_id, user_id, text) VALUES ($1,$2,$3,'priya private words'),($4,$2,$5,'rohan says hi')`, [
      uid(), showId, priyaId, uid(), rohanId,
    ]);
    await a.db.query(`INSERT INTO reports (id, show_id, reporter_id, reason, details, review_note) VALUES ($1,$2,$3,'other','Seller was rude','admin-only note')`, [
      uid(), showId, rohanId,
    ]);
    await a.db.query(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ($1,$2,'https://fcm.googleapis.com/fcm/send/SECRET-TOKEN','pk','ak')`, [
      uid(), rohanId,
    ]);
    await a.db.query(`INSERT INTO notifications (id, user_id, kind, title, created_at) VALUES ($1,$2,'won','Old news',now() - interval '120 days'),($3,$2,'won','You won Camaro STH!',now())`, [
      uid(), rohanId, uid(),
    ]);

    const res = await a.call('GET', '/api/me/export', rohan);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="boli-data-rohan_hw.json"');
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['cache-control']).toBe('no-store');
    const d = res.body;
    expect(d.profile).toMatchObject({ id: rohanId, phone: '9000000002', handle: 'rohan_hw', name: 'Rohan Iyer' });
    expect(d.profile.address).toMatchObject({ city: 'Pune', pincode: '411001' });
    expect(d.seller).toBeNull();
    expect(d.ordersAsBuyer).toHaveLength(1);
    expect(d.ordersAsBuyer[0]).toMatchObject({ id: orderId, status: 'completed', store: 'Diecast Dada', totalPaise: 1_500_00 + 7900 });
    expect(d.ordersAsBuyer[0].items).toEqual([expect.objectContaining({ title: 'Camaro STH', pricePaise: 1_500_00, kind: 'auction' })]);
    expect(d.bids).toEqual([expect.objectContaining({ item: 'Camaro STH', amountPaise: 1500 })]);
    expect(d.wallet.balancePaise).toBe(10_000_00);
    expect(d.wallet.history[0]).toMatchObject({ kind: 'topup', amountPaise: 10_000_00 });
    expect(d.wallet.topups).toHaveLength(1);
    expect(d.notifications.map((n: any) => n.title)).toEqual(['You won Camaro STH!']); // last 90 days only
    expect(d.reportsFiled).toEqual([expect.objectContaining({ reason: 'other', details: 'Seller was rude', status: 'open' })]);
    expect(d.follows).toEqual([expect.objectContaining({ sellerId: dadaId, store: 'Diecast Dada' })]);
    expect(d.pushSubscriptions).toEqual([expect.objectContaining({ host: 'fcm.googleapis.com' })]);
    expect(d.chatMessages.map((c: any) => c.text)).toEqual(['rohan says hi']);

    // Nobody else's personal data, and no secrets: other users' phones, names, ids, chat, devices, IPs; the
    // seller's PAN and pickup phone; the push endpoint token and keys; the admin's review note.
    const text = res.text;
    for (const needle of [
      '9000000001', '9000000003', '9000000004', '9999999999', 'Priya', 'Arjun', priyaId, 'priya private words', 'dev-priya-1', '10.0.0.9',
      'ABCDE1234F', 'SECRET-TOKEN', '"pk"', '"ak"', 'admin-only note',
    ]) {
      expect(text, needle).not.toContain(needle);
    }
  });

  it('a seller’s export masks the PAN and leaves out the buyers of their orders', async () => {
    const dada = await a.login('9000000001');
    const dadaId = await a.userId('diecast_dada');
    await addOrder(a, { buyerId: await a.userId('rohan_hw'), sellerId: dadaId, status: 'paid' });
    const res = await a.call('GET', '/api/me/export', dada);
    expect(res.status).toBe(200);
    expect(res.body.seller).toMatchObject({ storeName: 'Diecast Dada', panMasked: 'ABCDE****F', bankAccountLast4: '4321' });
    expect(res.body.ordersAsBuyer).toEqual([]);
    for (const needle of ['ABCDE1234F', '9000000002', 'Rohan', 'Pune', '411001']) expect(res.text, needle).not.toContain(needle);
  });

  it('allows 3 downloads a day (audited), a suspended user included; then 429 with Retry-After', async () => {
    const priya = await a.login('9000000003');
    const priyaId = await a.userId('priya_cards');
    await a.db.query('UPDATE users SET banned = TRUE WHERE id = $1', [priyaId]);
    for (let i = 0; i < 3; i++) expect((await a.call('GET', '/api/me/export', priya)).status).toBe(200);
    const fourth = await a.call('GET', '/api/me/export', priya);
    expect(fourth.status).toBe(429);
    expect(fourth.body.code).toBe('RATE_LIMITED');
    expect(Number(fourth.headers['retry-after'])).toBeGreaterThan(80_000);
    const { rows } = await a.db.query(`SELECT actor_id, target_id FROM admin_actions WHERE action = 'account.export'`);
    expect(rows).toEqual([1, 2, 3].map(() => ({ actor_id: priyaId, target_id: priyaId })));
    // A day later it works again.
    await a.db.query(`UPDATE admin_actions SET created_at = now() - interval '25 hours' WHERE action = 'account.export'`);
    expect((await a.call('GET', '/api/me/export', priya)).status).toBe(200);
    expect((await a.call('GET', '/api/me/export')).status).toBe(401);
  });
});

// ------------------------------------------------------------------ contract 9: DELETE /api/me
describe('DELETE /api/me (contract 9)', () => {
  let a: App;
  beforeEach(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterEach(async () => {
    await a.close();
  });

  it('anonymises the account, kills every session and socket, and frees the phone number', async () => {
    const io = a.built.io as unknown as FakeIo;
    const token = await a.login('9123456780');
    const id = (await a.call('GET', '/api/me', token)).body.id as string;
    const address = { name: 'Neha Rao', phone: '9123456780', line1: '7 Lake View Road', city: 'Hyderabad', state: 'Telangana', pincode: '500081' };
    expect((await a.call('PATCH', '/api/me', token, { name: 'Neha Rao', handle: 'neha_cars', address, isAdult: true })).status).toBe(200);
    const dadaId = await a.userId('diecast_dada');
    const pendingLot = (await a.db.query(`SELECT l.id, l.show_id FROM lots l JOIN shows sh ON sh.id = l.show_id WHERE sh.seller_id = $1 AND l.status = 'pending' LIMIT 1`, [dadaId])).rows[0];
    await a.db.query('INSERT INTO follows (follower_id, seller_id) VALUES ($1,$2)', [id, dadaId]);
    await a.db.query('INSERT INTO watchlist (user_id, lot_id) VALUES ($1,$2)', [id, pendingLot.id]);
    await a.db.query('INSERT INTO auto_bids (lot_id, user_id, max_paise) VALUES ($1,$2,5000)', [pendingLot.id, id]);
    await a.db.query('INSERT INTO show_reminders (user_id, show_id) VALUES ($1,$2)', [id, pendingLot.show_id]);
    await a.db.query(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ($1,$2,'https://fcm.googleapis.com/fcm/send/neha','k','a')`, [uid(), id]);
    await a.db.query(`INSERT INTO user_devices (user_id, device_id, first_ip, last_ip) VALUES ($1,'neha-phone-1','10.1.1.1','10.1.1.1')`, [id]);
    await a.db.query(`INSERT INTO notifications (id, user_id, kind, title) VALUES ($1,$2,'won','You won')`, [uid(), id]);
    const { orderId } = await addOrder(a, { buyerId: id, sellerId: dadaId, status: 'completed' });
    const socket = await io.connect(token);
    expect(socket.data.user?.id).toBe(id);

    const res = await a.call('DELETE', '/api/me', token, { confirm: 'DELETE' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true });

    // Sessions: the token is dead everywhere (normal and restricted routes), the socket was dropped, and the
    // same token now only connects as a guest.
    expect((await a.call('GET', '/api/me', token)).status).toBe(401);
    expect((await a.call('GET', '/api/wallet', token)).status).toBe(401);
    expect((await a.call('DELETE', '/api/me', token, { confirm: 'DELETE' })).status).toBe(401);
    expect(socket.connected).toBe(false);
    const again = await io.connect(token);
    expect(again.data.user).toBeUndefined();

    const { rows } = await a.db.query('SELECT * FROM users WHERE id = $1', [id]);
    expect(rows[0]).toMatchObject({ phone: `deleted:${id}`, handle: `deleted_${id.replace(/-/g, '').slice(0, 8)}`, name: 'Deleted user', address: null, last_ip: null });
    expect(rows[0].deleted_at).toBeTruthy();
    for (const [table, col] of [
      ['push_subscriptions', 'user_id'], ['user_devices', 'user_id'], ['follows', 'follower_id'], ['watchlist', 'user_id'],
      ['auto_bids', 'user_id'], ['show_reminders', 'user_id'], ['notifications', 'user_id'],
    ]) {
      const n = (await a.db.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${col} = $1`, [id])).rows[0].n;
      expect(n, table).toBe(0);
    }
    // Orders (and their shipping address, for the 8-year tax record) and the audit row stay.
    const kept = (await a.db.query('SELECT buyer_id, shipping_address FROM orders WHERE id = $1', [orderId])).rows[0];
    expect(kept).toMatchObject({ buyer_id: id, shipping_address: { name: 'Neha Rao', line1: '7 Lake View Road', city: 'Hyderabad', pincode: '500081' } });
    const audit = await a.db.query(`SELECT actor_id, target_id, details FROM admin_actions WHERE action = 'account.delete'`);
    expect(audit.rows).toEqual([{ actor_id: id, target_id: id, details: { seller: false, cancelledShows: 0 } }]);

    // The number is free: signing in with it creates a brand-new account.
    await a.call('POST', '/api/auth/otp/request', null, { phone: '9123456780' });
    const fresh = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9123456780', code: '123456' });
    expect(fresh.body.isNew).toBe(true);
    const me = await a.call('GET', '/api/me', fresh.body.token);
    expect(me.body.id).not.toBe(id);
    expect(me.body.address).toBeNull();
  });

  it('needs {confirm: "DELETE"}; a suspended account can’t delete itself', async () => {
    const rohan = await a.login('9000000002');
    const none = await a.call('DELETE', '/api/me', rohan);
    expect(none.status).toBe(400);
    expect(none.body).toEqual({ code: 'VALIDATION', error: 'confirm: Type DELETE to confirm.' });
    expect((await a.call('DELETE', '/api/me', rohan, { confirm: 'delete' })).status).toBe(400);
    await a.db.query(`UPDATE users SET banned = TRUE WHERE handle = 'rohan_hw'`);
    const banned = await a.call('DELETE', '/api/me', rohan, { confirm: 'DELETE' });
    expect(banned.status).toBe(403);
    expect(banned.body.code).toBe('BANNED');
    expect((await a.db.query(`SELECT deleted_at FROM users WHERE handle = 'rohan_hw'`)).rows[0].deleted_at).toBeNull();
  });

  it('is refused with every reason while orders, bids, money or disputes are open, and changes nothing', async () => {
    const rohan = await a.login('9000000002');
    const rohanId = await a.userId('rohan_hw');
    const dadaId = await a.userId('diecast_dada');
    await addOrder(a, { buyerId: rohanId, sellerId: dadaId, status: 'shipped' });
    const disputed = await addOrder(a, { buyerId: rohanId, sellerId: dadaId, status: 'disputed' });
    await a.db.query(`INSERT INTO disputes (id, order_id, opened_by, reason) VALUES ($1,$2,$3,'damaged')`, [uid(), disputed.orderId, rohanId]);
    // Top bidder on a live lot (money held).
    const live = await addOrder(a, { buyerId: await a.userId('priya_cards'), sellerId: dadaId, status: 'completed' });
    await a.db.query(`UPDATE lots SET status = 'live', winner_id = NULL WHERE id = $1`, [live.lotId]);
    await a.db.query(`INSERT INTO wallet_holds (id, user_id, lot_id, amount_paise) VALUES ($1,$2,$3,2000)`, [uid(), rohanId, live.lotId]);
    await a.db.query(`INSERT INTO withdrawals (id, user_id, amount_paise, upi_id) VALUES ($1,$2,50000,'rohan@okicici')`, [uid(), rohanId]);

    const res = await a.call('DELETE', '/api/me', rohan, { confirm: 'DELETE' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ACCOUNT_BUSY');
    expect(res.body.error).toBe("Your account can't be deleted yet. Finish these first.");
    expect(res.body.reasons.map((r: any) => r.code)).toEqual(['OPEN_ORDERS', 'ACTIVE_BIDS', 'WALLET_BALANCE', 'PENDING_WITHDRAWAL', 'OPEN_DISPUTES']);
    const byCode = Object.fromEntries(res.body.reasons.map((r: any) => [r.code, r.message]));
    expect(byCode.OPEN_ORDERS).toBe('You have 2 orders still in progress. You can delete your account once they are delivered and complete.');
    expect(byCode.ACTIVE_BIDS).toBe('You are bidding on 1 item right now. Wait for that auction to end.');
    expect(byCode.WALLET_BALANCE).toMatch(/^Your wallet still has ₹10,000\. Withdraw it to your UPI ID first\. Top-ups from the last 7 days can be withdrawn from /);
    expect(byCode.PENDING_WITHDRAWAL).toBe('Your withdrawal of ₹500 is still being processed. Wait until it is paid.');
    expect(byCode.OPEN_DISPUTES).toBe('1 dispute on your orders is still open. Wait until it is resolved.');
    // Nothing happened.
    expect((await a.call('GET', '/api/me', rohan)).body).toMatchObject({ handle: 'rohan_hw', phone: '9000000002' });
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM follows WHERE follower_id = $1', [rohanId])).rows[0].n).toBe(1);
    expect((await a.db.query(`SELECT COUNT(*)::int AS n FROM admin_actions WHERE action = 'account.delete'`)).rows[0].n).toBe(0);

    // A max bid on a running lot counts as bidding too; a negative wallet is a reason of its own.
    await a.db.query(`UPDATE wallet_holds SET status = 'released' WHERE user_id = $1`, [rohanId]);
    await a.db.query(`INSERT INTO auto_bids (lot_id, user_id, max_paise) VALUES ($1,$2,9000)`, [live.lotId, rohanId]);
    await emptyWallet(a, rohanId);
    const txn = uid();
    await a.db.query(`INSERT INTO ledger_txns (id, kind, ref_type, ref_id) VALUES ($1,'topup_reversal','topup_reversal',$1)`, [txn]);
    await a.db.query(`INSERT INTO ledger_entries (txn_id, account, amount_paise) VALUES ($1,$2,-8000),($1,'external:gateway',8000)`, [txn, `wallet:${rohanId}`]);
    const second = await a.call('DELETE', '/api/me', rohan, { confirm: 'DELETE' });
    const codes = Object.fromEntries(second.body.reasons.map((r: any) => [r.code, r.message]));
    expect(codes.ACTIVE_BIDS).toBeTruthy();
    expect(codes.WALLET_BALANCE).toMatch(/^Your wallet balance is −₹80 after a top-up was refunded or charged back\./);
  });

  it('a seller: refused while the store has open orders, unpaid earnings or a live show; otherwise closed and its shows cancelled', async () => {
    const cardWali = await a.login('9000000004');
    const cardWaliId = await a.userId('card_wali');
    const priyaId = await a.userId('priya_cards');
    const scheduled = (await a.db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled'`, [cardWaliId])).rows[0].id as string;
    await a.db.query('INSERT INTO show_reminders (user_id, show_id) VALUES ($1,$2)', [priyaId, scheduled]);
    const sold = await addOrder(a, { buyerId: priyaId, sellerId: cardWaliId, status: 'delivered' });
    const liveShow = uid();
    await a.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, shipping_fee_paise)
       VALUES ($1,$2,'Graded slabs live','trading_cards',now(),'live',now(),7900)`,
      [liveShow, cardWaliId],
    );
    const txn = uid();
    await a.db.query(`INSERT INTO ledger_txns (id, kind, ref_type, ref_id) VALUES ($1,'order_complete','order',$1)`, [txn]);
    await a.db.query(`INSERT INTO ledger_entries (txn_id, account, amount_paise) VALUES ($1,$2,120000),($1,'platform:commission',-120000)`, [
      txn, `seller:${cardWaliId}`,
    ]);

    const busy = await a.call('DELETE', '/api/me', cardWali, { confirm: 'DELETE' });
    expect(busy.status).toBe(409);
    expect(Object.fromEntries(busy.body.reasons.map((r: any) => [r.code, r.message]))).toEqual({
      SELLER_OPEN_ORDERS: "Your store has 1 open order. Ship it and wait until the buyer's money is released to you.",
      SELLER_UNSETTLED: 'Your store has ₹1,200 in earnings not yet paid out. Wait for the payout first.',
      LIVE_SHOW: 'Your show “Graded slabs live” is live. End it first.',
    });

    // Settled: the order completed, earnings paid out, the show ended.
    await a.db.query(`UPDATE orders SET status = 'completed' WHERE id = $1`, [sold.orderId]);
    await a.db.query(`UPDATE shows SET status = 'ended', ended_at = now() WHERE id = $1`, [liveShow]);
    const payout = uid();
    await a.db.query(`INSERT INTO ledger_txns (id, kind, ref_type, ref_id) VALUES ($1,'payout','payout',$1)`, [payout]);
    await a.db.query(`INSERT INTO ledger_entries (txn_id, account, amount_paise) VALUES ($1,$2,-120000),($1,'external:payouts',120000)`, [
      payout, `seller:${cardWaliId}`,
    ]);
    const priyaToken = await a.login('9000000003');
    const io = a.built.io as unknown as FakeIo;
    const priyaSocket = await io.connect(priyaToken);

    await a.db.query(`UPDATE sellers SET legal_name = 'Sana Shaikh Collectibles', gstin = '27ABCDE1234F1Z5' WHERE user_id = $1`, [cardWaliId]);
    const pickupBefore = (await a.db.query('SELECT pickup_address FROM sellers WHERE user_id = $1', [cardWaliId])).rows[0].pickup_address;
    const ok = await a.call('DELETE', '/api/me', cardWali, { confirm: 'DELETE' });
    expect(ok.status).toBe(200);
    const s = (await a.db.query(
      'SELECT status, store_name, legal_name, gstin, pan, pickup_address, bio, instagram, bank_account_enc FROM sellers WHERE user_id = $1',
      [cardWaliId],
    )).rows[0];
    // Receipts and monthly statements are 8-year tax records: legal name, GSTIN, PAN and pickup address stay.
    expect(s).toMatchObject({
      status: 'closed', store_name: 'Card Wali', legal_name: 'Sana Shaikh Collectibles', gstin: '27ABCDE1234F1Z5', pan: 'ABCDE1234F',
      pickup_address: pickupBefore, bio: '', instagram: '', bank_account_enc: null,
    });
    // ...and so does the shipping address on the store's orders.
    expect((await a.db.query('SELECT shipping_address FROM orders WHERE id = $1', [sold.orderId])).rows[0].shipping_address).toMatchObject({ city: 'Kochi' });
    expect((await a.db.query('SELECT status FROM shows WHERE id = $1', [scheduled])).rows[0].status).toBe('cancelled');
    // The reminder holder was told (after COMMIT), and followers no longer follow a closed store.
    const told = priyaSocket.of('notify').filter((n) => n.kind === 'show_cancelled');
    expect(told).toEqual([expect.objectContaining({ link: `/show/${scheduled}`, body: 'The seller closed their store.' })]);
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM follows WHERE seller_id = $1', [cardWaliId])).rows[0].n).toBe(0);
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM show_reminders WHERE show_id = $1', [scheduled])).rows[0].n).toBe(0);
    // Hidden from buyers like a suspended seller.
    expect((await a.call('GET', `/api/sellers/${cardWaliId}`)).status).toBe(404);
    expect((await a.call('GET', `/api/shows/${scheduled}`)).body?.status ?? 'gone').not.toBe('scheduled');
    const audit = await a.db.query(`SELECT details FROM admin_actions WHERE action = 'account.delete' AND actor_id = $1`, [cardWaliId]);
    expect(audit.rows[0].details).toEqual({ seller: true, cancelledShows: 1 });
  });

  it('waits for a gateway top-up still being paid; one paid after deletion alerts the admins to refund it', async () => {
    const token = await a.login('9123456781');
    const id = (await a.call('GET', '/api/me', token)).body.id as string;
    await a.db.query(
      `INSERT INTO topups (id, user_id, amount_paise, provider, provider_order_id) VALUES ($1,$2,50000,'razorpay','order_fresh')`,
      [uid(), id],
    );
    const busy = await a.call('DELETE', '/api/me', token, { confirm: 'DELETE' });
    expect(busy.status).toBe(409);
    expect(busy.body.reasons).toEqual([
      { code: 'WALLET_BALANCE', message: 'A wallet top-up is still being confirmed by the bank. Try again in an hour.' },
    ]);
    // An abandoned checkout from earlier doesn't block deletion...
    await a.db.query(`UPDATE topups SET created_at = now() - interval '2 hours' WHERE provider_order_id = 'order_fresh'`);
    expect((await a.call('DELETE', '/api/me', token, { confirm: 'DELETE' })).status).toBe(200);
    // ...and if it is paid after all, the money is booked and ops are told to refund it.
    await handleRazorpayEvent(a.ctx, {
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_late1', order_id: 'order_fresh', amount: 50000, currency: 'INR' } } },
    });
    const alerts = await a.db.query(`SELECT title, body FROM notifications WHERE kind = 'ops_alert' AND title = 'Top-up paid for a deleted account'`);
    expect(alerts.rows).toHaveLength(1);
    expect(alerts.rows[0].body).toMatch(/₹500\) was paid after its owner deleted their account\. Refund it to the payer from the Razorpay dashboard\.$/);
  });

  it('nobody can pick a handle that looks like a deleted account', async () => {
    const rohan = await a.login('9000000002');
    const r = await a.call('PATCH', '/api/me', rohan, { handle: 'deleted_1234abcd' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('handle: Handles can’t start with “deleted”');
  });
});

// ------------------------------------------------------------------ authz / IDOR + PII sweep (docs/round-3-s3b.md)
describe('authz sweep: no route acts on or reads another user’s or seller’s data', () => {
  let a: App;
  beforeEach(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterEach(async () => {
    await a.close();
  });

  it('buyer routes refuse someone else’s order, withdrawal and top-up', async () => {
    const rohan = await a.login('9000000002');
    const priya = await a.login('9000000003');
    const priyaId = await a.userId('priya_cards');
    const dadaId = await a.userId('diecast_dada');
    const shipped = await addOrder(a, { buyerId: priyaId, sellerId: dadaId, status: 'shipped' });
    const late = await addOrder(a, { buyerId: priyaId, sellerId: dadaId, status: 'paid' });
    await a.db.query('UPDATE orders SET sla_flagged = TRUE WHERE id = $1', [late.orderId]);
    const delivered = await addOrder(a, { buyerId: priyaId, sellerId: dadaId, status: 'delivered' });
    const wd = uid();
    await a.db.query(`INSERT INTO withdrawals (id, user_id, amount_paise, upi_id) VALUES ($1,$2,100,'priya@okaxis')`, [wd, priyaId]);
    const topup = uid();
    await a.db.query(`INSERT INTO topups (id, user_id, amount_paise, provider, provider_order_id) VALUES ($1,$2,50000,'razorpay','order_x1')`, [topup, priyaId]);

    const attempts: [string, string, unknown?][] = [
      ['GET', `/api/orders/${shipped.orderId}`],
      ['GET', `/api/orders/${shipped.orderId}/receipt`],
      ['POST', `/api/orders/${shipped.orderId}/confirm-delivery`],
      ['POST', `/api/orders/${late.orderId}/cancel-late`],
      ['POST', `/api/orders/${shipped.orderId}/dispute`, { reason: 'damaged', details: 'Box was crushed badly' }],
      ['POST', `/api/orders/${delivered.orderId}/review`, { rating: 1 }],
      ['POST', `/api/wallet/withdrawals/${wd}/cancel`],
    ];
    for (const [method, url, body] of attempts) {
      const r = await a.call(method, url, rohan, body);
      expect(r.status, `${method} ${url} -> ${r.status}`).toBe(404); // round 4 B7: a stranger can't tell it exists
    }
    expect((await a.db.query('SELECT status FROM orders WHERE id = ANY($1::text[]) ORDER BY status', [[shipped.orderId, late.orderId, delivered.orderId]])).rows.map((r) => r.status)).toEqual([
      'delivered', 'paid', 'shipped',
    ]);
    expect((await a.db.query('SELECT status FROM withdrawals WHERE id = $1', [wd])).rows[0].status).toBe('pending');
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM disputes')).rows[0].n).toBe(0);
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM reviews')).rows[0].n).toBe(0);
    // The owner still can (the refusals above were about ownership, not the routes being broken).
    expect((await a.call('GET', `/api/orders/${shipped.orderId}`, priya)).status).toBe(200);
    expect((await a.call('POST', `/api/wallet/withdrawals/${wd}/cancel`, priya)).status).toBe(200);
  });

  it('seller routes refuse another seller’s shows, lots and orders', async () => {
    const cardWali = await a.login('9000000004');
    const dadaId = await a.userId('diecast_dada');
    const priyaId = await a.userId('priya_cards');
    const dadaShow = (await a.db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled'`, [dadaId])).rows[0].id as string;
    const dadaLot = (await a.db.query(`SELECT id FROM lots WHERE show_id = $1 ORDER BY position LIMIT 1`, [dadaShow])).rows[0].id as string;
    const paid = await addOrder(a, { buyerId: priyaId, sellerId: dadaId, status: 'paid' });
    const disputed = await addOrder(a, { buyerId: priyaId, sellerId: dadaId, status: 'disputed' });
    await a.db.query(`INSERT INTO disputes (id, order_id, opened_by, reason) VALUES ($1,$2,$3,'damaged')`, [uid(), disputed.orderId, priyaId]);
    const unsold = await addOrder(a, { buyerId: priyaId, sellerId: dadaId, status: 'refunded' });
    await a.db.query(`UPDATE lots SET status = 'unsold', winner_id = NULL WHERE id = $1`, [unsold.lotId]);
    const cardWaliShow = (await a.db.query(`SELECT id FROM shows WHERE seller_id = $1`, [await a.userId('card_wali')])).rows[0].id as string;

    const attempts: [string, string, unknown?][] = [
      ['GET', `/api/seller/shows/${dadaShow}`],
      ['PATCH', `/api/seller/shows/${dadaShow}`, { title: 'Hijacked show' }],
      ['POST', `/api/seller/shows/${dadaShow}/cancel`],
      ['POST', `/api/seller/shows/${dadaShow}/lots`, { title: 'Fake lot', type: 'auction', startPricePaise: 100 }],
      ['POST', `/api/seller/shows/${dadaShow}/reorder`, { lotIds: [dadaLot] }],
      ['POST', `/api/seller/shows/${dadaShow}/go-live`],
      ['POST', `/api/seller/shows/${dadaShow}/end`],
      ['POST', `/api/seller/shows/${dadaShow}/start-next`],
      ['POST', `/api/seller/shows/${dadaShow}/pin`, { text: 'Pinned by someone else' }],
      ['POST', `/api/seller/shows/${dadaShow}/mute`, { userId: priyaId }],
      ['GET', `/api/seller/shows/${dadaShow}/mutes`],
      ['DELETE', `/api/seller/shows/${dadaShow}/mute/${priyaId}`],
      ['PATCH', `/api/seller/lots/${dadaLot}`, { title: 'Hijacked lot' }],
      ['DELETE', `/api/seller/lots/${dadaLot}`],
      ['POST', `/api/seller/lots/${dadaLot}/start`],
      ['POST', `/api/seller/lots/${dadaLot}/undo-start`],
      ['POST', `/api/seller/lots/${unsold.lotId}/relist`, { showId: cardWaliShow }],
      ['POST', `/api/seller/orders/${paid.orderId}/pack`],
      ['POST', `/api/seller/orders/${paid.orderId}/ship`, { carrier: 'Delhivery', trackingNumber: 'AWB12345' }],
      ['PATCH', `/api/seller/orders/${disputed.orderId}/tracking`, { carrier: 'Delhivery', trackingNumber: 'AWB12345' }],
      ['POST', `/api/seller/orders/${paid.orderId}/cancel`, { reason: 'Out of stock now' }],
      ['POST', `/api/seller/orders/${disputed.orderId}/dispute-response`, { response: 'Not my problem at all' }],
    ];
    for (const [method, url, body] of attempts) {
      const r = await a.call(method, url, cardWali, body);
      expect(r.status, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`).toBe(404); // round 4 B7
    }
    // Bulk routes skip orders that aren't the seller's instead of touching them.
    const bulk = await a.call('POST', '/api/seller/orders/bulk-pack', cardWali, { orderIds: [paid.orderId] });
    expect(bulk.body).toEqual({ packed: [], skipped: [{ id: paid.orderId, reason: 'Order not found' }] });
    const list = await a.call('GET', `/api/seller/orders?showId=${paid.showId}`, cardWali);
    expect(list.body).toEqual([]);

    expect((await a.db.query('SELECT title, status FROM shows WHERE id = $1', [dadaShow])).rows[0]).toMatchObject({ status: 'scheduled' });
    expect((await a.db.query('SELECT title, status FROM lots WHERE id = $1', [dadaLot])).rows[0].status).toBe('pending');
    expect((await a.db.query('SELECT status FROM orders WHERE id = $1', [paid.orderId])).rows[0].status).toBe('paid');
    expect((await a.db.query('SELECT seller_response FROM disputes WHERE order_id = $1', [disputed.orderId])).rows[0].seller_response).toBeNull();
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM show_mutes')).rows[0].n).toBe(0);
    expect((await a.db.query('SELECT COUNT(*)::int AS n FROM lots WHERE relisted_from = $1', [unsold.lotId])).rows[0].n).toBe(0);
  });

  it('the host’s mute list shows handles, never the viewer’s real name (any user id can be muted)', async () => {
    const dada = await a.login('9000000001');
    const dadaId = await a.userId('diecast_dada');
    const priyaId = await a.userId('priya_cards');
    const show = (await a.db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled'`, [dadaId])).rows[0].id as string;
    expect((await a.call('POST', `/api/seller/shows/${show}/mute`, dada, { userId: priyaId })).status).toBe(200);
    const list = await a.call('GET', `/api/seller/shows/${show}/mutes`, dada);
    expect(list.body).toEqual([{ userId: priyaId, handle: 'priya_cards' }]);
    expect(list.text).not.toContain('Priya Nair');
  });
});

// ------------------------------------------------------------------ uploads: PNG / WebP metadata (PII sweep)
describe('uploaded PNG and WebP photos lose their location metadata (like JPEG)', () => {
  const pngChunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]); // CRC not checked here
  };
  const png = () =>
    Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      pngChunk('IHDR', Buffer.alloc(13, 1)),
      pngChunk('eXIf', Buffer.from('MM\0*GPSLatitude 18.5204 GPSLongitude 73.8567', 'latin1')),
      pngChunk('tEXt', Buffer.from('Location\0Kothrud, Pune', 'latin1')),
      pngChunk('IDAT', Buffer.from('pixels-pixels', 'latin1')),
      pngChunk('IEND', Buffer.alloc(0)),
      Buffer.from('appended GPS 18.52,73.85', 'latin1'),
    ]);
  const riffChunk = (fourcc: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(fourcc, 0, 'latin1');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const webp = () => {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x0c | 0x10; // EXIF + XMP + alpha
    const body = Buffer.concat([
      riffChunk('VP8X', vp8x),
      riffChunk('VP8L', Buffer.from('lossless-bits', 'latin1')),
      riffChunk('EXIF', Buffer.from('MM\0*GPSLatitude 18.5204', 'latin1')),
      riffChunk('XMP ', Buffer.from('<x:xmpmeta>Kothrud, Pune</x:xmpmeta>', 'latin1')),
    ]);
    const head = Buffer.alloc(12);
    head.write('RIFF', 0, 'latin1');
    head.writeUInt32LE(4 + body.length, 4);
    head.write('WEBP', 8, 'latin1');
    return Buffer.concat([head, body]);
  };

  it('strips PNG text/EXIF chunks and trailing bytes, keeping the image chunks', () => {
    const out = stripPngMetadata(png());
    const text = out.toString('latin1');
    for (const gone of ['eXIf', 'tEXt', 'GPS', 'Pune', 'appended']) expect(text).not.toContain(gone);
    for (const kept of ['IHDR', 'IDAT', 'pixels-pixels', 'IEND']) expect(text).toContain(kept);
    expect(out.subarray(-12, -8).readUInt32BE(0)).toBe(0); // ends with the IEND chunk
    expect(stripPngMetadata(Buffer.from('not a png'))).toEqual(Buffer.from('not a png'));
  });

  it('strips WebP EXIF/XMP chunks, clears their VP8X flags and fixes the RIFF size', () => {
    const out = stripWebpMetadata(webp());
    const text = out.toString('latin1');
    for (const gone of ['EXIF', 'XMP ', 'GPS', 'Pune']) expect(text).not.toContain(gone);
    expect(text).toContain('lossless-bits');
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    expect(out[20] & 0x0c).toBe(0); // VP8X flags: EXIF/XMP cleared
    expect(out[20] & 0x10).toBe(0x10); // alpha kept
  });

  it('applies to real uploads', async () => {
    const a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
    try {
      const dada = await a.login('9000000001');
      for (const [type, bytes] of [['image/png', png()], ['image/webp', webp()]] as const) {
        const up = await a.call('POST', '/api/uploads', dada, bytes, { headers: { 'content-type': type } });
        expect(up.status).toBe(200);
        const stored = readFileSync(join(a.ctx.config.uploadsDir, up.body.url.replace('/uploads/', '')));
        expect(stored.toString('latin1')).not.toContain('GPS');
        expect(stored.toString('latin1')).not.toContain('Pune');
      }
    } finally {
      await a.close();
    }
  });
});
