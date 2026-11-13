// Round 4 (R4s): fixes from the fresh-eyes review of the round-3 server code (Part A) and the server leftovers
// B1-B7 (docs/round-4.md, docs/round-4-server.md). Real HTTP app or the realtime harness, injected in-process.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, MAX_COMMISSION_BPS, MAX_EVIDENCE_PHOTOS, MAX_SHIPPING_FEE_PAISE, MAX_WITHDRAWAL_PAISE } from '../src/config.ts';
import { createTestDb, migrate, MIGRATIONS_DIR } from '../src/db/index.ts';
import { HttpError, uid } from '../src/lib/util.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import { platformRules } from '../src/services/policy.ts';
import { deleteAccount } from '../src/services/account.ts';
import { LINKED_ACCOUNT_BUY_MESSAGE, LINKED_ACCOUNT_MESSAGE } from '../src/services/auction.ts';
import { ADDRESS_PHONE_CHANGES_PER_DAY, LINKED_ACCOUNT_ALERT_AFTER } from '../src/services/risk.ts';
import { goLive } from '../src/services/shows.ts';
import { FakeIo, makeApp, makeRealtime } from './realtime-harness.ts';

type App = Awaited<ReturnType<typeof makeApp>>;

interface OrderSpec {
  buyerId: string;
  sellerId: string;
  status: string;
  /** Days ago the parcel shipped (null: never shipped). */
  shippedDaysAgo?: number | null;
  /** Days ago escrow was released (status completed). */
  completedDaysAgo?: number;
  refundedDaysAgo?: number;
  pricePaise?: number;
}

/** An order of an ended show, shipping to the buyer's profile address (the snapshot the engine takes). */
async function addOrder(a: App, o: OrderSpec) {
  const showId = uid();
  const lotId = uid();
  const orderId = uid();
  const price = o.pricePaise ?? 1_500_00;
  const ago = (d: number | null | undefined) => (d === null || d === undefined ? null : new Date(Date.now() - d * 86_400_000).toISOString());
  await a.db.query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, ended_at, shipping_fee_paise)
     VALUES ($1,$2,'Ended show','diecast',now() - interval '60 days','ended',now() - interval '60 days',now() - interval '60 days',7900)`,
    [showId, o.sellerId],
  );
  await a.db.query(
    `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, status, winner_id, final_price_paise)
     VALUES ($1,$2,1,'Skyline R34','auction',100,'sold',$3,$4)`,
    [lotId, showId, o.buyerId, price],
  );
  await a.db.query(
    `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, commission_bps,
                         shipping_address, paid_at, shipped_at, completed_at, refunded_at, refunded_paise)
     VALUES ($1,$2,$3,$4,$5,$6,7900,$7,800,(SELECT address FROM users WHERE id = $3), now() - interval '60 days',$8,$9,$10,$11)`,
    [orderId, showId, o.buyerId, o.sellerId, o.status, price, price + 7900, ago(o.shippedDaysAgo), ago(o.completedDaysAgo),
      ago(o.refundedDaysAgo), o.status === 'refunded' ? price + 7900 : 0],
  );
  await a.db.query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,'Skyline R34',$4,'auction')`, [
    uid(), orderId, lotId, price,
  ]);
  return { showId, lotId, orderId };
}

const configProblems = (env: Record<string, string>) => {
  try {
    loadConfig({}, { NODE_ENV: 'test', ...env });
    return [];
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).problems;
  }
};

