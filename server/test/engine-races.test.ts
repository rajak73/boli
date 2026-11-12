// ENGINE-14: races around the show lock (start a lot vs end show / kill switch), Buy Now on lots that are
// gone, a refund in the middle of a show, two engines on one Postgres, and the auto-end job that must not
// end busy shows.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/index.ts';
import { uid } from '../src/lib/util.ts';
import { AuctionEngine, type LotEnded } from '../src/services/auction.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import { refundOrder } from '../src/services/orders.ts';
import { adminStopShow, endShow } from '../src/services/shows.ts';
import { walletSummary } from '../src/services/wallet.ts';
import { assertInvariants, makeCtx, makeFixture, type Fixture } from './helpers.ts';

const SHIP = 7900;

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

const showStatus = async (id = f.showId) => (await f.db.query('SELECT status FROM shows WHERE id = $1', [id])).rows[0].status;
const lotStatus = async (id: string) => (await f.db.query('SELECT status FROM lots WHERE id = $1', [id])).rows[0].status;

describe('show lock races', () => {
  for (const order of ['start first', 'end first'] as const) {
    it(`start lot || end show (${order}): never a live lot in an ended show`, async () => {
      const ctx = makeCtx(f);
      const lot = await f.addLot({ type: 'auction', start: 100 });
      const ops = [() => f.engine.startLot(f.sellerId, lot), () => endShow(ctx, f.sellerId, f.showId)];
      if (order === 'end first') ops.reverse();
      const res = await Promise.allSettled(ops.map((op) => op()));
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      if ((await showStatus()) === 'ended') {
        expect(await lotStatus(lot)).toBe('pending');
        expect(f.engine.hasActiveLot(f.showId)).toBe(false);
      } else {
        expect(await lotStatus(lot)).toBe('live');
        expect((res.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'LOT_ACTIVE' });
        await f.engine.cancelActive(f.showId);
      }
    });

    it(`start lot || kill switch (${order}): the show ends and no lot is left live`, async () => {
      const ctx = makeCtx(f);
      const a = await f.addUser('alice', 50_000);
      const lot = await f.addLot({ type: 'auction', start: 100 });
      const ops = [
        async () => {
          await f.engine.startLot(f.sellerId, lot);
          await f.engine.placeBid(a, lot, 100).catch(() => undefined);
        },
        () => adminStopShow(ctx, f.showId),
      ];
      if (order === 'end first') ops.reverse();
      const res = await Promise.allSettled(ops.map((op) => op()));
      expect(res.some((r) => r.status === 'fulfilled')).toBe(true);
      expect(await showStatus()).toBe('ended');
      expect(['pending', 'cancelled']).toContain(await lotStatus(lot));
      expect(f.engine.hasActiveLot(f.showId)).toBe(false);
      expect((await walletSummary(f.db, a)).held).toBe(0);
    });
  }
});

describe('Buy Now on lots that are gone', () => {
  it('refuses cancelled and withdrawn lots and lots in an ended show', async () => {
    const a = await f.addUser('alice', 100_000);
    const cancelled = await f.addLot({ type: 'buy_now', buyNow: 1000, qty: 3 });
    const withdrawn = await f.addLot({ type: 'buy_now', buyNow: 1000, qty: 3 });
    await f.db.query(`UPDATE lots SET status = 'cancelled' WHERE id = $1`, [cancelled]);
    await f.db.query(`UPDATE lots SET status = 'withdrawn' WHERE id = $1`, [withdrawn]);
    await expect(f.engine.buyNow(a, cancelled, 1)).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
    await expect(f.engine.buyNow(a, withdrawn, 1)).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
    const open = await f.addLot({ type: 'buy_now', buyNow: 1000, qty: 3 });
    await f.db.query(`UPDATE shows SET status = 'ended' WHERE id = $1`, [f.showId]);
    await expect(f.engine.buyNow(a, open, 1)).rejects.toMatchObject({ code: 'SHOW_NOT_LIVE' });
    expect((await walletSummary(f.db, a)).balance).toBe(100_000);
  });
});

