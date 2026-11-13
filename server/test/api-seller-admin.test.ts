// Fix round 1, R2: seller, admin, order and withdrawal routes. Real HTTP API injected in-process (no ports).
// Every test builds its own sellers and buyers, so the tests don't depend on each other's leftovers.
import inject from 'light-my-request';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { signToken } from '../src/lib/auth.ts';
import { uid } from '../src/lib/util.ts';
import { acct, balance, postTxn } from '../src/services/ledger.ts';
import { completeOrder } from '../src/services/orders.ts';
import { creditTopup } from '../src/services/wallet.ts';

let built: BuiltApp;
let admin: string;

async function call(method: string, url: string, token?: string, payload?: unknown) {
  const res = await inject(built.app as any, {
    method: method as any,
    url,
    payload: payload as any,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const json = res.headers['content-type']?.toString().includes('json');
  return { status: res.statusCode, body: res.body && json ? res.json() : res.body, headers: res.headers };
}

const db = () => built.ctx.db;
const one = async (sql: string, params: unknown[] = []) => (await db().query(sql, params)).rows[0];
const tokenFor = async (userId: string) =>
  signToken(built.ctx.config.jwtSecret, userId, (await one('SELECT token_version FROM users WHERE id = $1', [userId])).token_version);

let n = 0;
interface Who {
  id: string;
  token: string;
}

async function topup(userId: string, paise: number) {
  const id = uid();
  await db().query(`INSERT INTO topups (id, user_id, amount_paise, provider) VALUES ($1,$2,$3,'dev')`, [id, userId, paise]);
  await db().tx((q) => creditTopup(q, id, `pay_${id.slice(0, 8)}`));
  return id;
}

async function addUser(handle: string, walletPaise = 0): Promise<Who> {
  n += 1;
  const id = uid();
  const phone = `97${String(10_000_000 + n)}`;
  const address = { name: handle, phone, line1: '1 Test Road', city: 'Pune', state: 'MH', pincode: '411001' };
  await db().query(
    `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address) VALUES ($1,$2,$3,$3,TRUE,TRUE,$4::jsonb)`,
    [id, phone, handle, JSON.stringify(address)],
  );
  if (walletPaise) await topup(id, walletPaise);
  return { id, token: await tokenFor(id) };
}

async function addSeller(handle: string): Promise<Who> {
  const u = await addUser(handle);
  await db().query(
    `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status, commission_bps, approved_at)
     VALUES ($1,$2,'diecast','ABCDE1234F','1234','HDFC0001234',$3::jsonb,'approved',800,now())`,
    [u.id, `${handle} store`, JSON.stringify({ name: handle, phone: '9100000009', line1: 'x', city: 'Pune', state: 'MH', pincode: '411001' })],
  );
  return u;
}

async function addShow(sellerId: string, status: 'live' | 'scheduled' | 'ended', title = 'R2 test show') {
  const id = uid();
  await db().query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, ended_at, shipping_fee_paise)
     VALUES ($1,$2,$3,'diecast', now() + interval '1 day', $4,
             CASE WHEN $4 <> 'scheduled' THEN now() END, CASE WHEN $4 = 'ended' THEN now() END, 7900)`,
    [id, sellerId, title, status],
  );
  return id;
}

let pos = 0;
async function addLot(showId: string, opts: { status?: string; price?: number; title?: string } = {}) {
  const id = uid();
  pos += 1;
  await db().query(
    `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, timer_seconds, status) VALUES ($1,$2,$3,$4,'auction',$5,30,$6)`,
    [id, showId, pos, opts.title ?? `Lot ${pos}`, opts.price ?? 100_00, opts.status ?? 'pending'],
  );
  return id;
}

/** `buyer` wins a lot at `price` in the live show; returns the order id. */
async function win(sellerId: string, showId: string, buyerId: string, price: number) {
  const lotId = await addLot(showId, { price });
  await built.ctx.engine.startLot(sellerId, lotId);
  await built.ctx.engine.placeBid(buyerId, lotId, price);
  const r = (await built.ctx.engine.finalizeNow(lotId)) as { orderId: string };
  expect(r.orderId).toBeTruthy();
  return r.orderId;
}

async function endShow(showId: string, seller: Who) {
  expect((await call('POST', `/api/seller/shows/${showId}/end`, seller.token)).status).toBe(200);
}

const orderRow = (orderId: string) => one('SELECT * FROM orders WHERE id = $1', [orderId]);
const notificationsOf = async (userId: string) =>
  (await db().query('SELECT kind, title, body FROM notifications WHERE user_id = $1 ORDER BY created_at, id', [userId])).rows;
const strikesOf = async (userId: string) =>
  (await db().query(`SELECT reason, ref_id FROM strikes WHERE user_id = $1 ORDER BY created_at`, [userId])).rows;

/** Credits a seller's payable balance directly (as if orders had completed). */
async function creditSeller(sellerId: string, paise: number) {
  await db().tx((q) =>
    postTxn(q, 'test_credit', { type: 'test', id: uid() }, [
      { account: 'external:test', amount: -paise },
      { account: acct.seller(sellerId), amount: paise },
    ]),
  );
}

/** Records socket emits while `fn` runs. */
async function captureEmits<T>(fn: () => Promise<T>) {
  const seen: { to: 'show' | 'user'; room: string; event: string; payload: any }[] = [];
  const emit = built.ctx.emit;
  const { toShow, toUser } = emit;
  emit.toShow = (room, event, payload) => (seen.push({ to: 'show', room, event, payload }), toShow.call(emit, room, event, payload));
  emit.toUser = (room, event, payload) => (seen.push({ to: 'user', room, event, payload }), toUser.call(emit, room, event, payload));
  try {
    return { result: await fn(), seen };
  } finally {
    emit.toShow = toShow;
    emit.toUser = toUser;
  }
}

describe('R2: seller, admin, order and withdrawal routes (fix round 1)', () => {
  beforeAll(async () => {
    built = await buildApp(
      { pgliteDir: 'memory://', seedDemo: true, uploadsDir: mkdtempSync(join(tmpdir(), 'boli-r2-up-')) },
      { startJobs: false, autoTimers: false },
    );
    admin = await tokenFor((await one(`SELECT id FROM users WHERE handle = 'boli_admin'`)).id);
  });
  afterAll(async () => {
    await built?.close();
  });

  it('saves the seller dispute response sent as {response}, lets the buyer dispute again after a rejection, and notifies the seller once (NEW high, MONEY-10)', async () => {
    const seller = await addSeller('r2_disputes');
    const buyer = await addUser('r2_buyer_d', 2_000_00);
    const showId = await addShow(seller.id, 'live');
    const orderId = await win(seller.id, showId, buyer.id, 300_00);
    await endShow(showId, seller);
    expect((await call('POST', `/api/seller/orders/${orderId}/ship`, seller.token, { carrier: 'delhivery', trackingNumber: 'DLR2001' })).status).toBe(200);
    expect((await orderRow(orderId)).carrier).toBe('Delhivery'); // canonical spelling
    expect((await call('POST', `/api/orders/${orderId}/dispute`, buyer.token, { reason: 'not_received', details: 'Nothing arrived after ten days.' })).status).toBe(200);

    const short = await call('POST', `/api/seller/orders/${orderId}/dispute-response`, seller.token, { response: 'Shipped' });
    expect(short.status).toBe(400);
    const text = 'Packed on camera; the courier shows it delivered to the gate on Monday.';
    expect((await call('POST', `/api/seller/orders/${orderId}/dispute-response`, seller.token, { response: text })).status).toBe(200);
    let open = (await call('GET', '/api/admin/disputes?status=open', admin)).body.find((d: any) => d.orderId === orderId);
    expect(open.sellerResponse).toBe(text);
    // Older clients that send {text} still work.
    expect((await call('POST', `/api/seller/orders/${orderId}/dispute-response`, seller.token, { text: `${text} Photos attached.` })).status).toBe(200);
    open = (await call('GET', '/api/admin/disputes?status=open', admin)).body.find((d: any) => d.orderId === orderId);
    expect(open.sellerResponse).toBe(`${text} Photos attached.`);

    // Rejected: the order goes back to shipped and the buyer can raise a different issue later (MONEY-10).
    expect((await call('POST', `/api/admin/disputes/${open.id}/resolve`, admin, { action: 'reject', note: 'Courier confirms delivery' })).status).toBe(200);
    expect((await orderRow(orderId)).status).toBe('shipped');
    const again = await call('POST', `/api/orders/${orderId}/dispute`, buyer.token, { reason: 'damaged', details: 'It finally came, but crushed.' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ disputeStatus: 'open', disputeReason: 'damaged', dispute: { reason: 'damaged', status: 'open' } });
    const third = await call('POST', `/api/orders/${orderId}/dispute`, buyer.token, { reason: 'other', details: 'Another complaint here.' });
    expect(third.status).toBe(409);
    expect(third.body.code).toBe('ALREADY_DISPUTED');
    // The seller's order list shows the order once, with the newest dispute.
    const mine = (await call('GET', `/api/seller/orders?showId=${showId}`, seller.token)).body;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ disputeStatus: 'open', disputeReason: 'damaged' });

    // A partial refund: the seller hears about it once, and the dispute is listed under partially_refunded.
    const second = (await call('GET', '/api/admin/disputes?status=open', admin)).body.find((d: any) => d.orderId === orderId);
    const before = (await notificationsOf(seller.id)).length;
    const res = await call('POST', `/api/admin/disputes/${second.id}/resolve`, admin, { action: 'partial_refund', amountPaise: 100_00, note: 'Refund for the crushed box' });
    expect(res.status).toBe(200);
    const added = (await notificationsOf(seller.id)).slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ kind: 'dispute_resolved', title: 'Dispute resolved: buyer refunded ₹100' });
    const partial = (await call('GET', '/api/admin/disputes?status=partially_refunded', admin)).body.map((d: any) => d.id);
    expect(partial).toContain(second.id);
    expect(partial).not.toContain(open.id);
  });

  it('kill switch: refunds the show’s unshipped orders and blocks going live for 24h until an admin clears it (MONEY-7, FLOWS-13)', async () => {
    const seller = await addSeller('r2_killed');
    const [b1, b2] = [await addUser('r2_kill_b1', 1_000_00), await addUser('r2_kill_b2', 1_000_00)];
    const showId = await addShow(seller.id, 'live');
    const o1 = await win(seller.id, showId, b1.id, 200_00);
    const o2 = await win(seller.id, showId, b2.id, 250_00);
    const next = await addShow(seller.id, 'scheduled');

    const stop = await call('POST', `/api/admin/shows/${showId}/stop`, admin, { reason: 'Counterfeit stock', refundUnshipped: true });
    expect(stop.status).toBe(200);
    expect(stop.body.refundedOrders.sort()).toEqual([o1, o2].sort());
    expect((await orderRow(o1)).status).toBe('refunded');
    expect((await orderRow(o2)).status).toBe('refunded');
    expect(await balance(db(), acct.wallet(b1.id))).toBe(1_000_00);
    // One summary for the seller, not one notification per order.
    const kinds = (await notificationsOf(seller.id)).map((x) => x.kind);
    expect(kinds.filter((k) => k === 'orders_refunded')).toHaveLength(1);
    expect(kinds).not.toContain('order_refunded');

    const blocked = await call('POST', `/api/seller/shows/${next}/go-live`, seller.token);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('LIVE_BLOCKED');
    const row = (await call('GET', '/api/admin/sellers?status=approved', admin)).body.find((s: any) => s.userId === seller.id);
    expect(row.liveBlockedUntil).toBeTruthy();

    expect((await call('POST', `/api/admin/sellers/${seller.id}/clear-live-block`, admin, { note: 'Stock verified' })).status).toBe(200);
    expect((await call('POST', `/api/admin/sellers/${seller.id}/clear-live-block`, admin)).status).toBe(409);
    expect((await call('POST', `/api/seller/shows/${next}/go-live`, seller.token)).status).toBe(200);
    const audit = (await call('GET', `/api/admin/audit?targetId=${seller.id}`, admin)).body.map((a: any) => a.action);
    expect(audit).toContain('seller.clear_live_block');
  });

  it('suspension can refund unshipped orders, and payouts to a held seller need an audited override (MONEY-7, SELLER_ADMIN_UX-11)', async () => {
    const seller = await addSeller('r2_suspended');
    const buyer = await addUser('r2_susp_b', 1_000_00);
    const showId = await addShow(seller.id, 'live');
    const orderId = await win(seller.id, showId, buyer.id, 300_00);
    await endShow(showId, seller);
    await creditSeller(seller.id, 5_000_00);

    const res = await call('POST', `/api/admin/sellers/${seller.id}/suspend`, admin, { reason: 'Fake listings', refundUnshipped: true });
    expect(res.status).toBe(200);
    expect(res.body.refundedOrders).toEqual([orderId]);
    expect((await orderRow(orderId)).status).toBe('refunded');
    const notice = (await notificationsOf(seller.id)).find((x) => x.kind === 'seller_suspended');
    expect(notice.body).toContain('1 paid order(s) that had not shipped were refunded');

    const row = (await call('GET', '/api/admin/payouts', admin)).body.find((s: any) => s.userId === seller.id);
    expect(row).toMatchObject({ held: true, payoutHoldReasons: ['suspended'], payable: 5_000_00 });
    const refused = await call('POST', '/api/admin/payouts', admin, { sellerId: seller.id, amountPaise: 1_000_00, reference: 'UTR-R2-HELD' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PAYOUT_HELD');
    const ok = await call('POST', '/api/admin/payouts', admin, {
      sellerId: seller.id, amountPaise: 1_000_00, reference: 'UTR-R2-HELD', override: true, note: 'Paying for orders delivered before the suspension',
    });
    expect(ok.status).toBe(200);
    const audit = (await call('GET', `/api/admin/audit?targetId=${seller.id}&action=payout.record`, admin)).body;
    expect(audit[0].details).toMatchObject({ override: true, holdReasons: ['suspended'] });
  });

  it('banning a seller refunds their unshipped orders at once (NEW: ban leaves paid orders unshippable)', async () => {
    const seller = await addSeller('r2_banned_seller');
    const buyer = await addUser('r2_ban_b', 1_000_00);
    const showId = await addShow(seller.id, 'live');
    const orderId = await win(seller.id, showId, buyer.id, 400_00);
    await endShow(showId, seller);

    const res = await call('POST', `/api/admin/users/${seller.id}/ban`, admin, { banned: true, reason: 'Fraud ring' });
    expect(res.status).toBe(200);
    expect(res.body.refundedOrders).toEqual([orderId]);
    expect((await orderRow(orderId)).status).toBe('refunded');
    expect(await balance(db(), acct.wallet(buyer.id))).toBe(1_000_00);
    expect((await one('SELECT status FROM sellers WHERE user_id = $1', [seller.id])).status).toBe('suspended');
    const notice = (await notificationsOf(seller.id)).find((x) => x.kind === 'seller_suspended');
    expect(notice.title).toBe('Your Boli account was closed');
    expect(notice.body).not.toContain('pack and ship');
  });

  it('a banned buyer keeps the order allow-list but cannot review (MONEY-11)', async () => {
    const seller = await addSeller('r2_allow_seller');
    const buyer = await addUser('r2_banned_buyer', 1_000_00);
    const showId = await addShow(seller.id, 'live');
    const orderId = await win(seller.id, showId, buyer.id, 200_00);
    await endShow(showId, seller);
    expect((await call('POST', `/api/seller/orders/${orderId}/ship`, seller.token, { carrier: 'India Post', trackingNumber: 'EE1234567IN' })).status).toBe(200);
    expect((await call('POST', `/api/admin/users/${buyer.id}/ban`, admin, { banned: true, reason: 'Chargeback abuse' })).status).toBe(200);

    const t = await tokenFor(buyer.id); // a fresh restricted session
    expect((await call('GET', '/api/orders', t)).body.map((o: any) => o.id)).toContain(orderId);
    expect((await call('GET', `/api/orders/${orderId}`, t)).status).toBe(200);
    expect((await call('POST', `/api/orders/${orderId}/confirm-delivery`, t)).body.status).toBe('delivered');
    const review = await call('POST', `/api/orders/${orderId}/review`, t, { rating: 1 });
    expect(review.status).toBe(403);
    expect((await call('GET', '/api/wallet/withdrawals', t)).status).toBe(200);
  });

  it('changing bank details re-encrypts them, holds payouts for 24h and is audited (SELLER_ADMIN_UX-2)', async () => {
    const seller = await addSeller('r2_bank'); // like a legacy seller: last 4 digits only
    await creditSeller(seller.id, 2_000_00);
    expect((await call('GET', `/api/admin/sellers/${seller.id}/bank`, admin)).status).toBe(409);
    expect((await call('PUT', '/api/seller/bank', seller.token, { bankAccount: '12', bankAccountName: 'R2', bankIfsc: 'HDFC0001234' })).status).toBe(400);
    expect((await call('PUT', '/api/seller/bank', (await addUser('r2_not_seller')).token, {
      bankAccount: '987654321098', bankAccountName: 'Nobody', bankIfsc: 'HDFC0001234',
    })).status).toBe(404);

    const res = await call('PUT', '/api/seller/bank', seller.token, { bankAccount: '987654321098', bankAccountName: 'R2 Bank', bankIfsc: 'ICIC0004321' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ bankAccountLast4: '1098', bankIfsc: 'ICIC0004321' });
    expect(res.body.payoutHoldUntil).toBeTruthy();
    const stored = await one('SELECT bank_account_enc, bank_account_last4 FROM sellers WHERE user_id = $1', [seller.id]);
    expect(stored.bank_account_enc).not.toContain('987654321098');
    expect((await call('GET', `/api/admin/sellers/${seller.id}/bank`, admin)).body).toMatchObject({ accountNumber: '987654321098', ifsc: 'ICIC0004321' });
    expect((await call('GET', '/api/seller/me', seller.token)).body).toMatchObject({ bankAccountLast4: '1098', payoutHoldReasons: ['bank_changed'] });
    expect((await notificationsOf(seller.id)).map((x) => x.kind)).toContain('bank_changed');

    const row = (await call('GET', '/api/admin/payouts', admin)).body.find((s: any) => s.userId === seller.id);
    expect(row).toMatchObject({ held: true, payoutHoldReasons: ['bank_changed'] });
    expect(row.bankChangedAt).toBeTruthy();
    expect((await call('POST', '/api/admin/payouts', admin, { sellerId: seller.id, amountPaise: 500_00, reference: 'UTR-R2-BANK' })).body.code).toBe('PAYOUT_HELD');
    // After the hold the payout goes through.
    await db().query(`UPDATE admin_actions SET created_at = now() - interval '25 hours' WHERE action = 'seller.bank_change' AND target_id = $1`, [seller.id]);
    expect((await call('POST', '/api/admin/payouts', admin, { sellerId: seller.id, amountPaise: 500_00, reference: 'UTR-R2-BANK' })).status).toBe(200);
    const audit = (await call('GET', `/api/admin/audit?targetId=${seller.id}`, admin)).body.map((a: any) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['seller.bank_change', 'payout.record']));
  });

  it('seller cancellations: no strike for out of stock before ship-by, at most one strike per show otherwise (SELLER_ADMIN_UX-10)', async () => {
    const seller = await addSeller('r2_cancels');
    const buyers = [await addUser('r2_c1', 1_000_00), await addUser('r2_c2', 1_000_00), await addUser('r2_c3', 1_000_00), await addUser('r2_c4', 1_000_00)];
    const showId = await addShow(seller.id, 'live');
    const [a, b, c] = [await win(seller.id, showId, buyers[0].id, 100_00), await win(seller.id, showId, buyers[1].id, 100_00), await win(seller.id, showId, buyers[2].id, 100_00)];
    await endShow(showId, seller);

    const phone = await call('POST', `/api/seller/orders/${a}/cancel`, seller.token, { reason: 'Call me on 98765 43210', reasonCode: 'out_of_stock' });
    expect(phone.status).toBe(400);
    const oos = await call('POST', `/api/seller/orders/${a}/cancel`, seller.token, { reason: 'The last piece was damaged in storage', reasonCode: 'out_of_stock' });
    expect(oos.body).toMatchObject({ status: 'refunded', strike: false });
    expect(await strikesOf(seller.id)).toHaveLength(0);
    expect((await call('POST', `/api/seller/orders/${b}/cancel`, seller.token, { reason: 'Changed my mind' })).body.strike).toBe(true);
    expect((await call('POST', `/api/seller/orders/${c}/cancel`, seller.token, { reason: 'Changed my mind again', reasonCode: 'other' })).body.strike).toBe(false);
    expect(await strikesOf(seller.id)).toEqual([{ reason: 'seller_cancelled', ref_id: showId }]);
    expect((await orderRow(b)).status).toBe('refunded');

    // After the ship-by deadline even an out-of-stock cancel is a strike.
    const late = await addShow(seller.id, 'live');
    const d = await win(seller.id, late, buyers[3].id, 100_00);
    await endShow(late, seller);
    await db().query(`UPDATE orders SET ship_by = now() - interval '1 hour' WHERE id = $1`, [d]);
    expect((await call('POST', `/api/seller/orders/${d}/cancel`, seller.token, { reason: 'Out of stock now', reasonCode: 'out_of_stock' })).body.strike).toBe(true);
    expect(await strikesOf(seller.id)).toHaveLength(2);
  });

  it('mutes privately for the host, lists mutes and unmutes (SELLER_ADMIN_UX-3)', async () => {
    const seller = await addSeller('r2_muter');
    const viewer = await addUser('r2_loud');
    const showId = await addShow(seller.id, 'live');
    const { seen } = await captureEmits(() => call('POST', `/api/seller/shows/${showId}/mute`, seller.token, { userId: viewer.id }));
    await new Promise((r) => setTimeout(r, 20));
    expect(seen.filter((e) => e.to === 'show' && e.event === 'chat:message')).toHaveLength(0);
    const note = seen.find((e) => e.to === 'user' && e.room === seller.id && e.event === 'chat:message');
    expect(note?.payload).toMatchObject({ showId, system: true, private: true });
    expect((await one('SELECT COUNT(*)::int AS n FROM chat_messages WHERE show_id = $1', [showId])).n).toBe(0);

    expect((await call('GET', `/api/seller/shows/${showId}/mutes`, seller.token)).body).toEqual([{ userId: viewer.id, handle: 'r2_loud' }]); // round 3: no real names (PII sweep)
    expect((await call('DELETE', `/api/seller/shows/${showId}/mute/${viewer.id}`, seller.token)).body).toEqual({ ok: true, unmuted: true });
    expect((await call('GET', `/api/seller/shows/${showId}/mutes`, seller.token)).body).toEqual([]);
    expect((await call('DELETE', `/api/seller/shows/${showId}/mute/${viewer.id}`, seller.token)).body.unmuted).toBe(false);
    expect((await call('GET', `/api/seller/shows/${showId}/mutes`, viewer.token)).status).toBe(403);
  });

  it('cancelling an upcoming show tells open show pages and reminder holders (FLOWS-9)', async () => {
    const seller = await addSeller('r2_canceller');
    const fan = await addUser('r2_fan');
    const showId = await addShow(seller.id, 'scheduled');
    await db().query('INSERT INTO show_reminders (show_id, user_id) VALUES ($1,$2)', [showId, fan.id]);
    const { result, seen } = await captureEmits(() => call('POST', `/api/seller/shows/${showId}/cancel`, seller.token));
    expect(result.status).toBe(200);
    expect(seen).toContainEqual(expect.objectContaining({ to: 'show', room: showId, event: 'show:status', payload: { showId, status: 'cancelled' } }));
    expect((await notificationsOf(fan.id)).map((x) => x.kind)).toEqual(['show_cancelled']);
    expect((await call('POST', `/api/seller/shows/${showId}/cancel`, seller.token)).status).toBe(409);
  });

  it('relists an unsold item from an ended show into another upcoming show (SELLER_ADMIN_UX-9)', async () => {
    const seller = await addSeller('r2_relister');
    const ended = await addShow(seller.id, 'ended');
    const lotId = await addLot(ended, { status: 'unsold', title: 'Unsold Skyline' });
    const upcoming = await addShow(seller.id, 'scheduled');
    expect((await call('POST', `/api/seller/lots/${lotId}/relist`, seller.token, {})).status).toBe(409); // its own show is over
    const someoneElse = await addShow((await addSeller('r2_other_seller')).id, 'scheduled');
    expect((await call('POST', `/api/seller/lots/${lotId}/relist`, seller.token, { showId: someoneElse })).status).toBe(404); // round 4 B7

    const res = await call('POST', `/api/seller/lots/${lotId}/relist`, seller.token, { showId: upcoming, startPricePaise: 150_00 });
    expect(res.status).toBe(200);
    expect(res.body.showId).toBe(upcoming);
    const copy = await one('SELECT show_id, title, status, start_price_paise, relisted_from FROM lots WHERE id = $1', [res.body.id]);
    expect(copy).toMatchObject({ show_id: upcoming, title: 'Unsold Skyline', status: 'pending', start_price_paise: 150_00, relisted_from: lotId });
  });

  it('serves a monthly statement as JSON and as a CSV that spreadsheets cannot execute (SELLER_ADMIN_UX-12)', async () => {
    const seller = await addSeller('r2_statements');
    const buyer = await addUser('r2_stmt_b', 1_000_00);
    const showId = await addShow(seller.id, 'live', '=HYPERLINK("http://x")');
    const orderId = await win(seller.id, showId, buyer.id, 500_00);
    await endShow(showId, seller);
    await call('POST', `/api/seller/orders/${orderId}/ship`, seller.token, { carrier: 'DTDC', trackingNumber: 'D12345' });
    await call('POST', `/api/orders/${orderId}/confirm-delivery`, buyer.token);
    const settled = await db().tx((q) => completeOrder(q, built.ctx.emit, built.ctx.config, orderId));

    const json = await call('GET', '/api/seller/statements', seller.token);
    expect(json.status).toBe(200);
    // Round 4 B3: the round-2 keys (lines, totals.orders/itemsPaise/netPaise) are gone; the contract-6 ones carry the same numbers.
    expect(json.body.orders).toHaveLength(1);
    expect(json.body.orders[0]).toMatchObject({ orderId, itemsTotalPaise: 500_00, shippingPaise: 79_00, sellerNetPaise: settled.sellerNet });
    expect(json.body.totals).toMatchObject({ orderCount: 1, sellerNetPaise: settled.sellerNet, commissionPaise: settled.commission, tdsPaise: settled.tds });

    const csv = await call('GET', `/api/seller/statements?month=${json.body.month}&format=csv`, seller.token);
    expect(csv.status).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('text/csv');
    expect(String(csv.headers['content-disposition'])).toContain(`boli-statement-${json.body.month}.csv`);
    const lines = String(csv.body).trim().split('\r\n');
    expect(lines[0]).toMatch(/^Order,Completed \(IST\),Show,/);
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(lines[1]).toContain(',500.00,79.00,');
    expect(lines[2]).toMatch(/^TOTAL,,1 orders,500\.00,/);

    expect((await call('GET', '/api/seller/statements?month=2026-13', seller.token)).status).toBe(400);
    expect((await call('GET', '/api/seller/statements?month=2001-01', seller.token)).body.orders).toEqual([]);
  });

  it('keeps contact details out of carriers and public reviews (SECURITY-10)', async () => {
    const seller = await addSeller('r2_carrier');
    const buyer = await addUser('r2_carrier_b', 1_000_00);
    const showId = await addShow(seller.id, 'live');
    const orderId = await win(seller.id, showId, buyer.id, 300_00);
    await endShow(showId, seller);
    for (const bad of ['WhatsApp 98765 43210', 'Courier 9876543210', 'ship.example.com']) {
      expect((await call('POST', `/api/seller/orders/${orderId}/ship`, seller.token, { carrier: bad, trackingNumber: 'AWB12345' })).status).toBe(400);
    }
    expect((await call('POST', `/api/seller/orders/${orderId}/ship`, seller.token, { carrier: 'Shree Anjani Courier', trackingNumber: 'AWB12345' })).status).toBe(200);
    expect((await call('PATCH', `/api/seller/orders/${orderId}/tracking`, seller.token, { carrier: 'call 98765 43210', trackingNumber: 'AWB12346' })).status).toBe(400);
    expect((await call('PATCH', `/api/seller/orders/${orderId}/tracking`, seller.token, { carrier: 'BLUE DART', trackingNumber: 'AWB12346' })).body.carrier).toBe('Blue Dart');

    await call('POST', `/api/orders/${orderId}/confirm-delivery`, buyer.token);
    expect((await call('POST', `/api/orders/${orderId}/review`, buyer.token, { rating: 5, comment: 'Great! WhatsApp me on 98765 43210 for more' })).status).toBe(200);
    const review = await one('SELECT comment FROM reviews WHERE order_id = $1', [orderId]);
    expect(review.comment).not.toMatch(/98765/);
    expect(review.comment).not.toMatch(/whatsapp/i);
  });

  it('a UTR is recorded once across payouts and withdrawals, and a duplicate is a 409, never a 500 (NEW: duplicate UTR)', async () => {
    const user = await addUser('r2_utr_user');
    const topupId = await topup(user.id, 2_000_00);
    // Old enough to be withdrawable.
    await db().query(`UPDATE ledger_txns SET created_at = now() - interval '10 days' WHERE ref_type = 'topup' AND ref_id = $1`, [topupId]);
    const w = await call('POST', '/api/wallet/withdrawals', user.token, { amountPaise: 1_000_00, upiId: 'r2utr@okhdfcbank' });
    expect(w.status).toBe(200);
    expect((await call('POST', `/api/admin/withdrawals/${w.body.id}/paid`, admin, { reference: 'UTR-R2-SHARED' })).status).toBe(200);

    const [s1, s2] = [await addSeller('r2_utr_s1'), await addSeller('r2_utr_s2')];
    await creditSeller(s1.id, 1_000_00);
    await creditSeller(s2.id, 1_000_00);
    const dup = await call('POST', '/api/admin/payouts', admin, { sellerId: s1.id, amountPaise: 100_00, reference: 'UTR-R2-SHARED' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('DUPLICATE_REFERENCE');
    const both = await Promise.all([
      call('POST', '/api/admin/payouts', admin, { sellerId: s1.id, amountPaise: 100_00, reference: 'UTR-R2-RACE' }),
      call('POST', '/api/admin/payouts', admin, { sellerId: s2.id, amountPaise: 100_00, reference: 'UTR-R2-RACE' }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('withdrawals hold back recent top-ups; an admin can include them explicitly (NEW: top-up cash-out)', async () => {
    const user = await addUser('r2_cashout', 1_000_00); // topped up just now
    const res = await call('POST', '/api/wallet/withdrawals', user.token, { amountPaise: 500_00, upiId: 'fraud@okaxis' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TOPUP_COOLING');
    expect(await balance(db(), acct.wallet(user.id))).toBe(1_000_00);

    const onBehalf = await call('POST', '/api/admin/withdrawals', admin, {
      userId: user.id, amountPaise: 500_00, upiId: 'owner@okaxis', note: 'Verified owner, returning the balance', includeCooling: true,
    });
    expect(onBehalf.status).toBe(200);
    const audit = (await call('GET', `/api/admin/audit?targetId=${onBehalf.body.id}`, admin)).body[0];
    expect(audit.details).toMatchObject({ includeCooling: true });
    const pending = (await call('GET', '/api/admin/withdrawals', admin)).body.find((x: any) => x.id === onBehalf.body.id);
    expect(pending.lastTopupAt).toBeTruthy();
  });
});
