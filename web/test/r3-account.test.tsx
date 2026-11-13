// Round 3 (W3b): paperwork (order receipt, seller monthly statement), account data rights (export, delete),
// the up-front withdrawable amount, and the round-2 web leftovers. Scripted fake API (w3-kit) unless noted.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { createMemoryRouter, MemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast, RESUME_MIN_MS } from '../src/components/toast';
import { Field, Input, Select } from '../src/components/ui';
import { CHIP_MS, chipText, LiveReactions } from '../src/components/live/Reactions';
import type { ReactionBatch } from '../src/lib/useLiveShow';
import { istInputToDate, istInputValue, nextIstAt } from '../src/lib/format';
import { statementTotals, thisMonth } from '../src/components/seller/Statements';
import { ratesOf } from '../src/pages/seller/Statements';
import { startStack, type Stack } from './stack';
import { acct, postTxn } from '../../server/src/services/ledger.ts';
import { OrderReceipt, type ReceiptData } from '../src/pages/OrderReceipt';
import { OrderDetail } from '../src/pages/OrderDetail';
import { lastIstMonths, istMonth, monthLabel, monthPeriod, SellerStatements, type StatementData } from '../src/pages/seller/Statements';
import { SellerDashboard } from '../src/pages/seller/Dashboard';
import { MePage } from '../src/pages/Me';
import { LEGAL_LINKS, resetPlatformCache } from '../src/lib/platform';
import { WalletPage, releasePhrase } from '../src/pages/Wallet';
import { dateIst, inr } from '../src/components/PrintDoc';
import { exportFileName } from '../src/components/AccountData';
import { Fail, FakeApi, installDeadSocket, meAs, orderFx, renderAt, stubSession } from './w3-kit';

let api: FakeApi;

