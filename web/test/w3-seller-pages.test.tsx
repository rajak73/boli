// Seller dashboard, show editor and the lot form (W3).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LotForm, type LotInput } from '../src/components/LotForm';
import { ToastProvider } from '../src/components/toast';
import { SellerDashboard } from '../src/pages/seller/Dashboard';
import { ShowEditor } from '../src/pages/seller/ShowEditor';
import { FakeApi, installDeadSocket, lotFx, meAs, renderAt, stubSession } from './w3-kit';

let api: FakeApi;
beforeEach(() => {
  installDeadSocket();
  api = new FakeApi().install();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const sellerMe = (over: Record<string, unknown> = {}) => ({
  status: 'approved', storeName: 'Diecast Dada', category: 'diecast', founding: false, commissionBps: 800,
  toShip: 2, disputes: 1, inEscrow: 10_079_00, inEscrowNet: 9_124_92, payable: 500_00, shippingFeePaise: 99_00, payouts: [],
  ...over,
});

describe('seller dashboard', () => {
  it('refreshes a stale seller status so a newly approved seller can open their show (FLOWS-12)', async () => {
    let status: 'pending' | 'approved' = 'pending';
    stubSession(api, () => meAs({ sellerStatus: status }));
    api.on('GET', '/seller/me', () => {
      status = 'approved'; // the admin approved while the app was open
      return sellerMe();
    });
    api.on('GET', '/seller/shows', []);
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    expect(await screen.findByText('Ready for payout')).toBeTruthy();
    await waitFor(() => expect(api.sent('GET', '/me').length).toBeGreaterThanOrEqual(2));
  });

  it('shows escrow after fees with the gross beside it, and deep-links open disputes (SELLER_ADMIN_UX-12)', async () => {
    stubSession(api);
    api.on('GET', '/seller/me', sellerMe());
    api.on('GET', '/seller/shows', []);
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    expect(await screen.findByText('In escrow (after fees)')).toBeTruthy();
    expect(screen.getByText('₹9,124.92')).toBeTruthy();
    expect(screen.getByText('₹10,079 before fees')).toBeTruthy();
    expect(screen.getByText('Open disputes').closest('a')?.getAttribute('href')).toBe('/seller/orders?tab=disputed');
  });

  it('lists upcoming shows soonest first and creates a show with its shipping fee (SELLER_ADMIN_UX-13)', async () => {
    stubSession(api);
    api.on('GET', '/seller/me', sellerMe());
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    api.on('GET', '/seller/shows', [
      { id: 's-week', title: 'Show next week', status: 'scheduled', scheduledAt: at(24 * 7), lotCount: 3, gmv: 0 },
      { id: 's-tmrw', title: 'Show tomorrow', status: 'scheduled', scheduledAt: at(24), lotCount: 5, gmv: 0 },
    ]);
    api.on('POST', '/seller/shows', { id: 'new-show' });
    const router = renderAt([{ path: '/seller', element: <SellerDashboard /> }, { path: '/seller/shows/:id', element: <div>editor</div> }], '/seller');
    await screen.findByText('Show tomorrow');
    const titles = screen.getAllByText(/^Show (tomorrow|next week)$/).map((n) => n.textContent);
    expect(titles).toEqual(['Show tomorrow', 'Show next week']);

    fireEvent.click(screen.getByRole('button', { name: '+ New show' }));
    const sheet = await screen.findByRole('dialog', { name: 'New show' });
    const fee = within(sheet).getByLabelText(/Shipping per buyer/) as HTMLInputElement;
    expect(fee.value).toBe('99'); // the seller's default fee
    fireEvent.change(within(sheet).getByLabelText('Title'), { target: { value: 'Heavy boxes night' } });
    fireEvent.change(fee, { target: { value: '150' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create & add items' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/seller/shows/new-show'));
    const body = api.sent('POST', '/seller/shows')[0].body;
    expect(body).toMatchObject({ title: 'Heavy boxes night', shippingFeePaise: 150_00, category: 'diecast' });
    expect(new Date(body.scheduledAt).toISOString()).toBe(body.scheduledAt);
  });

  it('a suspended seller still reaches orders to ship', async () => {
    stubSession(api, meAs({ sellerStatus: 'suspended' }));
    api.on('GET', '/seller/me', sellerMe({ status: 'suspended', suspendedReason: 'Repeated late shipping' }));
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    expect(await screen.findByText(/Reason: Repeated late shipping/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Orders & shipping/ }).getAttribute('href')).toBe('/seller/orders');
    expect(api.sent('GET', '/seller/shows')).toHaveLength(0);
  });
});

describe('show editor', () => {
  const SHOW = 'show-9';
  const L1 = lotFx({ id: 'lot-a', title: 'Skyline', position: 1 });
  const L2 = lotFx({ id: 'lot-b', title: 'Porsche', position: 2 });
  const showFx = () => ({
    id: SHOW, sellerId: 'seller-1', title: 'Old title', description: 'Desc', category: 'diecast', thumbnailUrl: null,
    scheduledAt: '2030-01-01T15:30:00.000Z', status: 'scheduled', shippingFeePaise: 79_00, pinnedMessage: null, startedAt: null,
    lots: [L1, L2], gmv: 0, buyers: 0,
  });
  const routes = [{ path: '/seller/shows/:id', element: <ShowEditor /> }, { path: '/seller', element: <div>dashboard</div> }];

  beforeEach(() => {
    stubSession(api);
    api.on('GET', `/seller/shows/${SHOW}`, showFx);
    api.on('POST', `/seller/shows/${SHOW}/reorder`, { ok: true });
    api.on('PATCH', `/seller/shows/${SHOW}`, { ok: true });
  });

  it('keeps unsaved title edits through a reorder, then saves only what changed', async () => {
    renderAt(routes, `/seller/shows/${SHOW}`);
    const title = (await screen.findByLabelText('Title')) as HTMLInputElement;
    fireEvent.change(title, { target: { value: 'New title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move Porsche up' }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/reorder`)).toHaveLength(1));
    await waitFor(() => expect(api.sent('GET', `/seller/shows/${SHOW}`).length).toBeGreaterThanOrEqual(2));
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('New title');
    expect(screen.getByText('Unsaved changes')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Shipping per buyer/), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText('Start time (IST)'), { target: { value: '2030-01-02T21:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(api.sent('PATCH', `/seller/shows/${SHOW}`)).toHaveLength(1));
    const body = api.sent('PATCH', `/seller/shows/${SHOW}`)[0].body;
    expect(body).toEqual({ title: 'New title', shippingFeePaise: 0, scheduledAt: '2030-01-02T15:30:00.000Z' }); // 9 pm India time, whatever the phone's zone
  });

  it('asks before removing an item or cancelling the show', async () => {
    api.on('DELETE', '/seller/lots/:id', { ok: true });
    api.on('POST', `/seller/shows/${SHOW}/cancel`, { ok: true });
    const router = renderAt(routes, `/seller/shows/${SHOW}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Skyline' }));
    const ask = await screen.findByRole('dialog', { name: 'Remove Skyline?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.sent('DELETE', '/seller/lots/lot-a')).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: 'Cancel show' }));
    const cancel = await screen.findByRole('dialog', { name: 'Cancel this show?' });
    expect(api.sent('POST', `/seller/shows/${SHOW}/cancel`)).toHaveLength(0);
    fireEvent.click(within(cancel).getByRole('button', { name: 'Cancel show' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/seller'));
  });
});

describe('lot form', () => {
  function mountForm(onSubmit: (l: LotInput, intent: string) => Promise<boolean>) {
    const router = createMemoryRouter([{ path: '/', element: <ToastProvider><LotForm onSubmit={onSubmit} /></ToastProvider> }]);
    render(<RouterProvider router={router} />);
  }

  it('accepts decimal prices exactly and keeps the item when saving fails', async () => {
    const calls: LotInput[] = [];
    let ok = false;
    mountForm(async (l) => {
      calls.push(l);
      return ok;
    });
    fireEvent.change(screen.getByLabelText('Item title'), { target: { value: 'Hot Wheels RLC' } });
    fireEvent.change(screen.getByLabelText('Starting bid (₹)'), { target: { value: '499.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].startPricePaise).toBe(49_900);
    expect((screen.getByLabelText('Item title') as HTMLInputElement).value).toBe('Hot Wheels RLC');

    ok = true;
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await waitFor(() => expect((screen.getByLabelText('Item title') as HTMLInputElement).value).toBe(''));
    expect((screen.getByLabelText('Starting bid (₹)') as HTMLInputElement).value).toBe('499.00'); // ready for the next one
  });

  it('explains what is wrong instead of silently disabling the button', async () => {
    const submit = vi.fn(async () => true);
    mountForm(submit);
    fireEvent.click(screen.getByRole('button', { name: 'Add item' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Add a title/);
    expect(submit).not.toHaveBeenCalled();
  });

  it('never forces the camera app (no capture attribute)', () => {
    mountForm(async () => true);
    expect(screen.getByLabelText('Item photo').hasAttribute('capture')).toBe(false);
  });
});

describe('fix round 1: seller dashboard and show editor', () => {
  it('prefills the platform default shipping fee and sends none when untouched (server applies its default)', async () => {
    stubSession(api);
    api.on('GET', '/seller/me', sellerMe({ shippingFeePaise: null, defaultShippingFeePaise: 59_00 }));
    api.on('GET', '/seller/shows', []);
    api.on('POST', '/seller/shows', { id: 'new-show' });
    const router = renderAt([{ path: '/seller', element: <SellerDashboard /> }, { path: '/seller/shows/:id', element: <div>editor</div> }], '/seller');
    fireEvent.click(await screen.findByRole('button', { name: '+ New show' }));
    const sheet = await screen.findByRole('dialog', { name: 'New show' });
    expect((within(sheet).getByLabelText(/Shipping per buyer/) as HTMLInputElement).value).toBe('59'); // not a hard-coded ₹79
    fireEvent.change(within(sheet).getByLabelText('Title'), { target: { value: 'Default fee night' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Create & add items' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/seller/shows/new-show'));
    expect(api.sent('POST', '/seller/shows')[0].body.shippingFeePaise).toBeUndefined();
  });

  it('lists cancelled shows under past shows', async () => {
    stubSession(api);
    api.on('GET', '/seller/me', sellerMe());
    api.on('GET', '/seller/shows', [
      { id: 's-old', title: 'Called-off show', status: 'cancelled', scheduledAt: new Date(Date.now() - 86_400_000).toISOString(), lotCount: 4, gmv: 0 },
      { id: 's-done', title: 'Finished show', status: 'ended', scheduledAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), lotCount: 9, gmv: 5_000_00 },
    ]);
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    const row = (await screen.findByText('Called-off show')).closest('a')!;
    expect(within(row).getByText('Cancelled')).toBeTruthy();
    expect(screen.getByText('Finished show')).toBeTruthy();
  });

  it('views the monthly statement and downloads it as CSV (SELLER_ADMIN_UX-12)', async () => {
    stubSession(api);
    api.on('GET', '/seller/me', sellerMe());
    api.on('GET', '/seller/shows', []);
    api.on('GET', '/seller/statements', (req) =>
      req.query.get('format') === 'csv'
        ? 'Order,Net payout (INR)\r\nTOTAL,271.38\r\n'
        : // round 4 (B3/B8): the contract-6 keys only; the round-2 names (orders, grossPaise, netPaise, lines) are gone
          { month: req.query.get('month'), orders: [], totals: { orderCount: 3, itemsTotalPaise: 300_00, shippingPaise: 0, commissionPaise: 24_00, gstPaise: 4_32, tdsPaise: 30, sellerNetPaise: 271_38, refundedPaise: 0, refundedOrdersPaise: 0, payoutsPaise: 0 } },
    );
    const saved: string[] = [];
    (URL as any).createObjectURL = vi.fn((b: Blob) => {
      void b.text().then((t) => saved.push(t));
      return 'blob:x';
    });
    (URL as any).revokeObjectURL = vi.fn();
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    fireEvent.change(await screen.findByLabelText('Statement month'), { target: { value: '2026-10' } });
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    const dl = await screen.findByLabelText('Statement 2026-10');
    expect(dl.textContent).toMatch(/Orders3/);
    expect(dl.textContent).toMatch(/Net earnings₹271.38/);
    fireEvent.click(screen.getByRole('button', { name: /CSV/ }));
    await waitFor(() => expect(saved.join('')).toContain('TOTAL,271.38'));
    expect(api.sent('GET', '/seller/statements').at(-1)!.query.get('month')).toBe('2026-10');
  });

  it('changes the payout bank account and shows the 24h payout pause (SELLER_ADMIN_UX-2)', async () => {
    stubSession(api);
    let changedAt: string | null = null;
    api.on('GET', '/seller/me', () => sellerMe({ bankAccountLast4: '4321', bankAccountName: 'Arjun Mehta', bankIfsc: 'HDFC0001234', bankChangedAt: changedAt }));
    api.on('GET', '/seller/shows', []);
    api.on('PUT', '/seller/bank', () => {
      changedAt = new Date().toISOString();
      return { ok: true, bankAccountLast4: '7890' };
    });
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog', { name: 'Change bank details' });
    fireEvent.change(within(sheet).getByLabelText(/^Bank account no/), { target: { value: '123456789012' } });
    fireEvent.change(within(sheet).getByLabelText(/Re-enter account no/), { target: { value: '123456789099' } });
    fireEvent.change(within(sheet).getByLabelText('IFSC'), { target: { value: 'icic0004321' } });
    expect(within(sheet).getByText('Account numbers don’t match')).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Save bank details' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(sheet).getByLabelText(/Re-enter account no/), { target: { value: '123456789012' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save bank details' }));
    await waitFor(() => expect(api.sent('PUT', '/seller/bank')).toHaveLength(1));
    expect(api.sent('PUT', '/seller/bank')[0].body).toEqual({ bankAccountName: 'Arjun Mehta', bankAccount: '123456789012', bankIfsc: 'ICIC0004321' });
    expect(await screen.findByText(/payouts resume after/)).toBeTruthy();
  });

  it('relists a left-over item of an ended show into an upcoming show, and shows the show summary (SELLER_ADMIN_UX-9 / 12)', async () => {
    stubSession(api);
    const leftover = lotFx({ id: 'lot-left', showId: 'show-old', title: 'Unauctioned Supra', position: 3, status: 'pending', startPricePaise: 400_00 });
    const sold = lotFx({ id: 'lot-sold', showId: 'show-old', title: 'Sold Skyline', position: 1, status: 'sold', finalPricePaise: 900_00 });
    api.on('GET', '/seller/shows/show-old', {
      id: 'show-old', sellerId: 'seller-1', title: 'Last week', description: '', category: 'diecast', thumbnailUrl: null, scheduledAt: '2026-11-01T15:30:00.000Z',
      status: 'ended', shippingFeePaise: 79_00, pinnedMessage: null, startedAt: null, lots: [sold, leftover], gmv: 900_00, buyers: 1,
      summary: { gmv: 979_00, refunded: 0, orders: 1, commission: 72_00, gst: 12_96, tds: 98, sellerNet: 893_06 },
    });
    api.on('GET', '/seller/shows', [
      { id: 'show-old', title: 'Last week', status: 'ended' },
      { id: 'show-next', title: 'Friday night', status: 'scheduled' },
    ]);
    api.on('POST', '/seller/lots/:id/relist', { id: 'lot-copy', showId: 'show-next' });
    renderAt([{ path: '/seller/shows/:id', element: <ShowEditor /> }], '/seller/shows/show-old');
    expect((await screen.findByRole('region', { name: 'Show summary' })).textContent).toMatch(/Your payout₹893.06/);
    expect(screen.getAllByRole('button', { name: '↻ Relist' })).toHaveLength(1); // the sold one can't be relisted
    fireEvent.click(screen.getByRole('button', { name: '↻ Relist' }));
    const sheet = await screen.findByRole('dialog', { name: 'Relist · Unauctioned Supra' });
    await waitFor(() => expect((within(sheet).getByLabelText('Relist into') as HTMLSelectElement).value).toBe('show-next'));
    fireEvent.change(within(sheet).getByLabelText('New starting bid (₹)'), { target: { value: '350' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Relist at ₹350' }));
    await waitFor(() => expect(api.sent('POST', '/seller/lots/lot-left/relist')).toHaveLength(1));
    expect(api.sent('POST', '/seller/lots/lot-left/relist')[0].body).toEqual({ startPricePaise: 350_00, showId: 'show-next' });
  });
});
