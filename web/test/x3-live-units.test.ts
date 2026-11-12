// Wave 2, live room (X3): the pure parts. Bid cost and limits (A, C), the BidReadySheet step machine (D),
// reactions (H), the device id in the socket handshake (F).
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/lib/api';
import { DEVICE_ID_KEY } from '../src/lib/device';
import { getSocket, setSocketFactory, type HandshakeAuth } from '../src/lib/socket';
import { cleanBundle, cleanReactionCounts, type LotState } from '../src/lib/useLiveShow';
import { bundleView, fundsShortfall, limitOfError, limitOfMe, maxBidWithin, overLimitHint } from '../src/components/live/bidCost';
import { blockerOf, completeStep, missingSteps, nextReadyStep, retryVerdict, withBlocker, type ReadyIntent } from '../src/components/live/bidReady';
import { floatsForBatch } from '../src/components/live/Reactions';
import { ScriptedSocket } from './fake-socket';

const lot = (id: string, status: string, winnerHandle: string | null = null) => ({ id, status, winnerHandle });

describe('bundleView: shipping once per show, then "Shipping paid ✓ · N items" (wave 2 C)', () => {
  it('nothing bought yet: shipping still due', () => {
    expect(bundleView({ bundle: null, baseLots: [], lots: [], meHandle: 'me' })).toEqual({ itemCount: 0, shippingPaid: false });
  });

  it('takes the server’s bundle (Buy Now items included)', () => {
    const v = bundleView({ bundle: { orderId: 'o', itemCount: 3, itemsTotalPaise: 900, shippingPaid: true }, baseLots: [], lots: [], meHandle: 'me' });
    expect(v).toEqual({ itemCount: 3, shippingPaid: true });
  });

  it('adds wins and Buy Nows newer than the snapshot, and never counts a known win twice', () => {
    const base = [lot('a', 'sold', 'me'), lot('b', 'live')];
    const now = [lot('a', 'sold', 'me'), lot('b', 'sold', 'me'), lot('c', 'sold', 'other')];
    const v = bundleView({ bundle: { orderId: 'o', itemCount: 1, itemsTotalPaise: 100, shippingPaid: true }, baseLots: base, lots: now, meHandle: 'me', boughtSince: 2 });
    expect(v).toEqual({ itemCount: 4, shippingPaid: true });
  });

  it('a first win in the room pays shipping; "before this win" leaves it out', () => {
    const now = [lot('a', 'sold', 'me')];
    expect(bundleView({ bundle: null, baseLots: [lot('a', 'live')], lots: now, meHandle: 'me' })).toEqual({ itemCount: 1, shippingPaid: true });
    expect(bundleView({ bundle: null, baseLots: [lot('a', 'live')], lots: now, meHandle: 'me', excludeLotId: 'a' }).shippingPaid).toBe(false);
  });

  it('an older server without myBundle falls back to my wins in the list', () => {
    expect(bundleView({ bundle: undefined, baseLots: [lot('a', 'sold', 'me')], lots: [lot('a', 'sold', 'me')], meHandle: 'me' })).toEqual({
      itemCount: 1,
      shippingPaid: true,
    });
    // null = the server says there is no open order (e.g. it was refunded): trust it.
    expect(bundleView({ bundle: null, baseLots: [lot('a', 'sold', 'me')], lots: [lot('a', 'sold', 'me')], meHandle: 'me' }).shippingPaid).toBe(false);
  });

  it('cleanBundle accepts the server shape and rejects junk', () => {
    expect(cleanBundle({ orderId: 'o1', itemCount: 2, itemsTotalPaise: 50_000, shippingPaid: true, status: 'paid' })).toEqual({
      orderId: 'o1',
      itemCount: 2,
      itemsTotalPaise: 50_000,
      shippingPaid: true,
    });
    expect(cleanBundle(null)).toBeNull();
    expect(cleanBundle({ itemCount: 'x', shippingPaid: 'yes' })).toEqual({ orderId: null, itemCount: 0, itemsTotalPaise: 0, shippingPaid: false });
  });
});

