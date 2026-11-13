// Round 4 (R4w): fresh-eyes review fixes of the round-3 web code, and the round-3 leftovers (docs/round-4.md
// Part B web items). Scripted fake API (w3-kit) unless a block says "full stack".
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { createMemoryRouter, Outlet, RouterProvider, type RouteObject } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLICIES_UPDATED_AT as SERVER_POLICIES_UPDATED_AT, TERMS_VERSION as SERVER_TERMS_VERSION } from '../../server/src/config.ts';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider } from '../src/lib/auth';
import { parsePlatform, POLICIES_UPDATED_AT, resetPlatformCache, TERMS_VERSION } from '../src/lib/platform';
import { ContactPage } from '../src/pages/Contact';
import { PrivacyPage, RefundsPage, SellerTermsPage, ShippingPage, TermsPage } from '../src/pages/legal';
import { bpsPercent, DEFAULT_RULES, feeExample, formatRules } from '../src/pages/legal/rules';
import { WithdrawSheet } from '../src/pages/Wallet';
import { MePage } from '../src/pages/Me';
import { ACCOUNT_BUSY_FIX, busyFixes } from '../src/components/AccountData';
import { Statements as StatementCard, statementTotals } from '../src/components/seller/Statements';
import { lastIstMonths, monthPeriod, SellerStatements, type StatementData } from '../src/pages/seller/Statements';
import { startStack, type Stack } from './stack';
import { deferred, Fail, FakeApi, installDeadSocket, meAs, orderFx, renderAt, stubSession } from './w3-kit';
import { Fulfilment } from '../src/pages/seller/Fulfilment';
import { PackingSlips } from '../src/pages/seller/PackingSlips';
import { OrderReceipt, type ReceiptData } from '../src/pages/OrderReceipt';
import { AdminPage } from '../src/pages/admin/Admin';
import { SellerDashboard } from '../src/pages/seller/Dashboard';
import { AddressPage } from '../src/pages/AddressPage';
import { BidReadySheet } from '../src/components/live/BidReadySheet';
import { SESSION_CHECK_EVENT, setSocketFactory, type SocketLike } from '../src/lib/socket';
import type { LotState } from '../src/lib/useLiveShow';
import { ShowPage } from '../src/pages/ShowPage';
import { fail, ok, scriptedFactory, type ServerHandler } from './fake-socket';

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
});

/** Mounts routes under the real Toast + Auth providers, logged out unless a token is given. */
function mount(routes: RouteObject[], path: string, token?: string) {
  if (token) localStorage.setItem('boli.token', token);
  const router = createMemoryRouter(
    [
      {
        element: (
          <ToastProvider>
            <AuthProvider>
              <Outlet />
            </AuthProvider>
          </ToastProvider>
        ),
        children: [...routes, { path: '*', element: <div>elsewhere</div> }],
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const text = () => document.body.textContent ?? '';
const buyer = (over = {}) => meAs({ id: 'u-rohan', handle: 'rohan_hw', name: 'Rohan Iyer', sellerStatus: null, storeName: null, ...over });

// ---------------------------------------------------------------- B1: the enforced numbers on the policy pages
describe('B1: policy numbers come from GET /api/platform rules, with the bundled defaults as fallback', () => {
  const CUSTOM = {
    ...DEFAULT_RULES,
    disputeWindowHours: 72,
    shipWithinHours: 36,
    autoRefundAfterHours: 96,
    autoDeliverDays: 12,
    topupCoolingDays: 5,
    minWithdrawalPaise: 250_00,
    maxWithdrawalPaise: 50_000_00,
    antiSnipeSeconds: 8,
    standardCommissionBps: 1000,
    gstOnCommissionBps: 1800,
    tdsBps: 100,
    strikesToSuspend: 3,
    strikeWindowDays: 60,
    maxShippingFeePaise: 300_00,
    maxEvidencePhotos: 4,
    bankChangeHoldHours: 48,
  };

  it('parses rules defensively: only whole, non-negative numbers; nothing at all from an older server', () => {
    expect(parsePlatform(PLATFORM).rules).toBeUndefined();
    expect(parsePlatform({ ...PLATFORM, rules: 'x' }).rules).toBeUndefined();
    const p = parsePlatform({ ...PLATFORM, rules: { disputeWindowHours: 72, tdsBps: 0.5, shipWithinHours: -1, autoDeliverDays: '10', bogus: 3 } });
    expect(p.rules).toEqual({ disputeWindowHours: 72 });
    const r = formatRules(p.rules);
    expect(r.disputeWindowHours).toBe(72);
    expect(r.tds).toBe('0.1%'); // the malformed one falls back to the default
    expect(r.shipWithinHours).toBe(48);
  });

  it('formats basis points and works the fee example out with the server’s rounding', () => {
    expect([800, 1800, 10, 25, 0, 3000].map(bpsPercent)).toEqual(['8%', '18%', '0.1%', '0.25%', '0%', '30%']);
    expect(feeExample(DEFAULT_RULES)).toMatchObject({ commission: 80_00, gst: 14_40, tds: 1_08, net: 983_52 });
    // 10% / 18% / 1%: commission ₹100, GST ₹18, TDS ₹10.79, net ₹950.21
    expect(feeExample({ standardCommissionBps: 1000, gstOnCommissionBps: 1800, tdsBps: 100 })).toMatchObject({ commission: 100_00, gst: 18_00, tds: 10_79, net: 950_21 });
  });

  it('Terms, Refunds, Shipping and Seller Terms quote the server’s values', async () => {
    api.on('GET', '/platform', { ...PLATFORM, rules: CUSTOM });
    mount([{ path: '/legal/terms', element: <TermsPage /> }], '/legal/terms');
    await screen.findByText(/Boli Collectibles Private Limited/, { selector: 'strong' });
    expect(text()).toMatch(/the 72-hour issue window has passed/);
    expect(text()).toMatch(/A bid in the last 8 seconds puts the timer back to 8 seconds/);
    expect(text()).toMatch(/minimum ₹250, maximum ₹50,000 per\s+request/);
    expect(text()).toMatch(/Money you added in the last 5 days/);
    expect(text()).not.toMatch(/48-hour issue window/);
    cleanup();

    mount([{ path: '/legal/refunds', element: <RefundsPage /> }], '/legal/refunds');
    await waitFor(() => expect(text()).toMatch(/72 hours of delivery/));
    expect(text()).toMatch(/Sellers must ship within 36 hours of the show ending/);
    expect(text()).toMatch(/hasn’t shipped 96 hours after the deadline/);
    expect(text()).toMatch(/automatically 12 days after it\s+shipped/);
    expect(text()).toMatch(/attach up to 4 clear photos/);
    cleanup();

    mount([{ path: '/legal/shipping', element: <ShippingPage /> }], '/legal/shipping');
    await waitFor(() => expect(text()).toMatch(/at most ₹300/));
    expect(text()).toMatch(/within 36 hours of the show ending/);
    cleanup();

    mount([{ path: '/legal/seller-terms', element: <SellerTermsPage /> }], '/legal/seller-terms');
    await waitFor(() => expect(text()).toMatch(/the standard rate is 10%/));
    expect(text()).toMatch(/3 strikes in 60 days suspend your store automatically/);
    expect(text()).toMatch(/Payouts pause for 48 hours/);
    // The worked example follows the real rates instead of claiming "at 10%: commission ₹80".
    expect(text()).toMatch(/Example at 10%: a ₹1,000 lot with ₹79 shipping\. Commission ₹100, GST on it ₹18, TDS ₹10\.79 \(1% of ₹1,079\)\. You receive ₹950\.21\./);
  });

  it('an older server (no rules) keeps the bundled numbers, the example included', async () => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path: '/legal/seller-terms', element: <SellerTermsPage /> }], '/legal/seller-terms');
    await waitFor(() => expect(text()).toMatch(/Boli Collectibles Private Limited/));
    expect(text()).toMatch(/the standard rate is 8%/);
    expect(text()).toMatch(/Commission ₹80, GST on it ₹14\.40, TDS ₹1\.08 \(0\.1% of ₹1,079\)\. You receive ₹983\.52\./);
  });

  it('while the details can’t be loaded at all, the pages still render with the defaults', async () => {
    api.on('GET', '/platform', () => new Fail(500, 'SERVER_ERROR', 'down'));
    mount([{ path: '/legal/refunds', element: <RefundsPage /> }], '/legal/refunds');
    expect(await screen.findByText(/Couldn’t load our company details/)).toBeTruthy();
    expect(text()).toMatch(/report within 48 hours of delivery/i);
  });
});

