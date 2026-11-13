// Fix round 1 (web): unit-level regressions for the session token, live state ordering, chat
// scrolling, the lot form, and the money read-outs (wallet, statements, payouts, disputes).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatFeed } from '../src/components/live/ChatFeed';
import { ItemsSheet, type BuyOutcome, type BuyRequest } from '../src/components/live/ItemsSheet';
import type { ShowLot } from '../src/components/live/types';
import { MePage } from '../src/pages/Me';
import { draftFromLot, draftToInput, lotPatch } from '../src/components/LotForm';
import { canRelist } from '../src/components/seller/LotSheets';
import { statementTotals } from '../src/components/seller/Statements';
import { mutedRows } from '../src/components/seller/MutedSheet';
import { payoutsHeldUntil } from '../src/components/seller/BankDetails';
import { api, tokenStore, UNAUTHORIZED_EVENT } from '../src/lib/api';
import type { ChatMsg, LotState } from '../src/lib/useLiveShow';
import { newer } from '../src/lib/useLiveShow';
import { isPartialRefund, type AdminDispute } from '../src/pages/admin/Disputes';
import { payoutHoldOf } from '../src/pages/admin/Money';
import { disputeRefundOf, evidenceOf } from '../src/pages/OrderDetail';
import { historyContext, holdParts } from '../src/pages/Wallet';
import { FakeApi, installDeadSocket, lotFx, renderAt, stubSession } from './w3-kit';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('a 401 only signs out the token that caused it', () => {
  it('keeps a newer token stored while an old request was in flight', async () => {
    tokenStore.set('old-token');
    let release!: () => void;
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(new Response(JSON.stringify({ code: 'UNAUTHENTICATED', error: 'Log in again' }), { status: 401, headers: { 'content-type': 'application/json' } }));
        }),
    ) as unknown as typeof fetch;
    const signedOut = vi.fn();
    window.addEventListener(UNAUTHORIZED_EVENT, signedOut);
    const req = api('GET', '/me').catch((e) => e);
    await Promise.resolve();
    tokenStore.set('new-token'); // logged in meanwhile (here or in another tab)
    release();
    expect((await req).status).toBe(401);
    expect(tokenStore.get()).toBe('new-token');
    expect(signedOut).not.toHaveBeenCalled();
    window.removeEventListener(UNAUTHORIZED_EVENT, signedOut);
  });

  it('still clears the token that was rejected', async () => {
    tokenStore.set('expired');
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'UNAUTHENTICATED', error: 'x' }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const signedOut = vi.fn();
    window.addEventListener(UNAUTHORIZED_EVENT, signedOut);
    await api('GET', '/me').catch(() => undefined);
    expect(tokenStore.get()).toBeNull();
    expect(signedOut).toHaveBeenCalledTimes(1);
    window.removeEventListener(UNAUTHORIZED_EVENT, signedOut);
  });
});

describe('newer(): which LotState wins', () => {
  const st = (over: Partial<LotState>): LotState => ({
    lotId: 'L', showId: 'S', title: 'x', imageUrl: null, condition: '', type: 'auction', startPrice: 100, price: 100,
    highBidder: null, bidCount: 0, minNextBid: 100, endsAt: 0, timerSeconds: 20, serverNow: 0, ...over,
  });
  it('drops a late state of the same run', () => {
    const cur = st({ bidCount: 7, price: 700, serverNow: 2000 });
    expect(newer(cur, st({ bidCount: 5, serverNow: 1500 }))).toBe(cur);
  });
  it('takes a re-run of the same lot (fewer bids, stamped later) instead of the stale one', () => {
    const stale = st({ bidCount: 7, price: 700, endsAt: 1000, serverNow: 900 });
    const rerun = st({ bidCount: 0, price: 100, endsAt: 60_000, serverNow: 40_000 });
    expect(newer(stale, rerun)).toBe(rerun);
  });
  it('drops a replayed state from an older run even with more bids', () => {
    const rerun = st({ bidCount: 1, serverNow: 40_000 });
    expect(newer(rerun, st({ bidCount: 7, serverNow: 900 }))).toBe(rerun);
  });
  it('same count: the later stamp', () => {
    const a = st({ bidCount: 2, serverNow: 100 });
    const b = st({ bidCount: 2, serverNow: 200, endsAt: 5 });
    expect(newer(a, b)).toBe(b);
    expect(newer(b, a)).toBe(b);
  });
});