describe('exposure limit read-outs (wave 2 A)', () => {
  it('reads /me and BID_LIMIT extras, in paise', () => {
    expect(limitOfMe({ bidLimitPaise: 25_000_00, exposurePaise: 4_000_00 })).toEqual({ limitPaise: 25_000_00, exposurePaise: 4_000_00 });
    expect(limitOfMe({ bidCapPaise: 2_000_00 })).toBeNull(); // the old per-item cap is gone
    expect(limitOfMe(null)).toBeNull();
    expect(limitOfError({ limitPaise: 25_000_00, exposurePaise: 24_500_00, requiredPaise: 1_179_00 })).toEqual({ limitPaise: 25_000_00, exposurePaise: 24_500_00 });
    expect(limitOfError({ limitPaise: 'x' })).toBeNull();
  });

  it('the largest bid that fits leaves room for shipping', () => {
    const l = { limitPaise: 25_000_00, exposurePaise: 24_000_00 };
    expect(maxBidWithin(l, 79_00)).toBe(921_00);
    expect(maxBidWithin(l, 0)).toBe(1_000_00);
    expect(maxBidWithin({ limitPaise: 100, exposurePaise: 500 }, 0)).toBe(0);
    expect(maxBidWithin(null, 0)).toBeNull();
  });

  it('warns softly over the limit, never under it', () => {
    const l = { limitPaise: 25_000_00, exposurePaise: 24_000_00 };
    expect(overLimitHint(l, 900_00, 0)).toBeNull();
    expect(overLimitHint(l, 1_500_00, 79_00)).toBe('Over your ₹25,000 bid limit: you can bid up to ₹921 right now.');
    expect(overLimitHint(l, 1_500_00, 0, 'max')).toBe('Over your ₹25,000 bid limit: you can set a max of up to ₹1,000 right now.');
    expect(overLimitHint({ limitPaise: 25_000_00, exposurePaise: 25_000_00 }, 100, 0)).toMatch(/in use by your top bids and undelivered orders/);
    expect(overLimitHint(null, 1_000_000_00, 0)).toBeNull();
  });

  it('a short wallet is told the real cost, shipping included (wave 2 C extras)', () => {
    expect(fundsShortfall({ required: 189_00, available: 150_00, bidPaise: 110_00, shippingPaise: 79_00 }, 'bid', 110_00)).toEqual({
      shortfallPaise: 39_00,
      text: 'Add ₹39 to bid ₹110 (includes ₹79 shipping, charged once per show).',
    });
    expect(fundsShortfall({ required: 110_00, available: 0, bidPaise: 110_00, shippingPaise: 0 }, 'bid', 110_00).text).toBe('Add ₹110 to bid ₹110.');
    expect(fundsShortfall({ required: 500_00, available: -20_00 }, 'buy').text).toBe('Add ₹500 for this purchase.');
    expect(fundsShortfall({}, 'bid', 100)).toEqual({ shortfallPaise: 0, text: null });
  });
});