// ------------------------------------------------------------------ B1: GET /api/platform rules
describe('B1: GET /api/platform serves the rules as enforced', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  const RULE_KEYS = [
    'disputeWindowHours', 'shipWithinHours', 'autoRefundAfterHours', 'autoDeliverDays', 'topupCoolingDays',
    'minWithdrawalPaise', 'maxWithdrawalPaise', 'antiSnipeSeconds', 'defaultBidLimitPaise', 'trustedBidLimitPaise',
    'trustedAfterOrders', 'trustedOrderMinPaise', 'standardCommissionBps', 'gstOnCommissionBps', 'tdsBps',
    'maxCommissionBps', 'strikesToSuspend', 'strikeWindowDays', 'maxShippingFeePaise', 'maxEvidencePhotos',
    'bankChangeHoldHours',
    // Round 5 B4.
    'exportsPerDay', 'addressPhoneChangesPerDay',
  ];

  it('has exactly the contract keys, all integers, with the default values', async () => {
    const r = await a.call('GET', '/api/platform');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.rules).sort()).toEqual([...RULE_KEYS].sort());
    for (const k of RULE_KEYS) expect(Number.isInteger(r.body.rules[k]), k).toBe(true);
    expect(r.body.rules).toEqual({
      disputeWindowHours: 48,
      shipWithinHours: 48,
      autoRefundAfterHours: 72,
      autoDeliverDays: 10,
      topupCoolingDays: 7,
      minWithdrawalPaise: 100_00,
      maxWithdrawalPaise: 1_00_000_00,
      antiSnipeSeconds: 5,
      defaultBidLimitPaise: 25_000_00,
      trustedBidLimitPaise: 1_00_000_00,
      trustedAfterOrders: 3,
      trustedOrderMinPaise: 200_00,
      standardCommissionBps: 800,
      gstOnCommissionBps: 1800,
      tdsBps: 10,
      maxCommissionBps: 3000,
      strikesToSuspend: 5,
      strikeWindowDays: 30,
      maxShippingFeePaise: 500_00,
      maxEvidencePhotos: 6,
      bankChangeHoldHours: 24,
      exportsPerDay: 3,
      addressPhoneChangesPerDay: 5,
    });
  });

  it('follows env overrides, and the running config (no cached copy)', async () => {
    const c = loadConfig({}, {
      NODE_ENV: 'test', DISPUTE_WINDOW_HOURS: '72', SHIP_WITHIN_HOURS: '24', AUTO_REFUND_AFTER_SHIP_BY_HOURS: '96', AUTO_DELIVER_DAYS: '7',
      MIN_WITHDRAWAL_PAISE: '50000', ANTI_SNIPE_MS: '8000', DEFAULT_BID_LIMIT_PAISE: '1000000', TRUSTED_BID_LIMIT_PAISE: '5000000',
      NEW_USER_ORDER_THRESHOLD: '5', COMMISSION_BPS: '1000', GST_ON_COMMISSION_BPS: '1200', TDS_BPS: '100', STRIKES_TO_SUSPEND: '3',
      STRIKE_WINDOW_DAYS: '60',
    });
    expect(platformRules(c)).toMatchObject({
      disputeWindowHours: 72, shipWithinHours: 24, autoRefundAfterHours: 96, autoDeliverDays: 7, minWithdrawalPaise: 500_00,
      antiSnipeSeconds: 8, defaultBidLimitPaise: 10_000_00, trustedBidLimitPaise: 50_000_00, trustedAfterOrders: 5,
      standardCommissionBps: 1000, gstOnCommissionBps: 1200, tdsBps: 100, strikesToSuspend: 3, strikeWindowDays: 60,
    });
    const saved = a.ctx.config.rules.disputeWindowHours;
    try {
      a.ctx.config.rules.disputeWindowHours = 36;
      expect((await a.call('GET', '/api/platform')).body.rules.disputeWindowHours).toBe(36);
    } finally {
      a.ctx.config.rules.disputeWindowHours = saved;
    }
  });

  it('the fixed limits are the constants the routes enforce', async () => {
    expect([MAX_WITHDRAWAL_PAISE, MAX_COMMISSION_BPS, MAX_SHIPPING_FEE_PAISE, MAX_EVIDENCE_PHOTOS]).toEqual([1_00_000_00, 3000, 500_00, 6]);
    const dada = await a.login('9000000001');
    const fee = await a.call('PATCH', '/api/seller/me', dada, { shippingFeePaise: MAX_SHIPPING_FEE_PAISE + 1 });
    expect(fee.status).toBe(400);
    expect(fee.body.error).toContain('₹500');
    expect((await a.call('PATCH', '/api/seller/me', dada, { shippingFeePaise: MAX_SHIPPING_FEE_PAISE })).status).toBe(200);
    const rohan = await a.login('9000000002');
    const big = await a.call('POST', '/api/wallet/withdrawals', rohan, { amountPaise: MAX_WITHDRAWAL_PAISE + 1, upiId: 'rohan@okhdfcbank' });
    expect(big.status).toBe(400);
    expect(big.body.error).toContain('₹1,00,000');
    const admin = await a.login('9999999999');
    const cardWali = await a.userId('card_wali');
    const commission = await a.call('PATCH', `/api/admin/sellers/${cardWali}`, admin, { commissionBps: MAX_COMMISSION_BPS + 1 });
    expect(commission.status).toBe(400);
  });

  it('refuses to boot with a policy number the pages could not state as a whole number', () => {
    expect(configProblems({ DISPUTE_WINDOW_HOURS: '48.5' }).join('\n')).toMatch(/DISPUTE_WINDOW_HOURS must be a whole number/);
    expect(configProblems({ ANTI_SNIPE_MS: '2500' }).join('\n')).toMatch(/ANTI_SNIPE_MS/);
    expect(configProblems({ COMMISSION_BPS: '3500' }).join('\n')).toMatch(/COMMISSION_BPS must be a whole number from 0 to 3,000/);
    expect(configProblems({ MIN_WITHDRAWAL_PAISE: '-1' }).join('\n')).toMatch(/MIN_WITHDRAWAL_PAISE/);
    expect(configProblems({ STRIKE_WINDOW_DAYS: '7.25', TDS_BPS: '0.5' })).toHaveLength(2);
    expect(configProblems({ ANTI_SNIPE_MS: '3000', SHIP_WITHIN_HOURS: '0' })).toEqual([]);
  });
});

