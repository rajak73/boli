// useLiveShow against a scripted socket: join retries, local lot patches instead of re-fetches,
// out-of-order events, results, re-join catch-up, leave races, money request ids, auto-bid state.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSocket, setSocketFactory } from '../src/lib/socket';
import { useLiveShow, type LotState } from '../src/lib/useLiveShow';
import { fail, ok, scriptedFactory, type ScriptedSocket, type ServerHandler } from './fake-socket';

const SHOW = '11111111-1111-4111-8111-111111111111';
const LOT = '22222222-2222-4222-8222-222222222222';
const LOT2 = '33333333-3333-4333-8333-333333333333';
const BUY = '44444444-4444-4444-8444-444444444444';

const lotState = (over: Partial<LotState> = {}): LotState => ({
  lotId: LOT,
  showId: SHOW,
  title: 'Camaro',
  imageUrl: null,
  condition: 'Mint',
  type: 'auction',
  startPrice: 100,
  price: 100,
  highBidder: null,
  bidCount: 0,
  minNextBid: 100,
  endsAt: Date.now() + 20_000,
  timerSeconds: 20,
  serverNow: Date.now(),
  ...over,
});

const snapshot = (over: Record<string, unknown> = {}) => ({
  status: 'live',
  pinned: null,
  activeLot: null,
  viewers: 3,
  serverNow: Date.now(),
  chat: [],
  ...over,
});

const baseLots = () => [
  { id: LOT, status: 'pending', quantity: 1, quantitySold: 0, finalPricePaise: null, winnerHandle: null },
  { id: LOT2, status: 'pending', quantity: 1, quantitySold: 0, finalPricePaise: null, winnerHandle: null },
  { id: BUY, status: 'pending', quantity: 10, quantitySold: 2, finalPricePaise: null, winnerHandle: null },
];

let made: ScriptedSocket[];
let handlers: Record<string, ServerHandler>;
const sock = () => made[made.length - 1];
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  made = [];
  handlers = {
    'show:join': (_p, ack) => ack(ok(snapshot())),
    'time:sync': (p, ack) => ack(ok({ serverNow: p.t0 })),
  };
  setSocketFactory(scriptedFactory(handlers, made));
  getSocket();
});
afterEach(() => {
  // Unmount every hook: mounted instances count as "watching" their show (a late leave is skipped).
  cleanup();
  vi.useRealTimers();
  setSocketFactory(null);
});