// ---------------------------------------------------------------- B2: version parity with the server
describe('B2: the bundled policy version matches the server', () => {
  it('TERMS_VERSION and POLICIES_UPDATED_AT equal server/src/config.ts', () => {
    expect(TERMS_VERSION).toBe(SERVER_TERMS_VERSION);
    expect(POLICIES_UPDATED_AT).toBe(SERVER_POLICIES_UPDATED_AT);
  });
});

// ---------------------------------------------------------------- review: legal pages
describe('review: a mangled link fragment doesn’t crash a policy page', () => {
  it('/legal/privacy#%E0%A4 (a link cut mid-escape) renders the page', async () => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path: '/legal/privacy', element: <PrivacyPage />, errorElement: <div>crashed</div> }], '/legal/privacy#%E0%A4');
    expect(await screen.findByRole('heading', { name: /What we collect/ })).toBeTruthy();
    expect(screen.queryByText('crashed')).toBeNull();
  });
});

// ---------------------------------------------------------------- review: seller statements
function statementFx(month: string, over: Partial<StatementData> = {}): StatementData {
  return {
    month,
    statementNumber: `BOLI-S-${month.replace('-', '')}-SELLER`,
    seller: { legalName: 'Arjun Mehta Traders', storeName: 'Diecast Dada', gstin: '27AAAPM1234C1Z9', panMasked: 'AAAPM****C' },
    platform: { companyLegalName: 'Boli Marketplace Pvt Ltd', companyAddress: 'Koramangala, Bengaluru 560034', gstin: '29ABCDE1234F1Z5' },
    orders: [
      { orderId: 'ord11111-aaaa', completedAt: `${month}-05T20:00:00.000Z`, itemsTotalPaise: 10_000_00, shippingPaise: 79_00, refundedPaise: 0, commissionPaise: 800_00, gstPaise: 144_00, tdsPaise: 10_08, sellerNetPaise: 9_124_92 },
    ],
    totals: { itemsTotalPaise: 10_000_00, shippingPaise: 79_00, refundedPaise: 0, commissionPaise: 800_00, gstPaise: 144_00, tdsPaise: 10_08, sellerNetPaise: 9_124_92, orderCount: 1 },
    ...over,
  };
}

describe('review: seller statements', () => {
  const mountStatements = (path = '/seller/statements') => renderAt([{ path: '/seller/statements', element: <SellerStatements /> }], path);

  it('on a slow network, a late answer for the month you left never replaces the month you picked', async () => {
    stubSession(api, meAs());
    const months = lastIstMonths(12);
    const pending = new Map<string, ReturnType<typeof deferred<StatementData>>>();
    api.on('GET', '/seller/statements', (req) => {
      const m = req.query.get('month')!;
      const d = deferred<StatementData>();
      pending.set(m, d);
      return d.promise;
    });
    mountStatements();
    const picker = (await screen.findByLabelText('Statement month')) as HTMLSelectElement;
    await waitFor(() => expect(pending.has(months[0])).toBe(true));
    fireEvent.change(picker, { target: { value: months[1] } });
    await waitFor(() => expect(pending.has(months[1])).toBe(true));
    // Last month answers first, then this month's slow answer arrives.
    await act(async () => pending.get(months[1])!.resolve(statementFx(months[1])));
    await screen.findByRole('article', { name: `Monthly statement BOLI-S-${months[1].replace('-', '')}-SELLER` });
    await act(async () => pending.get(months[0])!.resolve(statementFx(months[0])));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(screen.getByRole('article', { name: `Monthly statement BOLI-S-${months[1].replace('-', '')}-SELLER` })).toBeTruthy();
    expect(screen.queryByRole('article', { name: `Monthly statement BOLI-S-${months[0].replace('-', '')}-SELLER` })).toBeNull();
    expect(screen.queryByText(/isn’t over yet/)).toBeNull();
  });

  it('this month’s tax invoice is marked provisional (its amounts still change); a past month’s is final', async () => {
    stubSession(api, meAs());
    const months = lastIstMonths(12);
    api.on('GET', '/seller/statements', (req) => statementFx(req.query.get('month')!));
    mountStatements();
    const doc = await screen.findByRole('article', { name: `Monthly statement BOLI-S-${months[0].replace('-', '')}-SELLER` });
    const invoice = within(doc).getByRole('region', { name: /Tax invoice for platform services/ });
    expect(invoice.textContent).toMatch(/Provisional/);
    expect(invoice.textContent).toMatch(/not valid as a tax invoice until/i);
    expect(invoice.textContent).not.toMatch(/Date \d/); // no invoice date in the future

    fireEvent.change(screen.getByLabelText('Statement month'), { target: { value: months[1] } });
    const past = await screen.findByRole('article', { name: `Monthly statement BOLI-S-${months[1].replace('-', '')}-SELLER` });
    const final = within(past).getByRole('region', { name: 'Tax invoice for platform services' });
    expect(final.textContent).not.toMatch(/Provisional/);
    expect(final.textContent).toMatch(/Date \d{1,2} \w{3} \d{4}/);
    expect(final.textContent).toContain(monthPeriod(months[1]));
  });
});