describe('live chat while reading back (ChatFeed)', () => {
  const msg = (i: number): ChatMsg => ({ id: `m${i}`, text: `line ${i}`, system: false, createdAt: '', user: { id: `u${i}`, handle: `u${i}` } });
  let push: (m: ChatMsg) => void = () => undefined;
  function Harness({ initial }: { initial: ChatMsg[] }) {
    const [list, setList] = useState(initial);
    push = (m) => setList((c) => [...c, m].slice(-100));
    return <ChatFeed messages={list} />;
  }
  const metrics = (el: HTMLElement, m: { scrollHeight: number; clientHeight: number }) => {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => m.scrollHeight });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => m.clientHeight });
  };
  const rendered = () => [...screen.getByRole('log').querySelectorAll('[data-msg]')].map((n) => (n as HTMLElement).dataset.msg);

  it('keeps the rows a scrolled-up reader is looking at instead of dropping the oldest one per message', () => {
    render(<Harness initial={Array.from({ length: 45 }, (_, i) => msg(i))} />);
    const box = screen.getByRole('log');
    const m = { scrollHeight: 2000, clientHeight: 140 };
    metrics(box, m);
    expect(rendered()[0]).toBe('m5'); // the last 40
    box.scrollTop = 300; // scrolled up to read
    fireEvent.scroll(box);
    act(() => push(msg(45)));
    act(() => push(msg(46)));
    expect(rendered()[0]).toBe('m5'); // nothing slid away above the reader
    expect(rendered().at(-1)).toBe('m46');
    expect(screen.getByRole('button', { name: /2 new messages/ })).toBeTruthy();
    // back at the bottom: the window goes back to the newest 40
    fireEvent.click(screen.getByRole('button', { name: /2 new messages/ }));
    act(() => push(msg(47)));
    expect(rendered()[0]).toBe('m8');
  });
});

describe('lot form: no phantom condition change (LotForm)', () => {
  it('a lot with an empty condition keeps it empty, so a stock edit sends only the quantity', () => {
    const lot = lotFx({ type: 'buy_now', condition: '', buyNowPricePaise: 299_00, startPricePaise: 0, quantity: 10, quantitySold: 2 }) as any;
    const d = draftFromLot(lot);
    expect(d.condition).toBe('');
    expect(lotPatch(lot, draftToInput({ ...d, qty: '8' }))).toEqual({ quantity: 8 });
  });
});

describe('relist rules (SELLER_ADMIN_UX-9 / 10)', () => {
  it('offers relist for unsold items, left-overs of an ended show and withdrawn Buy Now stock', () => {
    expect(canRelist(lotFx({ status: 'unsold' }) as any, 'live')).toBe(true);
    expect(canRelist(lotFx({ status: 'pending' }) as any, 'ended')).toBe(true);
    expect(canRelist(lotFx({ status: 'pending' }) as any, 'live')).toBe(false);
    expect(canRelist(lotFx({ status: 'sold' }) as any, 'ended')).toBe(false);
    expect(canRelist(lotFx({ type: 'buy_now', status: 'withdrawn', quantity: 5, quantitySold: 2 }) as any, 'live')).toBe(true);
    expect(canRelist(lotFx({ type: 'buy_now', status: 'sold_out', quantity: 5, quantitySold: 5 }) as any, 'ended')).toBe(false);
  });
});