describe('useLiveShow', () => {
  it('retries show:join with backoff until it works, and only then reports connected (REALTIME-11)', async () => {
    let calls = 0;
    handlers['show:join'] = (_p, ack) => {
      calls += 1;
      if (calls === 1) ack(fail('SERVER_ERROR', 'Something went wrong'));
      else ack(ok(snapshot({ viewers: 9, pinned: 'Free case over ₹999' })));
    };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = renderHook(() => useLiveShow(SHOW));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(calls).toBe(1);
    expect(result.current.connected).toBe(false);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1100)));
    expect(calls).toBe(2);
    expect(result.current.connected).toBe(true);
    expect(result.current.viewers).toBe(9);
    expect(result.current.pinned).toBe('Free case over ₹999');
  });

  it('stops retrying for a show that does not exist', async () => {
    let calls = 0;
    handlers['show:join'] = (_p, ack) => {
      calls += 1;
      ack(fail('NOT_FOUND', 'Show not found'));
    };
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.joinError).toBe('NOT_FOUND'));
    await new Promise((r) => setTimeout(r, 1200));
    expect(calls).toBe(1);
  });

  it('patches lots from events instead of re-fetching; only list changes ask for a re-fetch (FLOWS-15)', async () => {
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    const base = result.current.patchSeq();
    const key0 = result.current.refetchKey;

    act(() => sock().fire('lot:started', lotState()));
    act(() => sock().fire('buynow:update', { lotId: BUY, remaining: 7, showId: SHOW }));
    act(() => sock().fire('lot:ended', { lotId: LOT, showId: SHOW, result: 'sold', winner: { id: 'u1', handle: 'rohan_hw' }, price: 2100, title: 'Camaro' }));
    await new Promise((r) => setTimeout(r, 1700)); // longer than the refetch debounce
    expect(result.current.refetchKey).toBe(key0);

    const lots = result.current.applyLots(baseLots(), base);
    expect(lots[0]).toMatchObject({ status: 'sold', finalPricePaise: 2100, winnerHandle: 'rohan_hw' });
    expect(lots[2]).toMatchObject({ quantitySold: 3 });
    // a fetch that started after these events already has them: nothing is applied twice
    expect(result.current.applyLots(baseLots(), result.current.patchSeq())).toEqual(baseLots());
    // the Studio (one client per show) still gets a bump per change
    expect(result.current.lotsVersion).toBeGreaterThanOrEqual(3);
    expect(result.current.buyNowStock[BUY]).toBe(7);

    act(() => sock().fire('lots:changed', { showId: SHOW }));
    act(() => sock().fire('lots:changed', { showId: SHOW }));
    await waitFor(() => expect(result.current.refetchKey).toBe(key0 + 1), { timeout: 2500 });
    await new Promise((r) => setTimeout(r, 1700));
    expect(result.current.refetchKey).toBe(key0 + 1); // debounced into one
    expect(result.current.buyNowStock).toEqual({});
  });

  it('ignores other shows, stale lot states and pins from other rooms (REALTIME-12)', async () => {
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    const t = Date.now();
    act(() => sock().fire('lot:bid', lotState({ bidCount: 3, price: 300, minNextBid: 310, serverNow: t })));
    act(() => sock().fire('lot:bid', lotState({ bidCount: 2, price: 200, minNextBid: 210, serverNow: t - 40 }))); // late
    expect(result.current.activeLot?.price).toBe(300);
    act(() => sock().fire('lot:bid', lotState({ showId: 'other', lotId: 'x', bidCount: 9 })));
    expect(result.current.activeLot?.lotId).toBe(LOT);
    act(() => sock().fire('show:pinned', { text: 'other show pin', showId: 'other' }));
    expect(result.current.pinned).toBeNull();
    act(() => sock().fire('show:pinned', { text: 'mine', showId: SHOW }));
    expect(result.current.pinned).toBe('mine');
  });

  it('keeps the last result when the next lot starts, with a new seq per result (REALTIME-3)', async () => {
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    act(() => sock().fire('lot:ended', { lotId: LOT, showId: SHOW, result: 'unsold' }));
    const first = result.current.lastResult!;
    act(() => sock().fire('lot:started', lotState({ lotId: LOT2 })));
    expect(result.current.lastResult).toBe(first);
    act(() => sock().fire('lot:ended', { lotId: LOT2, showId: SHOW, result: 'unsold' }));
    expect(result.current.lastResult!.seq).toBe(first.seq + 1);
  });

  it('after a drop it re-joins, catches up and asks for a re-fetch', async () => {
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    const v0 = result.current.lotsVersion;
    const k0 = result.current.refetchKey;
    act(() => sock().drop());
    expect(result.current.connected).toBe(false);
    act(() => void sock().connect());
    await waitFor(() => expect(result.current.connected).toBe(true));
    expect(result.current.everJoined).toBe(true);
    expect(result.current.lotsVersion).toBe(v0 + 1);
    await waitFor(() => expect(result.current.refetchKey).toBe(k0 + 1), { timeout: 2500 });
    expect(sock().of('show:join')).toHaveLength(2);
  });

  it('leaves the room again if a join ack arrives after the page was closed', async () => {
    let release: (() => void) | null = null;
    handlers['show:join'] = (_p, ack) => {
      release = () => ack(ok(snapshot()));
    };
    const { unmount } = renderHook(() => useLiveShow(SHOW));
    await flush();
    expect(release).not.toBeNull();
    unmount();
    const leavesAtUnmount = sock().of('show:leave').length;
    release!();
    await flush();
    expect(sock().of('show:leave').length).toBe(leavesAtUnmount + 1);
  });

  it('a late join ack does not pull a newer instance of the same show out of the room (StrictMode / back-and-reopen)', async () => {
    const releases: (() => void)[] = [];
    handlers['show:join'] = (_p, ack) => {
      releases.push(() => ack(ok(snapshot())));
    };
    const first = renderHook(() => useLiveShow(SHOW));
    await flush();
    first.unmount(); // StrictMode cleanup (or the user leaves) while join 1 is in flight
    const second = renderHook(() => useLiveShow(SHOW));
    await flush();
    expect(releases).toHaveLength(2);
    const leaves = sock().of('show:leave').length;
    act(() => releases[0]()); // join 1's ack reaches the cancelled instance
    await flush();
    expect(sock().of('show:leave')).toHaveLength(leaves); // no leave: the new instance is in the room
    act(() => releases[1]());
    await waitFor(() => expect(second.result.current.connected).toBe(true));
    second.unmount();
    expect(sock().of('show:leave')).toHaveLength(leaves + 1); // the last one out leaves
  });

  it('leaves again when a join that timed out after unmount may still have joined', async () => {
    handlers['show:join'] = () => undefined; // the ack never comes
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { unmount } = renderHook(() => useLiveShow(SHOW));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    unmount();
    const leaves = sock().of('show:leave').length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(8100)));
    expect(sock().of('show:leave')).toHaveLength(leaves + 1);
  });

  it('ignores room events without a showId (a stale room’s pin or stock) (REALTIME-12)', async () => {
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    act(() => sock().fire('show:pinned', { text: 'from some other room' }));
    act(() => sock().fire('buynow:update', { lotId: BUY, remaining: 0 }));
    expect(result.current.pinned).toBeNull();
    expect(result.current.buyNowStock[BUY]).toBeUndefined();
  });

  it('a bid ack that lands after lot:ended does not bring the finished lot back', async () => {
    let release: (() => void) | null = null;
    handlers['bid:place'] = (p, ack) => {
      release = () => ack(ok(lotState({ price: p.amount, bidCount: 1, highBidder: { id: 'me', handle: 'me' } })));
    };
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    act(() => sock().fire('lot:started', lotState()));
    let bid!: Promise<unknown>;
    act(() => {
      bid = result.current.bid(LOT, 100);
    });
    await flush();
    act(() => sock().fire('lot:ended', { lotId: LOT, showId: SHOW, result: 'sold', winner: { id: 'me', handle: 'me' }, price: 100 }));
    expect(result.current.activeLot).toBeNull();
    await act(async () => {
      release!();
      await bid;
    });
    expect(result.current.activeLot).toBeNull();
  });

  it('each Buy Now confirm sheet is its own purchase: a new attempt gets a new requestId', async () => {
    handlers['buynow:purchase'] = (_p, ack) => ack(ok({ left: 4 }));
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    await act(async () => void (await result.current.buyNow(BUY, 1, 34900, 'sheet-a')));
    await act(async () => void (await result.current.buyNow(BUY, 1, 34900, 'sheet-b')));
    const [a, b] = sock().of('buynow:purchase');
    expect(a.requestId).toEqual(expect.any(String));
    expect(b.requestId).not.toBe(a.requestId);
  });

  it('dedupes and caps chat, and never sends money actions without a requestId', async () => {
    handlers['bid:place'] = (p, ack) => ack(ok(lotState({ price: p.amount, bidCount: 1, highBidder: { id: 'me', handle: 'me' }, minNextBid: p.amount + 1000 })));
    handlers['buynow:purchase'] = (_p, ack) => ack(ok({ left: 4, orderId: 'o1' }));
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    const msg = (i: number) => ({ id: `m${i}`, text: `hi ${i}`, system: false, createdAt: '', user: null, showId: SHOW });
    act(() => {
      for (let i = 0; i < 130; i++) sock().fire('chat:message', msg(i));
      sock().fire('chat:message', msg(129));
    });
    expect(result.current.chat).toHaveLength(100);
    expect(result.current.chat.at(-1)!.id).toBe('m129');

    act(() => sock().fire('lot:started', lotState()));
    await act(async () => void (await result.current.bid(LOT, 100)));
    expect(sock().of('bid:place')[0]).toMatchObject({ lotId: LOT, amount: 100, requestId: expect.any(String) });
    expect(result.current.activeLot?.price).toBe(100); // the ack's state applies at once

    await act(async () => void (await result.current.buyNow(BUY, 1, 34900)));
    expect(sock().of('buynow:purchase')[0]).toMatchObject({ lotId: BUY, qty: 1, expectedPricePaise: 34900, requestId: expect.any(String) });
    expect(result.current.buyNowStock[BUY]).toBe(4);
  });

  it('tracks my max bid from the autobid acks and forgets it when the lot ends', async () => {
    handlers['autobid:set'] = (p, ack) => ack(ok({ lotState: lotState({ myAutoBidMax: p.maxPaise, price: 100, bidCount: 1 }) }));
    handlers['autobid:clear'] = (_p, ack) => ack(ok({ lotState: lotState({ myAutoBidMax: null, bidCount: 1 }) }));
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    act(() => sock().fire('lot:started', lotState()));
    await act(async () => void (await result.current.setAutoBid(LOT, 50_000)));
    expect(sock().of('autobid:set')[0]).toEqual({ lotId: LOT, maxPaise: 50_000 });
    expect(result.current.autoBids[LOT]).toBe(50_000);
    await act(async () => void (await result.current.clearAutoBid(LOT)));
    expect(result.current.autoBids[LOT]).toBeUndefined();

    await act(async () => void (await result.current.setAutoBid(LOT, 60_000)));
    act(() => sock().fire('lot:ended', { lotId: LOT, showId: SHOW, result: 'unsold' }));
    expect(result.current.autoBids[LOT]).toBeUndefined();
  });

  it('a cancelled lot asks for a re-fetch (it may go back to pending)', async () => {
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    const k0 = result.current.refetchKey;
    act(() => sock().fire('lot:started', lotState()));
    act(() => sock().fire('lot:ended', { lotId: LOT, showId: SHOW, result: 'cancelled' }));
    expect(result.current.activeLot).toBeNull();
    await waitFor(() => expect(result.current.refetchKey).toBe(k0 + 1), { timeout: 2500 });
  });
});