// ---------------------------------------------------------------- review: the Withdraw sheet
describe('review: the Withdraw sheet names the limit that actually applies', () => {
  const open = (props: { available: number; withdrawable?: number; coolingPaise?: number; nextReleaseAt?: string | null }) =>
    renderAt([{ path: '/', element: <WithdrawSheet open onClose={() => undefined} onDone={() => undefined} {...props} /> }], '/');
  const amount = () => screen.getByLabelText('Amount to withdraw in rupees');

  it('over both limits, the per-request maximum is named (not a larger amount that would be refused too)', async () => {
    stubSession(api, buyer());
    open({ available: 3_00_000_00, withdrawable: 3_00_000_00 });
    const sheet = await screen.findByRole('dialog', { name: 'Withdraw to UPI' });
    fireEvent.change(amount(), { target: { value: '350000' } });
    expect(within(sheet).getByText('You can withdraw up to ₹1,00,000 at a time')).toBeTruthy();
    fireEvent.change(amount(), { target: { value: '150000' } });
    expect(within(sheet).getByText('You can withdraw up to ₹1,00,000 at a time')).toBeTruthy();
    expect(sheet.textContent).toMatch(/You can withdraw up to ₹3,00,000\. At most ₹1,00,000 per request\./);
    fireEvent.change(amount(), { target: { value: '100000' } });
    expect(within(sheet).queryByText(/at a time/)).toBeNull();
  });

  it('uses the enforced minimum, maximum and cooling period from GET /api/platform rules', async () => {
    stubSession(api, buyer());
    api.on('GET', '/platform', { ...PLATFORM, rules: { ...DEFAULT_RULES, minWithdrawalPaise: 250_00, maxWithdrawalPaise: 50_000_00, topupCoolingDays: 5 } });
    open({ available: 80_000_00, withdrawable: 70_000_00, coolingPaise: 10_000_00, nextReleaseAt: null });
    const sheet = await screen.findByRole('dialog', { name: 'Withdraw to UPI' });
    await waitFor(() => expect(sheet.textContent).toMatch(/₹10,000 you added in the last 5 days can’t be withdrawn yet/));
    fireEvent.change(amount(), { target: { value: '60000' } });
    expect(within(sheet).getByText('You can withdraw up to ₹50,000 at a time')).toBeTruthy();
    fireEvent.change(amount(), { target: { value: '200' } });
    expect(within(sheet).getByText('The minimum withdrawal is ₹250')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Max' }));
    expect((amount() as HTMLInputElement).value).toBe('50000');
  });
});

// ---------------------------------------------------------------- B5 + review: Me for a suspended account, Delete account
function mountMe(me = buyer()) {
  stubSession(api, me);
  api.on('GET', '/me/watchlist', []);
  api.on('GET', '/me/collection', []);
  api.on('GET', '/me/following', []);
  api.on('GET', '/push/key', { enabled: false });
  return renderAt(
    [
      { path: '/me', element: <MePage /> },
      { path: '/', element: <div>home page</div> },
      { path: '/contact', element: <div>contact page</div> },
    ],
    '/me',
  );
}

describe('B5: Delete account explains suspension, and every ACCOUNT_BUSY reason has a fix-it link', () => {
  const typeAndDelete = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /Delete account/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Delete your account?' });
    fireEvent.change(within(sheet).getByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Delete my account' }));
  };

  it('403 BANNED (suspended since the page loaded): says suspended accounts can’t be deleted and links to the grievance officer', async () => {
    api.on('DELETE', '/me', new Fail(403, 'BANNED', 'Your account is suspended'));
    const router = mountMe();
    await typeAndDelete();
    const sheet = await screen.findByRole('dialog', { name: 'Your account is suspended' });
    expect(sheet.textContent).toMatch(/A suspended account can’t be deleted from the app/);
    const link = within(sheet).getByRole('link', { name: 'Contact the Grievance Officer' });
    expect(link.getAttribute('href')).toBe('/contact');
    fireEvent.click(link);
    expect(await screen.findByText('contact page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/contact');
    expect(localStorage.getItem('boli.token')).toBe('test-token'); // still signed in
  });

  it('a suspended account (GET /me banned) gets the explanation straight away, and no DELETE is sent', async () => {
    mountMe(buyer({ banned: true }));
    fireEvent.click(await screen.findByRole('button', { name: /Delete account/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Your account is suspended' });
    expect(within(sheet).getByRole('button', { name: 'Download my data' })).toBeTruthy();
    expect(api.sent('DELETE', '/me')).toHaveLength(0);
  });

  it('every reason code the server sends has a link; "contact support" messages also link to Contact; unknown codes link to Contact', () => {
    const codes = ['OPEN_ORDERS', 'ACTIVE_BIDS', 'WALLET_BALANCE', 'PENDING_WITHDRAWAL', 'OPEN_DISPUTES', 'SELLER_OPEN_ORDERS', 'SELLER_UNSETTLED', 'LIVE_SHOW', 'LAST_ADMIN'];
    expect(Object.keys(ACCOUNT_BUSY_FIX).sort()).toEqual([...codes].sort());
    for (const code of codes) expect(busyFixes({ code, message: 'x' }).length).toBeGreaterThan(0);
    expect(busyFixes({ code: 'SELLER_UNSETTLED', message: 'Your store owes ₹120 to Boli. Contact support to settle it first.' }).map((f) => f.to)).toEqual(['/contact', '/seller']);
    expect(busyFixes({ code: 'WALLET_BALANCE', message: 'Your wallet balance is −₹50 after a top-up was refunded or charged back. Add money or contact support to settle it first.' }).map((f) => f.to)).toEqual(['/contact', '/wallet']);
    expect(busyFixes({ code: 'BRAND_NEW' })).toEqual([{ to: '/contact', label: 'Contact support', text: expect.any(String) }]);
  });
});

describe('review: Me for a suspended account', () => {
  it('says the account is suspended and doesn’t ask for lists the server refuses (no three "Couldn’t load" errors)', async () => {
    mountMe(buyer({ banned: true }));
    expect(await screen.findByText('⛔ Your account is suspended')).toBeTruthy();
    expect(screen.getAllByText('Not available while your account is suspended.')).toHaveLength(3);
    expect(screen.queryByText(/Couldn’t load/)).toBeNull();
    expect(api.sent('GET', '/me/watchlist')).toHaveLength(0);
    expect(api.sent('GET', '/me/collection')).toHaveLength(0);
    expect(api.sent('GET', '/me/following')).toHaveLength(0);
  });

  it('an active account is unchanged: lists load, no suspension notice', async () => {
    mountMe(buyer({ banned: false }));
    await waitFor(() => expect(api.sent('GET', '/me/watchlist')).toHaveLength(1));
    expect(screen.queryByText('⛔ Your account is suspended')).toBeNull();
  });
});

// ---------------------------------------------------------------- B7: the Privacy Policy matches what the server does
describe('B7: the Privacy Policy says what deletion keeps and why, the export limit, and the suspended case', () => {
  it('retention after deletion, 3 exports a day, suspended accounts go through the grievance officer', async () => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path: '/legal/privacy', element: <PrivacyPage /> }], '/legal/privacy');
    const retention = await screen.findByRole('region', { name: /How long we keep it/ });
    const r = retention.textContent ?? '';
    expect(r).toMatch(/Orders, receipts, wallet and payout records are kept for 8 years after deletion, because GST and income-tax law/);
    expect(r).toMatch(/Chat messages, reviews and bid records \(including the IP address and device ID recorded with each bid\) stay/);
    expect(r).toMatch(/no longer linked to your name\s+or phone number/);
    expect(r).not.toMatch(/kept in anonymised form, not linked to your name or phone/); // untrue: each order keeps its delivery address
    const rights = screen.getByRole('region', { name: /Your rights/ }).textContent ?? '';
    expect(rights).toMatch(/up to 3 times a day/);
    expect(rights).toMatch(/A suspended account can’t be\s+deleted from the app: to ask for erasure, write to our Grievance Officer, Meera Rao \(grievance@boli\.in\)/);
  });

  it('the Terms and the Delete account sheet say the same', async () => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path: '/legal/terms', element: <TermsPage /> }], '/legal/terms');
    const s = await screen.findByRole('region', { name: /Limits, suspension and closing your account/ });
    expect(s.textContent).toMatch(/A suspended account\s+can’t be deleted from the app/);
    cleanup();
    mountMe();
    fireEvent.click(await screen.findByRole('button', { name: /Delete account/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Delete your account?' });
    expect(sheet.textContent).toMatch(/each order keeps the address it was shipped to/);
    expect(sheet.textContent).toMatch(/chat messages, reviews and bids stay, shown as “Deleted user”/);
  });
});

