// Wave 2, engine: the exposure limit that replaced the new-account caps (A), the real bid cost in money
// errors (C), the Studio's start-price override and undo start (E), and the device id stored on bids (F).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { uid } from '../src/lib/util.ts';
import { BidError, bidLimit, bidLimits, DEFAULT_BID_LIMIT_PAISE, TRUSTED_BID_LIMIT_PAISE } from '../src/services/auction.ts';
import { refundOrder } from '../src/services/orders.ts';
import { walletSummary } from '../src/services/wallet.ts';
import { assertInvariants, makeFixture, type Fixture } from './helpers.ts';

const SHIP = 7900;
const LIMIT = 25_000_00;

async function expectBidError(p: Promise<unknown>, code: string, extra?: Record<string, unknown>) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `expected BidError ${code}`).toBeInstanceOf(BidError);
  expect((err as BidError).code).toBe(code);
  if (extra) expect((err as BidError).extra).toMatchObject(extra);
  return err as BidError;
}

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

/** Another show of the fixture's seller (one lot runs per show at a time). */
async function addShow(status = 'live', seller = f.sellerId) {
  const id = uid();
  await f.db.query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise) VALUES ($1,$2,'Show','diecast',now(),$3,7900)`,
    [id, seller, status],
  );
  return id;
}

async function addLotIn(showId: string, l: { type: 'auction' | 'buy_now'; start?: number; buyNow?: number; qty?: number }) {
  const id = uid();
  await f.db.query(
    `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, buy_now_price_paise, quantity, timer_seconds)
     VALUES ($1,$2,1,'Other lot',$3,$4,$5,$6,20)`,
    [id, showId, l.type, l.start ?? 100, l.buyNow ?? null, l.qty ?? 1],
  );
  return id;
}

/** Real delivered orders (2 sellers, ₹200+ each) that make the user "qualified" for the trusted limit. */
async function qualify(userId: string) {
  const other = await f.addUser(`seller_${uid().slice(0, 6)}`);
  await f.db.query(
    `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status)
     VALUES ($1,'Other Store','diecast','ABCDE1234G','1234','HDFC0001234','{}'::jsonb,'approved')`,
    [other],
  );
  for (const seller of [f.sellerId, f.sellerId, other]) {
    const show = await addShow('ended', seller);
    await f.db.query(
      `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, total_paise, commission_bps, shipped_at, delivered_at)
       VALUES ($1,$2,$3,$4,'completed',30000,30000,800, now() - interval '5 days', now() - interval '3 days')`,
      [uid(), show, userId, seller],
    );
  }
}

const setLimit = (userId: string, paise: number | null) => f.db.query('UPDATE users SET bid_limit_paise = $2 WHERE id = $1', [userId, paise]);

async function waitForNotification(userId: string, kind: string) {
  for (let i = 0; i < 100; i++) {
    const { rows } = await f.db.query(`SELECT body FROM notifications WHERE user_id = $1 AND kind = $2`, [userId, kind]);
    if (rows[0]) return rows[0].body as string;
    await new Promise((r) => setTimeout(r, 20));
  }
  return undefined;
}

// ------------------------------------------------------------------ A: exposure limit
describe('exposure limit (wave 2 A)', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_BID_LIMIT_PAISE).toBe(25_000_00);
    expect(TRUSTED_BID_LIMIT_PAISE).toBe(1_00_000_00);
  });

  it('has no per-item cap: a new account bids on a ₹2,500 card and up to exactly its limit', async () => {
    const a = await f.addUser('alice', 5_000_000);
    const lot = await f.addLot({ type: 'auction', start: LIMIT - SHIP });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, LIMIT - SHIP); // ₹24,921 + ₹79 shipping = exactly ₹25,000
    expect(await bidLimit(f.db, a, f.config.rules)).toMatchObject({
      bidLimitPaise: LIMIT,
      exposurePaise: LIMIT,
      availablePaise: 0,
      qualified: false,
      overridePaise: null,
    });
    await f.engine.cancelActive(f.showId);
  });

  it('refuses a bid past the limit with a friendly message and the numbers', async () => {
    const a = await f.addUser('alice', 5_000_000);
    const lot = await f.addLot({ type: 'auction', start: LIMIT });
    await f.engine.startLot(f.sellerId, lot);
    const err = await expectBidError(f.engine.placeBid(a, lot, LIMIT), 'BID_LIMIT', {
      limitPaise: LIMIT,
      exposurePaise: 0,
      requiredPaise: LIMIT + SHIP,
      remainingPaise: LIMIT,
      bidPaise: LIMIT,
      shippingPaise: SHIP,
    });
    expect(err.message).toBe(
      "Your limit is ₹25,000 across top bids and orders that haven't been delivered yet. " +
        'You can bid up to ₹24,921 (+ ₹79 shipping) right now. It goes up to ₹1,00,000 after 3 delivered orders.',
    );
    // Nothing was held or written.
    expect((await walletSummary(f.db, a)).held).toBe(0);
    expect(f.engine.activeLot(f.showId)!.bidCount).toBe(0);
    await f.engine.cancelActive(f.showId);
  });

  it('checks the limit before the wallet (no point topping up for a bid the limit refuses)', async () => {
    const a = await f.addUser('alice', 100);
    const lot = await f.addLot({ type: 'auction', start: 3_000_000 });
    await f.engine.startLot(f.sellerId, lot);
    await expectBidError(f.engine.placeBid(a, lot, 3_000_000), 'BID_LIMIT');
    await f.engine.cancelActive(f.showId);
  });

  it('counts undelivered orders, and frees them on delivery or refund', async () => {
    const a = await f.addUser('alice', 5_000_000);
    const bn = await f.addLot({ type: 'buy_now', buyNow: 2_000_000, qty: 2 });
    const bought = await f.engine.buyNow(a, bn, 1); // order of ₹20,079
    const show2 = await addShow();
    const lot = await addLotIn(show2, { type: 'auction', start: 500_000 });
    await f.engine.startLot(f.sellerId, lot);
    const err = await expectBidError(f.engine.placeBid(a, lot, 500_000), 'BID_LIMIT', {
      exposurePaise: 2_000_000 + SHIP,
      requiredPaise: 500_000 + SHIP,
      remainingPaise: LIMIT - 2_000_000 - SHIP,
    });
    expect(err.message).toMatch(/You can bid up to ₹4,842 \(\+ ₹79 shipping\) right now/);

    // Shipped still counts; delivered doesn't.
    await f.db.query(`UPDATE orders SET status = 'shipped', shipped_at = now() WHERE id = $1`, [bought.orderId]);
    await expectBidError(f.engine.placeBid(a, lot, 500_000), 'BID_LIMIT');
    await f.db.query(`UPDATE orders SET status = 'delivered', delivered_at = now() WHERE id = $1`, [bought.orderId]);
    await f.engine.placeBid(a, lot, 500_000);
    await f.engine.cancelActive(show2);

    // A refunded order frees its exposure too.
    const b = await f.addUser('bob', 5_000_000);
    const out = await f.engine.buyNow(b, bn, 1);
    expect((await bidLimit(f.db, b, f.config.rules))!.exposurePaise).toBe(2_000_000 + SHIP);
    await f.db.tx((q) => refundOrder(q, f.emit, out.orderId, 'test', { from: ['paid'], by: 'admin' }));
    expect((await bidLimit(f.db, b, f.config.rules))!.exposurePaise).toBe(0);
  });

  it('counts standing top bids against Buy Now, with the real cost in the error', async () => {
    const a = await f.addUser('alice', 5_000_000);
    const show2 = await addShow();
    const held = await addLotIn(show2, { type: 'auction', start: 1_500_000 });
    await f.engine.startLot(f.sellerId, held);
    await f.engine.placeBid(a, held, 1_500_000); // ₹15,079 held
    const bn = await f.addLot({ type: 'buy_now', buyNow: 500_000, qty: 5 });
    const err = await expectBidError(f.engine.buyNow(a, bn, 2), 'BID_LIMIT', {
      exposurePaise: 1_500_000 + SHIP,
      bidPaise: 1_000_000,
      shippingPaise: SHIP,
      requiredPaise: 1_000_000 + SHIP,
    });
    expect(err.message).toMatch(/You can spend up to ₹9,842 \(\+ ₹79 shipping\) right now/);
    await f.engine.buyNow(a, bn, 1); // ₹15,079 + ₹5,079 fits
    await f.engine.cancelActive(show2);
  });

  it('a qualified account gets the trusted limit', async () => {
    const a = await f.addUser('alice', 10_000_000);
    await qualify(a);
    expect(await bidLimit(f.db, a, f.config.rules)).toMatchObject({ bidLimitPaise: TRUSTED_BID_LIMIT_PAISE, qualified: true });
    const lot = await f.addLot({ type: 'auction', start: 5_000_000 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 5_000_000); // ₹50,000
    await f.engine.cancelActive(f.showId);
    const bn = await f.addLot({ type: 'buy_now', buyNow: TRUSTED_BID_LIMIT_PAISE });
    await expectBidError(f.engine.buyNow(a, bn, 1), 'BID_LIMIT', { limitPaise: TRUSTED_BID_LIMIT_PAISE });
  });

  it("an admin override wins over the default rule, both ways (0 blocks bidding)", async () => {
    const a = await f.addUser('alice', 20_000_000);
    await setLimit(a, 20_000_000); // ₹2,00,000 for a new account
    const bn = await f.addLot({ type: 'buy_now', buyNow: 15_000_000 });
    await f.engine.buyNow(a, bn, 1);
    expect(await bidLimit(f.db, a, f.config.rules)).toMatchObject({ bidLimitPaise: 20_000_000, overridePaise: 20_000_000 });

    const b = await f.addUser('bob', 1_000_000);
    await qualify(b);
    await setLimit(b, 0);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    const err = await expectBidError(f.engine.placeBid(b, lot, 100), 'BID_LIMIT', { limitPaise: 0, remainingPaise: 0 });
    expect(err.message).toMatch(/frees up as your orders are delivered/);
    expect(err.message).not.toMatch(/goes up to/); // an override isn't raised by delivered orders
    await setLimit(b, null);
    await f.engine.placeBid(b, lot, 100);
    await f.engine.cancelActive(f.showId);
  });

  it('honours config.rules.defaultBidLimitPaise / trustedBidLimitPaise', async () => {
    Object.assign(f.config.rules, { defaultBidLimitPaise: 10_000_00 });
    const a = await f.addUser('alice', 5_000_000);
    const lot = await f.addLot({ type: 'auction', start: 10_000_00 });
    await f.engine.startLot(f.sellerId, lot);
    await expectBidError(f.engine.placeBid(a, lot, 10_000_00), 'BID_LIMIT', { limitPaise: 10_000_00 });
    await f.engine.cancelActive(f.showId);
    Object.assign(f.config.rules, { trustedBidLimitPaise: 2_00_000_00 });
    await qualify(a);
    expect((await bidLimit(f.db, a, f.config.rules))!.bidLimitPaise).toBe(2_00_000_00);
  });

  it('checks a max bid against the limit (live and pending lots), shipping included', async () => {
    const a = await f.addUser('alice', 5_000_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    const pending = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    const err = await expectBidError(f.engine.setAutoBid(a, lot, LIMIT), 'BID_LIMIT', { bidPaise: LIMIT, shippingPaise: SHIP });
    expect(err.message).toMatch(/You can set a max bid of up to ₹24,921/);
    expect(f.engine.activeLot(f.showId)!.bidCount).toBe(0); // no first bid was placed
    await expectBidError(f.engine.setAutoBid(a, pending, LIMIT), 'BID_LIMIT');
    await f.engine.setAutoBid(a, lot, LIMIT - SHIP); // fits exactly
    expect(f.engine.activeLot(f.showId)!.highBidder?.id).toBe(a);
    // Shipping is already covered in this show by that hold: a max on the pending lot needs no shipping room.
    await setLimit(a, 100 + SHIP + 50_000);
    await f.engine.setAutoBid(a, pending, 50_000);
    await f.engine.cancelActive(f.showId);
  });

  it('stops a max bid whose next raise would pass the limit, and tells the owner', async () => {
    const a = await f.addUser('alice', 1_000_000);
    const b = await f.addUser('bob', 1_000_000);
    await setLimit(a, 500_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.setAutoBid(a, lot, 490_000); // ₹4,900 + ₹79 fits in ₹5,000; bids ₹1 at once
    await setLimit(a, 150_000); // lowered by an admin mid-lot
    f.clock.advance(1000);
    await f.engine.placeBid(b, lot, 150_000); // alice's proxy would need ₹1,550 + ₹79
    expect(f.engine.activeLot(f.showId)!.highBidder?.id).toBe(b);
    expect(f.engine.activeLot(f.showId, a) as { myAutoBidMax: number | null }).toMatchObject({ myAutoBidMax: null });
    expect(await waitForNotification(a, 'autobid_stopped')).toMatch(/Your limit is ₹1,500/);
    const { rows } = await f.db.query('SELECT 1 FROM auto_bids WHERE lot_id = $1 AND user_id = $2', [lot, a]);
    expect(rows).toHaveLength(0);
    await f.engine.cancelActive(f.showId);
  });

  it('voids a win whose unheld part would pass the limit (the held part was checked when bidding)', async () => {
    const a = await f.addUser('alice', 200_000);
    const lot = await f.addLot({ type: 'auction', start: 100_000 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100_000);
    // The hold went missing (e.g. a failed repair) and the limit was lowered since.
    await f.db.query(`UPDATE wallet_holds SET status = 'released' WHERE lot_id = $1`, [lot]);
    await setLimit(a, 50_000);
    const ended = await f.engine.finalizeNow(lot);
    expect(ended).toMatchObject({ result: 'cancelled', reason: 'settlement_failed' });
    expect((await walletSummary(f.db, a)).balance).toBe(200_000); // nothing charged
    const { rows } = await f.db.query('SELECT status FROM lots WHERE id = $1', [lot]);
    expect(rows[0].status).toBe('settlement_failed');
  });

  it('books a win with a short hold when the rest fits in the limit', async () => {
    const a = await f.addUser('alice', 200_000);
    const lot = await f.addLot({ type: 'auction', start: 100_000 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100_000);
    await f.db.query(`UPDATE wallet_holds SET status = 'released' WHERE lot_id = $1`, [lot]);
    expect(await f.engine.finalizeNow(lot)).toMatchObject({ result: 'sold' });
    expect((await walletSummary(f.db, a)).balance).toBe(200_000 - 100_000 - SHIP);
  });

  it('bidLimits reads many users in one query', async () => {
    const a = await f.addUser('alice', 1_000_000);
    const b = await f.addUser('bob');
    await setLimit(b, 1234_00);
    const m = await bidLimits(f.db, [a, b, 'nobody'], f.config.rules);
    expect(m.size).toBe(2);
    expect(m.get(a)).toMatchObject({ bidLimitPaise: LIMIT, exposurePaise: 0, overridePaise: null });
    expect(m.get(b)).toMatchObject({ bidLimitPaise: 1234_00, overridePaise: 1234_00 });
    expect((await bidLimits(f.db, [], f.config.rules)).size).toBe(0);
  });
});

// ------------------------------------------------------------------ C: the real cost in money errors
describe('bid cost in INSUFFICIENT_FUNDS (wave 2 C)', () => {
  it('carries the bid and the shipping part, and drops shipping once this show is paid for', async () => {
    const a = await f.addUser('alice', 20_000); // ₹200
    const lot = await f.addLot({ type: 'auction', start: 15_000 });
    await f.engine.startLot(f.sellerId, lot);
    const err = await expectBidError(f.engine.placeBid(a, lot, 15_000), 'INSUFFICIENT_FUNDS', {
      bidPaise: 15_000,
      shippingPaise: SHIP,
      required: 15_000 + SHIP,
      available: 20_000,
    });
    expect(err.message).toBe('Add ₹29 to your wallet to bid');
    await f.engine.cancelActive(f.showId);

    const won = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, won);
    await f.engine.placeBid(a, won, 100);
    await f.engine.finalizeNow(won); // order: ₹1 + ₹79
    const next = await f.addLot({ type: 'auction', start: 15_000 });
    await f.engine.startLot(f.sellerId, next);
    await expectBidError(f.engine.placeBid(a, next, 15_000), 'INSUFFICIENT_FUNDS', {
      bidPaise: 15_000,
      shippingPaise: 0,
      required: 15_000,
      available: 20_000 - 100 - SHIP,
    });
    await f.engine.cancelActive(f.showId);

    const bn = await f.addLot({ type: 'buy_now', buyNow: 6_000, qty: 5 });
    await expectBidError(f.engine.buyNow(a, bn, 3), 'INSUFFICIENT_FUNDS', { bidPaise: 18_000, shippingPaise: 0 });
  });
});

// ------------------------------------------------------------------ E: start price override + undo start
describe('Studio speed: start price override and undo start (wave 2 E)', () => {
  it('starts a lot at an override price, stored on the lot', async () => {
    const lot = await f.addLot({ type: 'auction', start: 100 });
    const st = await f.engine.startLot(f.sellerId, lot, { startPricePaise: 5_000 });
    expect(st).toMatchObject({ startPrice: 5_000, price: 5_000, minNextBid: 5_000, bidCount: 0 });
    const { rows } = await f.db.query('SELECT status, start_price_paise FROM lots WHERE id = $1', [lot]);
    expect(rows[0]).toMatchObject({ status: 'live', start_price_paise: 5_000 });
    const a = await f.addUser('alice', 100_000);
    await expectBidError(f.engine.placeBid(a, lot, 4_000), 'TOO_LOW', { minNextBid: 5_000 });
    await f.engine.cancelActive(f.showId);
  });

  it('refuses a bad override price and leaves the lot pending', async () => {
    const lot = await f.addLot({ type: 'auction', start: 100 });
    for (const bad of [50, 100.5, -1, 1_00_00_000_01]) {
      await expectBidError(f.engine.startLot(f.sellerId, lot, { startPricePaise: bad }), 'BAD_PRICE');
    }
    const { rows } = await f.db.query('SELECT status FROM lots WHERE id = $1', [lot]);
    expect(rows[0].status).toBe('pending');
  });

  it('undo start puts an unbid lot back on the run sheet as it was, and tells viewers', async () => {
    const a = await f.addUser('alice', 100_000);
    const lot = await f.addLot({ type: 'auction', start: 100, title: 'Red Ferrari' });
    await f.engine.setAutoBid(a, lot, 4_000); // a pending max below the override price: it can't bid
    await f.engine.startLot(f.sellerId, lot, { startPricePaise: 5_000 });
    f.emit.clear();

    const ended = await f.engine.cancelUnbidLot(f.sellerId, lot);
    expect(ended).toMatchObject({ lotId: lot, showId: f.showId, result: 'withdrawn', reason: 'seller', title: 'Red Ferrari' });
    expect(f.emit.of('lot:ended').map((e) => e.payload)).toEqual([
      { lotId: lot, showId: f.showId, result: 'withdrawn', reason: 'seller', title: 'Red Ferrari' },
    ]);
    const { rows } = await f.db.query('SELECT status, start_price_paise, started_at, ended_at, bid_count FROM lots WHERE id = $1', [lot]);
    expect(rows[0]).toMatchObject({ status: 'pending', start_price_paise: 100, started_at: null, ended_at: null, bid_count: 0 });
    expect(f.engine.activeLot(f.showId)).toBeNull();
    expect(f.engine.hasActiveLot(f.showId)).toBe(false);
    await expectBidError(f.engine.placeBid(a, lot, 5_000), 'NOT_LIVE');
    // Max bids stay for the next run.
    const { rows: autos } = await f.db.query('SELECT max_paise FROM auto_bids WHERE lot_id = $1 AND user_id = $2', [lot, a]);
    expect(autos[0]?.max_paise).toBe(4_000);

    // It runs again at its listed price; alice's max bid activates, and now it can't be pulled.
    await f.engine.startLot(f.sellerId, lot);
    expect(f.engine.activeLot(f.showId)).toMatchObject({ startPrice: 100, bidCount: 1, highBidder: { id: a } });
    await expectBidError(f.engine.cancelUnbidLot(f.sellerId, lot), 'HAS_BIDS', { bidCount: 1 });
    expect(f.engine.activeLot(f.showId)!.lotId).toBe(lot);
    await f.engine.cancelActive(f.showId);
  });

  it('only the seller can undo, only a running lot', async () => {
    const lot = await f.addLot({ type: 'auction', start: 100 });
    const other = await f.addUser('other');
    await expectBidError(f.engine.cancelUnbidLot(f.sellerId, lot), 'NOT_LIVE');
    await expectBidError(f.engine.cancelUnbidLot(other, lot), 'NOT_FOUND'); // round 4 B7
    await expectBidError(f.engine.cancelUnbidLot(f.sellerId, 'nope'), 'NOT_FOUND');
    await f.engine.startLot(f.sellerId, lot);
    await expectBidError(f.engine.cancelUnbidLot(other, lot), 'NOT_FOUND'); // round 4 B7
    await f.engine.cancelUnbidLot(f.sellerId, lot);
    await expectBidError(f.engine.cancelUnbidLot(f.sellerId, lot), 'NOT_LIVE');
  });

  it('a bid racing the undo: exactly one of them wins, and the money stays consistent', async () => {
    for (let i = 0; i < 4; i++) {
      const a = await f.addUser(`racer${i}`, 100_000);
      const lot = await f.addLot({ type: 'auction', start: 100 });
      await f.engine.startLot(f.sellerId, lot);
      // Alternate which call goes first.
      const bidP = () => f.engine.placeBid(a, lot, 100);
      const undoP = () => f.engine.cancelUnbidLot(f.sellerId, lot);
      const [bid, undo] =
        i % 2
          ? await Promise.allSettled([bidP(), undoP()])
          : await Promise.allSettled([undoP(), bidP()]).then(([u, b]) => [b, u] as const);
      const { rows } = await f.db.query('SELECT status FROM lots WHERE id = $1', [lot]);
      if (undo.status === 'fulfilled') {
        expect(bid).toMatchObject({ status: 'rejected', reason: { code: 'NOT_LIVE' } });
        expect(rows[0].status).toBe('pending');
        expect((await walletSummary(f.db, a)).held).toBe(0);
      } else {
        expect(bid.status).toBe('fulfilled');
        expect(undo.reason).toMatchObject({ code: 'HAS_BIDS' });
        expect(rows[0].status).toBe('live');
        await f.engine.cancelActive(f.showId);
      }
    }
  });
});

// ------------------------------------------------------------------ F: device id on bids
describe('device id on bids (wave 2 F)', () => {
  it('stores a well-formed device id with the bid and ignores junk', async () => {
    const a = await f.addUser('alice', 100_000);
    const b = await f.addUser('bob', 100_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100, { deviceId: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', ip: '10.0.0.1' });
    await f.engine.placeBid(b, lot, 1_100, { deviceId: '<script>' });
    const { rows } = await f.db.query('SELECT user_id, device_id, ip FROM bids WHERE lot_id = $1 ORDER BY amount_paise', [lot]);
    expect(rows).toEqual([
      { user_id: a, device_id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', ip: '10.0.0.1' },
      { user_id: b, device_id: null, ip: null },
    ]);
    await f.engine.cancelActive(f.showId);
  });
});
