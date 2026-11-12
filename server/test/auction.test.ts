import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bidIncrement, minNextBid, settle } from '../src/lib/money.ts';
import { moderateChat } from '../src/lib/moderation.ts';
import { BidError } from '../src/services/auction.ts';
import { acct, balance } from '../src/services/ledger.ts';
import { completeOrder, markDelivered, refundOrder } from '../src/services/orders.ts';
import { walletSummary } from '../src/services/wallet.ts';
import { assertInvariants, ledgerTotal, makeFixture, type Fixture } from './helpers.ts';

const SHIP = 7900;

async function expectBidError(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof BidError && e.code === code);
}

describe('money rules', () => {
  it('uses the bid steps from the design', () => {
    expect(bidIncrement(100)).toBe(1000);
    expect(bidIncrement(49_900)).toBe(1000);
    expect(bidIncrement(50_000)).toBe(5000);
    expect(bidIncrement(200_000)).toBe(10_000);
    expect(bidIncrement(1_000_000)).toBe(50_000);
    expect(minNextBid(100, 100, false)).toBe(100);
    expect(minNextBid(100, 100, true)).toBe(1100);
  });

  it('splits a ₹1,000 sale like the design example', () => {
    const s = settle(100_000, 0, 800, 1800, 10);
    expect(s).toEqual({ commission: 8000, gst: 1440, tds: 100, sellerNet: 90_460 });
  });

  it('hides phone numbers, UPI ids and abuse in chat', () => {
    expect(moderateChat('call 98765 43210 now').text).not.toContain('98765');
    expect(moderateChat('pay rohan@okicici').text).toContain('[hidden]');
    expect(moderateChat('whatsapp me').text).toContain('[keep deals on Boli]');
    expect(moderateChat('nice car').flagged).toBe(false);
  });
});