// ------------------------------------------------------------------ B2: legacy sellers add their legal name
describe('B2: PATCH /api/seller/me { legalName } while none is on file', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });
  const legalNameOf = async (handle: string) =>
    (await a.db.query('SELECT s.legal_name FROM sellers s JOIN users u ON u.id = s.user_id WHERE u.handle = $1', [handle])).rows[0].legal_name;

  it('accepts it once (same rules as apply, audited), then 409 LEGAL_NAME_LOCKED', async () => {
    const dada = await a.login('9000000001'); // seeded before round 3: no legal name
    const dadaId = await a.userId('diecast_dada');
    expect(await legalNameOf('diecast_dada')).toBeNull();
    for (const [bad, msg] of [
      ['A', 'Enter your legal name (as on PAN or GST registration)'],
      [42, 'Enter your legal name (as on PAN or GST registration)'],
      ['Arjun <script>', 'Legal name: letters, digits'],
      ['x'.repeat(121), 'Legal name: at most 120 characters'],
    ] as const) {
      const r = await a.call('PATCH', '/api/seller/me', dada, { legalName: bad });
      expect([r.status, r.body.code], String(bad)).toEqual([400, 'VALIDATION']);
      expect(r.body.error).toContain(msg);
    }
    const contact = await a.call('PATCH', '/api/seller/me', dada, { legalName: 'Arjun Mehta 9876543210' });
    expect(contact.status).toBe(400);
    expect(await legalNameOf('diecast_dada')).toBeNull();

    const ok = await a.call('PATCH', '/api/seller/me', dada, { legalName: '  Arjun   Mehta ' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ legalName: 'Arjun Mehta' });
    expect((await a.call('GET', '/api/seller/me', dada)).body.legalName).toBe('Arjun Mehta');
    expect((await a.call('GET', `/api/sellers/${dadaId}`)).body.business.legalName).toBe('Arjun Mehta');
    const audit = (await a.db.query(`SELECT actor_id, target_id, details FROM admin_actions WHERE action = 'seller.legal_name'`)).rows;
    expect(audit).toEqual([{ actor_id: dadaId, target_id: dadaId, details: { legalName: 'Arjun Mehta' } }]);

    const fee = (await a.db.query('SELECT shipping_fee_paise FROM sellers WHERE user_id = $1', [dadaId])).rows[0].shipping_fee_paise;
    const again = await a.call('PATCH', '/api/seller/me', dada, { legalName: 'Someone Else', shippingFeePaise: 99_00 });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ code: 'LEGAL_NAME_LOCKED', error: 'Your legal name is on file. Contact support to change it.' });
    expect(await legalNameOf('diecast_dada')).toBe('Arjun Mehta');
    // Nothing else in the refused request was applied either.
    expect((await a.db.query('SELECT shipping_fee_paise FROM sellers WHERE user_id = $1', [dadaId])).rows[0].shipping_fee_paise).toBe(fee);
    expect((await a.db.query(`SELECT COUNT(*)::int AS n FROM admin_actions WHERE action = 'seller.legal_name'`)).rows[0].n).toBe(1);
  });

  it('two tabs at once: exactly one wins; a suspended seller can add it (but not change shipping); buyers cannot', async () => {
    const cardWali = await a.login('9000000004');
    const cardWaliId = await a.userId('card_wali');
    await a.db.query(`UPDATE sellers SET status = 'suspended' WHERE user_id = $1`, [cardWaliId]);
    const shipping = await a.call('PATCH', '/api/seller/me', cardWali, { shippingFeePaise: 50_00 });
    expect([shipping.status, shipping.body.code]).toEqual([403, 'FORBIDDEN']);
    const results = await Promise.all([
      a.call('PATCH', '/api/seller/me', cardWali, { legalName: 'Sana Shaikh' }),
      a.call('PATCH', '/api/seller/me', cardWali, { legalName: 'Card Wali Traders' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!.body.legalName;
    expect(await legalNameOf('card_wali')).toBe(winner);
    const rohan = await a.login('9000000002');
    expect((await a.call('PATCH', '/api/seller/me', rohan, { legalName: 'Rohan Iyer' })).status).toBe(403);
  });
});

// ------------------------------------------------------------------ B3 + review: monthly statements
describe('B3: statements without the round-2 keys; review: a year-0000 month is a 400, not a 500', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  it('keeps the contract keys plus payoutsPaise / refundedOrdersPaise; the CSV stays', async () => {
    const dada = await a.login('9000000001');
    const r = await a.call('GET', '/api/seller/statements', dada);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(['month', 'orders', 'payouts', 'platform', 'rates', 'seller', 'statementNumber', 'totals']);
    expect(Object.keys(r.body.totals).sort()).toEqual([
      'commissionPaise', 'gstPaise', 'itemsTotalPaise', 'orderCount', 'payoutsPaise', 'refundedOrders', 'refundedOrdersPaise',
      'refundedPaise', 'sellerNetPaise', 'shippingPaise', 'tdsPaise',
    ]);
    const csv = await a.call('GET', `/api/seller/statements?month=${r.body.month}&format=csv`, dada);
    expect(csv.status).toBe(200);
    expect(csv.text).toMatch(/^Order,Completed \(IST\),Show,/);
  });

  it('refuses months Postgres cannot represent instead of failing with a server error', async () => {
    const dada = await a.login('9000000001');
    for (const bad of ['0000-01', '0000-12', '1999-12', '9999-01']) {
      const r = await a.call('GET', `/api/seller/statements?month=${bad}`, dada);
      expect([bad, r.status, r.body.code]).toEqual([bad, 400, 'VALIDATION']);
    }
    expect((await a.call('GET', '/api/seller/statements?month=2001-01', dada)).status).toBe(200);
  });
});

// ------------------------------------------------------------------ B7: 404 (not 403) for someone else's ids
describe('B7: a stranger gets the same 404 as for an id that does not exist', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  it('orders, shows, lots, disputes: identical answers for "someone else\'s" and "no such id"', async () => {
    const rohan = await a.login('9000000002');
    const cardWali = await a.login('9000000004');
    const priyaId = await a.userId('priya_cards');
    const dadaId = await a.userId('diecast_dada');
    const order = await addOrder(a, { buyerId: priyaId, sellerId: dadaId, status: 'disputed', shippedDaysAgo: 2 });
    await a.db.query(`INSERT INTO disputes (id, order_id, opened_by, reason) VALUES ($1,$2,$3,'damaged')`, [uid(), order.orderId, priyaId]);
    const dadaShow = (await a.db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled'`, [dadaId])).rows[0].id as string;
    const dadaLot = (await a.db.query(`SELECT id FROM lots WHERE show_id = $1 AND type = 'auction' ORDER BY position LIMIT 1`, [dadaShow]))
      .rows[0].id as string;

    const pairs: [string, string, string, (id: string) => string, unknown?][] = [
      ['buyer', 'GET', order.orderId, (id) => `/api/orders/${id}`],
      ['buyer', 'GET', order.orderId, (id) => `/api/orders/${id}/receipt`],
      ['buyer', 'POST', order.orderId, (id) => `/api/orders/${id}/confirm-delivery`],
      ['buyer', 'POST', order.orderId, (id) => `/api/orders/${id}/review`, { rating: 5 }],
      ['seller', 'GET', dadaShow, (id) => `/api/seller/shows/${id}`],
      ['seller', 'PATCH', dadaShow, (id) => `/api/seller/shows/${id}`, { title: 'Hijacked show' }],
      ['seller', 'PATCH', dadaLot, (id) => `/api/seller/lots/${id}`, { title: 'Hijacked lot' }],
      ['seller', 'POST', dadaLot, (id) => `/api/seller/lots/${id}/start`],
      ['seller', 'POST', dadaLot, (id) => `/api/seller/lots/${id}/undo-start`],
      ['seller', 'POST', order.orderId, (id) => `/api/seller/orders/${id}/pack`],
      ['seller', 'POST', order.orderId, (id) => `/api/seller/orders/${id}/dispute-response`, { response: 'Not my problem at all' }],
    ];
    for (const [who, method, realId, url, body] of pairs) {
      const token = who === 'buyer' ? rohan : cardWali;
      const theirs = await a.call(method, url(realId), token, body);
      const missing = await a.call(method, url(randomUUID()), token, body);
      expect([url(':id'), theirs.status, theirs.body], method).toEqual([url(':id'), 404, missing.body]);
      expect(missing.status).toBe(404);
    }
    expect((await a.call('GET', `/api/orders/${order.orderId}`, rohan)).body).toEqual({ code: 'NOT_FOUND', error: 'Order not found' });
    // The owners still get through.
    expect((await a.call('GET', `/api/orders/${order.orderId}`, await a.login('9000000003'))).status).toBe(200);
    expect((await a.call('GET', `/api/seller/shows/${dadaShow}`, await a.login('9000000001'))).status).toBe(200);
  });
});

// ------------------------------------------------------------------ B5: data minimisation for sellers
describe('B5: sellers keep only name, city, state and pincode of finished orders', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  it('refunded before shipping, refunded after shipping 30+ days ago, or completed 30+ days ago: masked for the seller (list and receipt), full for buyer and admin', async () => {
    const dada = await a.login('9000000001');
    const priya = await a.login('9000000003');
    const admin = await a.login('9999999999');
    const priyaId = await a.userId('priya_cards');
    const dadaId = await a.userId('diecast_dada');
    const o = (spec: Omit<OrderSpec, 'buyerId' | 'sellerId'>) => addOrder(a, { buyerId: priyaId, sellerId: dadaId, ...spec });
    const refundedUnshipped = await o({ status: 'refunded', refundedDaysAgo: 1 });
    const refundedShipped = await o({ status: 'refunded', shippedDaysAgo: 5, refundedDaysAgo: 1 });
    // Round 5 review: a refund after shipping (a return) used to leave the full address with the seller forever.
    const refundedShippedOld = await o({ status: 'refunded', shippedDaysAgo: 45, refundedDaysAgo: 31 });
    const oldCompleted = await o({ status: 'completed', shippedDaysAgo: 40, completedDaysAgo: 31 });
    const recentCompleted = await o({ status: 'completed', shippedDaysAgo: 35, completedDaysAgo: 29 });
    const open = await o({ status: 'paid' });
    const masked = { name: 'Priya Nair', city: 'Kochi', state: 'Kerala', pincode: '682016', masked: true };

    const list = await a.call('GET', '/api/seller/orders?limit=500', dada);
    expect(list.status).toBe(200);
    const byId = new Map<string, any>(list.body.map((x: any) => [x.id, x]));
    for (const m of [refundedUnshipped, refundedShippedOld, oldCompleted]) {
      expect(byId.get(m.orderId).shippingAddress).toEqual(masked);
      expect(JSON.stringify(byId.get(m.orderId))).not.toContain('9000000003');
      expect(JSON.stringify(byId.get(m.orderId))).not.toContain('4th Cross');
    }
    for (const f of [refundedShipped, recentCompleted, open]) {
      expect(byId.get(f.orderId).shippingAddress).toMatchObject({ line1: '12, 4th Cross, 2nd Main', phone: '9000000003', city: 'Kochi' });
      expect(byId.get(f.orderId).shippingAddress).not.toHaveProperty('masked');
    }
    expect(list.body[0]).not.toHaveProperty('addressMasked');

    // Receipts: the seller's copy is masked the same way; the buyer and admins always get the full postal address.
    const receipt = async (orderId: string, token: string) => (await a.call('GET', `/api/orders/${orderId}/receipt`, token)).body;
    expect((await receipt(refundedUnshipped.orderId, dada)).buyer).toEqual({ name: 'Priya Nair', address: masked });
    expect((await receipt(oldCompleted.orderId, dada)).buyer.address).toEqual(masked);
    expect((await receipt(refundedShippedOld.orderId, dada)).buyer.address).toEqual(masked);
    expect((await receipt(recentCompleted.orderId, dada)).buyer.address).toMatchObject({ line1: '12, 4th Cross, 2nd Main', city: 'Kochi' });
    for (const token of [priya, admin]) {
      for (const id of [refundedUnshipped.orderId, refundedShippedOld.orderId, oldCompleted.orderId]) {
        const r = await receipt(id, token);
        expect(r.buyer.address).toEqual({ line1: '12, 4th Cross, 2nd Main', city: 'Kochi', state: 'Kerala', pincode: '682016' });
      }
    }
    // The buyer's own order view keeps everything, phone included.
    expect((await a.call('GET', `/api/orders/${oldCompleted.orderId}`, priya)).body.shippingAddress).toMatchObject({ phone: '9000000003' });
  });
});