// ---------------------------------------------------------------- B8: no more deprecated statement keys
describe('B8: the dashboard statement card reads only the contract keys (+ payouts and fully refunded orders)', () => {
  it('ignores the round-2 key names, sums the order lines when totals are missing, keeps the two extras', () => {
    // A round-2-only payload no longer counts (the server stopped sending these keys).
    expect(statementTotals({ totals: { orders: 3, grossPaise: 30_000_00, netPaise: 27_138_00 }, lines: [{ grossPaise: 1, netPaise: 1 }] })).toEqual({
      orders: 0, gross: 0, refunded: 0, commission: 0, gst: 0, tds: 0, net: 0, payouts: null,
    });
    expect(statementTotals({
      orders: [
        { itemsTotalPaise: 1_000_00, shippingPaise: 79_00, refundedPaise: 0, commissionPaise: 80_00, gstPaise: 14_40, tdsPaise: 1_08, sellerNetPaise: 983_52 },
        { itemsTotalPaise: 500_00, shippingPaise: 0, refundedPaise: 100_00, commissionPaise: 32_00, gstPaise: 5_76, tdsPaise: 40, sellerNetPaise: 361_84 },
      ],
    })).toEqual({ orders: 2, gross: 1_479_00, refunded: 100_00, commission: 112_00, gst: 20_16, tds: 1_48, net: 1_345_36, payouts: null });
    expect(statementTotals({
      totals: { itemsTotalPaise: 1_000_00, shippingPaise: 79_00, refundedPaise: 0, commissionPaise: 80_00, gstPaise: 14_40, tdsPaise: 1_08, sellerNetPaise: 983_52, orderCount: 1, payoutsPaise: 500_00, refundedOrdersPaise: 250_00 },
    })).toEqual({ orders: 1, gross: 1_079_00, refunded: 250_00, commission: 80_00, gst: 14_40, tds: 1_08, net: 983_52, payouts: 500_00 });
  });

  it('the card shows the totals, "Refunded to buyers" and "Paid out this month" from a round-4 payload', async () => {
    stubSession(api, meAs());
    api.on('GET', '/seller/statements', (req) => ({
      month: req.query.get('month'),
      orders: [],
      totals: { itemsTotalPaise: 1_000_00, shippingPaise: 79_00, refundedPaise: 0, commissionPaise: 80_00, gstPaise: 14_40, tdsPaise: 1_08, sellerNetPaise: 983_52, orderCount: 1, payoutsPaise: 500_00, refundedOrdersPaise: 250_00 },
    }));
    renderAt([{ path: '/', element: <StatementCard /> }], '/');
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    const dl = await screen.findByLabelText(/^Statement \d{4}-\d{2}$/);
    expect(dl.textContent).toMatch(/Orders1/);
    expect(dl.textContent).toMatch(/Sales₹1,079/);
    expect(dl.textContent).toMatch(/Net earnings₹983\.52/);
    expect(dl.textContent).toMatch(/Refunded to buyers₹250/);
    expect(dl.textContent).toMatch(/Paid out this month₹500/);
  });
});

// ---------------------------------------------------------------- B9 + B4: masked addresses and receipt links in seller views
const MASKED = { name: 'Rohan Iyer', city: 'Pune', state: 'Maharashtra', pincode: '411001', masked: true };

function receiptFx(over: Partial<ReceiptData> = {}): ReceiptData {
  return {
    orderId: 'a1b2c3d4-0000-4000-8000-000000000001',
    receiptNumber: 'BOLI-R-A1B2C3D4',
    issuedAt: '2026-09-12T10:00:00.000Z',
    status: 'completed',
    platform: { companyLegalName: 'Boli Marketplace Pvt Ltd', companyAddress: 'Koramangala, Bengaluru 560034', gstin: null },
    seller: { legalName: 'Arjun Mehta Traders', storeName: 'Diecast Dada', gstin: null, address: { line1: 'Shop 4, Lamington Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400007' } },
    buyer: { name: 'Rohan Iyer', address: { line1: '12, 4th Cross', city: 'Pune', state: 'Maharashtra', pincode: '411001' } },
    items: [{ title: "Hot Wheels '67 Camaro", pricePaise: 1_000_00, kind: 'auction' }],
    itemsTotalPaise: 1_000_00,
    shippingPaise: 79_00,
    totalPaise: 1_079_00,
    refundedPaise: 0,
    paidVia: 'wallet',
    ...over,
  };
}

