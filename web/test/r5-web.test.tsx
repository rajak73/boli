// Round 5 (R5w): fresh-eyes review fixes of the round-4 web code, and the web side of docs/round-5.md Part B
// (items 1-5 and 7). Scripted fake API (w3-kit) unless a block says "full stack".
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { useLayoutEffect, useState } from 'react';
import { createMemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { busyFixes, DeleteAccountSheet } from '../src/components/AccountData';
import { ConsentLine } from '../src/components/ConsentLine';
import { LotDetailsSheet } from '../src/components/live/LotDetailsSheet';
import type { ShowLot } from '../src/components/live/types';
import { cleanLegalName, legalNameProblem } from '../src/components/seller/LegalName';
import { ToastProvider, useToast } from '../src/components/toast';
import { ApiError, tokenStore } from '../src/lib/api';
import { parsePlatform, resetPlatformCache } from '../src/lib/platform';
import {
  emitAck,
  getSocket,
  onSocketPenalty,
  RATE_LIMIT_FALLBACK_SECONDS,
  rateLimitWait,
  reconnectSocket,
  setSocketFactory,
  SOCKET_REFUSED_EVENT,
  socketPenalty,
} from '../src/lib/socket';
import type { LotState } from '../src/lib/useLiveShow';
import { useSocketPenalty } from '../src/lib/useSocketPenalty';
import { AdminPage } from '../src/pages/admin/Admin';
import { isDeletedUser, userPhoneText } from '../src/pages/admin/shared';
import { PrivacyPage } from '../src/pages/legal';
import { DEFAULT_RULES, formatRules } from '../src/pages/legal/rules';
import { OrderDetail } from '../src/pages/OrderDetail';
import { SellerApply } from '../src/pages/seller/Apply';
import { Studio } from '../src/pages/seller/Studio';
import { ShowPage } from '../src/pages/ShowPage';
import { BidLimitCard } from '../src/pages/Wallet';
import { ok, ScriptedSocket, type ServerHandler } from './fake-socket';
import { bridgeFactory, currentBridge } from './socket-bridge';
import { startStack, type Stack } from './stack';
import LEGAL_NAME_SOURCE from '../src/components/seller/LegalName.tsx?raw';
import { Fail, FakeApi, installDeadSocket, meAs, renderAt, stubSession } from './w3-kit';

const PLATFORM = {
  companyLegalName: 'Boli Collectibles Private Limited',
  companyAddress: '4th Floor, 12 MG Road, Bengaluru, Karnataka 560001',
  cin: null,
  gstin: '29ABCDE1234F1Z5',
  supportEmail: 'help@boli.in',
  supportPhone: null,
  grievanceOfficer: { name: 'Meera Rao', email: 'grievance@boli.in', phone: null },
  termsVersion: '2026-11-13',
  policiesUpdatedAt: '2026-11-13',
};

let api: FakeApi;
beforeEach(() => {
  resetPlatformCache();
  installDeadSocket();
  api = new FakeApi().install();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetPlatformCache();
  setSocketFactory(null);
});

const text = () => document.body.textContent ?? '';
const buyer = (over = {}) => meAs({ id: 'u-rohan', handle: 'rohan_hw', name: 'Rohan Iyer', sellerStatus: null, storeName: null, ...over });
const withRules = (rules: Record<string, number>) => api.on('GET', '/platform', { ...PLATFORM, rules: { ...DEFAULT_RULES, ...rules } });

// ---------------------------------------------------------------- Part A: review of the round-4 rules plumbing
describe('review: screens outside the policies quote the enforced rules, not bundled numbers', () => {
  const ORDER = 'ord-11111111-0000-4000-8000-000000000000';
  const shippedOrder = () => ({
    id: ORDER, status: 'shipped', storeName: 'Diecast Dada', showTitle: 'Treasure Hunt Tuesday', sellerUserId: 'seller-1',
    items: [{ id: 'oi-1', lotId: 'lot-1', title: 'Nissan Skyline R34', pricePaise: 900_00, kind: 'auction', imageUrl: null }],
    itemsTotalPaise: 900_00, shippingPaise: 79_00, totalPaise: 979_00, refundedPaise: 0, carrier: 'Delhivery', trackingNumber: 'DLV123',
    shippingAddress: { name: 'Rohan Iyer', phone: '9000000002', line1: '12, 4th Cross', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
    createdAt: new Date().toISOString(), shippedAt: new Date().toISOString(),
  });

  it('Report a problem takes as many photos as the server accepts and the Refunds policy promises (6), not 4', async () => {
    stubSession(api, buyer());
    api.on('GET', '/orders/:id', shippedOrder());
    let uploads = 0;
    api.on('POST', '/uploads', () => ({ url: `/uploads/e${++uploads}.jpg` }));
    renderAt([{ path: '/orders/:id', element: <OrderDetail /> }], `/orders/${ORDER}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Report a problem' }));
    const sheet = screen.getByRole('dialog', { name: 'Report a problem' });
    expect(within(sheet).getByText('Photos (0/6)')).toBeTruthy();
    const files = Array.from({ length: 5 }, (_, i) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], `p${i}.png`, { type: 'image/png' }));
    fireEvent.change(screen.getByTestId('evidence-input'), { target: { files } });
    await waitFor(() => expect(within(sheet).getByText('Photos (5/6)')).toBeTruthy());
    await waitFor(() => expect(uploads).toBe(5)); // none refused with "up to 4 photos"
    expect(text()).not.toMatch(/up to 4 photos/);
  });

  it('a stricter limit from the server applies too, and the confirm-delivery sheet quotes the enforced issue window', async () => {
    withRules({ maxEvidencePhotos: 3, disputeWindowHours: 72 });
    stubSession(api, buyer());
    api.on('GET', '/orders/:id', shippedOrder());
    renderAt([{ path: '/orders/:id', element: <OrderDetail /> }], `/orders/${ORDER}`);
    fireEvent.click(await screen.findByRole('button', { name: 'I received my order' }));
    const confirm = screen.getByRole('dialog', { name: 'Got your order?' });
    await waitFor(() => expect(confirm.textContent).toMatch(/report a problem within 72 hours/));
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }));
    expect(within(screen.getByRole('dialog', { name: 'Report a problem' })).getByText('Photos (0/3)')).toBeTruthy();
  });

  it('Wallet: the bid-limit card follows the configured default and trusted limits', async () => {
    withRules({ defaultBidLimitPaise: 30_000_00, trustedBidLimitPaise: 2_00_000_00, trustedAfterOrders: 5 });
    stubSession(api, buyer());
    renderAt([{ path: '/', element: <BidLimitCard me={{ bidLimitPaise: 30_000_00, exposurePaise: 0 }} /> }], '/');
    expect(await screen.findByText(/It rises to ₹2,00,000 after 5 of your orders are delivered/)).toBeTruthy();
  });

  it('Wallet: the bundled default still explains itself when the server sends no rules', async () => {
    stubSession(api, buyer());
    renderAt([{ path: '/', element: <BidLimitCard me={{ bidLimitPaise: 25_000_00, exposurePaise: 0 }} /> }], '/');
    expect(await screen.findByText(/It rises to ₹1,00,000 after 3 of your orders are delivered/)).toBeTruthy();
  });

  it('admin: the bid-limit sheet names the configured defaults', async () => {
    withRules({ defaultBidLimitPaise: 30_000_00, trustedBidLimitPaise: 2_00_000_00, trustedAfterOrders: 5 });
    stubSession(api, meAs({ isAdmin: true }));
    api.on('GET', '/admin/users', [{ id: 'u1', handle: 'rohan_hw', name: 'Rohan', phone: '9000000002', banned: false, strikes: 0, createdAt: new Date().toISOString(), sellerStatus: null, deletedAt: null }]);
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=users');
    fireEvent.click(await screen.findByRole('button', { name: 'Bid limit for @rohan_hw' }));
    const sheet = await screen.findByRole('dialog', { name: 'Bid limit for @rohan_hw' });
    await waitFor(() => expect(sheet.textContent).toMatch(/Default: ₹30,000, or ₹2,00,000 after 5 delivered orders/));
    expect(within(sheet).getByRole('button', { name: '₹30,000' })).toBeTruthy();
  });

  it('live room item details: late-bid protection quotes the configured seconds', async () => {
    withRules({ antiSnipeSeconds: 8 });
    stubSession(api, buyer());
    const lot = {
      id: 'lot-1', position: 1, title: 'Nissan Skyline R34', description: null, condition: 'Mint', imageUrl: '/uploads/x.jpg', type: 'auction',
      startPricePaise: 100, buyNowPricePaise: null, quantity: 1, quantitySold: 0, timerSeconds: 30, status: 'pending', finalPricePaise: null,
      bidCount: 0, winnerHandle: null,
    } as unknown as ShowLot;
    renderAt([{ path: '/', element: <LotDetailsSheet open lot={lot} liveLot={null} showStatus="live" onClose={() => undefined} /> }], '/');
    await waitFor(() => expect(text()).toMatch(/a bid in the last 8 seconds resets the timer to 8 seconds/));
    // Item 7 (polish): the full-size photo opens a new tab and says so.
    expect(screen.getByRole('link', { name: 'Full size, opens in a new tab' })).toBeTruthy();
  });

  it('Studio: the end-of-show copy quotes the configured dispatch deadline', async () => {
    withRules({ shipWithinHours: 36 });
    stubSession(api);
    api.on('GET', '/seller/shows/:id', {
      id: 'show-1', sellerId: 'seller-1', title: 'Treasure Hunt Tuesday', description: '', category: 'diecast', thumbnailUrl: null,
      scheduledAt: new Date().toISOString(), status: 'ended', shippingFeePaise: 79_00, pinnedMessage: null, startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(), lots: [], gmv: 900_00, buyers: 2, activeLot: null,
    });
    renderAt([{ path: '/seller/shows/:id/studio', element: <Studio /> }], '/seller/shows/show-1/studio');
    await waitFor(() => expect(text()).toMatch(/2 buyers\. Pack and ship within 36 hours\./));
  });
});

// ---------------------------------------------------------------- Part B item 2: ZWJ / ZWNJ in legal names
describe('B2: legal names typed on Indian-language keyboards (ZWJ U+200D / ZWNJ U+200C)', () => {
  // Malayalam chillu written as NA + virama + ZWJ (older keyboards), Devanagari half-forms with ZWJ / ZWNJ.
  const MALAYALAM = 'അര്‍ജുന്‍ മേനോന്‍';
  const DEVANAGARI = 'श्‍याम क्‌षेत्री';

  it('the client check accepts them and keeps them (the server stores the name as typed)', () => {
    expect(MALAYALAM).toContain('‍');
    expect(DEVANAGARI).toContain('‌');
    expect(legalNameProblem(MALAYALAM)).toBeNull();
    expect(legalNameProblem(DEVANAGARI)).toBeNull();
    // The final virama + ZWJ is the chillu ൻ (older keyboards): kept, or "മേനോന്" would be another spelling.
    expect(cleanLegalName(`  ${MALAYALAM}  `)).toBe(MALAYALAM);
    // A joiner that follows no letter sign means nothing at the edges, as on the server.
    expect(cleanLegalName('‍ Arjun Mehta‌ ')).toBe('Arjun Mehta');
    expect(legalNameProblem('‍‌‍')).toMatch(/Enter your legal name/);
    // Other invisible or symbol characters are still refused.
    expect(legalNameProblem('Arjun​Mehta')).toMatch(/only/); // zero-width space
    expect(legalNameProblem('Arjun ☎ Mehta')).toMatch(/only/);
  });

  it('the dashboard banner sends such a name as is', async () => {
    let patched: any = null;
    stubSession(api);
    api.on('GET', '/seller/me', () => ({ status: 'approved', storeName: 'Diecast Dada', legalName: patched ? patched.legalName : null, category: 'diecast', founding: false, commissionBps: 800, level: 'new', toShip: 0, disputes: 0, escrow: 0, payable: 0, strikes: 0 }));
    api.on('GET', '/seller/shows', []);
    api.on('PATCH', '/seller/me', (r) => ((patched = r.body), { ok: true }));
    const { SellerDashboard } = await import('../src/pages/seller/Dashboard');
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    fireEvent.change(await screen.findByLabelText('Legal name'), { target: { value: MALAYALAM } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    await waitFor(() => expect(patched).toEqual({ legalName: MALAYALAM }));
  });
});

// ---------------------------------------------------------------- Part B item 3: admin deletedAt
describe('B3: admin lists use deletedAt, the "deleted:" phone only as a fallback', () => {
  it('deletedAt decides when present; the phone sniff only when the key is absent', () => {
    expect(isDeletedUser({ deletedAt: '2026-11-10T08:00:00.000Z', phone: '9000000009' })).toBe(true);
    expect(isDeletedUser({ deletedAt: null, phone: '9000000009' })).toBe(false);
    expect(isDeletedUser({ phone: 'deleted:4f1c' })).toBe(true); // an older server
    expect(isDeletedUser({ phone: '9000000009' })).toBe(false);
    // Never a phone line for a deleted account, whatever its phone field holds.
    expect(userPhoneText({ deletedAt: '2026-11-10T08:00:00.000Z', phone: '9000000009' })).toBeNull();
    expect(userPhoneText({ deletedAt: null, phone: '9000000009' })).toBe('+91 9000000009');
    expect(userPhoneText({ phone: 'deleted:4f1c' })).toBeNull();
  });

  it('admin Users: a deleted account (deletedAt) shows as Deleted user with when, no phone and no actions', async () => {
    stubSession(api, meAs({ isAdmin: true }));
    const day = 86_400_000;
    api.on('GET', '/admin/users', [
      { id: 'u-gone', handle: 'deleted_4f1c2a9b', name: 'Deleted user', phone: '9000000009', banned: false, strikes: 0, createdAt: new Date(Date.now() - 90 * day).toISOString(), sellerStatus: null, deletedAt: new Date(Date.now() - 2 * day).toISOString() },
      { id: 'u-here', handle: 'rohan_hw', name: 'Rohan', phone: '9000000002', banned: false, strikes: 0, createdAt: new Date().toISOString(), sellerStatus: null, deletedAt: null },
    ]);
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=users');
    const line = await screen.findByText(/^@deleted_4f1c2a9b · joined 90d ago · deleted 2d ago$/);
    const card = line.parentElement!.parentElement!;
    expect(card.textContent).toMatch(/^Deleted userDeleted/);
    expect(card.textContent).not.toMatch(/9000000009/);
    expect(within(card).queryByRole('button')).toBeNull();
    expect(text()).toMatch(/\+91 9000000002/); // the live account keeps its phone
  });
});

// ---------------------------------------------------------------- Part B item 4: more limits in platform.rules
describe('B4: the Privacy Policy reads exportsPerDay and addressPhoneChangesPerDay from rules', () => {
  it('parses the new keys like the others', () => {
    expect(parsePlatform({ ...PLATFORM, rules: { exportsPerDay: 2, addressPhoneChangesPerDay: 4.5 } }).rules).toEqual({ exportsPerDay: 2 });
    const r = formatRules({ exportsPerDay: 2 });
    expect([r.exportsPerDay, r.addressPhoneChangesPerDay]).toEqual([2, 5]);
  });

  it('quotes the server’s numbers', async () => {
    withRules({ exportsPerDay: 2, addressPhoneChangesPerDay: 4 });
    renderAt([{ path: '/legal/privacy', element: <PrivacyPage /> }], '/legal/privacy');
    await waitFor(() => expect(text()).toMatch(/You can download it up to 2 times a day/));
    expect(text()).toMatch(/can be changed up to 4 times a day/);
  });

  it('"once a day" for 1; 3 and 5 from an older server', async () => {
    withRules({ exportsPerDay: 1 });
    renderAt([{ path: '/legal/privacy', element: <PrivacyPage /> }], '/legal/privacy');
    await waitFor(() => expect(text()).toMatch(/You can download it up to once a day/));
    cleanup();
    resetPlatformCache();
    api.on('GET', '/platform', PLATFORM);
    renderAt([{ path: '/legal/privacy', element: <PrivacyPage /> }], '/legal/privacy');
    await screen.findByText(/Boli Collectibles Private Limited/, { selector: 'strong' });
    expect(text()).toMatch(/You can download it up to 3 times a day/);
    expect(text()).toMatch(/can be changed up to 5 times a day/);
  });
});

// ---------------------------------------------------------------- Part B item 5: socket rate-limit penalty
/** A scripted socket whose handshakes the "server" refuses with RATE_LIMITED while `refuseSeconds` is set. */
class PenaltySocket extends ScriptedSocket {
  refuseSeconds = 0;
  data: Record<string, unknown> | null = null;
  connect() {
    if (this.connected) return this;
    if (this.refuseSeconds > 0) {
      this.connects += 1;
      this.active = false; // socket.io stops after a middleware error
      const data = this.data ?? { code: 'RATE_LIMITED', retryAfterSeconds: this.refuseSeconds };
      const err = Object.assign(new Error(String(data.code)), { data });
      queueMicrotask(() => this.fire('connect_error', err));
      return this;
    }
    return super.connect();
  }
}

describe('B5: a RATE_LIMITED handshake refusal (socket flood penalty)', () => {
  it('reads the wait from the server’s error, tolerating other spellings; null for any other refusal', () => {
    const e = (data: unknown, message = 'RATE_LIMITED') => Object.assign(new Error(message), { data });
    expect(rateLimitWait(e({ code: 'RATE_LIMITED', retryAfterSeconds: 42 }))).toBe(42);
    expect(rateLimitWait(e({ code: 'RATE_LIMITED', retryAfter: 9.2 }))).toBe(10);
    expect(rateLimitWait(e({ code: 'RATE_LIMITED', retryAfterMs: 1500 }))).toBe(2);
    expect(rateLimitWait(e(undefined))).toBe(RATE_LIMIT_FALLBACK_SECONDS); // message only
    expect(rateLimitWait(e({ code: 'RATE_LIMITED', retryAfterSeconds: -1 }))).toBe(RATE_LIMIT_FALLBACK_SECONDS);
    expect(rateLimitWait(e({ code: 'RATE_LIMITED', retryAfterSeconds: 86_400 }))).toBe(900); // capped
    expect(rateLimitWait(e({ code: 'AUTH_UNAVAILABLE', retry: true }, 'AUTH_UNAVAILABLE'))).toBeNull();
    expect(rateLimitWait(new Error('UNAUTHENTICATED'))).toBeNull();
    expect(rateLimitWait(null)).toBeNull();
  });

  it('waits the whole penalty (no 2 s retry, no session re-check), then reconnects; emits say why meanwhile', async () => {
    const made: PenaltySocket[] = [];
    setSocketFactory((getToken) => {
      const s = new PenaltySocket(getToken, {}, false);
      made.push(s);
      return s;
    });
    const s = getSocket() as PenaltySocket;
    s.connect();
    expect(s.connected).toBe(true);
    vi.useFakeTimers();
    const refused = vi.fn();
    const changes = vi.fn();
    window.addEventListener(SOCKET_REFUSED_EVENT, refused);
    const off = onSocketPenalty(changes);
    try {
      // The server closes the flooding socket and then refuses its handshakes for 20 s.
      s.refuseSeconds = 20;
      s.connected = false;
      s.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).not.toHaveBeenCalled(); // the session is fine: no /me check
      expect(socketPenalty()?.seconds).toBe(20);
      expect(changes).toHaveBeenCalledTimes(1);
      const err = await emitAck('chat:send', { text: 'hi' }).catch((x) => x);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.code).toBe('OFFLINE'); // never sent: a money action may reuse its requestId
      expect(err.message).toBe('Too many requests. Reconnecting in 20 s');
      const tries = s.connects;
      // Login, logout or a session check meanwhile doesn't knock early (the server would refuse it anyway).
      reconnectSocket();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(s.connects).toBe(tries); // not at 2 s, 5 s or 10 s
      expect((await emitAck('chat:send', {}).catch((x) => x)).message).toBe('Too many requests. Reconnecting in 10 s');
      s.refuseSeconds = 0; // the penalty is over on the server
      await vi.advanceTimersByTimeAsync(10_000);
      expect(s.connects).toBe(tries + 1);
      expect(s.connected).toBe(true);
      expect(socketPenalty()).toBeNull();
      expect(changes).toHaveBeenCalledTimes(2);
    } finally {
      off();
      window.removeEventListener(SOCKET_REFUSED_EVENT, refused);
    }
  });

  it('pre-launch audit round5-3: a login during a guest-IP penalty re-handshakes at once (the server keys users apart)', async () => {
    const made: PenaltySocket[] = [];
    setSocketFactory((getToken) => {
      const s = new PenaltySocket(getToken, {}, false);
      made.push(s);
      return s;
    });
    tokenStore.clear();
    const s = getSocket() as PenaltySocket;
    s.connect();
    vi.useFakeTimers();
    try {
      // The guest's IP floods: refused for 60 s.
      s.refuseSeconds = 60;
      s.connected = false;
      s.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(socketPenalty()?.seconds).toBe(60);
      const tries = s.connects;
      // The guest logs in: a new identity the server accepts (penalties are per user once signed in).
      s.refuseSeconds = 0;
      tokenStore.set('token-of-the-new-user');
      reconnectSocket();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.connects).toBeGreaterThan(tries); // not after the remaining ~60 s
      expect(s.connected).toBe(true);
      expect(socketPenalty()).toBeNull();
    } finally {
      tokenStore.clear();
    }
  });

  it('a refusal for another reason keeps the usual backoff and session re-check', async () => {
    const made: PenaltySocket[] = [];
    setSocketFactory((getToken) => {
      const s = new PenaltySocket(getToken, {}, false);
      made.push(s);
      return s;
    });
    const s = getSocket() as PenaltySocket;
    vi.useFakeTimers();
    const refused = vi.fn();
    window.addEventListener(SOCKET_REFUSED_EVENT, refused);
    try {
      s.refuseSeconds = 1;
      s.data = { code: 'AUTH_UNAVAILABLE', retry: true };
      s.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).toHaveBeenCalledTimes(1);
      expect(socketPenalty()).toBeNull();
      s.refuseSeconds = 0;
      await vi.advanceTimersByTimeAsync(2000);
      expect(s.connected).toBe(true);
    } finally {
      window.removeEventListener(SOCKET_REFUSED_EVENT, refused);
    }
  });

  it('useSocketPenalty counts down once a second and clears when the socket is back', async () => {
    let sock!: PenaltySocket;
    setSocketFactory((getToken) => (sock = new PenaltySocket(getToken, {}, false)));
    getSocket();
    vi.useFakeTimers();
    const { result } = renderHook(() => useSocketPenalty());
    expect(result.current).toBeNull();
    sock.refuseSeconds = 30;
    await act(async () => {
      sock.connect();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current?.text).toBe('Too many requests. Reconnecting in 30 s');
    expect(result.current?.announce).toBe('Too many requests. Reconnecting in 30 seconds.');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(result.current?.text).toBe('Too many requests. Reconnecting in 29 s');
    expect(result.current?.announce).toBe('Too many requests. Reconnecting in 30 seconds.'); // a live region hears it once
    sock.refuseSeconds = 0;
    await act(async () => vi.advanceTimersByTimeAsync(29_000));
    expect(result.current).toBeNull();
  });

  describe('in a live room (scripted socket)', () => {
    const SHOW = '11111111-1111-4111-8111-111111111111';
    const LOT = '22222222-2222-4222-8222-222222222222';
    const lotState = (): LotState => ({
      lotId: LOT, showId: SHOW, title: 'Camaro', imageUrl: null, condition: 'Mint', type: 'auction', startPrice: 100, price: 100, highBidder: null,
      bidCount: 0, minNextBid: 100, endsAt: Date.now() + 60_000, timerSeconds: 60, serverNow: Date.now(),
    });
    const showDetail = () => ({
      id: SHOW, title: 'Treasure Hunt Tuesday', category: 'diecast', thumbnailUrl: null, scheduledAt: new Date().toISOString(), status: 'live',
      startedAt: new Date().toISOString(), shippingFeePaise: 79_00, sellerId: 'seller-1', storeName: 'Diecast Dada', ratingSum: 0, ratingCount: 0,
      level: 'New', viewers: 3, description: null, pinnedMessage: null, endedAt: null, isFollowing: false, reminded: false, activeLot: null, myBundle: null,
      lots: [{ id: LOT, position: 1, title: 'Camaro', description: null, condition: 'Mint', imageUrl: null, type: 'auction', startPricePaise: 100,
        buyNowPricePaise: null, quantity: 1, quantitySold: 0, timerSeconds: 60, status: 'live', finalPricePaise: null, bidCount: 0, winnerHandle: null }],
    });

    it('after the strike disconnect: "Too many requests. Reconnecting in N s", bids paused, no retry storm', async () => {
      const handlers: Record<string, ServerHandler> = {
        'show:join': (_p, ack) => ack(ok({ status: 'live', pinned: null, activeLot: lotState(), viewers: 3, serverNow: Date.now(), chat: [], myBundle: null })),
        'time:sync': (p, ack) => ack(ok({ serverNow: p.t0 })),
      };
      let sock!: PenaltySocket;
      setSocketFactory((getToken) => (sock = new PenaltySocket(getToken, handlers)));
      const me = buyer({ address: { name: 'R', phone: '9000000002', line1: 'x', city: 'Pune', state: 'MH', pincode: '411001' } });
      stubSession(api, me);
      api.on('GET', '/wallet', { balance: 5_000_00, held: 0, available: 5_000_00 });
      api.on('GET', '/shows/:id', showDetail());
      renderAt([{ path: '/show/:id', element: <ShowPage /> }], `/show/${SHOW}`);
      const bid = await screen.findByRole('button', { name: /^Bid ₹1/ });
      await waitFor(() => expect(bid.hasAttribute('disabled')).toBe(false));
      const meCalls = api.sent('GET', '/me').length;

      // MAX_RATE_STRIKES: the server closes the socket, then refuses this user's handshakes for 45 s.
      sock.refuseSeconds = 45;
      act(() => {
        sock.connected = false;
        sock.active = false;
        sock.fire('disconnect', 'io server disconnect');
      });
      await waitFor(() => expect(text()).toMatch(/Too many requests\. Reconnecting in 4[45] s/));
      const status = screen.getAllByRole('status').find((el) => /Too many requests/.test(el.textContent ?? ''))!;
      expect(within(status).getByText('Too many requests. Reconnecting in 45 seconds.').className).toMatch(/sr-only/);
      const paused = screen.getByRole('button', { name: /^Reconnecting in 4[45] s$/ });
      expect(paused.hasAttribute('disabled')).toBe(true);
      // One session check after the server's close (it is still a valid session), and nothing more while waiting.
      await new Promise((r) => setTimeout(r, 2500));
      expect(api.sent('GET', '/me').length).toBe(meCalls + 1);
      expect(sock.connects).toBe(2); // the first handshake + the one refused after the session check
      expect(text()).toMatch(/Too many requests\. Reconnecting in 4[23] s/);
    }, 15_000);
  });
});

// ---------------------------------------------------------------- Part B item 7: polish
describe('B7: polish', () => {
  it('links that open a new tab say so to screen readers (sign-in consent, seller application)', async () => {
    render(<ConsentLine />);
    expect(screen.getByRole('link', { name: 'Terms of Use, opens in a new tab' }).getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('link', { name: 'Privacy Policy, opens in a new tab' }).getAttribute('target')).toBe('_blank');
    expect(screen.getAllByText(', opens in a new tab', { selector: '.sr-only' })).toHaveLength(2); // hidden on screen
    cleanup();
    stubSession(api, buyer());
    renderAt([{ path: '/seller/apply', element: <SellerApply /> }], '/seller/apply');
    expect((await screen.findByRole('link', { name: 'Seller Terms, opens in a new tab' })).getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('link', { name: 'Prohibited Items Policy, opens in a new tab' })).toBeTruthy();
  });

  it('the Delete-account sheet opens clean: the first frame of a reopening shows neither the last checklist nor a typed DELETE', async () => {
    const frames: { title: string | null; typed: string | null }[] = [];
    function Probe({ open }: { open: boolean }) {
      // Runs after the DOM of the reopening commit is in place and before the browser paints it.
      useLayoutEffect(() => {
        if (!open) return;
        const dialog = document.querySelector('[role="dialog"]');
        const titleId = dialog?.getAttribute('aria-labelledby');
        frames.push({ title: (titleId && document.getElementById(titleId)?.textContent) || null, typed: (dialog?.querySelector('input') as HTMLInputElement | null)?.value ?? null });
      }, [open]);
      return null;
    }
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>open it</button>
          <DeleteAccountSheet open={open} handle="rohan_hw" onClose={() => setOpen(false)} onDeleted={() => undefined} onDownload={() => undefined} downloading={false} />
          <Probe open={open} />
        </>
      );
    }
    api.on('DELETE', '/me', new Fail(409, 'ACCOUNT_BUSY', 'Finish these first', { reasons: [{ code: 'OPEN_ORDERS', message: '1 order hasn’t been delivered yet.' }] }));
    const router = createMemoryRouter([{ path: '/', element: <ToastProvider><Harness /></ToastProvider> }]);
    render(<RouterProvider router={router} />);

    // 1st opening: type DELETE and close without sending.
    fireEvent.click(screen.getByRole('button', { name: 'open it' }));
    fireEvent.change(screen.getByPlaceholderText('DELETE'), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Keep my account' }));
    // 2nd opening: clean from its first frame.
    fireEvent.click(screen.getByRole('button', { name: 'open it' }));
    expect(frames[1].typed).toBe('');
    expect((screen.getByPlaceholderText('DELETE') as HTMLInputElement).value).toBe('');
    // Send it: the server lists what is still open; close.
    fireEvent.change(screen.getByPlaceholderText('DELETE'), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    expect(await screen.findByRole('dialog', { name: 'Finish these first' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    // 3rd opening: the confirm step again, not the old checklist, from its first frame.
    fireEvent.click(screen.getByRole('button', { name: 'open it' }));
    expect(frames).toHaveLength(3);
    expect(frames[2].title).toBe('Delete your account?');
    expect(frames[2].typed).toBe('');
    expect(screen.getByRole('dialog', { name: 'Delete your account?' })).toBeTruthy();
  });

  it('a toast pushed out (3-toast cap) or replaced (same message) takes its timer with it', () => {
    let push!: ReturnType<typeof useToast>;
    function Pusher() {
      push = useToast();
      return null;
    }
    const router = createMemoryRouter([{ path: '/', element: <ToastProvider><Pusher /></ToastProvider> }]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<RouterProvider router={router} />);
    const base = vi.getTimerCount();
    act(() => {
      push({ text: 'one', tone: 'info' });
      push({ text: 'two', tone: 'info' });
      push({ text: 'three', tone: 'info' });
    });
    expect(vi.getTimerCount()).toBe(base + 3);
    act(() => push({ text: 'four', tone: 'info' })); // "one" leaves (cap)
    expect(screen.queryByText('one')).toBeNull();
    expect(vi.getTimerCount()).toBe(base + 3);
    act(() => push({ text: 'four', tone: 'info' })); // the same message again replaces it
    expect(screen.getAllByText('four')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(base + 3);
    // A paused one that is pushed out leaves nothing behind either: when the rest expire, no timer is left.
    fireEvent.mouseEnter(screen.getByText('two').closest('[data-toast]')!);
    act(() => push({ text: 'five', tone: 'info' })); // "two" (paused) leaves
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByText('three')).toBeNull();
    expect(vi.getTimerCount()).toBe(base);
  });
});

// ---------------------------------------------------------------- full stack (the real server, in-process)
describe('full stack: round-5 server changes against the real API', () => {
  let stack: Stack;
  let stackFetch: typeof fetch;
  let appRoutes: RouteObject[];
  beforeAll(async () => {
    stack = await startStack();
    stackFetch = globalThis.fetch;
    appRoutes = (await import('../src/App')).routes;
  });
  afterAll(async () => {
    await stack?.close();
  });
  beforeEach(() => {
    globalThis.fetch = stackFetch; // the outer beforeEach installed the fake API
  });
  const db = () => stack.built.ctx.db;
  const T = { timeout: 10_000 };
  const open = async (path: string, handle?: string) => {
    if (handle) localStorage.setItem('boli.token', await stack.tokenFor(handle));
    const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
    render(<RouterProvider router={router} />);
    return router;
  };
  const authed = async (handle: string, method: string, path: string, body?: unknown) =>
    fetch(path, {
      method,
      headers: { Authorization: `Bearer ${await stack.tokenFor(handle)}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let n = 0;
  async function newUser() {
    n += 1;
    const id = randomUUID();
    const handle = `r5user_${n}_${id.slice(0, 4)}`;
    await db().query(`INSERT INTO users (id, phone, handle, name, is_adult, onboarded) VALUES ($1,$2,$3,'Meera Rao',TRUE,TRUE)`, [
      id,
      `94${String(10_000_000 + n).slice(-8)}`,
      handle,
    ]);
    return { id, handle };
  }

  it('B1: the receipt and the monthly statement print the new serial numbers', async () => {
    const sellerId = await stack.userId('card_wali');
    const buyerId = await stack.userId('priya_cards');
    const showId = randomUUID();
    await db().query(
      `INSERT INTO shows (id, seller_id, title, description, category, scheduled_at, shipping_fee_paise, status)
       VALUES ($1,$2,'Cards night','','trading_cards',now() - interval '2 days',7900,'ended')`,
      [showId, sellerId],
    );
    const lot = (await db().query('SELECT l.id FROM lots l JOIN shows sh ON sh.id = l.show_id WHERE sh.seller_id = $1 ORDER BY l.position LIMIT 1', [sellerId])).rows[0];
    const orderId = randomUUID();
    await db().query(
      `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, refunded_paise, commission_bps,
                           shipping_address, paid_at)
       VALUES ($1,$2,$3,$4,'paid',50000,7900,57900,0,800,$5::jsonb,now())`,
      [orderId, showId, buyerId, sellerId, JSON.stringify({ name: 'Priya Nair', phone: '9000000003', line1: '7, Lake View Road', city: 'Kochi', state: 'Kerala', pincode: '682001' })],
    );
    await db().query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,'Charizard VMAX (PSA 10)',50000,'auction')`, [randomUUID(), orderId, lot.id]);
    const { receipt_no } = (await db().query('SELECT receipt_no FROM orders WHERE id = $1', [orderId])).rows[0];
    const receiptNo = `BOLI-R-${String(receipt_no).padStart(6, '0')}`;
    expect(receiptNo).toMatch(/^BOLI-R-\d{6,}$/);
    await open(`/orders/${orderId}/receipt`, 'priya_cards');
    const doc = await screen.findByRole('article', { name: `Order receipt ${receiptNo}` }, T);
    expect(within(doc).getByText(receiptNo)).toBeTruthy();
    expect(doc.textContent).not.toMatch(new RegExp(`BOLI-R-${orderId.slice(0, 8)}`, 'i')); // the old id-prefix number
    cleanup();
    localStorage.clear();

    const { seller_no } = (await db().query('SELECT seller_no FROM sellers WHERE user_id = $1', [sellerId])).rows[0];
    const month = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7).replace('-', ''); // this IST month
    const statementNo = `BOLI-S-${month}-${String(seller_no).padStart(5, '0')}`;
    await open('/seller/statements', 'card_wali');
    const st = await screen.findByRole('article', { name: `Monthly statement ${statementNo}` }, T);
    expect(within(st).getAllByText(statementNo).length).toBeGreaterThan(0);
  });

  it('B2: a legacy seller saves a legal name typed with ZWJ / ZWNJ; it is stored with them', async () => {
    const NAME = 'श्‍याम क्‌षेत्री';
    const sellerId = await stack.userId('diecast_dada');
    await db().query('UPDATE sellers SET legal_name = NULL WHERE user_id = $1', [sellerId]);
    await open('/seller', 'diecast_dada');
    fireEvent.change(await screen.findByLabelText('Legal name', undefined, T), { target: { value: ` ${NAME} ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    expect(await screen.findByText(/Legal name saved/, undefined, T)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Add your legal name')).toBeNull(), T);
    expect((await db().query('SELECT legal_name FROM sellers WHERE user_id = $1', [sellerId])).rows[0].legal_name).toBe(NAME);
  });

  it('B3: admin lists carry deletedAt; a deleted account reads "Deleted user" with when, in Users and in Sellers (Closed)', async () => {
    const u = await newUser();
    await db().query(
      `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status, legal_name)
       VALUES ($1,'Gone Cards','trading_cards','ABCDE1234F','4321','HDFC0001234',$2::jsonb,'approved','Meera Rao')`,
      [u.id, JSON.stringify({ name: 'Meera Rao', phone: '9000000004', line1: '1 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001' })],
    );
    const del = await authed(u.handle, 'DELETE', '/api/me', { confirm: 'DELETE' });
    expect(del.status).toBe(200);
    const users = await (await authed('boli_admin', 'GET', `/api/admin/users?q=${encodeURIComponent(`deleted_${u.id.replace(/-/g, '').slice(0, 8)}`)}`)).json();
    expect(users).toHaveLength(1);
    expect(Date.parse(users[0].deletedAt)).toBeGreaterThan(Date.now() - 60_000);
    const live = await (await authed('boli_admin', 'GET', '/api/admin/users?q=rohan_hw')).json();
    expect(live[0].deletedAt).toBeNull();

    await open('/admin?tab=users', 'boli_admin');
    fireEvent.change(await screen.findByLabelText('Search users', undefined, T), { target: { value: `deleted_${u.id.replace(/-/g, '').slice(0, 8)}` } });
    const line = await screen.findByText(/^@deleted_\w+ · joined just now · deleted just now$/, undefined, T);
    expect(line.parentElement!.textContent).toMatch(/^Deleted userDeleted/);
    cleanup();

    await open('/admin?tab=sellers', 'boli_admin');
    fireEvent.click(await screen.findByRole('button', { name: 'Closed' }, T));
    const card = (await screen.findByText('Gone Cards', { exact: false }, T)).closest('div.space-y-1\\.5') as HTMLElement;
    expect(card.textContent).toMatch(/Deleted user/);
    expect(card.textContent).not.toMatch(/deleted:|9000000004/);
  });

  it('B4: GET /api/platform rules carry exportsPerDay and addressPhoneChangesPerDay, which the Privacy Policy quotes', async () => {
    const body = await (await fetch('/api/platform')).json();
    expect(body.rules.exportsPerDay).toBe(DEFAULT_RULES.exportsPerDay);
    expect(body.rules.addressPhoneChangesPerDay).toBe(DEFAULT_RULES.addressPhoneChangesPerDay);
    await open('/legal/privacy');
    await waitFor(() => expect(text()).toMatch(/You can download it up to 3 times a day/), T);
    expect(text()).toMatch(/can be changed up to 5 times a day/);
  });

  it('B5: a socket that floods the server is closed, refused with RATE_LIMITED, and the live room says how long', async () => {
    const sellerId = await stack.userId('diecast_dada');
    const showId = (await db().query(`SELECT id FROM shows WHERE seller_id = $1 AND status IN ('scheduled','live') ORDER BY created_at LIMIT 1`, [sellerId])).rows[0].id;
    const { goLive } = await import('../../server/src/services/shows.ts');
    await goLive(stack.built.ctx, sellerId, showId).catch(() => undefined); // already live is fine
    const lot = (await db().query(`SELECT id FROM lots WHERE show_id = $1 AND type <> 'buy_now' AND status = 'pending' ORDER BY position LIMIT 1`, [showId])).rows[0];
    await act(async () => {
      await stack.built.ctx.engine.startLot(sellerId, lot.id, { timerSeconds: 300 });
    });
    setSocketFactory(bridgeFactory(stack.io));
    const u = await newUser(); // the penalty is per user: nobody else in this file is affected
    await open(`/show/${showId}`, u.handle);
    await screen.findByRole('button', { name: /^(Bid ₹|Log in to bid|Add)/ }, T).catch(() => undefined);
    await waitFor(() => expect(currentBridge().connected).toBe(true), T);
    await waitFor(() => expect(screen.queryByText(/Connecting to the show/)).toBeNull(), T);
    const bridge = currentBridge();
    // A runaway client: far more events than the bucket allows, past MAX_RATE_STRIKES.
    act(() => {
      for (let i = 0; i < 100; i++) getSocket().emit('time:sync', { t0: i }, () => undefined);
    });
    // Roomier than T: the strike-out, the session check, the refused re-handshake and a render, on a slow CI runner.
    await waitFor(() => expect(text()).toMatch(/Too many requests\. Reconnecting in (60|59|58|57|56|55) s/), { timeout: 20_000 });
    expect(bridge.connected).toBe(false);
    // The server refuses the session check's re-handshake: no retry storm while the penalty runs.
    const sent = bridge.sent.length;
    await new Promise((r) => setTimeout(r, 2500));
    expect(bridge.connected).toBe(false);
    expect(bridge.sent.length).toBe(sent);
    expect(screen.getAllByRole('status').some((el) => /Too many requests\. Reconnecting in (60|59|58|57|56|55) seconds\./.test(el.textContent ?? ''))).toBe(true);
    // And the server indeed refuses this user's handshake with the wait.
    const err = await stack.io.connect(await stack.tokenFor(u.handle)).then(
      () => null,
      (e: unknown) => e as { message: string; data: { code: string; retryAfterSeconds: number } },
    );
    expect(err?.message).toBe('RATE_LIMITED');
    expect(err?.data.code).toBe('RATE_LIMITED');
    expect(err?.data.retryAfterSeconds).toBeGreaterThan(40);
  }, 45_000);
});

// ---------------------------------------------------------------- pre-launch audit (web fixes)
describe('pre-launch audit: web fixes', () => {
  it('firstlaunch-4: the admin "Standard" approval uses the server’s standard commission, not a bundled 8%', async () => {
    withRules({ standardCommissionBps: 1000 });
    stubSession(api, meAs({ isAdmin: true }));
    api.on('GET', '/admin/overview', { gmv: 0, orders: 0, users: 0, sellers: 0, pendingSellers: 1, liveShows: 0, openDisputes: 0, lateOrders: 0, pendingWithdrawals: 0, commission: 0, gstOutput: 0, tdsPayable: 0, escrowTotal: 0 });
    api.on('GET', '/admin/sellers', (req) => (req.query.get('status') === 'pending' ? [{
      userId: 'sel-2', storeName: 'Coin Ghar', handle: 'coinghar', phone: '9000000005', category: 'diecast', instagram: '', bio: '', pan: 'ABCDE1234F', gstin: null,
      bankAccountLast4: '4321', bankIfsc: 'HDFC0001234', bankAccountName: 'Coin Ghar', pickupAddress: { city: 'Pune', state: 'Maharashtra', pincode: '411001' },
      status: 'pending', level: 'new', founding: false, commissionBps: 1000, strikes: 0, createdAt: new Date().toISOString(), deletedAt: null,
    }] : []));
    api.on('GET', '/admin/audit', []);
    api.on('POST', '/admin/sellers/:id/approve', { ok: true });
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=sellers');
    fireEvent.click(await screen.findByRole('button', { name: 'Review application' }));
    const sheet = await screen.findByRole('dialog', { name: 'Coin Ghar · @coinghar' });
    const standard = await within(sheet).findByRole('button', { name: 'Standard · 10%' });
    expect((within(sheet).getByLabelText('Custom commission (%)') as HTMLInputElement).value).toBe('10');
    fireEvent.click(standard);
    await waitFor(() => expect(api.sent('POST', '/admin/sellers/sel-2/approve')).toHaveLength(1));
    expect(api.sent('POST', '/admin/sellers/sel-2/approve')[0].body).toEqual({ founding: false, commissionBps: 1000 });
  });

  it('firstlaunch-9: the last admin’s delete-account blocker links to the admin console, not to support', () => {
    const fixes = busyFixes({ code: 'LAST_ADMIN', message: 'You’re the only admin. Make someone else an admin first.' });
    expect(fixes.map(({ to, label }) => ({ to, label }))).toEqual([{ to: '/admin', label: 'Open the admin console' }]);
  });

  it('round5-2: cleanLegalName is a plain loop (no lookbehind, which iOS < 16.4 can’t parse) with the same results, in linear time', () => {
    const old = (s: string) => s.replace(/^[\s‌‍]+/, '').replace(/(?:\s|(?<!\p{M})[‌‍])+$/u, '').replace(/\s+/g, ' ');
    const cases = [
      '  Arjun   Mehta ', '‌ Ravi ‍', 'Ravi Kumar‍ ‌', 'മേനോന്‍', 'ന്‍‍',
      'abc‍‍', 'abc ‍', '‍‌', ' ', '', 'क्‍', 'x\u{1D165}‍',
      'അര്‍ജുന്‍ മേനോന്‍  ',
    ];
    for (const c of cases) expect(cleanLegalName(c), JSON.stringify(c)).toBe(old(c));
    const t0 = performance.now();
    expect(cleanLegalName(`a${' '.repeat(100_000)}b${' '.repeat(100_000)}`)).toBe('a b');
    expect(performance.now() - t0).toBeLessThan(500);
    expect(LEGAL_NAME_SOURCE).not.toMatch(/\(\?<[!=]/);
  });
});
