// ENGINE-14: the engine with its real timers (autoTimers: true) under fake timers: a lot ends by itself,
// anti-snipe extensions reschedule the end, and a bid received before the deadline but processed after it
// (it waited behind another bid) still counts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LotEnded } from '../src/services/auction.ts';
import { walletSummary } from '../src/services/wallet.ts';
import { assertInvariants, makeFixture, realSleep, type Fixture } from './helpers.ts';

const SHIP = 7900;

describe('auction timers (autoTimers + fake timers)', () => {
  let f: Fixture;
  beforeEach(async () => {
    // Only timers and Date are faked; the database keeps running on real I/O.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_700_000_000_000 });
    f = await makeFixture({}, { faults: true, engine: { autoTimers: true, clock: () => Date.now() } });
  });
  afterEach(async () => {
    vi.useRealTimers();
    try {
      await assertInvariants(f.db);
    } finally {
      await f.db.close();
    }
  });

  // The database runs on real I/O. With PGlite (in-process) a transaction finishes within a few event-loop
  // turns, but a real Postgres round trip takes real milliseconds: waiting a fixed number of turns timed out
  // on CI (Postgres 16). So both helpers wait in REAL time (performance.now and the real setTimeout are not
  // faked) and never move the fake clock.
  /** Lets queued promise work (DB round trips) finish without moving the fake clock. */
  async function settle(realMs = 50) {
    const until = performance.now() + realMs;
    while (performance.now() < until) {
      await vi.advanceTimersByTimeAsync(0);
      await realSleep(2);
    }
  }
  const ended = () => f.emit.of('lot:ended').map((e) => e.payload as LotEnded);
  async function waitFor(cond: () => boolean | Promise<boolean>, what: string, realMs = 15_000) {
    const until = performance.now() + realMs;
    while (performance.now() < until) {
      if (await cond()) return;
      await vi.advanceTimersByTimeAsync(0);
      await realSleep(2);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  it('ends a lot when its timer runs out and books the sale', async () => {
    const a = await f.addUser('alice', 50_000);
    const lot = await f.addLot({ type: 'auction', start: 100, timer: 10 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100);

    await vi.advanceTimersByTimeAsync(9_000);
    await settle();
    expect(ended()).toHaveLength(0);
    expect(f.engine.hasActiveLot(f.showId)).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    await waitFor(() => ended().length === 1, 'lot:ended');
    expect(ended()[0]).toMatchObject({ lotId: lot, result: 'sold', price: 100, winner: { id: a } });
    await waitFor(() => !f.engine.hasActiveLot(f.showId), 'the lot to be forgotten');
    const { rows } = await f.db.query('SELECT status, winner_id FROM lots WHERE id = $1', [lot]);
    expect(rows[0]).toEqual({ status: 'sold', winner_id: a });
    expect((await walletSummary(f.db, a)).balance).toBe(50_000 - 100 - SHIP);
  });

  it('ends an unsold lot with no bids', async () => {
    const lot = await f.addLot({ type: 'auction', start: 100, timer: 5 });
    await f.engine.startLot(f.sellerId, lot);
    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => ended().length === 1, 'lot:ended');
    expect(ended()[0]).toMatchObject({ lotId: lot, result: 'unsold' });
  });

  it('reschedules the end after an anti-snipe extension', async () => {
    const a = await f.addUser('alice', 50_000);
    const b = await f.addUser('bob', 50_000);
    const lot = await f.addLot({ type: 'auction', start: 100, timer: 10 });
    const s0 = await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100);
    await vi.advanceTimersByTimeAsync(8_000); // 2s left
    const s1 = await f.engine.placeBid(b, lot, 1100);
    expect(s1.endsAt).toBe(Date.now() + 5_000);
    expect(s1.endsAt).toBeGreaterThan(s0.endsAt);

    // The original deadline passes: nothing ends.
    await vi.advanceTimersByTimeAsync(2_500);
    await settle();
    expect(ended()).toHaveLength(0);
    expect(f.engine.activeLot(f.showId)?.highBidder?.id).toBe(b);

    // The extended one does.
    await vi.advanceTimersByTimeAsync(2_500);
    await waitFor(() => ended().length === 1, 'lot:ended');
    expect(ended()[0]).toMatchObject({ result: 'sold', winner: { id: b }, price: 1100 });
  });

  it('counts a bid received before the deadline even when it is processed after it', async () => {
    const a = await f.addUser('alice', 50_000);
    const b = await f.addUser('bob', 50_000);
    const lot = await f.addLot({ type: 'sudden_death', start: 100, timer: 10 });
    await f.engine.startLot(f.sellerId, lot);
    await vi.advanceTimersByTimeAsync(9_800);

    // Alice's bid is slow in the database (its user lock waits 600ms); Bob's arrives 100ms later, still
    // before the deadline, and queues behind it. The timer fires while both are in the queue.
    f.faults!.delayQuery(/FROM users u WHERE u\.id = \$1 FOR UPDATE/, 600);
    const pa = f.engine.placeBid(a, lot, 100);
    await vi.advanceTimersByTimeAsync(100);
    const pb = f.engine.placeBid(b, lot, 1100);
    await vi.advanceTimersByTimeAsync(700);
    await expect(pa).resolves.toMatchObject({ price: 100 });
    await expect(pb).resolves.toMatchObject({ price: 1100, highBidder: { id: b } });

    await waitFor(() => ended().length === 1, 'lot:ended');
    expect(ended()[0]).toMatchObject({ result: 'sold', winner: { id: b }, price: 1100 });
    // Sudden death: no extension, it ended at its original deadline once the queue drained.
    expect(f.emit.of('lot:bid')).toHaveLength(2);
  });

  it('refuses a bid received after the deadline while the lot is still settling', async () => {
    const a = await f.addUser('alice', 50_000);
    const b = await f.addUser('bob', 50_000);
    const lot = await f.addLot({ type: 'sudden_death', start: 100, timer: 5 });
    await f.engine.startLot(f.sellerId, lot);
    await f.engine.placeBid(a, lot, 100);
    // Settlement is slow: the lot stays registered (settling) while Bob bids after the deadline.
    f.faults!.delayQuery(/FOR UPDATE OF l FOR SHARE OF s/, 500);
    await vi.advanceTimersByTimeAsync(5_000);
    // Queued behind the settlement (which holds the lot), then refused: it came after the deadline.
    const late = expect(f.engine.placeBid(b, lot, 1100)).rejects.toMatchObject({ code: expect.stringMatching(/^(ENDED|NOT_LIVE)$/) });
    await vi.advanceTimersByTimeAsync(600);
    await late;
    await waitFor(() => ended().length === 1, 'lot:ended');
    expect(ended()[0]).toMatchObject({ result: 'sold', winner: { id: a } });
  });
});
