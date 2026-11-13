// Wave 2, live room (X3): useLiveShow against a scripted socket. The bundle from the join ack (C),
// reactions in and out (H), and a seller's undo-start (E, viewer side).
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getSocket, setSocketFactory } from '../src/lib/socket';
import { useLiveShow, type LotState } from '../src/lib/useLiveShow';
import { ok, scriptedFactory, type ScriptedSocket, type ServerHandler } from './fake-socket';

const SHOW = '11111111-1111-4111-8111-111111111111';
const LOT = '22222222-2222-4222-8222-222222222222';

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

const snapshot = (over: Record<string, unknown> = {}) => ({ status: 'live', pinned: null, activeLot: null, viewers: 1, serverNow: Date.now(), chat: [], ...over });

let made: ScriptedSocket[];
let handlers: Record<string, ServerHandler>;
const sock = () => made[made.length - 1];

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
  cleanup();
  setSocketFactory(null);
});

describe('useLiveShow, wave 2', () => {
  it('keeps my bundle from the join ack, cleaned, with the time the join was sent (C)', async () => {
    handlers['show:join'] = (_p, ack) => ack(ok(snapshot({ myBundle: { orderId: 'o1', itemCount: 2, itemsTotalPaise: 45_000, shippingPaid: true, status: 'paid' } })));
    const before = Date.now();
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    expect(result.current.joinBundle?.bundle).toEqual({ orderId: 'o1', itemCount: 2, itemsTotalPaise: 45_000, shippingPaid: true });
    expect(result.current.joinBundle!.at).toBeGreaterThanOrEqual(before);
  });

  it('a guest’s join (myBundle: null) says "no order"; an older server (no field) says nothing', async () => {
    handlers['show:join'] = (_p, ack) => ack(ok(snapshot({ myBundle: null })));
    const { result, unmount } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    expect(result.current.joinBundle).toMatchObject({ bundle: null });
    unmount();

    handlers['show:join'] = (_p, ack) => ack(ok(snapshot()));
    const second = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(second.result.current.connected).toBe(true));
    expect(second.result.current.joinBundle).toBeNull();
  });

  it('reactions: batches for this show only, cleaned; sending needs the room and never queues offline (H)', async () => {
    // Review round 2: batches go to subscribers, not into state, so they never re-render the room.
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useLiveShow(SHOW);
    });
    await waitFor(() => expect(result.current.connected).toBe(true));
    const got: unknown[] = [];
    const off = result.current.onReactions((b) => got.push(b));
    const before = renders;

    act(() => sock().fire('reactions', { showId: 'another-show', counts: { '🔥': 4 } }));
    expect(got).toEqual([]);
    act(() => sock().fire('reactions', { showId: SHOW, counts: { '🔥': 4, '💩': 2 } }));
    expect(got).toEqual([{ seq: 1, counts: { '🔥': 4 } }]);
    act(() => sock().fire('reactions', { showId: SHOW, counts: { '🔥': 4 } }));
    expect(got).toHaveLength(2); // same content is still a new batch
    expect((got[1] as { seq: number }).seq).toBe(2);
    expect(renders).toBe(before); // no re-render of whoever holds the live show
    off();
    act(() => sock().fire('reactions', { showId: SHOW, counts: { '👏': 1 } }));
    expect(got).toHaveLength(2);

    expect(result.current.sendReaction('👏')).toBe(true);
    expect(sock().of('reaction')).toEqual([{ showId: SHOW, emoji: '👏' }]);
    expect(result.current.sendReaction('💩' as never)).toBe(false);

    act(() => sock().drop());
    expect(result.current.sendReaction('🔥')).toBe(false);
    expect(sock().of('reaction')).toHaveLength(1);
  });

  it('a lot the seller pulls (undo start) leaves the stage and goes back to pending, without a re-fetch (E)', async () => {
    const { result } = renderHook(() => useLiveShow(SHOW));
    await waitFor(() => expect(result.current.connected).toBe(true));
    const base = result.current.patchSeq();
    const key0 = result.current.refetchKey;
    act(() => sock().fire('lot:started', lotState()));
    expect(result.current.activeLot?.lotId).toBe(LOT);
    act(() => sock().fire('lot:ended', { lotId: LOT, showId: SHOW, result: 'withdrawn', title: 'Camaro', reason: 'seller' }));
    expect(result.current.activeLot).toBeNull();
    expect(result.current.lastResult).toMatchObject({ lotId: LOT, result: 'withdrawn' });
    const lots = result.current.applyLots([{ id: LOT, status: 'pending', quantity: 1, quantitySold: 0, finalPricePaise: null, winnerHandle: null }], base);
    expect(lots[0].status).toBe('pending');
    await new Promise((r) => setTimeout(r, 1700));
    expect(result.current.refetchKey).toBe(key0);
  });
});