describe('refund in the middle of a show', () => {
  it('later wins and purchases go into a new order that charges shipping again', async () => {
    const a = await f.addUser('alice', 100_000);
    const l1 = await f.addLot({ type: 'auction', start: 1000 });
    await f.engine.startLot(f.sellerId, l1);
    await f.engine.placeBid(a, l1, 1000);
    const first = (await f.engine.finalizeNow(l1)) as LotEnded;
    await f.db.tx((q) => refundOrder(q, f.emit, first.orderId!, 'seller out of stock', { from: ['paid'], by: 'seller' }));
    expect((await walletSummary(f.db, a)).balance).toBe(100_000);

    const l2 = await f.addLot({ type: 'auction', start: 2000 });
    await f.engine.startLot(f.sellerId, l2);
    await f.engine.placeBid(a, l2, 2000);
    expect((await walletSummary(f.db, a)).held).toBe(2000 + SHIP); // shipping held again: the old order is gone
    const second = (await f.engine.finalizeNow(l2)) as LotEnded;
    expect(second.orderId).not.toBe(first.orderId);
    const bn = await f.addLot({ type: 'buy_now', buyNow: 500 });
    const bought = await f.engine.buyNow(a, bn, 1);
    expect(bought.orderId).toBe(second.orderId);
    const { rows } = await f.db.query(`SELECT status, total_paise FROM orders WHERE buyer_id = $1 ORDER BY created_at`, [a]);
    expect(rows.map((r) => r.status).sort()).toEqual(['paid', 'refunded']);
    expect((await walletSummary(f.db, a)).balance).toBe(100_000 - 2000 - 500 - SHIP);
  });
});

describe('single engine per database', () => {
  it.skipIf(!process.env.TEST_DATABASE_URL)('a second engine (another process) refuses to boot on the same Postgres', async () => {
    expect(await f.engine.recoverOnBoot()).toBe(0);
    const { rows } = await f.db.query<{ s: string }>('SELECT current_schema() AS s');
    // Another process = another pool on the same database and schema.
    const other = await createDb({ databaseUrl: process.env.TEST_DATABASE_URL, pgliteDir: 'memory://', schema: rows[0].s, poolMax: 2 });
    try {
      const engine2 = new AuctionEngine({ db: other, config: f.config, emit: f.emit, autoTimers: false });
      await expect(engine2.recoverOnBoot()).rejects.toThrow(/Another Boli server/);
    } finally {
      await other.close();
    }
  });
});

describe('auto-end job (abandoned live shows only)', () => {
  /** A live show started `startedMinAgo` minutes ago whose last activity (a bid) was `idleMin` minutes ago. */
  async function liveShow(startedMinAgo: number, idleMin: number | null) {
    const id = uid();
    await f.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise, started_at)
       VALUES ($1,$2,'Show','diecast',now(),'live',7900, now() - make_interval(mins => $3::int))`,
      [id, f.sellerId, startedMinAgo],
    );
    if (idleMin !== null) {
      const lot = uid();
      await f.db.query(
        `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, status, started_at, ended_at)
         VALUES ($1,$2,1,'Old lot','auction',100,'unsold', now() - make_interval(mins => $3::int) - interval '1 minute',
                 now() - make_interval(mins => $3::int))`,
        [lot, id, idleMin],
      );
    }
    return id;
  }

  it('ends idle shows, waits longer while someone is in the room, and never ends a busy marathon', async () => {
    const r = f.config.rules; // 6h stale, 30 min idle
    expect([r.staleLiveShowHours, r.idleLiveShowMinutes]).toEqual([6, 30]);
    const marathonBusy = await liveShow(7 * 60, 2); // 7h live, a lot ended 2 min ago
    const marathonIdle = await liveShow(7 * 60, 15); // 7h live, nothing for 15 min
    const quietWatched = await liveShow(45, null); // 45 min, no lot yet, viewers in the room
    const quietEmpty = await liveShow(45, null); // 45 min, no lot yet, nobody there
    const forgotten = await liveShow(19 * 60, 1); // 19h live (> 3 x 6h), even if active
    const viewers = new Map<string, number>([[quietWatched, 3]]);
    const ctx = makeCtx(f, { viewerCount: (id) => viewers.get(id) ?? 0 });

    const stats = await runJobsOnce(ctx);
    expect(stats.liveShowsEnded).toBe(3);
    expect(await showStatus(marathonBusy)).toBe('live');
    expect(await showStatus(marathonIdle)).toBe('ended');
    expect(await showStatus(quietWatched)).toBe('live');
    expect(await showStatus(quietEmpty)).toBe('ended');
    expect(await showStatus(forgotten)).toBe('ended');
    expect(await showStatus(f.showId)).toBe('live'); // the fixture's show never started a clock

    // Twice the idle time with people in the room: ended.
    await f.db.query(`UPDATE shows SET started_at = now() - interval '61 minutes' WHERE id = $1`, [quietWatched]);
    await runJobsOnce(ctx);
    expect(await showStatus(quietWatched)).toBe('ended');
  });
});