describe('B9: seller order views handle the minimised address (no street, no phone)', () => {
  it('Orders & shipping: a completed order with a masked address says so and never prints "undefined"', async () => {
    stubSession(api, meAs());
    const old = orderFx({ status: 'completed', shippingAddress: MASKED, sellerNetPaise: 9_100_00, commissionPaise: 800_00, gstPaise: 144_00, tdsPaise: 10_08 });
    const refunded = orderFx({ status: 'refunded', refundedPaise: 10_079_00, cancelReason: 'Out of stock', shippingAddress: { name: 'Priya', masked: true } });
    const legacy = orderFx({ status: 'completed', shippingAddress: { name: 'Meera', city: 'Delhi', state: 'Delhi', pincode: '110001' } }); // no line1 at all
    api.on('GET', '/seller/orders', [old, refunded, legacy]);
    api.on('GET', '/seller/shows', []);
    renderAt([{ path: '/seller/orders', element: <Fulfilment /> }], '/seller/orders?tab=done');
    await screen.findByText('Rohan Iyer · Pune, Maharashtra 411001');
    expect(screen.getAllByText('Full address hidden for privacy')).toHaveLength(3);
    expect(screen.getByText('Priya')).toBeTruthy();
    expect(screen.getByText('Meera · Delhi, Delhi 110001')).toBeTruthy();
    expect(text()).not.toMatch(/undefined|null/);
    expect(screen.queryByRole('button', { name: 'Copy address' })).toBeNull();
  });

  it('packing slips (all orders): a masked address prints name and place, the note, and no phone line', async () => {
    stubSession(api, meAs());
    api.on('GET', '/seller/orders', [orderFx({ status: 'completed', shippingAddress: MASKED }), orderFx({ status: 'paid' })]);
    api.on('GET', '/seller/me', { storeName: 'Diecast Dada', pickupAddress: null });
    renderAt([{ path: '/seller/orders/print', element: <PackingSlips /> }], '/seller/orders/print?all=1');
    const slips = await screen.findAllByRole('article');
    expect(slips).toHaveLength(2);
    expect(slips[0].textContent).toMatch(/Rohan IyerPune, Maharashtra 411001Full address hidden for privacy/);
    expect(slips[0].textContent).not.toMatch(/📞|undefined/);
    expect(slips[1].textContent).toMatch(/📞 9000000002/); // an order to ship keeps the full address
  });

  it('the seller’s copy of an old receipt: name and place, "Full address hidden for privacy", Back to orders & shipping', async () => {
    stubSession(api, meAs());
    api.on('GET', '/orders/:id/receipt', receiptFx({ buyer: { name: 'Rohan Iyer', address: MASKED } }));
    const router = renderAt(
      [{ path: '/orders/:id/receipt', element: <OrderReceipt /> }, { path: '/seller/orders', element: <div>orders and shipping</div> }],
      '/orders/a1b2c3d4-0000-4000-8000-000000000001/receipt?from=seller',
    );
    const doc = await screen.findByRole('article', { name: 'Order receipt BOLI-R-A1B2C3D4' });
    expect(doc.textContent).toMatch(/Billed and shipped toRohan IyerPune, Maharashtra 411001Full address hidden for privacy/);
    expect(doc.textContent).not.toMatch(/undefined/);
    fireEvent.click(screen.getByRole('button', { name: 'Back' })); // opened directly: no in-app history
    expect(await screen.findByText('orders and shipping')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/seller/orders');
  });

  it('the receipt quotes the enforced issue window', async () => {
    stubSession(api, buyer());
    api.on('GET', '/platform', { ...PLATFORM, rules: { ...DEFAULT_RULES, disputeWindowHours: 72 } });
    api.on('GET', '/orders/:id/receipt', receiptFx());
    renderAt([{ path: '/orders/:id/receipt', element: <OrderReceipt /> }], '/orders/a1b2c3d4-0000-4000-8000-000000000001/receipt');
    const doc = await screen.findByRole('article', { name: 'Order receipt BOLI-R-A1B2C3D4' });
    await waitFor(() => expect(doc.textContent).toMatch(/within 72 hours of delivery/));
    expect(doc.textContent).toMatch(/12, 4th Cross/); // the buyer's own copy is complete
    expect(doc.textContent).not.toMatch(/hidden for privacy/);
  });
});

describe('B4: receipt links from Orders & shipping and the admin order views', () => {
  it('every seller order links to its receipt (opened "from seller")', async () => {
    stubSession(api, meAs());
    const a = orderFx({ status: 'paid' });
    const b = orderFx({ status: 'packed' });
    api.on('GET', '/seller/orders', [a, b]);
    api.on('GET', '/seller/shows', []);
    renderAt([{ path: '/seller/orders', element: <Fulfilment /> }], '/seller/orders');
    const links = await screen.findAllByRole('link', { name: /Order receipt for order/ });
    expect(links.map((l) => l.getAttribute('href'))).toEqual([`/orders/${a.id}/receipt?from=seller`, `/orders/${b.id}/receipt?from=seller`]);
  });

  it('admin Orders, Late and Disputes link to the receipt (opened "from admin"); a missing receipt leads back to the console', async () => {
    const admin = meAs({ id: 'admin-1', handle: 'boli_admin', isAdmin: true, sellerStatus: null, storeName: null });
    stubSession(api, admin);
    api.on('GET', '/admin/overview', { pendingSellers: 0, liveShows: 0, openDisputes: 0, lateOrders: 0, pendingWithdrawals: 0 });
    const order = { id: 'ord12345-0000-4000-8000-000000000000', status: 'delivered', totalPaise: 1_079_00, refundedPaise: 0, buyerHandle: 'rohan_hw', storeName: 'Card Wali' };
    api.on('GET', '/admin/orders', [order]);
    api.on('GET', '/admin/orders/late', [{ ...order, status: 'paid', slaFlagged: true }]);
    api.on('GET', '/admin/disputes', [{ id: 'd1', orderId: order.id, reason: 'damaged', details: 'Creased', status: 'open', createdAt: new Date().toISOString(), totalPaise: 1_079_00, storeName: 'Card Wali', buyerHandle: 'rohan_hw' }]);
    const href = `/orders/${order.id}/receipt?from=admin`;
    for (const tab of ['orders', 'late', 'disputes']) {
      renderAt([{ path: '/admin', element: <AdminPage /> }], `/admin?tab=${tab}`);
      const link = await screen.findByRole('link', { name: /Receipt for order ord12345/ });
      expect(link.getAttribute('href')).toBe(href);
      cleanup();
    }
    api.on('GET', '/orders/:id/receipt', new Fail(404, 'NOT_FOUND', 'Order not found'));
    renderAt([{ path: '/orders/:id/receipt', element: <OrderReceipt /> }], href);
    expect(await screen.findByText('Receipt not found')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to the admin console' }).getAttribute('href')).toBe('/admin');
  });
});

// ---------------------------------------------------------------- B3: legacy sellers add their legal name
describe('B3: the seller dashboard asks a legacy seller for their legal name (PATCH /seller/me)', () => {
  const sellerMe = (over: Record<string, unknown> = {}) => ({
    status: 'approved', storeName: 'Diecast Dada', category: 'diecast', founding: false, commissionBps: 800, toShip: 0, disputes: 0, inEscrow: 0, payable: 0,
    legalName: null, ...over,
  });
  const mountDash = () => renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');

  it('shows the banner only when legalName is null (not for a name on file, not for an older server without the key)', async () => {
    stubSession(api, meAs());
    api.on('GET', '/seller/shows', []);
    api.on('GET', '/seller/me', sellerMe());
    mountDash();
    expect(await screen.findByText('Add your legal name')).toBeTruthy();
    cleanup();
    api.on('GET', '/seller/me', sellerMe({ legalName: 'Arjun Mehta Traders' }));
    mountDash();
    await screen.findByText(/Orders & shipping/);
    expect(screen.queryByText('Add your legal name')).toBeNull();
    cleanup();
    const { legalName: _drop, ...older } = sellerMe();
    api.on('GET', '/seller/me', older);
    mountDash();
    await screen.findByText(/Orders & shipping/);
    expect(screen.queryByText('Add your legal name')).toBeNull();
  });

  it('checks the name first, sends it cleaned, then the banner goes away', async () => {
    stubSession(api, meAs());
    api.on('GET', '/seller/shows', []);
    let name: string | null = null;
    api.on('GET', '/seller/me', () => sellerMe({ legalName: name }));
    api.on('PATCH', '/seller/me', (req) => {
      name = req.body.legalName;
      return { legalName: name, shippingFeePaise: null, defaultShippingFeePaise: 79_00 };
    });
    mountDash();
    const input = await screen.findByLabelText('Legal name');
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    expect(await screen.findByText('Enter your legal name (as on PAN or GST registration)')).toBeTruthy();
    expect(api.sent('PATCH', '/seller/me')).toHaveLength(0);
    fireEvent.change(input, { target: { value: '  Arjun   Mehta  Traders ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    expect(await screen.findByText(/Legal name saved/)).toBeTruthy();
    expect(api.sent('PATCH', '/seller/me')[0].body).toEqual({ legalName: 'Arjun Mehta Traders' });
    await waitFor(() => expect(screen.queryByText('Add your legal name')).toBeNull());
  });

  it('shows the server’s validation message in the field', async () => {
    stubSession(api, meAs());
    api.on('GET', '/seller/shows', []);
    api.on('GET', '/seller/me', sellerMe());
    api.on('PATCH', '/seller/me', new Fail(400, 'CONTACT_INFO', 'Phone numbers, emails and links are not allowed in your legal name.'));
    mountDash();
    fireEvent.change(await screen.findByLabelText('Legal name'), { target: { value: 'Arjun 98765 43210' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    const err = await screen.findByText('Phone numbers, emails and links are not allowed in your legal name.');
    expect(err.getAttribute('role')).toBe('alert');
    expect(screen.getByLabelText('Legal name').getAttribute('aria-describedby')).toBe(err.id);
    cleanup();
    stubSession(api, meAs());
    api.on('PATCH', '/seller/me', new Fail(400, 'VALIDATION', 'legalName: Legal name: letters, digits, spaces and . , & \' ( ) / - only'));
    mountDash();
    fireEvent.change(await screen.findByLabelText('Legal name'), { target: { value: 'Arjun' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    expect(await screen.findByText('Legal name: letters, digits, spaces and . , & \' ( ) / - only')).toBeTruthy();
  });

  it('LEGAL_NAME_LOCKED: says the name is on file and refreshes the dashboard; an older server explains it can’t be added here yet', async () => {
    stubSession(api, meAs());
    api.on('GET', '/seller/shows', []);
    let locked = false;
    api.on('GET', '/seller/me', () => sellerMe({ legalName: locked ? 'Arjun Mehta' : null }));
    api.on('PATCH', '/seller/me', () => {
      locked = true;
      return new Fail(409, 'LEGAL_NAME_LOCKED', 'Your legal name is on file. Contact support to change it.');
    });
    mountDash();
    fireEvent.change(await screen.findByLabelText('Legal name'), { target: { value: 'Arjun M' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    expect(await screen.findByText('Your legal name is on file. Contact support to change it.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Add your legal name')).toBeNull());
    cleanup();

    stubSession(api, meAs());
    api.on('GET', '/seller/me', sellerMe());
    api.on('PATCH', '/seller/me', new Fail(400, 'VALIDATION', 'Unknown field: legalName.'));
    mountDash();
    fireEvent.change(await screen.findByLabelText('Legal name'), { target: { value: 'Arjun Mehta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    expect(await screen.findByText('Adding your legal name here isn’t available yet. Contact support to add it.')).toBeTruthy();
  });

  it('a suspended legacy seller is asked too (their statements carry the name)', async () => {
    stubSession(api, meAs({ sellerStatus: 'suspended' }));
    api.on('GET', '/seller/me', sellerMe({ status: 'suspended', suspendedReason: 'Late shipping' }));
    mountDash();
    expect(await screen.findByText('⛔ Store suspended')).toBeTruthy();
    expect(screen.getByText('Add your legal name')).toBeTruthy();
  });
});

// ---------------------------------------------------------------- B6: admin: closed sellers, deleted users
describe('B6: admin shows closed sellers and deleted users (never the deleted:<id> phone)', () => {
  const asAdmin = () => {
    stubSession(api, meAs({ id: 'admin-1', handle: 'boli_admin', isAdmin: true, sellerStatus: null, storeName: null }));
    api.on('GET', '/admin/overview', { pendingSellers: 0, liveShows: 0, openDisputes: 0, lateOrders: 0, pendingWithdrawals: 0 });
  };
  const DELETED_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  it('Sellers has a Closed filter; a closed store shows its badge, "Deleted user" and no phone number', async () => {
    asAdmin();
    api.on('GET', '/admin/sellers', (req) =>
      req.query.get('status') === 'closed'
        ? [{
            userId: DELETED_ID, storeName: 'Old Cards', legalName: 'Old Cards Traders', handle: 'deleted_7c9e6679', phone: `deleted:${DELETED_ID}`, category: 'cards',
            status: 'closed', level: 'verified', founding: false, commissionBps: 800, strikes: 0, createdAt: new Date().toISOString(), pickupAddress: { city: 'Pune', state: 'Maharashtra', pincode: '411001' },
          }]
        : [],
    );
    api.on('GET', '/admin/audit', []);
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=sellers');
    fireEvent.click(await screen.findByRole('button', { name: 'Closed' }));
    await waitFor(() => expect(api.sent('GET', '/admin/sellers').at(-1)!.query.get('status')).toBe('closed'));
    expect(await screen.findByText('Old Cards')).toBeTruthy();
    expect(screen.getByText('Closed', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('Deleted user')).toBeTruthy();
    expect(screen.getByText(/Store closed: the seller deleted their account/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Manage seller' }));
    const sheet = await screen.findByRole('dialog', { name: 'Old Cards · Deleted user' });
    expect(sheet.textContent).toMatch(/account deleted/);
    expect(text()).not.toMatch(/deleted:/);
    expect(text()).not.toMatch(/\+91 deleted/);
  });

  it('Users lists a deleted account as "Deleted user" without the placeholder phone or ban/limit buttons', async () => {
    asAdmin();
    api.on('GET', '/admin/users', [
      { id: DELETED_ID, phone: `deleted:${DELETED_ID}`, handle: 'deleted_7c9e6679', name: 'Deleted user', banned: false, strikes: 0, createdAt: new Date().toISOString(), sellerStatus: null },
      { id: 'u2', phone: '9876543210', handle: 'priya_cards', name: 'Priya', banned: false, strikes: 1, createdAt: new Date().toISOString(), sellerStatus: null },
    ]);
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=users');
    expect(await screen.findByText('Deleted user')).toBeTruthy();
    expect(screen.getByText(/\+91 9876543210 · 1 strikes/)).toBeTruthy();
    expect(text()).not.toMatch(/deleted:/);
    expect(screen.getAllByRole('button', { name: /^Bid limit for/ })).toHaveLength(1); // only the real account
    expect(screen.getAllByRole('button', { name: /Ban…/ })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- integrator additions (round 4 server changes)
describe('addition: the delivery-phone change limit (PATCH /me 429) shows on the address form', () => {
  const LIMIT = 'You can change the delivery phone number 5 times a day. Try again tomorrow, or contact support.';
  const fill = (root: HTMLElement) => {
    fireEvent.change(within(root).getByLabelText('Full name'), { target: { value: 'Asha Rao' } });
    fireEvent.change(within(root).getByLabelText('Phone'), { target: { value: '9333300001' } });
    fireEvent.change(within(root).getByLabelText('House / flat, street'), { target: { value: '12 MG Road' } });
    fireEvent.change(within(root).getByLabelText('City'), { target: { value: 'Pune' } });
    fireEvent.change(within(root).getByLabelText('Pincode'), { target: { value: '411001' } });
    fireEvent.change(within(root).getByLabelText('State'), { target: { value: 'Maharashtra' } });
    fireEvent.click(within(root).getByRole('button', { name: 'Save address' }));
  };

  it('Me → Delivery address: the server’s sentence stays on the Phone field (not a toast that vanishes)', async () => {
    stubSession(api, buyer());
    api.on('PATCH', '/me', new Fail(429, 'RATE_LIMITED', LIMIT, { retryAfterSeconds: 3600 }));
    renderAt([{ path: '/me/address', element: <AddressPage /> }], '/me/address');
    fill(document.body);
    const err = await screen.findByText(LIMIT);
    expect(err.getAttribute('role')).toBe('alert');
    expect(screen.getByLabelText('Phone').getAttribute('aria-describedby')).toBe(err.id);
    expect(screen.queryByTestId('toasts-assertive')?.textContent).not.toContain(LIMIT);
  });

  it('the live room’s address step shows it the same way', async () => {
    stubSession(api, buyer({ address: null }));
    api.on('PATCH', '/me', new Fail(429, 'RATE_LIMITED', LIMIT));
    renderAt(
      [{
        path: '/show/:id',
        element: (
          <BidReadySheet open intent={{ kind: 'action', label: 'buy', needs: 'buyer' }} initial={{ funds: null, forced: [] }} lot={null} connected isHost={false}
            onBid={async () => 'ok'} onClose={() => undefined} />
        ),
      }],
      '/show/s-1',
    );
    const sheet = await screen.findByRole('dialog', { name: 'Delivery address' });
    fill(sheet);
    const err = await within(sheet).findByText(LIMIT);
    expect(within(sheet).getByLabelText('Phone').getAttribute('aria-describedby')).toBe(err.id);
  });
});

describe('addition: "Your session has ended" over the socket is treated like an HTTP 401', () => {
  /** A connected socket whose acks answer with `reply`. */
  function scriptedSocket(reply: (event: string) => unknown) {
    const handlers = new Map<string, ((...a: any[]) => void)[]>();
    const s: SocketLike & { fire: (e: string, ...a: any[]) => void; connects: number } = {
      connected: true,
      active: true,
      connects: 0,
      on(e: string, fn: (...a: any[]) => void) {
        handlers.set(e, [...(handlers.get(e) ?? []), fn]);
      },
      off() {},
      emit() {},
      timeout() {
        return { emit: (event: string, _p: unknown, cb: (err: Error | null, res?: unknown) => void) => queueMicrotask(() => cb(null, reply(event))) };
      },
      connect() {
        s.connects += 1;
        s.connected = true;
      },
      disconnect() {
        s.connected = false;
      },
      fire(e: string, ...a: any[]) {
        for (const fn of handlers.get(e) ?? []) fn(...a);
      },
    } as any;
    return s;
  }

  it('the server closing the socket (deleted, banned, logged out everywhere) re-checks the session and re-connects', async () => {
    const sock = scriptedSocket(() => ({ ok: true, data: {} }));
    setSocketFactory(() => sock);
    stubSession(api, buyer());
    renderAt([{ path: '/', element: <div>home</div> }], '/');
    expect(await screen.findByText('home')).toBeTruthy();
    await waitFor(() => expect(api.sent('GET', '/me')).toHaveLength(1));
    sock.connected = false;
    act(() => sock.fire('disconnect', 'io server disconnect'));
    await waitFor(() => expect(api.sent('GET', '/me')).toHaveLength(2));
    await waitFor(() => expect(sock.connects).toBeGreaterThan(0)); // still a valid session: re-handshaken
    // A disconnect the app made itself (or a network drop that socket.io retries) asks nothing.
    act(() => sock.fire('disconnect', 'io client disconnect'));
    act(() => sock.fire('disconnect', 'transport close'));
    await new Promise((r) => setTimeout(r, 50));
    expect(api.sent('GET', '/me')).toHaveLength(2);
  });
});

describe('addition: in a live room, LINKED_ACCOUNT and a revoked session (scripted socket)', () => {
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
  let handlers: Record<string, ServerHandler>;
  let revoked: boolean;
  beforeEach(() => {
    revoked = false;
    handlers = {
      'show:join': (_p, ack) => ack(ok({ status: 'live', pinned: null, activeLot: lotState(), viewers: 3, serverNow: Date.now(), chat: [], myBundle: null })),
      'time:sync': (p, ack) => ack(ok({ serverNow: p.t0 })),
    };
    setSocketFactory(scriptedFactory(handlers, []));
    const me = buyer({ address: { name: 'R', phone: '9000000002', line1: 'x', city: 'Pune', state: 'MH', pincode: '411001' } });
    api.on('GET', '/me', () => (revoked ? new Fail(401, 'UNAUTHENTICATED', 'Please log in') : me));
    api.on('GET', '/me/notifications', { unread: 0, items: [] });
    api.on('GET', '/wallet', { balance: 5_000_00, held: 0, available: 5_000_00 });
    api.on('GET', '/shows/:id', showDetail());
  });
  afterEach(() => setSocketFactory(null));

  async function tapBid() {
    const router = renderAt([{ path: '/show/:id', element: <ShowPage /> }, { path: '/contact', element: <div>contact page</div> }], `/show/${SHOW}`);
    const bid = await screen.findByRole('button', { name: /^Bid ₹1/ });
    await waitFor(() => expect(bid.hasAttribute('disabled')).toBe(false));
    await act(async () => new Promise((r) => setTimeout(r, 450))); // past the "price just changed" tap guard
    fireEvent.click(screen.getByRole('button', { name: /^Bid ₹1/ }));
    return router;
  }

  it('LINKED_ACCOUNT: the server’s sentence as is, with "Contact support" to /contact', async () => {
    const SENTENCE = 'You can’t bid in this show. Contact support if you think this is a mistake.';
    handlers['bid:place'] = (_p, ack) => ack(fail('LINKED_ACCOUNT', SENTENCE));
    await tapBid();
    const toastText = await screen.findByText(SENTENCE);
    const toastEl = toastText.closest('[data-toast]') as HTMLElement;
    fireEvent.click(within(toastEl).getByRole('button', { name: 'Contact support' }));
    expect(await screen.findByText('contact page')).toBeTruthy();
  });

  it('UNAUTHENTICATED "Your session has ended": the session is checked, the revoked token cleared, and the room offers Log in in place', async () => {
    handlers['bid:place'] = (_p, ack) => {
      revoked = true; // e.g. logged out everywhere from another phone
      ack(fail('UNAUTHENTICATED', 'Your session has ended. Log in again.'));
    };
    const checks = vi.fn();
    window.addEventListener(SESSION_CHECK_EVENT, checks);
    try {
      const router = await tapBid();
      await waitFor(() => expect(checks).toHaveBeenCalled());
      await waitFor(() => expect(localStorage.getItem('boli.token')).toBeNull());
      expect(await screen.findByRole('dialog', { name: 'Log in to bid' })).toBeTruthy(); // still in the room
      expect(router.state.location.pathname).toBe(`/show/${SHOW}`);
    } finally {
      window.removeEventListener(SESSION_CHECK_EVENT, checks);
    }
  });
});

// ---------------------------------------------------------------- full stack (the real server, in-process)
describe('full stack: rules, legal name, masked addresses, suspended accounts and admin against the real API', () => {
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
  const open = async (path: string, handle?: string) => {
    if (handle) localStorage.setItem('boli.token', await stack.tokenFor(handle));
    const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
    render(<RouterProvider router={router} />);
    return router;
  };
  const T = { timeout: 10_000 };
  let n = 0;
  async function newUser(over: { banned?: boolean } = {}) {
    n += 1;
    const id = randomUUID();
    const handle = `r4user_${n}_${id.slice(0, 4)}`;
    await db().query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, banned) VALUES ($1,$2,$3,'Meera Rao',TRUE,TRUE,$4)`,
      [id, `93${String(10_000_000 + n).slice(-8)}`, handle, over.banned ?? false],
    );
    return { id, handle };
  }
  const ADDRESS = { name: 'Priya Nair', phone: '9000000003', line1: '7, Lake View Road', line2: 'Near the temple', city: 'Kochi', state: 'Kerala', pincode: '682001' };
  /** An order from card_wali to priya_cards, with a captured shipping address. */
  async function order(status: string, completedDaysAgo: number | null) {
    const sellerId = await stack.userId('card_wali');
    const buyerId = await stack.userId('priya_cards');
    // One open order per show and buyer: each test order gets its own (ended) show.
    const showId = randomUUID();
    await db().query(
      `INSERT INTO shows (id, seller_id, title, description, category, scheduled_at, shipping_fee_paise, status)
       VALUES ($1,$2,'Old cards night','','trading_cards',now() - interval '40 days',7900,'ended')`,
      [showId, sellerId],
    );
    const show = { id: showId };
    const lot = (await db().query('SELECT l.id FROM lots l JOIN shows sh ON sh.id = l.show_id WHERE sh.seller_id = $1 ORDER BY l.position LIMIT 1', [sellerId])).rows[0];
    const orderId = randomUUID();
    const done = completedDaysAgo === null ? null : new Date(Date.now() - completedDaysAgo * 86_400_000).toISOString();
    await db().query(
      `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, refunded_paise, commission_bps,
                           commission_paise, gst_paise, tds_paise, seller_net_paise, completed_at, delivered_at, shipped_at, shipping_address, created_at)
       VALUES ($1,$2,$3,$4,$5,50000,7900,57900,0,800,4000,720,58,53122,$6,$6,$6,$7::jsonb,COALESCE($6::timestamptz, now()))`,
      [orderId, show.id, buyerId, sellerId, status, done, JSON.stringify(ADDRESS)],
    );
    await db().query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,'Charizard VMAX (PSA 10)',50000,'auction')`, [randomUUID(), orderId, lot.id]);
    return orderId;
  }

  /** "Order receipt BOLI-R-000042": the receipt's accessible name (round 5 B1: the serial orders.receipt_no, not the id prefix). */
  const receiptName = async (orderId: string) =>
    `Order receipt BOLI-R-${String((await db().query('SELECT receipt_no FROM orders WHERE id = $1', [orderId])).rows[0].receipt_no).padStart(6, '0')}`;

  it('B1: GET /api/platform rules equal the bundled defaults (same server defaults), and a policy page follows the server', async () => {
    const res = await fetch('/api/platform');
    const body = await res.json();
    expect(body.rules).toEqual(DEFAULT_RULES);
    expect(body.termsVersion).toBe(TERMS_VERSION);
    expect(body.policiesUpdatedAt).toBe(POLICIES_UPDATED_AT);
    // An env override reaches the page: change the enforced value on the running server.
    const rules = stack.built.ctx.config.rules;
    const before = rules.disputeWindowHours;
    rules.disputeWindowHours = 60;
    try {
      await open('/legal/refunds');
      expect(await screen.findByText(/60 hours of delivery/, undefined, T)).toBeTruthy();
    } finally {
      rules.disputeWindowHours = before;
    }
  });

  it('B3: a legacy seller adds a legal name once; it is stored, audited and then locked (409 LEGAL_NAME_LOCKED)', async () => {
    const sellerId = await stack.userId('diecast_dada');
    await db().query('UPDATE sellers SET legal_name = NULL WHERE user_id = $1', [sellerId]);
    await open('/seller', 'diecast_dada');
    const input = await screen.findByLabelText('Legal name', undefined, T);
    // The server refuses contact details in a legal name, and the page shows its sentence.
    fireEvent.change(input, { target: { value: 'Arjun 9876543210' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    const refusal = await screen.findByRole('alert', undefined, T);
    expect(refusal.textContent).toMatch(/legal name/i);
    expect((await db().query('SELECT legal_name FROM sellers WHERE user_id = $1', [sellerId])).rows[0].legal_name).toBeNull();
    fireEvent.change(input, { target: { value: '  Arjun   Mehta Traders ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save legal name' }));
    expect(await screen.findByText(/Legal name saved/, undefined, T)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Add your legal name')).toBeNull(), T);
    expect((await db().query('SELECT legal_name FROM sellers WHERE user_id = $1', [sellerId])).rows[0].legal_name).toBe('Arjun Mehta Traders');
    const again = await fetch('/api/seller/me', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${await stack.tokenFor('diecast_dada')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ legalName: 'Someone Else' }),
    });
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe('LEGAL_NAME_LOCKED');
  });

  it('B9: the seller sees an order completed 31 days ago masked (list, slip, receipt); the buyer’s and the admin’s receipts are complete', async () => {
    const orderId = await order('completed', 31);
    await open('/seller/orders?tab=done', 'card_wali');
    const note = await screen.findAllByText('Full address hidden for privacy', undefined, T);
    expect(note.length).toBeGreaterThan(0);
    expect(text()).not.toMatch(/Lake View Road|9000000003|undefined/);
    // From the order card to its receipt.
    const link = screen.getAllByRole('link', { name: `Order receipt for order ${orderId.slice(0, 8)}` })[0];
    fireEvent.click(link);
    const doc = await screen.findByRole('article', { name: await receiptName(orderId) }, T);
    expect(doc.textContent).toMatch(/Priya NairKochi, Kerala 682001Full address hidden for privacy/);
    expect(doc.textContent).not.toMatch(/Lake View Road/);
    cleanup();
    localStorage.clear();

    await open(`/orders/${orderId}/receipt`, 'priya_cards');
    const mine = await screen.findByRole('article', { name: await receiptName(orderId) }, T);
    expect(mine.textContent).toMatch(/7, Lake View Road/);
    expect(mine.textContent).not.toMatch(/hidden for privacy/);
    cleanup();
    localStorage.clear();

    await open(`/orders/${orderId}/receipt?from=admin`, 'boli_admin');
    const adminCopy = await screen.findByRole('article', { name: await receiptName(orderId) }, T);
    expect(adminCopy.textContent).toMatch(/7, Lake View Road/);
  });

  it('B9: a recent completed order keeps the full address for the seller', async () => {
    const orderId = await order('completed', 2);
    await open(`/orders/${orderId}/receipt?from=seller`, 'card_wali');
    const doc = await screen.findByRole('article', { name: await receiptName(orderId) }, T);
    expect(doc.textContent).toMatch(/7, Lake View Road/);
  });

  it('B5: a suspended account sees why on Me, and Delete account explains instead of failing (the server refuses with 403 BANNED)', async () => {
    const u = await newUser({ banned: true });
    await open('/me', u.handle);
    expect(await screen.findByText('⛔ Your account is suspended', undefined, T)).toBeTruthy();
    expect(screen.queryByText(/Couldn’t load/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Delete account/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Your account is suspended' });
    expect(within(sheet).getByRole('link', { name: 'Contact the Grievance Officer' }).getAttribute('href')).toBe('/contact');
    const res = await fetch('/api/me', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${await stack.tokenFor(u.handle)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'DELETE' }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('BANNED');
  });

  it('B6: a really deleted account shows as "Deleted user" in admin Users, with no deleted: phone', async () => {
    const u = await newUser();
    const del = await fetch('/api/me', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${await stack.tokenFor(u.handle)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'DELETE' }),
    });
    expect(del.status).toBe(200);
    await open('/admin?tab=users', 'boli_admin');
    const input = await screen.findByLabelText('Search users', undefined, T);
    fireEvent.change(input, { target: { value: `deleted_${u.id.replace(/-/g, '').slice(0, 8)}` } });
    expect(await screen.findByText('Deleted user', undefined, T)).toBeTruthy();
    expect(text()).not.toMatch(/deleted:/);
  });
});