// ------------------------------------------------------------------ B6: socket identity after deletion, ban, logout-all
describe('B6: a socket whose handshake read the user just before a deletion, ban or logout-all keeps no privileges', () => {
  type RT = Awaited<ReturnType<typeof makeRealtime>>;
  let rt: RT;
  let showId: string;
  let lotId: string;
  let sellerId: string;
  beforeAll(async () => {
    rt = await makeRealtime();
    sellerId = await rt.userId('diecast_dada');
    showId = (await rt.db.query(`SELECT id FROM shows WHERE seller_id = $1`, [sellerId])).rows[0].id;
    lotId = (await rt.db.query(`SELECT id FROM lots WHERE show_id = $1 AND title LIKE '%Camaro%'`, [showId])).rows[0].id;
    await goLive(rt.ctx, sellerId, showId);
    await rt.engine.startLot(sellerId, lotId);
  });
  afterAll(async () => {
    await rt?.close();
  });

  /**
   * Connects with `token`; the handshake's user lookup completes, then `change` commits and calls disconnectUser
   * (the socket is not in its user room yet, so nothing is dropped), and only then does the connection finish.
   */
  async function racedConnect(token: string, change: () => Promise<void>) {
    const db = rt.db as { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
    const original = db.query;
    let fired = false;
    db.query = async (text, params) => {
      const out = await original(text, params);
      if (!fired && text.includes('u.deleted_at IS NULL')) {
        fired = true;
        await change();
      }
      return out;
    };
    try {
      const socket = await rt.io.connect(token);
      expect(fired).toBe(true);
      expect(socket.data.user).toBeTruthy(); // the stale identity the handshake saw
      return socket;
    } finally {
      db.query = original;
    }
  }
  const chatCount = async (userId: string) =>
    (await rt.db.query('SELECT COUNT(*)::int AS n FROM chat_messages WHERE user_id = $1', [userId])).rows[0].n as number;
  const bidCount = async (userId: string) => (await rt.db.query('SELECT COUNT(*)::int AS n FROM bids WHERE user_id = $1', [userId])).rows[0].n as number;
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

  it('deletion: no chat under the old handle, no bid, and the socket is dropped', async () => {
    const id = uid();
    await rt.db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address)
       VALUES ($1, '9555500001', 'soon_gone', 'Soon Gone', TRUE, TRUE, $2::jsonb)`,
      [id, JSON.stringify({ name: 'Soon Gone', phone: '9555500001', line1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' })],
    );
    const socket = await racedConnect(await rt.tokenFor('soon_gone'), async () => {
      await deleteAccount(rt.ctx, id);
    });
    // Events sent at once (while the re-check is still running) wait for it.
    const [bid, react] = await Promise.all([
      socket.send('bid:place', { lotId, amount: 100, requestId: randomUUID() }),
      socket.send('reaction', { showId, emoji: '🔥' }),
    ]);
    for (const r of [bid, react]) expect(r).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(socket.connected).toBe(false);
    // (Before round 4 this socket could join and chat as @soon_gone after the account was deleted.)
    expect(await socket.send('show:join', { showId })).toMatchObject({ ok: true });
    expect(await socket.send('chat:send', { showId, text: 'still here' })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await chatCount(id)).toBe(0);
    expect(await bidCount(id)).toBe(0);
  });

  it('log out everywhere: the old socket cannot bid or chat', async () => {
    const rohanId = await rt.userId('rohan_hw');
    const socket = await racedConnect(await rt.tokenFor('rohan_hw'), async () => {
      await rt.db.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [rohanId]);
      rt.ctx.disconnectUser(rohanId);
    });
    expect(await socket.send('show:join', { showId })).toMatchObject({ ok: true }); // watching stays public
    expect(await socket.send('bid:place', { lotId, amount: 100, requestId: randomUUID() })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await socket.send('chat:send', { showId, text: 'hello' })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    await tick();
    expect(socket.connected).toBe(false);
    expect(await bidCount(rohanId)).toBe(0);
    expect(await chatCount(rohanId)).toBe(0);
  });

  it('ban: the old socket cannot bid, chat or react', async () => {
    const priyaId = await rt.userId('priya_cards');
    const socket = await racedConnect(await rt.tokenFor('priya_cards'), async () => {
      await rt.db.query('UPDATE users SET banned = TRUE, token_version = token_version + 1 WHERE id = $1', [priyaId]);
      rt.ctx.disconnectUser(priyaId);
    });
    await socket.send('show:join', { showId });
    for (const [event, payload] of [
      ['bid:place', { lotId, amount: 100, requestId: randomUUID() }],
      ['chat:send', { showId, text: 'hello' }],
      ['reaction', { showId, emoji: '👏' }],
      ['autobid:set', { lotId, maxPaise: 500_00 }],
    ] as const) {
      expect(await socket.send(event, payload), event).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    }
    expect(socket.connected).toBe(false);
    expect(await bidCount(priyaId)).toBe(0);
    await rt.db.query('UPDATE users SET banned = FALSE WHERE id = $1', [priyaId]);
  });

  it('without a race nothing changes; a logout-all that misses an open socket is still caught by chat', async () => {
    const adminId = await rt.userId('boli_admin');
    await rt.db.query(`UPDATE users SET address = $2::jsonb, is_adult = TRUE WHERE id = $1`, [
      adminId, JSON.stringify({ name: 'Admin', phone: '9999999999', line1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' }),
    ]);
    const socket = await rt.io.connect(await rt.tokenFor('boli_admin'));
    await socket.send('show:join', { showId });
    expect(await socket.send('chat:send', { showId, text: 'Welcome everyone' })).toMatchObject({ ok: true });
    await rt.db.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [adminId]); // no disconnectUser
    await tick(rt.ctx.config.rules.chatThrottleMs + 50);
    expect(await socket.send('chat:send', { showId, text: 'Second message' })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(socket.connected).toBe(false);
    expect(await chatCount(adminId)).toBe(1);
  });
});

// ------------------------------------------------------------------ B4: the LINKED_ACCOUNT oracle
describe('B4: LINKED_ACCOUNT says nothing about phones, repeated refusals alert admins once, address-phone changes are limited', () => {
  type RT = Awaited<ReturnType<typeof makeRealtime>>;
  let rt: RT;
  let showId: string;
  let liveLot: string;
  let pendingLot: string;
  let buyNowLot: string;
  beforeAll(async () => {
    rt = await makeRealtime();
    const sellerId = await rt.userId('diecast_dada'); // account and pickup phone 9000000001
    showId = (await rt.db.query(`SELECT id FROM shows WHERE seller_id = $1`, [sellerId])).rows[0].id;
    const lots = (await rt.db.query('SELECT id, title, type FROM lots WHERE show_id = $1 ORDER BY position', [showId])).rows;
    liveLot = lots.find((l) => l.title.includes('Camaro')).id;
    pendingLot = lots.find((l) => l.title.includes('Skyline')).id;
    buyNowLot = lots.find((l) => l.type === 'buy_now').id;
    await goLive(rt.ctx, sellerId, showId);
    await rt.engine.startLot(sellerId, liveLot);
  });
  afterAll(async () => {
    await rt?.close();
  });
  const addProber = async (handle: string, phone: string, addressPhone: string) => {
    const id = uid();
    await rt.db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address) VALUES ($1,$2,$3,'Prober',TRUE,TRUE,$4::jsonb)`,
      [id, phone, handle, JSON.stringify({ name: 'P', phone: addressPhone, line1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' })],
    );
    return { id, socket: await rt.io.connect(await rt.tokenFor(handle)) };
  };
  const events = async (userId: string, kind: string) =>
    (await rt.db.query('SELECT COUNT(*)::int AS n FROM risk_events WHERE user_id = $1 AND kind = $2', [userId, kind])).rows[0].n as number;
  const until = async (fn: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await fn()); i++) await new Promise((r) => setTimeout(r, 20));
  };
  const alerts = async () =>
    (await rt.db.query(`SELECT title, body FROM notifications WHERE kind = 'ops_alert' AND title LIKE '%linked-account%' ORDER BY created_at`)).rows;

  it('the refusal never mentions a phone number; the 3rd refusal in 24 h alerts the admins, once', async () => {
    const p = await addProber('prober_one', '9555500101', '9000000001');
    const bid = () => p.socket.send('bid:place', { lotId: liveLot, amount: 100, requestId: randomUUID() });
    const first = await bid();
    expect(first).toEqual({ ok: false, code: 'LINKED_ACCOUNT', error: LINKED_ACCOUNT_MESSAGE, extra: undefined });
    expect(LINKED_ACCOUNT_MESSAGE).toBe("You can't bid in this show. Contact support if you think this is a mistake.");
    expect(JSON.stringify(first)).not.toMatch(/phone|9000000001|number/i);
    // A max bid on a lot that hasn't started, and Buy Now, are refused (and counted) the same way.
    expect(await p.socket.send('autobid:set', { lotId: pendingLot, maxPaise: 1_000_00 })).toMatchObject({ code: 'LINKED_ACCOUNT', error: LINKED_ACCOUNT_MESSAGE });
    await until(async () => (await events(p.id, 'linked_account')) === 2);
    expect(await alerts()).toEqual([]);
    const buy = await p.socket.send('buynow:purchase', { lotId: buyNowLot, qty: 1, expectedPricePaise: 349_00, requestId: randomUUID() });
    expect(buy).toMatchObject({ code: 'LINKED_ACCOUNT', error: LINKED_ACCOUNT_BUY_MESSAGE });
    await until(async () => (await alerts()).length > 0);
    const [alert, ...more] = await alerts();
    expect(more).toEqual([]);
    expect(alert.title).toBe(`@prober_one: ${LINKED_ACCOUNT_ALERT_AFTER} linked-account refusals in 24 hours`);
    expect(alert.body).toContain('Diecast Dada');
    expect(alert.body).not.toContain('9000000001');
    // More refusals the same day: counted, but no second alert.
    await bid();
    await bid();
    await until(async () => (await events(p.id, 'linked_account')) === 5);
    expect(await alerts()).toHaveLength(1);
    expect(await events(p.id, 'linked_account_alert')).toBe(1);
  });

  it('two refusals are no alert; an alert from more than a day ago does not silence a new burst', async () => {
    const p = await addProber('prober_two', '9555500102', '9000000001');
    for (let i = 0; i < 2; i++) await p.socket.send('autobid:set', { lotId: pendingLot, maxPaise: 1_000_00 + i * 100 });
    await until(async () => (await events(p.id, 'linked_account')) === 2);
    const before = (await alerts()).length;
    // Yesterday's refusals and alert are out of the window: today's third refusal is what counts.
    await rt.db.query(`UPDATE risk_events SET created_at = now() - interval '25 hours' WHERE user_id = $1`, [p.id]);
    await rt.db.query(`INSERT INTO risk_events (id, user_id, kind, created_at) VALUES ($1,$2,'linked_account_alert', now() - interval '25 hours')`, [uid(), p.id]);
    for (let i = 0; i < 3; i++) await p.socket.send('autobid:set', { lotId: pendingLot, maxPaise: 2_000_00 + i * 100 });
    await until(async () => (await alerts()).length > before);
    expect((await alerts()).length).toBe(before + 1);
  });
});

describe('B4: address-phone changes are limited to 5 a day', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });
  const address = (phone: string, city = 'Pune') => ({ name: 'Rohan Iyer', phone, line1: '12, 4th Cross', city, state: 'Maharashtra', pincode: '411001' });

  it('the 6th different number in 24 h is a 429; the same number, other fields and other users are not limited', async () => {
    const rohan = await a.login('9000000002');
    const rohanId = await a.userId('rohan_hw');
    expect(ADDRESS_PHONE_CHANGES_PER_DAY).toBe(5);
    for (let i = 1; i <= ADDRESS_PHONE_CHANGES_PER_DAY; i++) {
      expect((await a.call('PATCH', '/api/me', rohan, { address: address(`98765000${i}0`) })).status).toBe(200);
    }
    const sixth = await a.call('PATCH', '/api/me', rohan, { address: address('9876500099'), name: 'Rohan I' });
    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({ code: 'RATE_LIMITED', error: 'You can change the delivery phone number 5 times a day. Try again tomorrow, or contact support.' });
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(23 * 3600);
    // Nothing in the refused request was saved.
    const me = (await a.db.query('SELECT name, address FROM users WHERE id = $1', [rohanId])).rows[0];
    expect([me.name, me.address.phone]).toEqual(['Rohan Iyer', '9876500050']);
    // The same number with a new street, and other profile fields, still save.
    expect((await a.call('PATCH', '/api/me', rohan, { address: address('9876500050', 'Mumbai') })).status).toBe(200);
    expect((await a.call('PATCH', '/api/me', rohan, { name: 'Rohan Iyer Jr' })).status).toBe(200);
    // A day later the limit has moved on.
    await a.db.query(`UPDATE risk_events SET created_at = now() - interval '25 hours' WHERE user_id = $1`, [rohanId]);
    expect((await a.call('PATCH', '/api/me', rohan, { address: address('9876500099') })).status).toBe(200);
    // Parallel requests can't slip past the count.
    const priya = await a.login('9000000003');
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => a.call('PATCH', '/api/me', priya, { address: { ...address(`91234000${i}0`), name: 'Priya Nair' } })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(ADDRESS_PHONE_CHANGES_PER_DAY);
    expect(results.filter((r) => r.status === 429)).toHaveLength(3);
  });
});