describe('money read-outs', () => {
  it('wallet holds split bid and shipping, and history rows name the item and the show (BUYER_UX-15)', () => {
    expect(holdParts({ lotId: 'l', title: 't', amountPaise: 18_900, bidPaise: 11_000 })).toEqual({ bid: 11_000, ship: 7_900 });
    expect(holdParts({ lotId: 'l', title: 't', amountPaise: 11_000, shippingPaise: 0 })).toEqual({ bid: 11_000, ship: 0 });
    expect(holdParts({ lotId: 'l', title: 't', amountPaise: 11_000 })).toBeNull();
    expect(historyContext({ amountPaise: -1, createdAt: '', kind: 'capture', itemTitle: "'67 Camaro", showTitle: 'Treasure Hunt' })).toBe("'67 Camaro · Treasure Hunt");
    expect(historyContext({ amountPaise: 1, createdAt: '', kind: 'refund', memo: 'Seller cancelled' })).toBe('Seller cancelled');
  });

  it('reads the monthly statement totals the server sends (SELLER_ADMIN_UX-12)', () => {
    const t = statementTotals({
      month: '2026-10',
      lines: [],
      totals: { orders: 3, grossPaise: 30_000_00, commissionPaise: 2_400_00, gstPaise: 432_00, tdsPaise: 30_00, netPaise: 27_138_00, refundedPaise: 100_00, refundedOrdersPaise: 500_00, payoutsPaise: 20_000_00 },
    });
    expect(t).toEqual({ orders: 3, gross: 30_000_00, refunded: 600_00, commission: 2_400_00, gst: 432_00, tds: 30_00, net: 27_138_00, payouts: 20_000_00 });
    // falls back to the order lines
    expect(statementTotals({ lines: [{ grossPaise: 100, netPaise: 90, commissionPaise: 8, gstPaise: 1, tdsPaise: 1 }] })).toMatchObject({ orders: 1, gross: 100, net: 90 });
  });

  it('names why a payout is held (MONEY-7 / SELLER_ADMIN_UX-2)', () => {
    const base = { userId: 's', storeName: 'S', payable: 100 };
    expect(payoutHoldOf(base)).toBeNull();
    expect(payoutHoldOf({ ...base, held: true, payoutHoldReasons: ['suspended', 'banned'] })).toBe('The seller is suspended · The seller’s account is banned');
    expect(payoutHoldOf({ ...base, sellerStatus: 'suspended' })).toBe('The seller is suspended');
    expect(payoutHoldOf({ ...base, payoutHoldReasons: ['bank_changed'], bankChangedAt: new Date().toISOString() })).toMatch(/^Bank details changed/);
  });

  it('a bank change holds payouts for 24 hours', () => {
    const now = Date.now();
    expect(payoutsHeldUntil({ bankChangedAt: new Date(now - 3_600_000).toISOString() }, now)?.getTime()).toBe(now + 23 * 3_600_000);
    expect(payoutsHeldUntil({ bankChangedAt: new Date(now - 25 * 3_600_000).toISOString() }, now)).toBeNull();
    expect(payoutsHeldUntil({ payoutHoldUntil: new Date(now + 60_000).toISOString() }, now)).not.toBeNull();
  });

  it('a partial dispute refund is told apart from a full one', () => {
    const d = (over: Partial<AdminDispute>) => ({ status: 'refunded', totalPaise: 1000, refundPaise: 300, orderStatus: 'delivered', ...over }) as AdminDispute;
    expect(isPartialRefund(d({}))).toBe(true);
    expect(isPartialRefund(d({ orderStatus: 'refunded', refundPaise: 700 }))).toBe(false);
    expect(isPartialRefund(d({ status: 'open' }))).toBe(false);
  });

  it('the buyer order reads the nested dispute: evidence photos and the refunded amount', () => {
    const o = { dispute: { evidenceUrls: ['/uploads/a.jpg', '/uploads/b.jpg'], refundPaise: 30_000 } };
    expect(evidenceOf(o)).toEqual(['/uploads/a.jpg', '/uploads/b.jpg']);
    expect(disputeRefundOf(o)).toBe(30_000);
    expect(evidenceOf({ disputeEvidenceUrls: ['/uploads/c.jpg'] })).toEqual(['/uploads/c.jpg']);
  });

  it('reads the muted list in the server’s shape', () => {
    expect(mutedRows([{ userId: 'u1', handle: 'troll', name: 'T' }])).toEqual([{ userId: 'u1', handle: 'troll', mutedAt: null }]);
  });
});

