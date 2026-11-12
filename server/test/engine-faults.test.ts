// ENGINE-14 with a fault-injecting Db: settlement retries and permanent failure, a settlement attempt that
// committed after its deadline (settleOnce and settleFailed must see it), a bid or a Buy Now that committed
// after the buyer was told BUSY, and the orphan reconciler when one repair fails.
import { afterEach, describe, expect, it } from 'vitest';
import { AuctionEngine, BidError, type LotEnded } from '../src/services/auction.ts';
import { walletSummary } from '../src/services/wallet.ts';
import { assertInvariants, faultDb, makeFixture, type Fixture, type FixtureOptions } from './helpers.ts';

const SHIP = 7900;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * "Committed after the deadline": the engine gives up on a transaction after `deadline` ms, and the faulty
 * db answers `answer` ms after the COMMIT landed. Generous, so a slow CI machine doesn't time out normal work.
 */
const LATE = { deadline: 2_000, answer: 3_000 };

let f: Fixture | undefined;
afterEach(async () => {
  if (!f) return;
  try {
    await assertInvariants(f.db);
  } finally {
    await f.db.close();
    f = undefined;
  }
});

async function setup(engine: FixtureOptions['engine'] = {}) {
  f = await makeFixture({}, { faults: true, engine: { settleRetryDelaysMs: [0, 0, 0], ...engine } });
  return f;
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const notifications = async (fx: Fixture, userId: string, kind: string) =>
  (await fx.db.query(`SELECT title, body FROM notifications WHERE user_id = $1 AND kind = $2`, [userId, kind])).rows;
const pushed = (fx: Fixture, userId: string, kind: string) =>
  fx.emit.events.filter((e) => e.room === `user:${userId}` && e.event === 'notify' && e.payload.kind === kind);

describe('settlement under faults', () => {
  it('retries a transient failure and books the sale once', async () => {
    const fx = await setup();
    const a = await fx.addUser('alice', 50_000);
    const lot = await fx.addLot({ type: 'auction', start: 100 });
    await fx.engine.startLot(fx.sellerId, lot);
    await fx.engine.placeBid(a, lot, 100);
    fx.faults!.failQuery(/UPDATE lots SET status = 'sold'/, 2);
    const res = (await fx.engine.finalizeNow(lot)) as LotEnded;
    expect(res).toMatchObject({ result: 'sold', winner: { id: a } });
    expect(fx.faults!.failed).toHaveLength(2);
    const { rows } = await fx.db.query('SELECT COUNT(*)::int AS n FROM order_items WHERE lot_id = $1', [lot]);
    expect(rows[0].n).toBe(1);
    expect((await walletSummary(fx.db, a)).balance).toBe(50_000 - 100 - SHIP);
  });

  it('voids the sale on a permanent failure: money released, winner, seller and ops told', async () => {
    const fx = await setup({ settleRetryDelaysMs: [0, 0] });
    await fx.db.query(`UPDATE users SET is_admin = TRUE WHERE id = (SELECT id FROM users WHERE handle = 'seller')`);
    const a = await fx.addUser('alice', 50_000);
    const lot = await fx.addLot({ type: 'auction', start: 100 });
    await fx.engine.startLot(fx.sellerId, lot);
    await fx.engine.placeBid(a, lot, 100);
    fx.faults!.failQuery(/UPDATE lots SET status = 'sold'/, 99);
    const res = (await fx.engine.finalizeNow(lot)) as LotEnded;
    expect(res).toMatchObject({ result: 'cancelled', reason: 'settlement_failed' });
    expect(fx.faults!.failed).toHaveLength(3); // one attempt + two retries
    const { rows } = await fx.db.query('SELECT status FROM lots WHERE id = $1', [lot]);
    expect(rows[0].status).toBe('settlement_failed');
    expect(await walletSummary(fx.db, a)).toMatchObject({ balance: 50_000, held: 0 });
    expect(await notifications(fx, a, 'sale_failed')).toHaveLength(1);
    expect(pushed(fx, a, 'sale_failed')).toHaveLength(1);
    expect((await notifications(fx, fx.sellerId, 'ops_alert')).length).toBe(1);
    expect(fx.engine.hasActiveLot(fx.showId)).toBe(false);
  });

  it('treats an attempt that committed after its deadline as booked on the next attempt', async () => {
    const fx = await setup({ dbTimeoutMs: LATE.deadline, settleRetryDelaysMs: [0] });
    const a = await fx.addUser('alice', 50_000);
    const lot = await fx.addLot({ type: 'auction', start: 100 });
    await fx.engine.startLot(fx.sellerId, lot);
    await fx.engine.placeBid(a, lot, 100);
    fx.faults!.slowCommit(LATE.answer); // the first settlement commits, but its answer comes after the deadline
    const res = (await fx.engine.finalizeNow(lot)) as LotEnded;
    expect(res).toMatchObject({ result: 'sold', winner: { id: a }, price: 100 });
    expect(res.orderId).toBeTruthy();
    // The 'won' notice the committed attempt wrote is pushed (once), nothing says the sale failed.
    expect(pushed(fx, a, 'won')).toHaveLength(1);
    expect(await notifications(fx, a, 'won')).toHaveLength(1);
    expect(await notifications(fx, a, 'sale_failed')).toHaveLength(0);
    expect(fx.emit.of('lot:ended').map((e) => e.payload.result)).toEqual(['sold']);
    await sleep(LATE.answer); // let the slow answer arrive before the db closes
  });

  it('settleFailed checks whether the abandoned last attempt committed (no false "not charged")', async () => {
    const fx = await setup({ dbTimeoutMs: LATE.deadline, settleRetryDelaysMs: [] });
    const onSold: string[] = [];
    // A fresh engine on the same faulty db, with an onSold hook.
    const engine = new AuctionEngine({
      db: fx.engineDb,
      config: fx.config,
      emit: fx.emit,
      clock: () => fx.clock.now,
      autoTimers: false,
      dbTimeoutMs: LATE.deadline,
      settleRetryDelaysMs: [],
      onSold: (r) => onSold.push(r.lotId),
    });
    const a = await fx.addUser('alice', 50_000);
    const b = await fx.addUser('bob', 50_000);
    const lot = await fx.addLot({ type: 'auction', start: 100 });
    await engine.startLot(fx.sellerId, lot);
    await engine.placeBid(b, lot, 100);
    fx.clock.advance(1000);
    await engine.placeBid(a, lot, 1100);
    fx.faults!.slowCommit(LATE.answer);
    const res = (await engine.finalizeNow(lot)) as LotEnded;
    expect(res).toMatchObject({ result: 'sold', winner: { id: a }, price: 1100 });
    expect(onSold).toEqual([lot]);
    const { rows } = await fx.db.query('SELECT status, winner_id FROM lots WHERE id = $1', [lot]);
    expect(rows[0]).toEqual({ status: 'sold', winner_id: a });
    expect(await notifications(fx, a, 'sale_failed')).toHaveLength(0);
    expect(await notifications(fx, fx.sellerId, 'sale_failed')).toHaveLength(0);
    expect(pushed(fx, a, 'won')).toHaveLength(1);
    expect((await walletSummary(fx.db, a)).balance).toBe(50_000 - 1100 - SHIP);
    expect((await walletSummary(fx.db, b)).held).toBe(0);
    await sleep(LATE.answer);
  });
});

describe('transactions that commit after the buyer was told BUSY', () => {
  it('applies a late-committing bid that still fits the lot, and replays its retry', async () => {
    const fx = await setup({ dbTimeoutMs: LATE.deadline });
    const a = await fx.addUser('alice', 50_000);
    const b = await fx.addUser('bob', 50_000);
    const lot = await fx.addLot({ type: 'auction', start: 100 });
    await fx.engine.startLot(fx.sellerId, lot);
    await fx.engine.placeBid(b, lot, 100);
    fx.clock.advance(1000);
    fx.faults!.slowCommit(LATE.answer);
    await expect(fx.engine.placeBid(a, lot, 1100, { requestId: 'late-bid-0001' })).rejects.toMatchObject({ code: 'BUSY' });
    // In the database the bid happened: once the repair runs, memory agrees.
    await waitFor(() => fx.engine.activeLot(fx.showId)?.highBidder?.id === a, 'the late bid to be applied');
    expect(fx.engine.activeLot(fx.showId)).toMatchObject({ price: 1100, bidCount: 2 });
    expect(fx.emit.of('outbid').some((e) => e.room === `user:${b}`)).toBe(true);
    const { rows } = await fx.db.query(`SELECT user_id FROM wallet_holds WHERE lot_id = $1 AND status = 'active'`, [lot]);
    expect(rows).toEqual([{ user_id: a }]);
    // The client retries the same tap: same result, no second bid.
    fx.clock.advance(1000);
    const st = await fx.engine.placeBid(a, lot, 1100, { requestId: 'late-bid-0001' });
    expect(st).toMatchObject({ price: 1100, highBidder: { id: a }, bidCount: 2 });
    const { rows: bids } = await fx.db.query('SELECT COUNT(*)::int AS n FROM bids WHERE lot_id = $1', [lot]);
    expect(bids[0].n).toBe(2);
    const res = (await fx.engine.finalizeNow(lot)) as LotEnded;
    expect(res).toMatchObject({ result: 'sold', winner: { id: a }, price: 1100 });
  });

  it('undoes a late-committing bid that was overtaken, leaving the real top bidder held', async () => {
    const fx = await setup({ dbTimeoutMs: LATE.deadline });
    const a = await fx.addUser('alice', 50_000);
    const b = await fx.addUser('bob', 50_000);
    const c = await fx.addUser('carol', 50_000);
    const lot = await fx.addLot({ type: 'auction', start: 100 });
    await fx.engine.startLot(fx.sellerId, lot);
    await fx.engine.placeBid(b, lot, 100);
    fx.clock.advance(1000);
    fx.faults!.slowCommit(LATE.answer);
    await expect(fx.engine.placeBid(a, lot, 1100)).rejects.toBeInstanceOf(BidError);
    await fx.engine.placeBid(c, lot, 1100); // carol bids before alice's commit is known
    await sleep(LATE.answer);
    await waitFor(async () => {
      const { rows } = await fx.db.query(`SELECT user_id FROM wallet_holds WHERE lot_id = $1 AND status = 'active'`, [lot]);
      return rows.length === 1 && rows[0].user_id === c;
    }, "alice's stale hold to be released");
    expect(fx.engine.activeLot(fx.showId)).toMatchObject({ price: 1100, highBidder: { id: c }, bidCount: 2 });
    expect((await walletSummary(fx.db, a)).held).toBe(0);
    const res = (await fx.engine.finalizeNow(lot)) as LotEnded;
    expect(res).toMatchObject({ result: 'sold', winner: { id: c } });
  });

  it('a Buy Now retried after BUSY replays the purchase that committed instead of buying again', async () => {
    const fx = await setup({ dbTimeoutMs: LATE.deadline });
    const a = await fx.addUser('alice', 100_000);
    const bn = await fx.addLot({ type: 'buy_now', buyNow: 10_000, qty: 5 });
    fx.faults!.slowCommit(LATE.answer);
    await expect(fx.engine.buyNow(a, bn, 1, 10_000, { requestId: 'late-buy-0001' })).rejects.toMatchObject({ code: 'BUSY' });
    const again = await fx.engine.buyNow(a, bn, 1, 10_000, { requestId: 'late-buy-0001' });
    expect(again).toMatchObject({ replay: true, qty: 1, left: 4 });
    // The late commit is announced to the buyer too.
    await waitFor(() => pushed(fx, a, 'buy_now').length === 1, 'the late purchase notice');
    const { rows } = await fx.db.query('SELECT order_id FROM order_items WHERE lot_id = $1', [bn]);
    expect(rows).toEqual([{ order_id: again.orderId }]);
    expect((await walletSummary(fx.db, a)).balance).toBe(100_000 - 10_000 - SHIP);
  });
});

describe('orphan reconciler', () => {
  it('resets lots no engine runs, keeps going when one repair fails, and repairs it on the next run', async () => {
    const fx = await setup();
    const a = await fx.addUser('alice', 50_000);
    const b = await fx.addUser('bob', 50_000);
    const lot1 = await fx.addLot({ type: 'auction', start: 100, title: 'First' });
    await fx.engine.startLot(fx.sellerId, lot1);
    await fx.engine.placeBid(a, lot1, 100);
    const { rows: s2 } = await fx.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise)
       VALUES (gen_random_uuid()::text, $1, 'Show 2', 'diecast', now(), 'live', 7900) RETURNING id`,
      [fx.sellerId],
    );
    const { rows: l2 } = await fx.db.query(
      `INSERT INTO lots (id, show_id, position, title, type, start_price_paise) VALUES (gen_random_uuid()::text, $1, 1, 'Second', 'auction', 100) RETURNING id`,
      [s2[0].id],
    );
    await fx.engine.startLot(fx.sellerId, l2[0].id);
    await fx.engine.placeBid(b, l2[0].id, 100);
    // A stray hold on a lot that isn't live any more.
    const lot3 = await fx.addLot({ type: 'auction', start: 100 });
    await fx.db.query(`UPDATE lots SET status = 'unsold' WHERE id = $1`, [lot3]);
    await fx.db.query(`INSERT INTO wallet_holds (id, user_id, lot_id, amount_paise) VALUES (gen_random_uuid()::text, $1, $2, 500)`, [b, lot3]);
    await fx.db.query(`UPDATE lots SET started_at = now() - interval '10 minutes' WHERE status = 'live'`);

    // A second process that runs none of these lots (the first one "crashed").
    const db2 = faultDb(fx.db);
    const engine2 = new AuctionEngine({ db: db2, config: fx.config, emit: fx.emit, autoTimers: false });
    db2.faults.failQuery(/UPDATE lots SET status = 'pending', started_at = NULL/, 1);
    expect(await engine2.reconcileOrphans()).toBe(1);
    const status = async () =>
      Object.fromEntries((await fx.db.query(`SELECT title, status FROM lots WHERE id = ANY($1::text[])`, [[lot1, l2[0].id]])).rows.map((r) => [r.title, r.status]));
    expect(Object.values(await status()).sort()).toEqual(['live', 'pending']);
    expect(await engine2.reconcileOrphans()).toBe(1);
    expect(await status()).toEqual({ First: 'pending', Second: 'pending' });
    expect(await walletSummary(fx.db, a)).toMatchObject({ held: 0, balance: 50_000 });
    expect(await walletSummary(fx.db, b)).toMatchObject({ held: 0, balance: 50_000 });
    expect(await notifications(fx, a, 'auction_reset')).toHaveLength(1);
    expect(await notifications(fx, fx.sellerId, 'lot_reset')).toHaveLength(2);
    // Lots the engine IS running are never touched.
    await fx.db.query(`UPDATE lots SET status = 'pending' WHERE id = $1`, [lot1]);
    expect(await fx.engine.reconcileOrphans()).toBe(0);
  });

  it('boot recovery resets every lot left live, whatever its age', async () => {
    const fx = await setup();
    const a = await fx.addUser('alice', 50_000);
    const lot = await fx.addLot({ type: 'auction', start: 100 });
    await fx.engine.startLot(fx.sellerId, lot);
    await fx.engine.placeBid(a, lot, 100);
    const engine2 = new AuctionEngine({ db: fx.db, config: fx.config, emit: fx.emit, autoTimers: false });
    expect(await engine2.recoverOnBoot()).toBe(1);
    const { rows } = await fx.db.query('SELECT status, bid_count FROM lots WHERE id = $1', [lot]);
    expect(rows[0]).toEqual({ status: 'pending', bid_count: 0 });
    expect((await walletSummary(fx.db, a)).held).toBe(0);
  });
});