// ------------------------------------------------------------------ migration 006
describe('006_round_4 migration', () => {
  it('adds risk_events with its index, is idempotent, and is mirrored in schema.sql', async () => {
    const db = await createTestDb();
    try {
      await migrate(db);
      const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'risk_events' AND table_schema = current_schema()`))
        .rows.map((r) => r.column_name).sort();
      expect(cols).toEqual(['created_at', 'id', 'kind', 'ref_id', 'user_id']);
      const { rows: idx } = await db.query(`SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'risk_events_user_kind_idx'`);
      expect(idx).toHaveLength(1);
      const sql = readFileSync(join(MIGRATIONS_DIR, '006_round_4.sql'), 'utf8');
      await db.tx((q) => q.exec(sql));
      expect(readFileSync(join(MIGRATIONS_DIR, '..', 'schema.sql'), 'utf8')).toContain(sql.trim());
    } finally {
      await db.close();
    }
  });
});

// ------------------------------------------------------------------ review: account deletion, export, reminders
/** Runs `after` right after the first query whose SQL contains `marker` returns (before its caller goes on). */
function afterQuery(db: unknown, marker: string, after: () => Promise<unknown>) {
  const d = db as { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
  const original = d.query;
  let fired = false;
  d.query = async (text, params) => {
    const out = await original(text, params);
    if (!fired && text.includes(marker)) {
      fired = true;
      await after();
    }
    return out;
  };
  return { restore: () => (d.query = original), fired: () => fired };
}

describe('review: account deletion re-checks the ban under the row lock', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  it('a ban that lands after the auth check still stops the deletion (no freed phone number)', async () => {
    const token = await a.login('9555500201'); // a fresh account: nothing open, so deletion would go through
    const id = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500201'`)).rows[0].id as string;
    const hook = afterQuery(a.db, 'u.deleted_at IS NULL', async () => {
      await a.db.query('UPDATE users SET banned = TRUE, token_version = token_version + 1 WHERE id = $1', [id]);
    });
    let r;
    try {
      r = await a.call('DELETE', '/api/me', token, { confirm: 'DELETE' });
    } finally {
      hook.restore();
    }
    expect(hook.fired()).toBe(true);
    expect([r.status, r.body.code]).toEqual([403, 'BANNED']);
    const u = (await a.db.query('SELECT phone, deleted_at, banned FROM users WHERE id = $1', [id])).rows[0];
    expect(u).toEqual({ phone: '9555500201', deleted_at: null, banned: true });
    // The service refuses on its own too.
    await expect(deleteAccount(a.ctx, id)).rejects.toMatchObject({ status: 403, code: 'BANNED' });
    await expect(deleteAccount(a.ctx, id)).rejects.toBeInstanceOf(HttpError);
  });
});