describe('BidReadySheet steps (wave 2 D)', () => {
  const bid: ReadyIntent = { kind: 'bid', lotId: 'L', amount: 110_00 };
  const chat: ReadyIntent = { kind: 'action', label: 'chat', needs: 'login' };
  const empty = { funds: null, forced: [] };
  const adult = { isAdult: true, address: { city: 'Pune' } };

  it('a guest logs in first; a new account then needs profile and address', () => {
    expect(missingSteps(null, empty, bid)).toEqual(['login']);
    expect(missingSteps({ isAdult: false, address: null }, empty, bid)).toEqual(['profile', 'address']);
    expect(nextReadyStep(adult, empty, bid)).toBeNull();
  });

  it('chat, follow, save and report only need a login', () => {
    expect(missingSteps(null, empty, chat)).toEqual(['login']);
    expect(missingSteps({ isAdult: false, address: null }, empty, chat)).toEqual([]);
  });

  it('turns refusals into steps, and the money step stays independent of how money gets in', () => {
    const err = (code: string, data?: unknown) => new ApiError(code, code, 400, data);
    expect(blockerOf(err('UNAUTHENTICATED'), { kind: 'bid' })).toEqual({ step: 'login' });
    expect(blockerOf(err('NOT_ADULT'), { kind: 'bid' })).toEqual({ step: 'profile' });
    expect(blockerOf(err('NO_ADDRESS'), { kind: 'bid' })).toEqual({ step: 'address' });
    expect(blockerOf(err('TOO_LOW'), { kind: 'bid' })).toBeNull();
    expect(blockerOf(new Error('x'), { kind: 'bid' })).toBeNull();
    const funds = blockerOf(err('INSUFFICIENT_FUNDS', { required: 8000, available: 0, bidPaise: 100, shippingPaise: 7900 }), { kind: 'bid', amount: 100 });
    expect(funds).toEqual({ step: 'funds', funds: { shortfallPaise: 8000, reason: 'Add ₹80 to bid ₹1 (includes ₹79 shipping, charged once per show).' } });

    let st = withBlocker(empty, funds!);
    expect(missingSteps(adult, st, bid)).toEqual(['funds']);
    st = withBlocker(st, { step: 'profile' }); // the server said NOT_ADULT although /me looked fine
    expect(missingSteps(adult, st, bid)).toEqual(['profile', 'funds']);
    st = completeStep(completeStep(st, 'profile'), 'funds');
    expect(missingSteps(adult, st, bid)).toEqual([]);
    expect(missingSteps(adult, withBlocker(empty, { step: 'login' }), bid)).toEqual(['login']); // an expired token
  });

  const running = (over: Partial<LotState> = {}): LotState => ({
    lotId: 'L',
    showId: 'S',
    title: 'Camaro',
    imageUrl: null,
    condition: 'Mint',
    type: 'auction',
    startPrice: 100,
    price: 100_00,
    highBidder: null,
    bidCount: 1,
    minNextBid: 110_00,
    endsAt: Date.now() + 10_000,
    timerSeconds: 20,
    serverNow: Date.now(),
    ...over,
  });

  it('retries only the same lot, only at an amount that is still enough', () => {
    expect(retryVerdict({ lotId: 'L', amount: 110_00 }, running(), 'me')).toEqual({ kind: 'send', amount: 110_00 });
    expect(retryVerdict({ lotId: 'L', amount: 110_00 }, running({ minNextBid: 120_00 }), 'me')).toEqual({ kind: 'moved', minPaise: 120_00 });
    expect(retryVerdict({ lotId: 'L', amount: 110_00 }, running({ lotId: 'OTHER' }), 'me')).toEqual({ kind: 'closed' });
    expect(retryVerdict({ lotId: 'L', amount: 110_00 }, null, 'me')).toEqual({ kind: 'closed' });
    expect(retryVerdict({ lotId: 'L', amount: 110_00 }, running({ highBidder: { id: 'me', handle: 'me' } }), 'me')).toEqual({ kind: 'winning' });
  });
});

describe('reactions (wave 2 H)', () => {
  it('only the five emoji, with whole counts', () => {
    expect(cleanReactionCounts({ '🔥': 3, '😍': 1.7, '💩': 9, '👏': -1, '😮': 'x' })).toEqual({ '🔥': 3, '😍': 1 });
    expect(cleanReactionCounts(null)).toEqual({});
  });

  it('my own reactions don’t float twice, and a big batch is thinned', () => {
    const mine: Record<string, number> = { '🔥': 1 };
    expect(floatsForBatch({ '🔥': 2, '👏': 1 }, mine)).toEqual(['🔥', '👏']);
    expect(mine['🔥']).toBe(0);
    expect(floatsForBatch({ '🔥': 1 }, mine)).toEqual(['🔥']);
    const many = floatsForBatch({ '🔥': 90, '😍': 10 }, {});
    expect(many.length).toBeLessThanOrEqual(6);
    expect(many.filter((e) => e === '🔥').length).toBeGreaterThan(many.filter((e) => e === '😍').length);
  });
});

describe('device id in the socket handshake (wave 2 F)', () => {
  afterEach(() => {
    setSocketFactory(null);
    localStorage.clear();
  });

  it('every handshake sends the token and this browser’s device id', () => {
    localStorage.setItem('boli.token', 'tok-1');
    const seen: HandshakeAuth[] = [];
    setSocketFactory((getToken, getAuth) => {
      seen.push(getAuth());
      return new ScriptedSocket(getToken, {}, false);
    });
    getSocket();
    const id = localStorage.getItem(DEVICE_ID_KEY);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[0]).toEqual({ token: 'tok-1', deviceId: id });
  });
});