describe('auction engine', () => {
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

  it('runs a full auction: holds, outbid release, win, escrow, bundled order', async () => {
    const a = await f.addUser('alice', 50_000);
    const b = await f.addUser('bob', 50_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);

    await f.engine.placeBid(a, lot, 100);
    expect((await walletSummary(f.db, a)).held).toBe(100 + SHIP);

    f.clock.advance(1000);
    await expectBidError(f.engine.placeBid(b, lot, 500), 'TOO_LOW');
    f.clock.advance(1000);
    const st = await f.engine.placeBid(b, lot, 1100);
    expect(st.price).toBe(1100);
    expect(st.highBidder?.handle).toBe('bob');
    expect(st.minNextBid).toBe(2100);
    expect((await walletSummary(f.db, a)).held).toBe(0); // alice's hold released
    expect((await walletSummary(f.db, b)).held).toBe(1100 + SHIP);
    expect(f.emit.of('outbid').some((e) => e.room === `user:${a}`)).toBe(true);

    const res = await f.engine.finalizeNow(lot);
    expect(res && 'orderId' in res && res.orderId).toBeTruthy();
    const orderId = (res as { orderId: string }).orderId;
    const wb = await walletSummary(f.db, b);
    expect(wb.held).toBe(0);
    expect(wb.balance).toBe(50_000 - 1100 - SHIP);
    expect(await balance(f.db, acct.escrow(orderId))).toBe(1100 + SHIP);
    const { rows } = await f.db.query('SELECT status, winner_id, final_price_paise FROM lots WHERE id=$1', [lot]);
    expect(rows[0]).toMatchObject({ status: 'sold', winner_id: b, final_price_paise: 1100 });
    expect(await ledgerTotal(f.db)).toBe(0);
  });

  it('rejects own-lot, repeat top bidder, late bids and users without funds/address/18+', async () => {
    const a = await f.addUser('alice', 50_000);
    const poor = await f.addUser('poor', 5_000);
    const kid = await f.addUser('kid', 50_000, { adult: false });
    const noAddr = await f.addUser('noaddr', 50_000, { address: false });
    const lot = await f.addLot({ type: 'auction', start: 100, timer: 20 });
    await f.engine.startLot(f.sellerId, lot);

    await expectBidError(f.engine.placeBid(f.sellerId, lot, 100), 'OWN_LOT');
    await expectBidError(f.engine.placeBid(poor, lot, 100), 'INSUFFICIENT_FUNDS'); // ₹1 + ₹79 shipping > ₹50
    await expectBidError(f.engine.placeBid(kid, lot, 100), 'NOT_ADULT');
    await expectBidError(f.engine.placeBid(noAddr, lot, 100), 'NO_ADDRESS');
    await f.engine.placeBid(a, lot, 100);
    f.clock.advance(500);
    await expectBidError(f.engine.placeBid(a, lot, 1100), 'ALREADY_TOP');
    f.clock.advance(25_000);
    await expectBidError(f.engine.placeBid(poor, lot, 1100), 'ENDED');
  });

  it('extends the timer on late bids (anti-snipe) but not in sudden death', async () => {
    const a = await f.addUser('alice', 50_000);
    const b = await f.addUser('bob', 50_000);
    const lot = await f.addLot({ type: 'auction', start: 100, timer: 20 });
    const s0 = await f.engine.startLot(f.sellerId, lot);
    f.clock.advance(18_000); // 2s left
    const s1 = await f.engine.placeBid(a, lot, 100);
    expect(s1.endsAt).toBe(f.clock.now + 5000);
    expect(s1.endsAt).toBeGreaterThan(s0.endsAt);

    const sd = await f.addLot({ type: 'sudden_death', start: 100, timer: 15 });
    await f.engine.finalizeNow(lot);
    const t0 = await f.engine.startLot(f.sellerId, sd);
    f.clock.advance(14_000);
    const t1 = await f.engine.placeBid(b, sd, 100);
    expect(t1.endsAt).toBe(t0.endsAt);
  });

  it('only one lot runs per show at a time', async () => {
    const l1 = await f.addLot({ type: 'auction' });
    const l2 = await f.addLot({ type: 'auction' });
    await f.engine.startLot(f.sellerId, l1);
    await expectBidError(f.engine.startLot(f.sellerId, l2), 'LOT_ACTIVE');
  });

  it('charges shipping once per show and bundles every win into one order', async () => {
    const b = await f.addUser('bob', 100_000);
    const l1 = await f.addLot({ type: 'auction', start: 100 });
    const l2 = await f.addLot({ type: 'auction', start: 200 });
    const l3 = await f.addLot({ type: 'buy_now', buyNow: 34_900, qty: 3 });

    await f.engine.startLot(f.sellerId, l1);
    await f.engine.placeBid(b, l1, 100);
    await f.engine.finalizeNow(l1);
    await f.engine.startLot(f.sellerId, l2);
    f.clock.advance(1000);
    await f.engine.placeBid(b, l2, 200);
    expect((await walletSummary(f.db, b)).held).toBe(200); // no second shipping hold
    await f.engine.finalizeNow(l2);
    await f.engine.buyNow(b, l3, 2);

    const { rows } = await f.db.query('SELECT * FROM orders WHERE buyer_id=$1', [b]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ items_total_paise: 100 + 200 + 2 * 34_900, shipping_paise: SHIP, total_paise: 300 + 69_800 + SHIP });
    const { rows: items } = await f.db.query('SELECT COUNT(*)::int AS n FROM order_items WHERE order_id=$1', [rows[0].id]);
    expect(items[0].n).toBe(4);
    expect((await walletSummary(f.db, b)).balance).toBe(100_000 - rows[0].total_paise);
  });

  it('enforces Buy Now stock', async () => {
    const a = await f.addUser('alice', 200_000);
    const b = await f.addUser('bob', 200_000);
    const l = await f.addLot({ type: 'buy_now', buyNow: 10_000, qty: 2 });
    await f.engine.buyNow(a, l, 1);
    await expectBidError(f.engine.buyNow(b, l, 2), 'SOLD_OUT');
    const out = await f.engine.buyNow(b, l, 1);
    expect(out.left).toBe(0);
    await expectBidError(f.engine.buyNow(a, l, 1), 'SOLD_OUT');
    expect(f.emit.of('buynow:update').at(-1)?.payload).toMatchObject({ lotId: l, remaining: 0 });
  });

  it('lets a new account bid on a ₹2,500 item, up to its ₹25,000 exposure limit (no per-item cap)', async () => {
    const a = await f.addUser('alice', 3_000_000);
    const lot = await f.addLot({ type: 'auction', start: 250_000 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 250_000);
    const b = await f.addUser('bob', 3_000_000);
    await expectBidError(f.engine.placeBid(b, lot, 2_500_000), 'BID_LIMIT');
  });

  it('never over-commits a wallet across lots, even with parallel bids', async () => {
    const a = await f.addUser('alice', 20_000); // ₹200
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    // Lot in another live show held at the same time.
    const { rows } = await f.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise)
       VALUES ('show2',$1,'Show 2','diecast',now(),'live',7900) RETURNING id`, [f.sellerId]);
    await f.db.query(
      `INSERT INTO lots (id, show_id, position, title, type, start_price_paise) VALUES ('lot2',$1,1,'Other','auction',5000)`, [rows[0].id]);
    await f.engine.startLot(f.sellerId, 'lot2');
    const results = await Promise.allSettled([f.engine.placeBid(a, lot, 100), f.engine.placeBid(a, 'lot2', 5000)]);
    // ₹1+₹79 = ₹80 and ₹50+₹79 = ₹129: together ₹209 > ₹200, so exactly one may succeed.
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await walletSummary(f.db, a)).available).toBeGreaterThanOrEqual(0);
  });

  it('processes a burst of competing bids in order with exactly one active hold', async () => {
    const users = await Promise.all(Array.from({ length: 8 }, (_, i) => f.addUser(`u${i}`, 100_000)));
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    // Everyone bids at once, each exactly the next minimum: they queue on the lot lock in arrival order,
    // so every one of them is accepted and each outbids the one before.
    const amounts = [100, 1100, 2100, 3100, 4100, 5100, 6100, 7100];
    const res = await Promise.allSettled(users.map((u, i) => f.engine.placeBid(u, lot, amounts[i])));
    expect(res.map((r) => r.status)).toEqual(Array(8).fill('fulfilled'));
    const { rows } = await f.db.query(
      `SELECT status, COUNT(*)::int AS n FROM wallet_holds WHERE lot_id=$1 GROUP BY status ORDER BY status`,
      [lot],
    );
    expect(rows).toEqual([
      { status: 'active', n: 1 },
      { status: 'released', n: 7 },
    ]);
    const { rows: active } = await f.db.query(`SELECT user_id, amount_paise FROM wallet_holds WHERE lot_id=$1 AND status='active'`, [lot]);
    expect(active[0]).toEqual({ user_id: users[7], amount_paise: 7100 + SHIP });
    const state = f.engine.activeLot(f.showId)!;
    expect(state.price).toBe(7100);
    expect(state.bidCount).toBe(8);
    expect(state.highBidder?.id).toBe(users[7]);
    const { rows: top } = await f.db.query('SELECT MAX(amount_paise)::int AS m, COUNT(*)::int AS n FROM bids WHERE lot_id=$1', [lot]);
    expect(top[0]).toEqual({ m: 7100, n: 8 });
  });

  it('admin cancel releases holds', async () => {
    const a = await f.addUser('alice', 50_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100);
    await f.engine.cancelActive(f.showId);
    expect((await walletSummary(f.db, a)).held).toBe(0);
    expect(f.engine.activeLot(f.showId)).toBeNull();
  });

  it('releases escrow to the seller with commission/GST/TDS, or refunds the buyer', async () => {
    const a = await f.addUser('alice', 500_000);
    const b = await f.addUser('bob', 500_000);
    const lot = await f.addLot({ type: 'auction', start: 100_000 });
    await f.engine.startLot(f.sellerId, lot);
    const r = (await (async () => {
      await f.engine.placeBid(a, lot, 100_000);
      return f.engine.finalizeNow(lot);
    })()) as { orderId: string };

    await f.db.query(`UPDATE orders SET status='shipped', shipped_at=now() WHERE id=$1`, [r.orderId]);
    await f.db.tx((q) => markDelivered(q, f.emit, r.orderId, 'buyer'));
    const s = await f.db.tx((q) => completeOrder(q, f.emit, f.config, r.orderId));
    expect(s.commission).toBe(8000);
    expect(await balance(f.db, acct.seller(f.sellerId))).toBe(100_000 + SHIP - 8000 - 1440 - Math.round((100_000 + SHIP) / 1000));
    expect(await balance(f.db, acct.escrow(r.orderId))).toBe(0);

    // Refund path on a second order.
    const lot2 = await f.addLot({ type: 'auction', start: 5000 });
    await f.engine.startLot(f.sellerId, lot2);
    await f.engine.placeBid(b, lot2, 5000);
    const r2 = (await f.engine.finalizeNow(lot2)) as { orderId: string };
    await f.db.tx((q) => refundOrder(q, f.emit, r2.orderId, 'test refund', { from: ['paid'], by: 'admin' }));
    expect((await walletSummary(f.db, b)).balance).toBe(500_000);
    await expect(f.db.tx((q) => refundOrder(q, f.emit, r2.orderId, 'again', { from: ['paid', 'packed', 'shipped', 'delivered', 'disputed'], by: 'admin' }))).rejects.toThrow();
    expect(await ledgerTotal(f.db)).toBe(0);
  });
});
