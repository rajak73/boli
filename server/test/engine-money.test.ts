// Fix round 1, engine + money services: the bidder lock reads a fresh snapshot, Buy Now request idempotency
// in the database, withdrawable balance (top-up cooling), refunds that announce themselves only after COMMIT,
// bulk refunds, the payout hold and MONEY-10 disputes.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/index.ts';
import { HttpError, pgCode, uid } from '../src/lib/util.ts';
import { AuctionEngine, BidError } from '../src/services/auction.ts';
import { acct, postTxn } from '../src/services/ledger.ts';
import { isPayoutHeld, loadOrder, refundOpenOrders, refundOrder } from '../src/services/orders.ts';
import { walletSummary, withdrawableBalance } from '../src/services/wallet.ts';
import { assertInvariants, makeFixture, type Fixture } from './helpers.ts';

const SHIP = 7900;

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

// ------------------------------------------------------------------ NEW high: fresh snapshot after the lock
describe('bidder lock and money read (fresh READ COMMITTED snapshot)', () => {
  it('locks the user in its own statement and reads balance and holds in the next one', async () => {
    const seen: string[] = [];
    const rec: Db = {
      ...f.db,
      query: (t, p) => {
        seen.push(t);
        return f.db.query(t, p);
      },
      tx: (fn) =>
        f.db.tx((q) =>
          fn({
            ...q,
            query: (t, p) => {
              seen.push(t);
              return q.query(t, p);
            },
          }),
        ),
    };
    const engine = new AuctionEngine({ db: rec, config: f.config, emit: f.emit, clock: () => f.clock.now, autoTimers: false });
    const a = await f.addUser('alice', 100_000);
    const lot = await f.addLot({ type: 'auction', start: 100 });
    const bn = await f.addLot({ type: 'buy_now', buyNow: 1000, qty: 2 });
    await engine.startLot(f.sellerId, lot);
    await engine.placeBid(a, lot, 100);
    await engine.buyNow(a, bn, 1, 1000);

    const lockIdx = seen.flatMap((t, i) => (/FROM users u WHERE u\.id = \$1 FOR UPDATE/.test(t) ? [i] : []));
    expect(lockIdx.length).toBe(2); // the bid and the purchase
    for (const i of lockIdx) {
      // The locking statement must not compute money: its subqueries would use the pre-lock snapshot.
      expect(seen[i]).not.toMatch(/ledger_entries|wallet_holds/);
      expect(seen[i + 1]).toMatch(/ledger_entries/);
      expect(seen[i + 1]).toMatch(/wallet_holds/);
      expect(seen[i + 1]).not.toMatch(/FOR UPDATE/);
    }
    await engine.cancelActive(f.showId);
  });

  it('never lets two parallel Buy Nows on different lots spend the same money', async () => {
    const a = await f.addUser('alice', 100_000); // ₹1,000
    const l1 = await f.addLot({ type: 'buy_now', buyNow: 90_000 });
    const l2 = await f.addLot({ type: 'buy_now', buyNow: 90_000 });
    const res = await Promise.allSettled([f.engine.buyNow(a, l1, 1), f.engine.buyNow(a, l2, 1)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = res.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((await walletSummary(f.db, a)).balance).toBe(100_000 - 90_000 - SHIP);
  });

  it('never lets a bid and a parallel Buy Now spend the same money', async () => {
    const a = await f.addUser('alice', 100_000);
    const lot = await f.addLot({ type: 'auction', start: 90_000 });
    const bn = await f.addLot({ type: 'buy_now', buyNow: 90_000 });
    await f.engine.startLot(f.sellerId, lot);
    const res = await Promise.allSettled([f.engine.placeBid(a, lot, 90_000), f.engine.buyNow(a, bn, 1)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await walletSummary(f.db, a)).available).toBeGreaterThanOrEqual(0);
    await f.engine.cancelActive(f.showId);
  });
});

// (ENGINE-10's 24h spend cap was replaced by the wave 2 exposure limit: see engine-wave2.test.ts.)

// ------------------------------------------------------------------ Buy Now idempotency
describe('Buy Now request idempotency in the database', () => {
  it('answers a retry with the same requestId with the first result, without buying again', async () => {
    const a = await f.addUser('alice', 200_000);
    const bn = await f.addLot({ type: 'buy_now', buyNow: 10_000, qty: 1 });
    const first = await f.engine.buyNow(a, bn, 1, 10_000, { requestId: 'tap-0001-aaaa' });
    expect(first.replay).toBeUndefined();
    // Sold out since, but the retry is the same purchase: success, not SOLD_OUT.
    const again = await f.engine.buyNow(a, bn, 1, 10_000, 'tap-0001-aaaa');
    expect(again).toMatchObject({ orderId: first.orderId, qty: 1, pricePaise: 10_000, left: 0, replay: true });
    const { rows } = await f.db.query('SELECT COUNT(*)::int AS n FROM order_items WHERE lot_id = $1', [bn]);
    expect(rows[0].n).toBe(1);
    expect((await walletSummary(f.db, a)).balance).toBe(200_000 - 10_000 - SHIP);
    // A new tap (new requestId) is a new purchase.
    await expectBidError(f.engine.buyNow(a, bn, 1, 10_000, 'tap-0002-aaaa'), 'SOLD_OUT');
  });

  it('refuses a requestId reused for a different purchase, and malformed ids', async () => {
    const a = await f.addUser('alice', 200_000);
    const l1 = await f.addLot({ type: 'buy_now', buyNow: 10_000, qty: 3 });
    const l2 = await f.addLot({ type: 'buy_now', buyNow: 10_000, qty: 3 });
    await f.engine.buyNow(a, l1, 1, 10_000, 'tap-0003-aaaa');
    await expectBidError(f.engine.buyNow(a, l2, 1, 10_000, 'tap-0003-aaaa'), 'BAD_INPUT');
    await expectBidError(f.engine.buyNow(a, l1, 2, 10_000, 'tap-0003-aaaa'), 'BAD_INPUT');
    await expectBidError(f.engine.buyNow(a, l1, 1, 10_000, 'bad id!'), 'BAD_INPUT');
    // Request ids are per user.
    const b = await f.addUser('bob', 200_000);
    expect((await f.engine.buyNow(b, l1, 1, 10_000, 'tap-0003-aaaa')).replay).toBeUndefined();
  });
});

// ------------------------------------------------------------------ withdrawable balance
describe('withdrawableBalance (top-up cooling, oldest money spent first)', () => {
  /** Moves the user's existing top-ups `days` into the past. */
  async function ageTopups(userId: string, days: number) {
    await f.db.query(
      `UPDATE ledger_txns SET created_at = now() - make_interval(days => $2::int)
       WHERE kind = 'topup' AND id IN (SELECT txn_id FROM ledger_entries WHERE account = $1)`,
      [acct.wallet(userId), days],
    );
  }

  it('keeps a fresh top-up from being withdrawn', async () => {
    const a = await f.addUser('alice', 100_000);
    const w = await withdrawableBalance(f.db, a);
    expect(w).toMatchObject({ balance: 100_000, held: 0, available: 100_000, coolingPaise: 100_000, withdrawable: 0 });
    const release = new Date(w.nextReleaseAt!).getTime();
    expect(Math.abs(release - (Date.now() + 7 * 86_400_000))).toBeLessThan(120_000);
    expect((await withdrawableBalance(f.db, a, { coolingDays: 0 })).withdrawable).toBe(100_000);
  });

  it('spends the oldest money first', async () => {
    const a = await f.addUser('alice', 100_000);
    await ageTopups(a, 8);
    await f.topup(a, 100_000);
    const bn = await f.addLot({ type: 'buy_now', buyNow: 30_000 - SHIP });
    await f.engine.buyNow(a, bn, 1); // ₹300 comes out of the old top-up
    expect(await withdrawableBalance(f.db, a)).toMatchObject({ balance: 170_000, coolingPaise: 100_000, withdrawable: 70_000 });
  });

  it('does not turn a refunded purchase into withdrawable money', async () => {
    const a = await f.addUser('alice', 100_000);
    const bn = await f.addLot({ type: 'buy_now', buyNow: 30_000 - SHIP });
    const out = await f.engine.buyNow(a, bn, 1);
    await f.db.tx((q) => refundOrder(q, f.emit, out.orderId, 'cancelled', { from: ['paid'], by: 'seller' }));
    expect(await withdrawableBalance(f.db, a)).toMatchObject({ balance: 100_000, coolingPaise: 100_000, withdrawable: 0 });
  });

  it('subtracts holds and nets top-up reversals', async () => {
    const a = await f.addUser('alice', 50_000);
    await ageTopups(a, 30);
    await f.topup(a, 100_000);
    const recent = (await f.db.query<{ id: string }>(
      `SELECT x.ref_id AS id FROM ledger_txns x JOIN ledger_entries e ON e.txn_id = x.id
       WHERE e.account = $1 AND x.kind = 'topup' ORDER BY x.created_at DESC LIMIT 1`,
      [acct.wallet(a)],
    )).rows[0].id;
    await f.db.tx((q) =>
      postTxn(q, 'topup_reversal', { type: 'topup_reversal', id: `${recent}:refund:rf_1` }, [
        { account: acct.wallet(a), amount: -40_000 },
        { account: acct.gateway, amount: 40_000 },
      ]),
    );
    expect(await withdrawableBalance(f.db, a)).toMatchObject({ balance: 110_000, coolingPaise: 60_000, withdrawable: 50_000 });

    const lot = await f.addLot({ type: 'auction', start: 100 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100); // holds ₹1 + ₹79
    expect(await withdrawableBalance(f.db, a)).toMatchObject({ held: 100 + SHIP, coolingPaise: 60_000, withdrawable: 50_000 - 100 - SHIP });
    await f.engine.cancelActive(f.showId);
  });
});

// ------------------------------------------------------------------ refunds
describe('refundOrder notifications after COMMIT, refundOpenOrders, payout hold', () => {
  async function paidOrder(handle: string) {
    const u = await f.addUser(handle, 100_000);
    const bn = await f.addLot({ type: 'buy_now', buyNow: 10_000 });
    const out = await f.engine.buyNow(u, bn, 1);
    return { userId: u, orderId: out.orderId };
  }
  const notifies = (userId: string) => f.emit.events.filter((e) => e.room === `user:${userId}` && e.event === 'notify');

  it('pushes nothing when the caller rolls back after the refund (deferNotify)', async () => {
    const { userId, orderId } = await paidOrder('alice');
    f.emit.clear();
    await expect(
      f.db.tx(async (q) => {
        await refundOrder(q, f.emit, orderId, 'refund', { from: ['paid'], by: 'admin', deferNotify: true });
        throw new Error('a later step (audit) failed');
      }),
    ).rejects.toThrow('a later step');
    expect(f.emit.events).toEqual([]);
    const o = await loadOrder(f.db, orderId);
    expect(o.status).toBe('paid');
    const { rows } = await f.db.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND kind = 'refund'`, [userId]);
    expect(rows[0].n).toBe(0);
  });

  it('publishes once, after COMMIT, and can leave the seller out', async () => {
    const { userId, orderId } = await paidOrder('alice');
    f.emit.clear();
    const r = await f.db.tx((q) => refundOrder(q, f.emit, orderId, 'refund', { from: ['paid'], by: 'admin', deferNotify: true, notifySeller: false }));
    expect(f.emit.events).toEqual([]);
    r.publish();
    r.publish();
    expect(notifies(userId)).toHaveLength(1);
    expect(f.emit.of('wallet:changed').filter((e) => e.room === `user:${userId}`)).toHaveLength(1);
    expect(notifies(f.sellerId)).toHaveLength(0);
    const { rows } = await f.db.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND kind LIKE 'order_%refunded'`, [f.sellerId]);
    expect(rows[0].n).toBe(0);
  });

  it('refunds every unshipped order of a show, with options, and skips shipped ones', async () => {
    const a = await paidOrder('alice');
    const b = await paidOrder('bob');
    const c = await paidOrder('carol');
    await f.db.query(`UPDATE orders SET status = 'shipped', shipped_at = now() WHERE id = $1`, [c.orderId]);
    f.emit.clear();
    const out = await refundOpenOrders(f.db, f.emit, { showId: f.showId }, { reason: 'Show stopped by Boli', by: 'admin', notifySeller: false });
    expect(out.refunded.sort()).toEqual([a.orderId, b.orderId].sort());
    expect(out.skipped).toEqual([]);
    expect(out.totalPaise).toBe(2 * (10_000 + SHIP));
    expect(notifies(a.userId)).toHaveLength(1);
    expect(notifies(b.userId)).toHaveLength(1);
    expect(notifies(f.sellerId)).toHaveLength(0);
    expect((await loadOrder(f.db, c.orderId)).status).toBe('shipped');
    // The positional form still works (and finds nothing left to refund).
    expect(await refundOpenOrders(f.db, f.emit, { sellerId: f.sellerId }, 'again', 'system')).toEqual({ refunded: [], skipped: [], totalPaise: 0 });
  });

  it('holds payouts to suspended or banned sellers', async () => {
    expect(await isPayoutHeld(f.db, f.sellerId)).toBe(false);
    await f.db.query(`UPDATE sellers SET status = 'suspended' WHERE user_id = $1`, [f.sellerId]);
    expect(await isPayoutHeld(f.db, f.sellerId)).toBe(true);
    await f.db.query(`UPDATE sellers SET status = 'approved' WHERE user_id = $1`, [f.sellerId]);
    await f.db.query(`UPDATE users SET banned = TRUE WHERE id = $1`, [f.sellerId]);
    expect(await isPayoutHeld(f.db, f.sellerId)).toBe(true);
    await expect(isPayoutHeld(f.db, uid())).rejects.toBeInstanceOf(HttpError);
  });
});

// ------------------------------------------------------------------ migration 003
describe('migration 003', () => {
  async function dispute(orderId: string, buyerId: string, status = 'open') {
    const id = uid();
    await f.db.query(`INSERT INTO disputes (id, order_id, opened_by, reason, status) VALUES ($1,$2,$3,'damaged',$4)`, [id, orderId, buyerId, status]);
    return id;
  }

  it('allows a new dispute after a rejected one, but only one open dispute per order (MONEY-10)', async () => {
    const u = await f.addUser('alice', 100_000);
    const bn = await f.addLot({ type: 'buy_now', buyNow: 10_000 });
    const { orderId } = await f.engine.buyNow(u, bn, 1);
    const first = await dispute(orderId, u);
    const dup = await dispute(orderId, u).catch((e: unknown) => e);
    expect(pgCode(dup)).toBe('23505');
    await f.db.query(`UPDATE disputes SET status = 'rejected', resolved_at = now() WHERE id = $1`, [first]);
    expect((await loadOrder(f.db, orderId)).dispute_status).toBe('rejected');
    const second = await dispute(orderId, u);
    const o = await loadOrder(f.db, orderId);
    expect(o).toMatchObject({ dispute_id: second, dispute_status: 'open' });
    const { rows } = await f.db.query('SELECT COUNT(*)::int AS n FROM disputes WHERE order_id = $1', [orderId]);
    expect(rows[0].n).toBe(2);
  });

  it('never records one UTR on two withdrawals', async () => {
    const u = await f.addUser('alice');
    const add = (reference: string | null) =>
      f.db.query(`INSERT INTO withdrawals (id, user_id, amount_paise, upi_id, reference) VALUES ($1,$2,100,'a@okhdfc',$3)`, [uid(), u, reference]);
    await add('UTR-1');
    await add(null);
    await add(null);
    expect(pgCode(await add('UTR-1').catch((e: unknown) => e))).toBe('23505');
  });

  it('stores Buy Now requests per (user, request id)', async () => {
    const { rows } = await f.db.query(`SELECT to_regclass('purchase_requests') IS NOT NULL AS ok`);
    expect(rows[0].ok).toBe(true);
  });
});