describe('Buy Now with no definitive answer (BUSY / timeout)', () => {
  const pack: ShowLot = {
    id: 'bn-1', position: 1, title: 'Mainline 5-pack', description: null, condition: 'New', imageUrl: null, type: 'buy_now',
    startPricePaise: 0, buyNowPricePaise: 349_00, quantity: 10, quantitySold: 2, timerSeconds: 20, status: 'pending',
    finalPricePaise: null, bidCount: 0, winnerHandle: null,
  };
  function mount(onBuy: (r: BuyRequest) => Promise<BuyOutcome | void>) {
    render(
      <ItemsSheet open onClose={() => undefined} title="Show" lots={[pack]} isHost={false} connected shippingFeePaise={79_00} shippingCovered={false}
        saved={() => false} onSavedChange={() => undefined} onDetails={() => undefined} onBuy={onBuy} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Buy Now \(/ }));
  }

  it('keeps the confirm sheet open, retries with the same attempt, and a new sheet is a new attempt', async () => {
    const seen: BuyRequest[] = [];
    let outcome: BuyOutcome = 'unknown';
    mount(async (r) => {
      seen.push(r);
      return outcome;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Buy Mainline 5-pack for ₹349' }));
    let sheet = await screen.findByRole('dialog', { name: 'Buy Mainline 5-pack?' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay ₹428 from wallet' }));
    expect(await within(sheet).findByText(/won’t charge you twice/)).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: 'One more' })).toBeNull(); // the retry is the same purchase
    outcome = 'done';
    fireEvent.click(within(sheet).getByRole('button', { name: 'Try again · ₹428' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Buy Mainline 5-pack?' })).toBeNull());
    expect(seen).toHaveLength(2);
    expect(seen[1].attempt).toBe(seen[0].attempt);

    fireEvent.click(screen.getByRole('button', { name: 'Buy Mainline 5-pack for ₹349' }));
    sheet = await screen.findByRole('dialog', { name: 'Buy Mainline 5-pack?' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay ₹428 from wallet' }));
    await waitFor(() => expect(seen).toHaveLength(3));
    expect(seen[2].attempt).not.toBe(seen[0].attempt); // a deliberate second purchase
  });
});

describe('log out of all devices (SECURITY-18)', () => {
  it('asks first, revokes every token on the server, then signs out here', async () => {
    installDeadSocket();
    const fake = new FakeApi().install();
    stubSession(fake, { id: 'u1', phone: '9000000002', handle: 'rohan_hw', name: 'Rohan', interests: [], isAdult: true, onboarded: true, address: null, isAdmin: false, strikes: 0, sellerStatus: null, storeName: null });
    fake.on('GET', '/me/watchlist', []);
    fake.on('GET', '/me/collection', []);
    fake.on('GET', '/me/following', []);
    fake.on('POST', '/auth/logout-all', { ok: true });
    const router = renderAt([{ path: '/me', element: <MePage /> }, { path: '/', element: <p>home</p> }], '/me');
    fireEvent.click(await screen.findByRole('button', { name: 'Log out of all devices' }));
    const ask = await screen.findByRole('dialog', { name: 'Log out of all devices?' });
    expect(fake.sent('POST', '/auth/logout-all')).toHaveLength(0);
    fireEvent.click(within(ask).getByRole('button', { name: 'Log out everywhere' }));
    await waitFor(() => expect(fake.sent('POST', '/auth/logout-all')).toHaveLength(1));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    await waitFor(() => expect(tokenStore.get()).toBeNull()); // dropped once Me has left the screen (round 3)
  });
});
