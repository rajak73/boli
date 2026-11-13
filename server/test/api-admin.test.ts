// Admin console money paths: guarded refunds, dispute resolution (full, partial, reject), payouts,
// bans and the audit trail. Real HTTP API, injected in-process (no network ports).
import inject from 'light-my-request';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { settleOrder } from '../src/lib/money.ts';
import { uid } from '../src/lib/util.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import { acct, balance } from '../src/services/ledger.ts';
import { ledgerTotal } from './helpers.ts';

let built: BuiltApp;

async function call(method: string, url: string, token?: string, payload?: unknown) {
  const res = await inject(built.app as any, {
    method: method as any,
    url,
    payload: payload as any,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
}

async function login(phone: string) {
  await call('POST', '/api/auth/otp/request', undefined, { phone });
  const r = await call('POST', '/api/auth/otp/verify', undefined, { phone, code: '123456' });
  expect(r.status).toBe(200);
  return r.body.token as string;
}

const userId = async (handle: string) => (await built.ctx.db.query('SELECT id FROM users WHERE handle=$1', [handle])).rows[0].id as string;

/** A live show with one auction lot, won by `buyer` at `price`, show ended: returns the order id. */
async function wonOrder(sellerHandle: string, sellerToken: string, buyerHandle: string, price: number) {
  const { db, engine } = built.ctx;
  const sellerId = await userId(sellerHandle);
  const buyerId = await userId(buyerHandle);
  const showId = uid();
  const lotId = uid();
  await db.query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, shipping_fee_paise)
     VALUES ($1,$2,'Admin test show','diecast',now(),'live',now(),7900)`,
    [showId, sellerId],
  );
  await db.query(
    `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, timer_seconds) VALUES ($1,$2,1,'Test lot','auction',$3,30)`,
    [lotId, showId, price],
  );
  await engine.startLot(sellerId, lotId);
  await engine.placeBid(buyerId, lotId, price);
  const r = (await engine.finalizeNow(lotId)) as { orderId: string };
  expect((await call('POST', `/api/seller/shows/${showId}/end`, sellerToken)).status).toBe(200);
  return r.orderId;
}

const orderStatus = async (orderId: string) => (await built.ctx.db.query('SELECT status, refunded_paise FROM orders WHERE id=$1', [orderId])).rows[0];

describe('admin console money paths', () => {
  let dada: string, cardWali: string, rohan: string, priya: string, admin: string;

  beforeAll(async () => {
    built = await buildApp(
      { pgliteDir: 'memory://', seedDemo: true, uploadsDir: mkdtempSync(join(tmpdir(), 'boli-admin-up-')) },
      { startJobs: false, autoTimers: false },
    );
    [dada, cardWali, rohan, priya, admin] = await Promise.all([
      login('9000000001'), login('9000000004'), login('9000000002'), login('9000000003'), login('9999999999'),
    ]);
  });
  afterAll(async () => {
    await built?.close();
  });

  it('refuses a refund made from a stale screen (SELLER_ADMIN_UX-1)', async () => {
    const orderId = await wonOrder('diecast_dada', dada, 'rohan_hw', 5000);
    expect((await call('POST', `/api/seller/orders/${orderId}/ship`, dada, { carrier: 'Delhivery', trackingNumber: 'DL0001' })).status).toBe(200);
    // The admin was looking at the Late tab when it was still 'paid'.
    const r = await call('POST', `/api/admin/orders/${orderId}/refund`, admin, { expectedStatuses: ['paid'], note: 'Seller is late' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('STATE_CHANGED');
    expect((await orderStatus(orderId)).status).toBe('shipped');
  });

  it('a refunded dispute cannot be rejected afterwards, so the seller is never paid from empty escrow (MONEY-1)', async () => {
    const orderId = await wonOrder('diecast_dada', dada, 'rohan_hw', 6000);
    await call('POST', `/api/seller/orders/${orderId}/ship`, dada, { carrier: 'Delhivery', trackingNumber: 'DL0002' });
    const d = await call('POST', `/api/orders/${orderId}/dispute`, rohan, { reason: 'not_received', details: 'Nothing arrived after a week.' });
    expect(d.status).toBe(200);
    const sellerBefore = await balance(built.ctx.db, acct.seller(await userId('diecast_dada')));

    expect((await call('POST', `/api/admin/orders/${orderId}/refund`, admin, { expectedStatuses: ['disputed'], note: 'Courier lost it' })).status).toBe(200);
    const open = await call('GET', '/api/admin/disputes?status=open', admin);
    const dispute = (await built.ctx.db.query('SELECT id, status FROM disputes WHERE order_id=$1', [orderId])).rows[0];
    expect(dispute.status).toBe('refunded'); // closed by the full refund
    expect(open.body.find((x: any) => x.orderId === orderId)).toBeUndefined();

    const reject = await call('POST', `/api/admin/disputes/${dispute.id}/resolve`, admin, { action: 'reject', note: 'Late click from a stale screen' });
    expect(reject.status).toBe(409);
    await runJobsOnce(built.ctx);
    expect((await orderStatus(orderId)).status).toBe('refunded');
    expect(await balance(built.ctx.db, acct.escrow(orderId))).toBe(0);
    expect(await balance(built.ctx.db, acct.seller(await userId('diecast_dada')))).toBe(sellerBefore);
    expect(await ledgerTotal(built.ctx.db)).toBe(0);
  });

  it('a partial refund closes the dispute and the rest is paid to the seller (SELLER_ADMIN_UX-5)', async () => {
    const orderId = await wonOrder('card_wali', cardWali, 'priya_cards', 20000);
    await call('POST', `/api/seller/orders/${orderId}/ship`, cardWali, { carrier: 'India Post', trackingNumber: 'EE000000001IN' });
    expect((await call('POST', `/api/orders/${orderId}/confirm-delivery`, priya)).status).toBe(200);
    expect((await call('POST', `/api/orders/${orderId}/dispute`, priya, { reason: 'damaged', details: 'The case arrived cracked.' })).status).toBe(200);
    const dispute = (await built.ctx.db.query('SELECT id FROM disputes WHERE order_id=$1', [orderId])).rows[0];
    const sellerId = await userId('card_wali');
    const before = await balance(built.ctx.db, acct.seller(sellerId));

    const res = await call('POST', `/api/admin/disputes/${dispute.id}/resolve`, admin, {
      action: 'partial_refund', amountPaise: 5000, note: 'Refund for the cracked case only', strikeSeller: false,
    });
    expect(res.status).toBe(200);
    expect(await orderStatus(orderId)).toMatchObject({ status: 'delivered', refunded_paise: 5000 });
    const d = (await built.ctx.db.query('SELECT status, refund_paise FROM disputes WHERE id=$1', [dispute.id])).rows[0];
    expect(d).toMatchObject({ status: 'refunded', refund_paise: 5000 });

    built.ctx.config.rules.disputeWindowHours = 0; // let the escrow job release it now
    await runJobsOnce(built.ctx);
    expect((await orderStatus(orderId)).status).toBe('completed');
    const s = settleOrder({ itemsTotal: 20000, shipping: 7900, refunded: 5000 }, 800, 1800, 10);
    expect((await balance(built.ctx.db, acct.seller(sellerId))) - before).toBe(s.sellerNet);
    expect(await ledgerTotal(built.ctx.db)).toBe(0);
  });

  it('records each payout once and never more than the balance (MONEY-5)', async () => {
    const rows = (await call('GET', '/api/admin/payouts', admin)).body;
    const row = rows.find((x: any) => x.storeName === 'Card Wali');
    expect(row.payable).toBeGreaterThan(200);
    expect((await call('POST', '/api/admin/payouts', admin, { sellerId: row.userId, amountPaise: row.payable + 1, reference: 'UTR-TOO-MUCH' })).status).toBe(400);
    expect((await call('POST', '/api/admin/payouts', admin, { sellerId: row.userId, amountPaise: 100, reference: 'UTR-ONE' })).status).toBe(200);
    const dup = await call('POST', '/api/admin/payouts', admin, { sellerId: row.userId, amountPaise: 100, reference: 'UTR-ONE' });
    expect(dup.status).toBe(409);
    const rest = row.payable - 100;
    const both = await Promise.all([
      call('POST', '/api/admin/payouts', admin, { sellerId: row.userId, amountPaise: rest, reference: 'UTR-A' }),
      call('POST', '/api/admin/payouts', admin, { sellerId: row.userId, amountPaise: rest, reference: 'UTR-B' }),
    ]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await balance(built.ctx.db, acct.seller(row.userId))).toBe(0);
    const audit = (await call('GET', `/api/admin/audit?targetId=${row.userId}`, admin)).body;
    expect(audit.filter((a: any) => a.action === 'payout.record')).toHaveLength(2);
  });

  it('stores bank details encrypted and audits every reveal (SELLER_ADMIN_UX-2)', async () => {
    const seed = await call('GET', `/api/admin/sellers/${await userId('card_wali')}/bank`, admin);
    expect(seed.status).toBe(409); // seeded seller: last 4 digits only

    const t = await login('9123456781');
    await call('PATCH', '/api/me', t, { name: 'Stamp Seller', handle: 'stamp_seller', isAdult: true, onboarded: true });
    const apply = await call('POST', '/api/seller/apply', t, {
      storeName: 'Stamp Corner', legalName: 'Stamp Seller', acceptedSellerTermsVersion: '2026-11-13', category: 'coins_notes', pan: 'ABCDE1234F', bankAccount: '123456789012',
      bankAccountName: 'Stamp Seller', bankIfsc: 'SBIN0001234',
      pickupAddress: { name: 'Stamp Seller', phone: '9123456781', line1: '1 MG Road', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    });
    expect(apply.status).toBe(200);
    const sellerId = await userId('stamp_seller');
    const stored = (await built.ctx.db.query('SELECT bank_account_enc, bank_account_last4 FROM sellers WHERE user_id=$1', [sellerId])).rows[0];
    expect(stored.bank_account_enc).not.toContain('123456789012');
    expect(stored.bank_account_last4).toBe('9012');
    expect((await call('POST', `/api/admin/sellers/${sellerId}/approve`, admin, { founding: true })).status).toBe(200);
    expect((await call('POST', `/api/admin/sellers/${sellerId}/approve`, admin, { founding: true })).status).toBe(409);

    const reveal = await call('GET', `/api/admin/sellers/${sellerId}/bank`, admin);
    expect(reveal.body).toMatchObject({ accountNumber: '123456789012', ifsc: 'SBIN0001234', accountName: 'Stamp Seller' });
    const audit = (await call('GET', `/api/admin/audit?targetId=${sellerId}`, admin)).body.map((a: any) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['seller.approve', 'seller.bank_reveal']));
    // Non-admins can't see it.
    expect((await call('GET', `/api/admin/sellers/${sellerId}/bank`, rohan)).status).toBe(403);
  });

  it('changes seller terms with an audit record, keeping founding terms unless asked', async () => {
    const sellerId = await userId('card_wali');
    expect((await call('PATCH', `/api/admin/sellers/${sellerId}`, admin, { commissionBps: 600 })).status).toBe(200);
    const s = (await built.ctx.db.query('SELECT commission_bps, founding FROM sellers WHERE user_id=$1', [sellerId])).rows[0];
    expect(s).toMatchObject({ commission_bps: 600, founding: false });
    expect((await call('PATCH', `/api/admin/sellers/${sellerId}`, admin, {})).status).toBe(400);
  });

  it('banning a seller signs them out everywhere and suspends the store', async () => {
    const sellerId = await userId('diecast_dada');
    expect((await call('GET', '/api/seller/me', dada)).status).toBe(200);
    const r = await call('POST', `/api/admin/users/${sellerId}/ban`, admin, { banned: true, reason: 'Shill bidding confirmed' });
    expect(r.status).toBe(200);
    expect((await call('GET', '/api/seller/me', dada)).status).toBe(401); // old token revoked
    const s = (await built.ctx.db.query('SELECT status, suspended_reason FROM sellers WHERE user_id=$1', [sellerId])).rows[0];
    expect(s.status).toBe('suspended');
    const actions = (await call('GET', `/api/admin/audit?targetId=${sellerId}`, admin)).body.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['user.ban', 'seller.suspend']));
    // Admins can't be banned, and banning twice is a conflict.
    expect((await call('POST', `/api/admin/users/${sellerId}/ban`, admin, { banned: true, reason: 'again' })).status).toBe(409);
    expect((await call('POST', `/api/admin/users/${await userId('boli_admin')}/ban`, admin, { banned: true, reason: 'nope' })).status).toBe(403);
  });
});
