// End-to-end business flow through the real HTTP API, without opening a network port
// (requests are injected straight into the Express app).
import inject from 'light-my-request';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import { ledgerTotal } from './helpers.ts';

let built: BuiltApp;

async function call(method: string, url: string, token?: string, payload?: unknown) {
  const res = await inject(built.app as any, {
    method: method as any,
    url,
    payload: payload as any,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const body = res.body ? res.json() : null;
  return { status: res.statusCode, body };
}

async function login(phone: string) {
  const r1 = await call('POST', '/api/auth/otp/request', undefined, { phone });
  expect(r1.status).toBe(200);
  const r2 = await call('POST', '/api/auth/otp/verify', undefined, { phone, code: '123456' });
  expect(r2.status).toBe(200);
  return r2.body.token as string;
}

describe('Boli API end-to-end', () => {
  let seller: string, rohan: string, priya: string, admin: string;
  let showId: string;

  beforeAll(async () => {
    built = await buildApp(
      { pgliteDir: 'memory://', seedDemo: true, uploadsDir: mkdtempSync(join(tmpdir(), 'boli-up-')) },
      { startJobs: false },
    );
    built.ctx.config.rules.disputeWindowHours = 0; // release escrow immediately in tests
    [seller, rohan, priya, admin] = await Promise.all([
      login('9000000001'), login('9000000002'), login('9000000003'), login('9999999999'),
    ]);
  });
  afterAll(async () => {
    await built.close();
  });

  it('validates input and auth', async () => {
    expect((await call('POST', '/api/auth/otp/request', undefined, { phone: '12345' })).status).toBe(400);
    expect((await call('POST', '/api/auth/otp/verify', undefined, { phone: '9000000002', code: '000000' })).body.code).toBe('OTP_EXPIRED');
    expect((await call('GET', '/api/wallet')).status).toBe(401);
    expect((await call('GET', '/api/admin/overview', rohan)).status).toBe(403);
    expect((await call('GET', '/api/seller/shows', rohan)).status).toBe(403);
  });

  it('serves the home feed and show page', async () => {
    const home = await call('GET', '/api/home', rohan);
    expect(home.status).toBe(200);
    expect(home.body.upcoming.length).toBe(2);
    expect(home.body.startingAtOne.length).toBeGreaterThan(0);
    showId = home.body.upcoming.find((s: any) => s.storeName === 'Diecast Dada').id;
    const show = await call('GET', `/api/shows/${showId}`, rohan);
    expect(show.body.lots.length).toBe(6);
    expect(show.body.isFollowing).toBe(true);
    const vt = await call('GET', `/api/shows/${showId}/video-token`, rohan);
    expect(vt.body.enabled).toBe(false); // LiveKit not configured in tests
  });

  it('runs a live show: go live, auction, buy now, end show', async () => {
    const live = await call('POST', `/api/seller/shows/${showId}/go-live`, seller);
    expect(live.status).toBe(200);
    const notes = await call('GET', '/api/me/notifications', rohan);
    expect(notes.body.items.some((n: any) => n.kind === 'show_live')).toBe(true);

    const detail = await call('GET', `/api/seller/shows/${showId}`, seller);
    const camaro = detail.body.lots.find((l: any) => l.title.includes('Camaro'));
    const fivePack = detail.body.lots.find((l: any) => l.type === 'buy_now');
    const start = await call('POST', `/api/seller/lots/${camaro.id}/start`, seller, { timerSeconds: 20 });
    expect(start.status).toBe(200);
    expect(start.body.minNextBid).toBe(100);

    const { engine, db } = built.ctx;
    const ids = (await db.query(`SELECT id, handle FROM users WHERE handle IN ('rohan_hw','priya_cards')`)).rows;
    const rohanId = ids.find((u) => u.handle === 'rohan_hw').id;
    const priyaId = ids.find((u) => u.handle === 'priya_cards').id;
    await engine.placeBid(rohanId, camaro.id, 100);
    await engine.placeBid(priyaId, camaro.id, 1100);
    await new Promise((r) => setTimeout(r, 300)); // bid throttle
    await engine.placeBid(rohanId, camaro.id, 6100);
    const ended = await engine.finalizeNow(camaro.id);
    expect(ended).toMatchObject({ result: 'sold', price: 6100 });

    await engine.buyNow(rohanId, fivePack.id, 1, fivePack.buyNowPricePaise);
    // Can't end while... nothing running now, so ending works.
    expect((await call('POST', `/api/seller/shows/${showId}/end`, seller)).status).toBe(200);

    const wallet = await call('GET', '/api/wallet', rohan);
    expect(wallet.body.balance).toBe(10_000_00 - 6100 - 349_00 - 7900);
    expect(wallet.body.held).toBe(0);
    const priyaWallet = await call('GET', '/api/wallet', priya);
    expect(priyaWallet.body.held).toBe(0); // outbid hold released
  });

  it('ships, delivers and releases escrow to the seller, then pays out', async () => {
    const orders = await call('GET', '/api/orders', rohan);
    expect(orders.body).toHaveLength(1);
    const order = orders.body[0];
    expect(order.itemCount).toBe(2);
    expect(order.totalPaise).toBe(6100 + 349_00 + 7900);

    const sellerOrders = await call('GET', '/api/seller/orders', seller);
    expect(sellerOrders.body[0].items).toHaveLength(2);
    expect((await call('POST', `/api/seller/orders/${order.id}/pack`, seller)).status).toBe(200);
    expect((await call('POST', `/api/seller/orders/${order.id}/ship`, seller, { carrier: 'Delhivery', trackingNumber: 'DL123456' })).status).toBe(200);
    expect((await call('POST', `/api/orders/${order.id}/confirm-delivery`, rohan)).body.status).toBe('delivered');
    expect((await call('POST', `/api/orders/${order.id}/review`, rohan, { rating: 5, comment: 'Mint condition!' })).status).toBe(200);

    const stats = await runJobsOnce(built.ctx);
    expect(stats.completed).toBe(1);
    const done = await call('GET', `/api/orders/${order.id}`, rohan);
    expect(done.body.status).toBe('completed');

    const me = await call('GET', '/api/seller/me', seller);
    // Diecast Dada is a founding seller: 0% commission, only 0.1% TDS withheld.
    const total = 6100 + 349_00 + 7900;
    expect(me.body.payable).toBe(total - Math.round(total / 1000));

    const payouts = await call('GET', '/api/admin/payouts', admin);
    const row = payouts.body.find((p: any) => p.storeName === 'Diecast Dada');
    expect(row.payable).toBe(me.body.payable);
    expect((await call('POST', '/api/admin/payouts', admin, { sellerId: row.userId, amountPaise: row.payable, reference: 'UTR123' })).status).toBe(200);
    expect((await call('GET', '/api/seller/me', seller)).body.payable).toBe(0);
  });

  it('handles a dispute with a refund', async () => {
    const home = await call('GET', '/api/home', priya);
    const pk = home.body.upcoming.find((s: any) => s.storeName === 'Card Wali');
    const cardWali = await login('9000000004');
    await call('POST', `/api/seller/shows/${pk.id}/go-live`, cardWali);
    const detail = await call('GET', `/api/seller/shows/${pk.id}`, cardWali);
    const gengar = detail.body.lots.find((l: any) => l.title.includes('Gengar'));
    await call('POST', `/api/seller/lots/${gengar.id}/start`, cardWali, {});
    const priyaId = (await built.ctx.db.query(`SELECT id FROM users WHERE handle='priya_cards'`)).rows[0].id;
    const before = (await call('GET', '/api/wallet', priya)).body.balance;
    await built.ctx.engine.placeBid(priyaId, gengar.id, 100);
    await built.ctx.engine.finalizeNow(gengar.id);
    await call('POST', `/api/seller/shows/${pk.id}/end`, cardWali);
    const order = (await call('GET', '/api/orders', priya)).body[0];
    await call('POST', `/api/seller/orders/${order.id}/ship`, cardWali, { carrier: 'India Post', trackingNumber: 'EE123456789IN' });

    const d = await call('POST', `/api/orders/${order.id}/dispute`, priya, { reason: 'counterfeit', details: 'The card is clearly a fake print.' });
    expect(d.body.status).toBe('disputed');
    const open = await call('GET', '/api/admin/disputes', admin);
    expect(open.body).toHaveLength(1);
    const res = await call('POST', `/api/admin/disputes/${open.body[0].id}/resolve`, admin, { action: 'refund', note: 'Seller could not prove authenticity', strikeSeller: true });
    expect(res.status).toBe(200);
    expect((await call('GET', '/api/wallet', priya)).body.balance).toBe(before);
    expect((await call('GET', `/api/orders/${order.id}`, priya)).body.status).toBe('refunded');
    expect(await ledgerTotal(built.ctx.db)).toBe(0);
  });

  it('onboards a new seller through apply + admin approval', async () => {
    const t = await login('9123456780');
    expect((await call('PATCH', '/api/me', t, { name: 'New Seller', handle: 'new_seller', isAdult: true, onboarded: true })).status).toBe(200);
    const bad = await call('POST', '/api/seller/apply', t, { storeName: 'Coins Corner' });
    expect(bad.status).toBe(400);
    const ok = await call('POST', '/api/seller/apply', t, {
      storeName: 'Coins Corner', legalName: 'New Seller', acceptedSellerTermsVersion: '2026-11-13', category: 'coins_notes', pan: 'ABCDE1234F', bankAccount: '123456789012', bankAccountName: 'New Seller', bankIfsc: 'SBIN0001234',
      pickupAddress: { name: 'New Seller', phone: '9123456780', line1: '1 MG Road', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    });
    expect(ok.body.status).toBe('pending');
    const pending = await call('GET', '/api/admin/sellers?status=pending', admin);
    const app = pending.body.find((s: any) => s.storeName === 'Coins Corner');
    expect((await call('POST', `/api/admin/sellers/${app.userId}/approve`, admin, { founding: true })).status).toBe(200);
    const show = await call('POST', '/api/seller/shows', t, { title: 'Old coins night', category: 'coins_notes', scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(show.status).toBe(200);
    const lot = await call('POST', `/api/seller/shows/${show.body.id}/lots`, t, { title: '1 Rupee 1947', type: 'auction', startPricePaise: 100 });
    expect(lot.status).toBe(200);
  });

  it('accepts real images only', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const ok = await inject(built.app as any, { method: 'POST', url: '/api/uploads', payload: png, headers: { authorization: `Bearer ${seller}`, 'content-type': 'image/png' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().url).toMatch(/^\/uploads\/.+\.png$/);
    const fake = await inject(built.app as any, { method: 'POST', url: '/api/uploads', payload: Buffer.from('not an image'), headers: { authorization: `Bearer ${seller}`, 'content-type': 'image/png' } });
    expect(fake.statusCode).toBe(400);
  });
});