beforeEach(() => {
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

const buyer = (over = {}) => meAs({ id: 'u-rohan', handle: 'rohan_hw', name: 'Rohan Iyer', sellerStatus: null, storeName: null, ...over });
const ORDER_ID = 'a1b2c3d4-0000-4000-8000-000000000001';

function receiptFx(over: Partial<ReceiptData> = {}): ReceiptData {
  return {
    orderId: ORDER_ID,
    receiptNumber: 'BOLI-R-A1B2C3D4',
    issuedAt: '2026-11-12T18:45:00.000Z', // 13 Nov 2026, 00:15 IST: the IST date differs from the UTC one
    status: 'delivered',
    platform: { companyLegalName: 'Boli Marketplace Pvt Ltd', companyAddress: '2nd Floor, 80 Feet Road, Koramangala, Bengaluru 560034', gstin: '29ABCDE1234F1Z5' },
    seller: {
      legalName: 'Arjun Mehta Traders',
      storeName: 'Diecast Dada',
      gstin: '27AAAPM1234C1Z9',
      address: { line1: 'Shop 4, Lamington Road', line2: 'Grant Road East', city: 'Mumbai', state: 'Maharashtra', pincode: '400007' },
    },
    buyer: { name: 'Rohan Iyer', address: { line1: '12, 4th Cross', city: 'Pune', state: 'Maharashtra', pincode: '411001' } },
    items: [
      { title: "Hot Wheels '67 Camaro Super Treasure Hunt", pricePaise: 1_23_456_00, kind: 'auction' },
      { title: 'Pokémon Charizard holo', pricePaise: 2_500_50, kind: 'buy_now' },
    ],
    itemsTotalPaise: 1_25_956_50,
    shippingPaise: 79_00,
    totalPaise: 1_26_035_50,
    refundedPaise: 0,
    paidVia: 'wallet',
    ...over,
  };
}

// ---------------------------------------------------------------- formatting helpers
describe('paperwork formatting', () => {
  it('money always has two decimals and Indian grouping; dates are India dates', () => {
    expect(inr(1_23_456_00)).toBe('₹1,23,456.00');
    expect(inr(2_500_50)).toBe('₹2,500.50');
    expect(inr(-79_00)).toBe('−₹79.00');
    expect(inr(0)).toBe('₹0.00');
    expect(dateIst('2026-11-12T18:45:00.000Z')).toBe('13 Nov 2026');
    expect(dateIst(null)).toBe('');
    expect(dateIst('nonsense')).toBe('');
  });

  it('statement months follow India time, across the month and year boundary', () => {
    // 31 Oct 2026, 19:00 UTC is already 1 Nov in India.
    expect(istMonth(Date.parse('2026-10-31T19:00:00Z'))).toBe('2026-11');
    expect(istMonth(Date.parse('2026-10-31T18:00:00Z'))).toBe('2026-10');
    const months = lastIstMonths(12, Date.parse('2026-02-10T12:00:00Z'));
    expect(months).toHaveLength(12);
    expect(months.slice(0, 3)).toEqual(['2026-02', '2026-01', '2025-12']);
    expect(months[11]).toBe('2025-03');
    expect(monthLabel('2026-11')).toBe('November 2026');
    expect(monthPeriod('2026-02')).toBe('1 Feb 2026 – 28 Feb 2026');
    expect(monthPeriod('2028-02')).toBe('1 Feb 2028 – 29 Feb 2028');
  });
});

// ---------------------------------------------------------------- order receipt
describe('order receipt (/orders/:id/receipt)', () => {
  const mount = () => renderAt([{ path: '/orders/:id/receipt', element: <OrderReceipt /> }, { path: '/orders/:id', element: <div>order page</div> }], `/orders/${ORDER_ID}/receipt`);

  it('looks like a real document: parties, items, totals in rupees, IST date, the "not a tax invoice" note, and Print', async () => {
    stubSession(api, buyer());
    api.on('GET', '/orders/:id/receipt', (req) => (req.params.id === ORDER_ID ? receiptFx() : new Fail(404, 'NOT_FOUND', 'Order not found')));
    const print = vi.fn();
    window.print = print;
    mount();
    const doc = await screen.findByRole('article', { name: 'Order receipt BOLI-R-A1B2C3D4' });
    const d = within(doc);
    expect(d.getByText('Boli Marketplace Pvt Ltd')).toBeTruthy();
    expect(d.getByText('29ABCDE1234F1Z5')).toBeTruthy();
    // Seller: legal name, store, full pickup address and GSTIN.
    expect(d.getByText('Arjun Mehta Traders')).toBeTruthy();
    expect(d.getByText('Store on Boli: Diecast Dada')).toBeTruthy();
    expect(d.getByText('Mumbai, Maharashtra 400007')).toBeTruthy();
    expect(d.getByText('27AAAPM1234C1Z9')).toBeTruthy();
    // Buyer.
    expect(d.getByText('Pune, Maharashtra 411001')).toBeTruthy();
    // Items and totals.
    const rows = d.getAllByRole('row').map((r) => r.textContent);
    expect(rows).toContain("1Hot Wheels '67 Camaro Super Treasure HuntAuction win₹1,23,456.00");
    expect(rows).toContain('2Pokémon Charizard holoBuy Now₹2,500.50');
    expect(rows).toContain('Items total₹1,25,956.50');
    expect(rows).toContain('Shipping (once per show)₹79.00');
    expect(rows).toContain('Total paid₹1,26,035.50');
    expect(rows.some((r) => r?.startsWith('Refunded'))).toBe(false);
    // Dates are India dates (the payment was at 00:15 IST on 13 Nov).
    expect(d.getAllByText(/13 Nov 2026/).length).toBeGreaterThan(0);
    expect(d.getByText('Paid · delivered')).toBeTruthy();
    expect(doc.textContent).toMatch(/This is an order receipt, not a tax invoice\./);
    expect(doc.textContent).toMatch(/registered for GST and issues their own tax invoice/);
    // No phone numbers anywhere.
    expect(doc.textContent).not.toMatch(/\b[6-9]\d{9}\b/);
    // The toolbar never prints; the page carries print CSS.
    const bar = screen.getByRole('banner');
    expect(bar.hasAttribute('data-noprint')).toBe(true);
    expect(document.querySelector('style')?.textContent).toMatch(/@media print/);
    expect(document.title).toBe('Order receipt · Boli');
    fireEvent.click(within(bar).getByRole('button', { name: /Print/ }));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('shows refunds and the net paid, and "partly refunded" in the status', async () => {
    stubSession(api, buyer());
    api.on('GET', '/orders/:id/receipt', receiptFx({ status: 'completed', refundedPaise: 2_500_50, seller: { ...receiptFx().seller, gstin: null } }));
    mount();
    const doc = await screen.findByRole('article', { name: /Order receipt/ });
    const rows = within(doc).getAllByRole('row').map((r) => r.textContent);
    expect(rows).toContain('Refunded to Boli wallet−₹2,500.50');
    expect(rows).toContain('Net paid₹1,23,535.00');
    expect(within(doc).getByText('Paid · completed · partly refunded')).toBeTruthy();
    expect(doc.textContent).toMatch(/If the seller is registered for GST, they issue their own tax invoice/);
  });

  it('someone else’s order (404) says "not found"; a failure offers Try again; nothing crashes', async () => {
    stubSession(api, buyer());
    api.on('GET', '/orders/:id/receipt', new Fail(404, 'NOT_FOUND', 'Order not found'));
    mount();
    expect(await screen.findByText('Receipt not found')).toBeTruthy();
    expect((screen.getByRole('button', { name: /Print/ }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    let calls = 0;
    api.on('GET', '/orders/:id/receipt', () => (++calls === 1 ? new Fail(503, 'UNAVAILABLE', 'down') : receiptFx()));
    mount();
    expect(await screen.findByText('Couldn’t load this receipt')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('article', { name: /Order receipt/ })).toBeTruthy();
  });

  it('a body that isn’t a receipt (old server) gives a friendly error, not a crash', async () => {
    stubSession(api, buyer());
    api.on('GET', '/orders/:id/receipt', { ok: true });
    mount();
    expect(await screen.findByText('Couldn’t load this receipt')).toBeTruthy();
    expect(screen.getByText(/couldn’t be read/)).toBeTruthy();
  });

  it('the order page links to the receipt', async () => {
    stubSession(api, buyer());
    const o = orderFx({ status: 'shipped' });
    api.on('GET', '/orders/:id', o);
    renderAt([{ path: '/orders/:id', element: <OrderDetail /> }], `/orders/${o.id}`);
    const link = await screen.findByRole('link', { name: /Order receipt/ });
    expect(link.getAttribute('href')).toBe(`/orders/${o.id}/receipt`);
  });
});

// ---------------------------------------------------------------- seller statements
function statementFx(month: string, over: Partial<StatementData> = {}): StatementData {
  return {
    month,
    statementNumber: `BOLI-S-${month.replace('-', '')}-SELLER`,
    seller: { legalName: 'Arjun Mehta Traders', storeName: 'Diecast Dada', gstin: '27AAAPM1234C1Z9', panMasked: 'AAAPM****C' },
    platform: { companyLegalName: 'Boli Marketplace Pvt Ltd', companyAddress: 'Koramangala, Bengaluru 560034', gstin: '29ABCDE1234F1Z5' },
    orders: [
      { orderId: 'ord11111-aaaa', completedAt: `${month}-05T20:00:00.000Z`, itemsTotalPaise: 10_000_00, shippingPaise: 79_00, refundedPaise: 0, commissionPaise: 800_00, gstPaise: 144_00, tdsPaise: 10_08, sellerNetPaise: 9_124_92 },
      { orderId: 'ord22222-bbbb', completedAt: `${month}-09T10:00:00.000Z`, itemsTotalPaise: 2_000_00, shippingPaise: 0, refundedPaise: 500_00, commissionPaise: 120_00, gstPaise: 21_60, tdsPaise: 1_50, sellerNetPaise: 1_356_90 },
    ],
    totals: { itemsTotalPaise: 12_000_00, shippingPaise: 79_00, refundedPaise: 500_00, commissionPaise: 920_00, gstPaise: 165_60, tdsPaise: 11_58, sellerNetPaise: 10_481_82, orderCount: 2 },
    ...over,
  };
}

describe('seller monthly statement (/seller/statements)', () => {
  const seller = () => meAs();
  const mount = (path = '/seller/statements') => renderAt([{ path: '/seller/statements', element: <SellerStatements /> }], path);

  it('picks from the last 12 India-time months, loads the chosen one, and prints a statement with totals and the tax invoice', async () => {
    stubSession(api, seller());
    api.on('GET', '/seller/statements', (req) => statementFx(req.query.get('month')!));
    const print = vi.fn();
    window.print = print;
    const router = mount();
    const months = lastIstMonths(12);
    const picker = (await screen.findByLabelText('Statement month')) as HTMLSelectElement;
    expect([...picker.options].map((o) => o.value)).toEqual(months);
    expect(picker.value).toBe(months[0]);
    expect(picker.options[0].textContent).toBe(`${monthLabel(months[0])} (this month)`);
    await screen.findByRole('article', { name: `Monthly statement BOLI-S-${months[0].replace('-', '')}-SELLER` });
    expect(api.sent('GET', '/seller/statements')[0].query.get('month')).toBe(months[0]);
    // The current month is provisional.
    expect(screen.getByText(/isn’t over yet/)).toBeTruthy();

    fireEvent.change(picker, { target: { value: months[1] } });
    const doc = await screen.findByRole('article', { name: `Monthly statement BOLI-S-${months[1].replace('-', '')}-SELLER` });
    expect(router.state.location.search).toBe(`?month=${months[1]}`);
    expect(screen.queryByText(/isn’t over yet/)).toBeNull();
    const d = within(doc);
    expect(d.getByText('AAAPM****C')).toBeTruthy();
    expect(d.getByText(monthPeriod(months[1]))).toBeTruthy();
    // Summary adds up to the net payout.
    const rows = d.getAllByRole('row').map((r) => r.textContent);
    expect(rows).toContain('Sales (items + shipping)₹12,079.00');
    expect(rows).toContain('Less: refunds to buyers−₹500.00');
    expect(rows).toContain('Less: Boli commission−₹920.00');
    expect(rows).toContain('Less: GST @ 18% on commission−₹165.60');
    expect(rows).toContain('Less: TDS @ 0.1% under section 194-O−₹11.58');
    expect(rows).toContain('Net payout to you₹10,481.82');
    // Order lines and the totals row.
    expect(rows).toContain('#ord22222' + dateIst(`${months[1]}-09T10:00:00.000Z`) + '₹2,000.00₹0.00−₹500.00−₹120.00−₹21.60−₹1.50₹1,356.90');
    expect(rows).toContain('Total · 2 orders₹12,000.00₹79.00−₹500.00−₹920.00−₹165.60−₹11.58₹10,481.82');
    // Tax invoice for platform services: commission + 18% GST, with the platform GSTIN.
    const invoice = d.getByRole('region', { name: 'Tax invoice for platform services' });
    expect(within(invoice).getByText('29ABCDE1234F1Z5')).toBeTruthy();
    expect(within(invoice).getByRole('columnheader', { name: 'GST @ 18%' })).toBeTruthy();
    expect(within(invoice).getAllByRole('row').map((r) => r.textContent)).toContain(`Marketplace commission, 2 orders, ${monthPeriod(months[1])}₹920.00₹165.60₹1,085.60`);
    fireEvent.click(screen.getByRole('button', { name: /Print/ }));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('leaves the platform GSTIN out when it is not configured, and says so when no fee was charged', async () => {
    stubSession(api, seller());
    const months = lastIstMonths(12);
    api.on('GET', '/seller/statements', (req) => {
      const m = req.query.get('month')!;
      if (m === months[2]) {
        return statementFx(m, {
          orders: [],
          totals: { itemsTotalPaise: 0, shippingPaise: 0, refundedPaise: 0, commissionPaise: 0, gstPaise: 0, tdsPaise: 0, sellerNetPaise: 0, orderCount: 0 },
        });
      }
      return statementFx(m, { platform: { companyLegalName: 'Boli Marketplace', companyAddress: 'Registered address not configured', gstin: null } });
    });
    mount(`/seller/statements?month=${months[1]}`);
    const doc = await screen.findByRole('article', { name: /Monthly statement/ });
    const invoice = within(doc).getByRole('region', { name: 'Tax invoice for platform services' });
    expect(invoice.textContent).not.toMatch(/GSTIN\s*29/);
    expect(within(invoice).getByText('Boli Marketplace')).toBeTruthy();
    expect(doc.textContent).not.toMatch(/29ABCDE/);

    fireEvent.change(screen.getByLabelText('Statement month'), { target: { value: months[2] } });
    expect(await screen.findByText(`No orders were released from escrow in ${monthLabel(months[2])}.`)).toBeTruthy();
    expect(screen.getByText(/so there is no tax invoice/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Tax invoice for platform services' })).toBeNull();
  });

  it('an unknown ?month falls back to this month; a refusal shows a friendly error with Try again', async () => {
    stubSession(api, seller());
    let calls = 0;
    api.on('GET', '/seller/statements', (req) =>
      ++calls === 1 ? new Fail(400, 'VALIDATION', 'month: Pick a month that has started') : statementFx(req.query.get('month')!),
    );
    mount('/seller/statements?month=2099-01');
    expect(await screen.findByText('Couldn’t load this statement')).toBeTruthy();
    expect(screen.getByText('Pick a month that has started')).toBeTruthy();
    expect(api.sent('GET', '/seller/statements')[0].query.get('month')).toBe(istMonth());
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('article', { name: /Monthly statement/ })).toBeTruthy();
  });

  it('the seller dashboard links to the statements', async () => {
    stubSession(api, seller());
    api.on('GET', '/seller/me', { status: 'approved', storeName: 'Diecast Dada', category: 'diecast', founding: false, commissionBps: 800, toShip: 0, disputes: 0, inEscrow: 0, payable: 0 });
    api.on('GET', '/seller/shows', []);
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    const link = await screen.findByRole('link', { name: /Monthly statements/ });
    expect(link.getAttribute('href')).toBe('/seller/statements');
  });
});

// ---------------------------------------------------------------- Me: legal, export, delete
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
      { path: '/wallet', element: <div>wallet page</div> },
      { path: '/seller/orders', element: <div>seller orders page</div> },
    ],
    '/me',
  );
}

describe('Me: about & legal', () => {
  it('lists every policy page and contact', async () => {
    mountMe();
    const heading = await screen.findByRole('heading', { name: 'About & legal' });
    const section = heading.closest('section')!;
    const links = within(section).getAllByRole('link').map((a) => [a.getAttribute('href'), a.textContent]);
    expect(links.map(([h]) => h)).toEqual(['/legal/terms', '/legal/privacy', '/legal/refunds', '/legal/shipping', '/legal/seller-terms', '/legal/prohibited-items', '/contact']);
    expect(LEGAL_LINKS).toHaveLength(7);
    expect(links[1][1]).toMatch(/Privacy Policy/);
    expect(links[6][1]).toMatch(/Contact & Grievances/);
  });
});

describe('Me: download my data (GET /me/export)', () => {
  it('saves the export as boli-data-<handle>.json', async () => {
    const created: Blob[] = [];
    (URL as any).createObjectURL = vi.fn((b: Blob) => (created.push(b), 'blob:boli/1'));
    (URL as any).revokeObjectURL = vi.fn();
    let saved: HTMLAnchorElement | null = null;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved = this;
    });
    const exported = { profile: { handle: 'rohan_hw' }, orders: [], bids: [] };
    mountMe();
    api.on('GET', '/me/export', exported);
    fireEvent.click(await screen.findByRole('button', { name: /Download my data/ }));
    expect(await screen.findByText('Your data is downloading')).toBeTruthy();
    expect(saved!.download).toBe('boli-data-rohan_hw.json');
    expect(saved!.href).toBe('blob:boli/1');
    expect(JSON.parse(await created[0].text())).toEqual(exported);
    expect(created[0].type).toBe('application/json');
    expect(exportFileName('a/b c')).toBe('boli-data-a_b_c.json');
  });

  it('the daily limit (429) and a server without the export (404) are explained, not crashed on', async () => {
    (URL as any).createObjectURL = vi.fn(() => 'blob:x');
    mountMe();
    api.on('GET', '/me/export', new Fail(429, 'RATE_LIMITED', 'You can download your data 3 times a day. Try again tomorrow.'));
    fireEvent.click(await screen.findByRole('button', { name: /Download my data/ }));
    expect(await screen.findByText('You can download your data 3 times a day. Try again tomorrow.')).toBeTruthy();
    api.on('GET', '/me/export', new Fail(404, 'NOT_FOUND', 'No such endpoint'));
    await waitFor(() => expect((screen.getByRole('button', { name: /Download my data/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /Download my data/ }));
    expect(await screen.findByText('Downloading your data isn’t available yet. Please try again later.')).toBeTruthy();
  });
});

describe('Me: delete account (DELETE /me)', () => {
  const openSheet = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /Delete account/ }));
    return screen.findByRole('dialog', { name: 'Delete your account?' });
  };

  it('needs DELETE typed; on success logs out, goes home and says so', async () => {
    api.on('DELETE', '/me', (req) => (req.body?.confirm === 'DELETE' ? { deleted: true } : new Fail(400, 'VALIDATION', 'confirm: Required')));
    const router = mountMe();
    const sheet = await openSheet();
    expect(sheet.textContent).toMatch(/kept for 8 years, as Indian tax law requires/); // round 4 (B7): says what stays and why
    const go = within(sheet).getByRole('button', { name: 'Delete my account' }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    const input = within(sheet).getByLabelText('Type DELETE to confirm');
    fireEvent.change(input, { target: { value: 'DELE' } });
    expect(go.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'delete ' } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    expect(await screen.findByText('Your account has been deleted. Thank you for using Boli.')).toBeTruthy();
    expect(await screen.findByText('home page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/');
    expect(localStorage.getItem('boli.token')).toBeNull();
    const sent = api.sent('DELETE', '/me');
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual({ confirm: 'DELETE' });
  });

  it('ACCOUNT_BUSY: a checklist of what to finish, each with a link that fixes it; Check again retries', async () => {
    let tries = 0;
    api.on('DELETE', '/me', () => {
      tries += 1;
      if (tries === 1) {
        return new Fail(409, 'ACCOUNT_BUSY', 'Finish these first', {
          reasons: [
            { code: 'WALLET_BALANCE', message: '₹1,200 is still in your wallet.' },
            { code: 'SELLER_OPEN_ORDERS', message: '2 orders from your store are waiting to ship.' },
            { code: 'SOMETHING_NEW', message: 'A new kind of open item.' },
          ],
        });
      }
      return new Fail(409, 'ACCOUNT_BUSY', 'Finish these first', { reasons: [{ code: 'WALLET_BALANCE', message: '₹1,200 is still in your wallet.' }] });
    });
    const router = mountMe(buyer({ sellerStatus: 'approved', storeName: 'Rohan Cards' }));
    const sheet = await openSheet();
    fireEvent.change(within(sheet).getByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Delete my account' }));
    const busy = await screen.findByRole('dialog', { name: 'Finish these first' });
    const items = within(within(busy).getByRole('list', { name: /What to finish/ })).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toMatch(/₹1,200 is still in your wallet\./);
    expect(within(items[0]).getByRole('link', { name: /Withdraw my balance/ }).getAttribute('href')).toBe('/wallet');
    expect(within(items[1]).getByRole('link', { name: /Ship my orders/ }).getAttribute('href')).toBe('/seller/orders');
    // An unknown reason still shows; round 4 (B5): every reason has a fix-it link, here Contact support.
    expect(within(items[2]).getByRole('link', { name: /Contact support/ }).getAttribute('href')).toBe('/contact');
    fireEvent.click(within(busy).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(within(screen.getByRole('dialog', { name: 'Finish these first' })).getAllByRole('listitem')).toHaveLength(1));
    expect(tries).toBe(2);
    fireEvent.click(screen.getByRole('link', { name: /Withdraw my balance/ }));
    expect(await screen.findByText('wallet page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/wallet');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(localStorage.getItem('boli.token')).toBe('test-token'); // still logged in
  });

  it('a server without deletion yet (404) or a network failure is explained in the sheet', async () => {
    api.on('DELETE', '/me', new Fail(404, 'NOT_FOUND', 'No such endpoint'));
    mountMe();
    const sheet = await openSheet();
    fireEvent.change(within(sheet).getByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Delete my account' }));
    expect(await within(sheet).findByText('Deleting your account isn’t available yet. Please try again later.')).toBeTruthy();
    expect(localStorage.getItem('boli.token')).toBe('test-token');
  });
});

// ---------------------------------------------------------------- wallet: withdrawable up front
describe('wallet: the withdrawable amount up front (contract 7)', () => {
  it('pre-fills and caps the sheet at withdrawablePaise and explains the cooling money before any refusal', async () => {
    const release = new Date(Date.now() + 3 * 86_400_000).toISOString();
    stubSession(api, buyer());
    api.on('GET', '/wallet', { balance: 5_000_00, held: 0, available: 5_000_00, withdrawablePaise: 1_500_00, coolingPaise: 3_500_00, nextReleaseAt: release, provider: 'dev', holds: [], history: [] });
    api.on('GET', '/wallet/withdrawals', []);
    api.on('POST', '/wallet/withdrawals', (req) => ({ id: 'w-1', amountPaise: req.body.amountPaise, upiId: req.body.upiId, status: 'pending' }));
    renderAt([{ path: '/wallet', element: <WalletPage /> }], '/wallet');
    expect(await screen.findByText('₹1,500 can be withdrawn now')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Withdraw to UPI/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Withdraw to UPI' });
    expect(within(sheet).getByText(/Up to ₹1,500 can be withdrawn now\./)).toBeTruthy();
    expect(sheet.textContent).toContain(`₹3,500 you added in the last 7 days can’t be withdrawn yet`);
    expect(sheet.textContent).toContain(`More becomes available ${releasePhrase(release)}.`);
    const amount = within(sheet).getByLabelText('Amount to withdraw in rupees') as HTMLInputElement;
    expect(amount.value).toBe('1500');
    fireEvent.change(amount, { target: { value: '5000' } });
    expect(within(sheet).getByText('You can withdraw up to ₹1,500 right now')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Max' }));
    expect(amount.value).toBe('1500');
    fireEvent.change(within(sheet).getByPlaceholderText('name@okaxis'), { target: { value: 'rohan@okaxis' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw ₹1,500' }));
    await waitFor(() => expect(api.sent('POST', '/wallet/withdrawals')).toHaveLength(1));
    expect(api.sent('POST', '/wallet/withdrawals')[0].body).toEqual({ amountPaise: 1_500_00, upiId: 'rohan@okaxis' });
  });

  it('when everything is cooling, says so instead of offering an amount; an older server (no fields) works as before', async () => {
    stubSession(api, buyer());
    api.on('GET', '/wallet', { balance: 2_000_00, held: 0, available: 2_000_00, withdrawablePaise: 0, coolingPaise: 2_000_00, nextReleaseAt: null, provider: 'dev', holds: [], history: [] });
    api.on('GET', '/wallet/withdrawals', []);
    renderAt([{ path: '/wallet', element: <WalletPage /> }], '/wallet');
    fireEvent.click(await screen.findByRole('button', { name: /Withdraw to UPI/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Withdraw to UPI' });
    expect(within(sheet).getByText(/Nothing can be withdrawn at the moment\./)).toBeTruthy();
    expect((within(sheet).getByLabelText('Amount to withdraw in rupees') as HTMLInputElement).value).toBe('');
    cleanup();

    stubSession(api, buyer());
    api.on('GET', '/wallet', { balance: 2_000_00, held: 0, available: 2_000_00, provider: 'dev', holds: [], history: [] });
    renderAt([{ path: '/wallet', element: <WalletPage /> }], '/wallet');
    fireEvent.click(await screen.findByRole('button', { name: /Withdraw to UPI/ }));
    const sheet2 = await screen.findByRole('dialog', { name: 'Withdraw to UPI' });
    expect(within(sheet2).getByText(/You can withdraw up to ₹2,000\./)).toBeTruthy();
    expect((within(sheet2).getByLabelText('Amount to withdraw in rupees') as HTMLInputElement).value).toBe('2000');
    expect(sheet2.textContent).not.toMatch(/can’t be withdrawn yet/);
  });

  it('describes the release time in words that fit a sentence', () => {
    expect(releasePhrase(null)).toBe('');
    expect(releasePhrase(new Date(Date.now() + 10 * 60_000).toISOString())).toMatch(/^in \d+ min$/);
    expect(releasePhrase(new Date(Date.now() + 40 * 86_400_000).toISOString())).toMatch(/^on \w{3}, \d{1,2} \w{3}, /);
  });
});


// ---------------------------------------------------------------- round-2 leftovers
function Pusher({ tone, text, action }: { tone: 'info' | 'good' | 'bad'; text: string; action?: boolean }) {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast({ text, tone, action: action ? { label: 'View', onClick: () => undefined } : undefined })}>
      push {text}
    </button>
  );
}
const mountToasts = (ui: React.ReactNode) =>
  render(
    <MemoryRouter>
      <ToastProvider>{ui}</ToastProvider>
    </MemoryRouter>,
  );

describe('toasts: announced once, and they wait while you read them', () => {
  it('each toast sits in exactly one always-present live region (errors assertive), with no role of its own', () => {
    mountToasts(
      <>
        <Pusher tone="bad" text="Payment failed" />
        <Pusher tone="good" text="Saved" />
      </>,
    );
    const assertive = screen.getByTestId('toasts-assertive');
    const polite = screen.getByTestId('toasts-polite');
    expect(assertive.getAttribute('aria-live')).toBe('assertive');
    expect(polite.getAttribute('aria-live')).toBe('polite');
    fireEvent.click(screen.getByRole('button', { name: 'push Payment failed' }));
    fireEvent.click(screen.getByRole('button', { name: 'push Saved' }));
    const bad = screen.getByText('Payment failed').closest('[data-toast]')!;
    const good = screen.getByText('Saved').closest('[data-toast]')!;
    expect(assertive.contains(bad)).toBe(true);
    expect(polite.contains(good)).toBe(true);
    for (const t of [bad, good]) {
      expect(t.getAttribute('role')).toBeNull();
      // Only one live region on the way up: no nested announcements.
      let live = 0;
      for (let el: Element | null = t; el; el = el.parentElement) if (el.hasAttribute('aria-live') || /^(alert|status)$/.test(el.getAttribute('role') ?? '')) live++;
      expect(live).toBe(1);
    }
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('pauses while hovered or while its button has focus, then leaves at least 2 s', () => {
    vi.useFakeTimers();
    mountToasts(<Pusher tone="info" text="Show starts soon" action />);
    fireEvent.click(screen.getByRole('button', { name: 'push Show starts soon' }));
    const toast = () => screen.queryByText('Show starts soon');
    act(() => vi.advanceTimersByTime(4000));
    const el = toast()!.closest('[data-toast]')!;
    fireEvent.mouseEnter(el);
    act(() => vi.advanceTimersByTime(60_000));
    expect(toast()).toBeTruthy();
    fireEvent.mouseLeave(el);
    act(() => vi.advanceTimersByTime(RESUME_MIN_MS - 10)); // 1 s was left: it gets the 2 s minimum
    expect(toast()).toBeTruthy();
    // Keyboard focus on the action pauses it too; moving focus away resumes.
    const view = screen.getByRole('button', { name: 'View' });
    fireEvent.focus(view);
    act(() => vi.advanceTimersByTime(60_000));
    expect(toast()).toBeTruthy();
    fireEvent.blur(view);
    act(() => vi.advanceTimersByTime(RESUME_MIN_MS + 10));
    expect(toast()).toBeNull();
  });

  it('without hover or focus it still goes away on time', () => {
    vi.useFakeTimers();
    mountToasts(<Pusher tone="good" text="Copied" />);
    fireEvent.click(screen.getByRole('button', { name: 'push Copied' }));
    act(() => vi.advanceTimersByTime(3100));
    expect(screen.queryByText('Copied')).toBeNull();
  });
});

describe('form fields: hints and errors are descriptions, not part of the name', () => {
  it('links the hint, then the error, with aria-describedby; the label is just the label', () => {
    const { rerender } = render(
      <Field label="UPI ID" hint="The ID you use in GPay">
        <Input aria-describedby="extra" />
      </Field>,
    );
    const input = screen.getByLabelText('UPI ID');
    const ids = (input.getAttribute('aria-describedby') ?? '').split(' ');
    expect(ids[0]).toBe('extra');
    expect(document.getElementById(ids[1])?.textContent).toBe('The ID you use in GPay');
    expect(input.closest('label')!.textContent).toBe('UPI ID');

    rerender(
      <Field label="UPI ID" hint="The ID you use in GPay" error="Enter your UPI ID, e.g. name@okaxis">
        <Input />
      </Field>,
    );
    const described = document.getElementById(screen.getByLabelText('UPI ID').getAttribute('aria-describedby')!)!;
    expect(described.textContent).toBe('Enter your UPI ID, e.g. name@okaxis');
    expect(described.getAttribute('role')).toBe('alert');
    expect(screen.queryByText('The ID you use in GPay')).toBeNull();

    rerender(
      <Field label="State">
        <Select>
          <option>Kerala</option>
        </Select>
      </Field>,
    );
    expect(screen.getByLabelText('State').hasAttribute('aria-describedby')).toBe(false);
  });
});

describe('reactions with "reduce motion" on: a static count chip instead of floats', () => {
  const setReduced = (on: boolean) => {
    window.matchMedia = ((q: string) => ({
      matches: on && q.includes('prefers-reduced-motion'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    })) as any;
  };
  const mount = () => {
    let listener: ((b: ReactionBatch) => void) | null = null;
    const subscribe = (fn: (b: ReactionBatch) => void) => {
      listener = fn;
      return () => (listener = null);
    };
    const utils = render(<LiveReactions subscribe={subscribe} onSend={() => true} canSend />);
    return { ...utils, batch: (counts: ReactionBatch['counts']) => act(() => listener!({ seq: 1, counts })) };
  };
  const original = window.matchMedia;
  afterEach(() => {
    window.matchMedia = original;
  });

  it('counts the room’s reactions in a chip, adds my taps, and clears after a quiet moment', () => {
    vi.useFakeTimers();
    setReduced(true);
    const { container, batch } = mount();
    batch({ '🔥': 5, '👏': 2 });
    expect(screen.getByTestId('reaction-chip').textContent).toBe('🔥 5 · 👏 2');
    batch({ '👏': 4 });
    expect(screen.getByTestId('reaction-chip').textContent).toBe('👏 6 · 🔥 5');
    expect(container.querySelector('.boli-float')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send a reaction' }));
    fireEvent.click(screen.getByRole('button', { name: 'React 😍' }));
    expect(screen.getByTestId('reaction-chip').textContent).toBe('👏 6 · 🔥 5 · 😍 1');
    act(() => vi.advanceTimersByTime(CHIP_MS + 10));
    expect(screen.queryByTestId('reaction-chip')).toBeNull();
  });

  it('with motion allowed, reactions float as before and there is no chip', () => {
    setReduced(false);
    const { container, batch } = mount();
    batch({ '🔥': 2 });
    expect(container.querySelectorAll('.boli-float')).toHaveLength(2);
    expect(screen.queryByTestId('reaction-chip')).toBeNull();
  });

  it('chip text: biggest first, three at most, 99+', () => {
    expect(chipText({})).toBe('');
    expect(chipText({ '🔥': 120, '😍': 1, '👏': 7, '😮': 3 })).toBe('🔥 99+ · 👏 7 · 😮 3');
  });
});

describe('seller start times are India time on every phone', () => {
  it('converts datetime-local values to and from IST', () => {
    expect(istInputValue('2026-11-13T15:30:00.000Z')).toBe('2026-11-13T21:00');
    expect(istInputValue('2026-12-31T20:00:00.000Z')).toBe('2027-01-01T01:30');
    expect(istInputToDate('2026-11-13T21:00')!.toISOString()).toBe('2026-11-13T15:30:00.000Z');
    expect(istInputToDate('')).toBeNull();
    expect(istInputToDate('2026-13-01T10:00')).toBeNull();
    expect(nextIstAt(21, Date.parse('2026-11-13T10:00:00Z')).toISOString()).toBe('2026-11-13T15:30:00.000Z');
    expect(nextIstAt(21, Date.parse('2026-11-13T16:00:00Z')).toISOString()).toBe('2026-11-14T15:30:00.000Z'); // 9:30 pm IST: tomorrow
  });

  it('a new show starting "21:00" is sent as 9 pm IST', async () => {
    stubSession(api, meAs());
    api.on('GET', '/seller/me', { status: 'approved', storeName: 'Diecast Dada', category: 'diecast', founding: false, commissionBps: 800, toShip: 0, disputes: 0, inEscrow: 0, payable: 0 });
    api.on('GET', '/seller/shows', []);
    api.on('POST', '/seller/shows', { id: 'show-new' });
    renderAt([{ path: '/seller', element: <SellerDashboard /> }, { path: '/seller/shows/:id', element: <div>editor</div> }], '/seller');
    fireEvent.click(await screen.findByRole('button', { name: '+ New show' }));
    const sheet = await screen.findByRole('dialog', { name: 'New show' });
    const start = within(sheet).getByLabelText('Start time (IST)') as HTMLInputElement;
    expect(start.value).toBe(istInputValue(nextIstAt(21)));
    fireEvent.change(within(sheet).getByLabelText('Title'), { target: { value: 'Treasure Hunt Tuesday' } });
    fireEvent.change(start, { target: { value: '2030-01-02T21:00' } });
    expect(sheet.textContent).toMatch(/Starts \w/);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create & add items' }));
    await waitFor(() => expect(api.sent('POST', '/seller/shows')).toHaveLength(1));
    expect(api.sent('POST', '/seller/shows')[0].body.scheduledAt).toBe('2030-01-02T15:30:00.000Z');
  });
});

describe('suspended seller: a real support contact', () => {
  const suspended = { status: 'suspended', storeName: 'Diecast Dada', category: 'diecast', founding: false, commissionBps: 800, toShip: 1, disputes: 0, inEscrow: 0, payable: 0, suspendedReason: 'Counterfeit listing' };
  it('uses the configured support email, or the Contact page when there is none', async () => {
    stubSession(api, meAs({ sellerStatus: 'suspended' }));
    api.on('GET', '/seller/me', suspended);
    api.on('GET', '/platform', { companyLegalName: 'Boli Marketplace', supportEmail: 'help@boli.in', grievanceOfficer: {}, termsVersion: '2026-11-13', policiesUpdatedAt: '2026-11-13' });
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    const mail = await screen.findByRole('link', { name: 'help@boli.in' });
    expect(mail.getAttribute('href')).toBe('mailto:help@boli.in?subject=Store%20suspended');
    expect(document.body.textContent).not.toMatch(/support@boli\b/);
    cleanup();
    resetPlatformCache();

    api.on('GET', '/platform', new Fail(503, 'UNAVAILABLE', 'down'));
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    const contact = await screen.findByRole('link', { name: 'Contact Boli support' });
    expect(contact.getAttribute('href')).toBe('/contact');
  });
});

describe('dashboard statement card reads the round-3 totals', () => {
  it('works with only the new keys, and the month is the IST month', () => {
    const t = statementTotals({
      orders: [{ orderId: 'o1' }, { orderId: 'o2' }],
      totals: { itemsTotalPaise: 12_000_00, shippingPaise: 79_00, refundedPaise: 500_00, commissionPaise: 920_00, gstPaise: 165_60, tdsPaise: 11_58, sellerNetPaise: 10_481_82, orderCount: 2 },
    });
    expect(t).toMatchObject({ orders: 2, gross: 11_579_00, refunded: 500_00, commission: 920_00, gst: 165_60, tds: 11_58, net: 10_481_82 });
    expect(thisMonth(new Date('2026-10-31T19:00:00Z'))).toBe('2026-11');
    expect(ratesOf({ rates: { gstOnCommissionBps: 1200, tdsBps: 100 } })).toEqual({ gst: '12%', tds: '1%' });
    expect(ratesOf({})).toEqual({ gst: '18%', tds: '0.1%' });
  });
});

// ---------------------------------------------------------------- full stack (the real server, in-process)
describe('full stack: receipt, statement, export, delete and the withdrawable amount against the real API', () => {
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
  const open = async (path: string, handle: string) => {
    localStorage.setItem('boli.token', await stack.tokenFor(handle));
    const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
    render(<RouterProvider router={router} />);
    return router;
  };
  let n = 0;
  async function newUser(walletPaise = 0) {
    n += 1;
    const id = randomUUID();
    const handle = `r3user_${n}_${id.slice(0, 4)}`;
    await db().query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded) VALUES ($1,$2,$3,'Meera Rao',TRUE,TRUE)`,
      [id, `94${String(10_000_000 + n).slice(-8)}`, handle],
    );
    if (walletPaise) {
      await db().tx((q) =>
        postTxn(q, 'topup', { type: 'topup', id: randomUUID() }, [
          { account: acct.gateway, amount: -walletPaise },
          { account: acct.wallet(id), amount: walletPaise },
        ]),
      );
    }
    return { id, handle };
  }
  /** An order from card_wali's first show (₹500 item + ₹79 shipping); one open order per show and buyer. */
  async function order(status: string, buyer: string, completed = false) {
    const sellerId = await stack.userId('card_wali');
    const buyerId = await stack.userId(buyer);
    const show = (await db().query('SELECT id FROM shows WHERE seller_id = $1 ORDER BY created_at LIMIT 1', [sellerId])).rows[0];
    const lot = (await db().query('SELECT id FROM lots WHERE show_id = $1 ORDER BY position LIMIT 1', [show.id])).rows[0];
    const orderId = randomUUID();
    await db().query(
      `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, refunded_paise, commission_bps,
                           commission_paise, gst_paise, tds_paise, seller_net_paise, completed_at)
       VALUES ($1,$2,$3,$4,$5,50000,7900,57900,0,800,$6,$7,$8,$9,$10)`,
      [orderId, show.id, buyerId, sellerId, status, completed ? 4000 : null, completed ? 720 : null, completed ? 58 : null, completed ? 53122 : null, completed ? new Date().toISOString() : null],
    );
    await db().query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,'Charizard VMAX (PSA 10)',50000,'auction')`, [randomUUID(), orderId, lot.id]);
    return { orderId, sellerId };
  }

  it('the buyer sees a receipt with the seller’s details and no phone numbers; another user gets "not found"', async () => {
    const { orderId } = await order('delivered', 'rohan_hw');
    await open(`/orders/${orderId}/receipt`, 'rohan_hw');
    // Round 5 B1: the receipt number is the serial orders.receipt_no (at least 6 digits), no longer the id prefix.
    const { receipt_no } = (await db().query('SELECT receipt_no FROM orders WHERE id = $1', [orderId])).rows[0];
    const doc = await screen.findByRole('article', { name: `Order receipt BOLI-R-${String(receipt_no).padStart(6, '0')}` }, { timeout: 10_000 });
    const rows = within(doc).getAllByRole('row').map((r) => r.textContent);
    expect(rows).toContain('1Charizard VMAX (PSA 10)Auction win₹500.00');
    expect(rows).toContain('Total paid₹579.00');
    expect(doc.textContent).toMatch(/Card Wali/);
    expect(doc.textContent).toMatch(/Rohan Iyer/);
    expect(doc.textContent).not.toMatch(/9000000\d{3}/);
    cleanup();
    await open(`/orders/${orderId}/receipt`, 'diecast_dada'); // neither the buyer nor this order's seller
    expect(await screen.findByText('Receipt not found', undefined, { timeout: 10_000 })).toBeTruthy();
  });

  it('the seller’s statement for this month lists a released order, with the tax invoice block', async () => {
    const { orderId, sellerId } = await order('completed', 'priya_cards', true);
    await open('/seller/statements', 'card_wali');
    // Round 5 B1: the statement number ends with the serial sellers.seller_no (at least 5 digits), no longer the id prefix.
    const { seller_no } = (await db().query('SELECT seller_no FROM sellers WHERE user_id = $1', [sellerId])).rows[0];
    const number = `BOLI-S-${istMonth().replace('-', '')}-${String(seller_no).padStart(5, '0')}`;
    const doc = await screen.findByRole('article', { name: `Monthly statement ${number}` }, { timeout: 10_000 });
    const rows = within(doc).getAllByRole('row').map((r) => r.textContent ?? '');
    expect(rows.some((r) => r.startsWith(`#${orderId.slice(0, 8)}`) && r.endsWith('₹531.22'))).toBe(true);
    expect(within(doc).getByText('ABCDE****F')).toBeTruthy();
    expect(within(doc).getByRole('region', { name: 'Tax invoice for platform services' })).toBeTruthy();
  });

  it('Download my data saves the real export', async () => {
    const blobs: Blob[] = [];
    (URL as any).createObjectURL = vi.fn((b: Blob) => (blobs.push(b), 'blob:boli/export'));
    (URL as any).revokeObjectURL = vi.fn();
    let name = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      name = this.download;
    });
    const u = await newUser();
    await open('/me', u.handle);
    fireEvent.click(await screen.findByRole('button', { name: /Download my data/ }, { timeout: 10_000 }));
    expect(await screen.findByText('Your data is downloading', undefined, { timeout: 10_000 })).toBeTruthy();
    expect(name).toBe(`boli-data-${u.handle}.json`);
    expect(JSON.stringify(JSON.parse(await blobs[0].text()))).toContain(u.handle);
  });

  it('Delete account: money in the wallet is listed with a fix; an empty account is deleted and its token stops working', async () => {
    const rich = await newUser(1_200_00);
    await open('/me', rich.handle);
    fireEvent.click(await screen.findByRole('button', { name: /Delete account/ }, { timeout: 10_000 }));
    let sheet = await screen.findByRole('dialog', { name: 'Delete your account?' });
    fireEvent.change(within(sheet).getByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Delete my account' }));
    const busy = await screen.findByRole('dialog', { name: 'Finish these first' }, { timeout: 10_000 });
    expect(within(busy).getByRole('link', { name: /Withdraw my balance/ }).getAttribute('href')).toBe('/wallet');
    cleanup();
    localStorage.clear();

    const empty = await newUser();
    const token = await stack.tokenFor(empty.handle);
    const router = await open('/me', empty.handle);
    fireEvent.click(await screen.findByRole('button', { name: /Delete account/ }, { timeout: 10_000 }));
    sheet = await screen.findByRole('dialog', { name: 'Delete your account?' });
    fireEvent.change(within(sheet).getByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Delete my account' }));
    expect(await screen.findByText('Your account has been deleted. Thank you for using Boli.', undefined, { timeout: 10_000 })).toBeTruthy();
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    await waitFor(() => expect(localStorage.getItem('boli.token')).toBeNull());
    expect(document.title).not.toMatch(/^Log in/); // home, not the login page
    const after = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } });
    expect(after.status).toBe(401);
  });

  it('the wallet explains cooling top-ups up front, from the real computation', async () => {
    const u = await newUser(2_000_00);
    await open('/wallet', u.handle);
    fireEvent.click(await screen.findByRole('button', { name: /Withdraw to UPI/ }, { timeout: 10_000 }));
    const sheet = await screen.findByRole('dialog', { name: 'Withdraw to UPI' });
    expect(within(sheet).getByText(/Nothing can be withdrawn at the moment\./)).toBeTruthy();
    expect(sheet.textContent).toMatch(/₹2,000 you added in the last 7 days can’t be withdrawn yet/);
    expect(sheet.textContent).toMatch(/More becomes available on /);
  });
});