describe('review: "Download my data" 3 a day holds under parallel requests', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  it('6 requests at once: exactly 3 exports, 3 refusals, 3 audit rows', async () => {
    const rohan = await a.login('9000000002');
    const rohanId = await a.userId('rohan_hw');
    a.ctx.config.rateLimit = true;
    try {
      const results = await Promise.all(Array.from({ length: 6 }, () => a.call('GET', '/api/me/export', rohan)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429, 429]);
      for (const r of results.filter((x) => x.status === 429)) expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      a.ctx.config.rateLimit = false;
    }
    const { rows } = await a.db.query(`SELECT COUNT(*)::int AS n FROM admin_actions WHERE action = 'account.export' AND actor_id = $1`, [rohanId]);
    expect(rows[0].n).toBe(3);
  });
});

describe('review: the "starts in 15 minutes" reminder re-checks the show inside its transaction', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });
  const SELECT_MARKER = 'GREATEST(1, CEIL(EXTRACT(EPOCH FROM (sh.scheduled_at - now())) / 60))::int AS minutes';
  async function soonShow() {
    const dadaId = await a.userId('diecast_dada');
    await a.db.query(`UPDATE shows SET scheduled_at = now() + interval '2 days' WHERE status = 'scheduled'`);
    const id = uid();
    await a.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise)
       VALUES ($1,$2,'Late night drop','diecast',now() + interval '9 minutes','scheduled',7900)`,
      [id, dadaId],
    );
    return id;
  }
  const startingNotes = async (showId: string) =>
    (await a.db.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE kind = 'show_starting' AND link = $1`, [`/show/${showId}`])).rows[0].n;

  for (const [what, change] of [
    ['cancelled', `UPDATE shows SET status = 'cancelled' WHERE id = $1`],
    ['gone live', `UPDATE shows SET status = 'live', started_at = now() WHERE id = $1`],
    ['moved to tomorrow', `UPDATE shows SET scheduled_at = now() + interval '1 day' WHERE id = $1`],
  ] as const) {
    it(`a show ${what} between the job's read and its write gets no reminder`, async () => {
      const showId = await soonShow();
      const hook = afterQuery(a.db, SELECT_MARKER, () => a.db.query(change, [showId]));
      let stats;
      try {
        stats = await runJobsOnce(a.ctx);
      } finally {
        hook.restore();
      }
      expect(hook.fired()).toBe(true);
      expect(stats.showStartingNotified).toBe(0);
      expect(await startingNotes(showId)).toBe(0);
      expect((await a.db.query('SELECT COUNT(*)::int AS n FROM show_push_sent WHERE show_id = $1', [showId])).rows[0].n).toBe(0);
      await a.db.query(`UPDATE shows SET status = 'cancelled' WHERE id = $1`, [showId]);
    });
  }

  it('an untouched show still gets its reminders (followers of the seller)', async () => {
    const showId = await soonShow();
    const stats = await runJobsOnce(a.ctx);
    expect(stats.showStartingNotified).toBeGreaterThan(0);
    const title = (await a.db.query(`SELECT title FROM notifications WHERE kind = 'show_starting' AND link = $1 LIMIT 1`, [`/show/${showId}`])).rows[0].title;
    expect(title).toMatch(/^Diecast Dada goes live in (9|10) min$/);
  });
});
