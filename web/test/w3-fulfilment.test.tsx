// Seller fulfilment (W3): per-order ship sheet, tracking edits, bulk pack, cancel, disputes, slips.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Fulfilment } from '../src/pages/seller/Fulfilment';
import { PackingSlips } from '../src/pages/seller/PackingSlips';
import { deferred, Fail, FakeApi, installDeadSocket, orderFx, renderAt, stubSession } from './w3-kit';

const routes = [
  { path: '/seller/orders', element: <Fulfilment /> },
  { path: '/seller/orders/print', element: <PackingSlips /> },
];
let api: FakeApi;

beforeEach(() => {
  installDeadSocket();
  api = new FakeApi().install();
  stubSession(api);
  api.on('GET', '/seller/shows', [
    { id: 'show-1', title: 'Treasure Hunt Tuesday', status: 'ended' },
    { id: 'show-2', title: 'Pokémon Friday', status: 'ended' },
  ]);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const A = orderFx({ id: 'aaaaaaaa-0000-4000-8000-000000000001', buyerHandle: 'rohan_hw' });
const B = orderFx({ id: 'bbbbbbbb-0000-4000-8000-000000000002', buyerHandle: 'priya_cards', shippingAddress: { name: 'Priya Nair', phone: '9000000003', line1: '7 MG Road', city: 'Kochi', state: 'Kerala', pincode: '682016' } });

describe('ship sheet (SELLER_ADMIN_UX-4)', () => {
  it('belongs to one order: names it, starts empty for the next order, and ships once on a double tap', async () => {
    const hold = deferred();
    api.on('GET', '/seller/orders', [A, B]);
    api.on('POST', '/seller/orders/:id/ship', async () => {
      await hold.promise;
      return { ok: true };
    });
    renderAt(routes, '/seller/orders');
    const [shipA, shipB] = await screen.findAllByRole('button', { name: 'Add tracking & ship' });
    fireEvent.click(shipA);
    let sheet = await screen.findByRole('dialog', { name: 'Ship #aaaaaaaa → @rohan_hw' });
    expect(within(sheet).getByText(/To Rohan Iyer · Pune, Maharashtra 411001/)).toBeTruthy();
    fireEvent.change(within(sheet).getByLabelText('Tracking / AWB number'), { target: { value: 'DL 1234 56' } });
    const ship = within(sheet).getByRole('button', { name: 'Mark as shipped' });
    fireEvent.click(ship);
    fireEvent.click(ship);
    hold.resolve(undefined);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.sent('POST', `/seller/orders/${A.id}/ship`)).toHaveLength(1);
    expect(api.sent('POST', `/seller/orders/${A.id}/ship`)[0].body).toEqual({ carrier: 'Delhivery', trackingNumber: 'DL123456' });

    fireEvent.click(shipB);
    sheet = await screen.findByRole('dialog', { name: 'Ship #bbbbbbbb → @priya_cards' });
    expect((within(sheet).getByLabelText('Tracking / AWB number') as HTMLInputElement).value).toBe('');
    expect(within(sheet).getByRole('button', { name: 'Mark as shipped' }).hasAttribute('disabled')).toBe(true);
  });

  it('asks before reusing an AWB that is already on another order', async () => {
    api.on('GET', '/seller/orders', [A]);
    api.on('POST', '/seller/orders/:id/ship', (req) => (req.body.confirmDuplicate ? { ok: true } : new Fail(409, 'DUPLICATE_TRACKING', 'DL123456 is already on order #bbbbbbbb')));
    renderAt(routes, '/seller/orders');
    fireEvent.click(await screen.findByRole('button', { name: 'Add tracking & ship' }));
    const sheet = await screen.findByRole('dialog', { name: /Ship #aaaaaaaa/ });
    fireEvent.change(within(sheet).getByLabelText('Tracking / AWB number'), { target: { value: 'DL123456' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Mark as shipped' }));
    expect(await within(sheet).findByText(/already on order #bbbbbbbb/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Use it anyway' }));
    await waitFor(() => expect(api.sent('POST', `/seller/orders/${A.id}/ship`)).toHaveLength(2));
    expect(api.sent('POST', `/seller/orders/${A.id}/ship`)[1].body).toMatchObject({ trackingNumber: 'DL123456', confirmDuplicate: true });
  });

  it('lets the seller correct tracking after shipping', async () => {
    const shipped = orderFx({ id: 'cccccccc-0000-4000-8000-000000000003', status: 'shipped', carrier: 'DTDC', trackingNumber: 'D9999', shipBy: null });
    api.on('GET', '/seller/orders', [shipped]);
    api.on('PATCH', '/seller/orders/:id/tracking', { ok: true });
    renderAt(routes, '/seller/orders?tab=shipped');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit tracking' }));
    const sheet = await screen.findByRole('dialog', { name: 'Edit tracking #cccccccc → @rohan_hw' });
    const input = within(sheet).getByLabelText('Tracking / AWB number') as HTMLInputElement;
    expect(input.value).toBe('D9999');
    expect(within(sheet).getByRole('button', { name: 'Save tracking' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(input, { target: { value: 'D10000' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save tracking' }));
    await waitFor(() => expect(api.sent('PATCH', `/seller/orders/${shipped.id}/tracking`)).toHaveLength(1));
    expect(api.sent('PATCH', `/seller/orders/${shipped.id}/tracking`)[0].body).toEqual({ carrier: 'DTDC', trackingNumber: 'D10000' });
  });
});

describe('after a big show (SELLER_ADMIN_UX-17)', () => {
  it('bulk-packs the selected orders', async () => {
    const live = orderFx({ id: 'dddddddd-0000-4000-8000-000000000004', showStatus: 'live', buyerHandle: 'late_bidder' });
    api.on('GET', '/seller/orders', [A, B, live]);
    api.on('POST', '/seller/orders/bulk-pack', { packed: 2 });
    renderAt(routes, '/seller/orders');
    await screen.findByText(/@rohan_hw/);
    expect(screen.queryByRole('checkbox', { name: /Select order dddddddd/ })).toBeNull(); // live show: can't pack yet
    fireEvent.click(screen.getByRole('checkbox', { name: /Select all to pack/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark 2 packed' }));
    await waitFor(() => expect(api.sent('POST', '/seller/orders/bulk-pack')).toHaveLength(1));
    expect(api.sent('POST', '/seller/orders/bulk-pack')[0].body).toEqual({ orderIds: [A.id, B.id] });
    expect(await screen.findByText('2 orders marked packed')).toBeTruthy();
  });

  it('filters by show and links the packing slips for that show', async () => {
    api.on('GET', '/seller/orders', (req) => (req.query.get('showId') === 'show-2' ? [orderFx({ showId: 'show-2', showTitle: 'Pokémon Friday' })] : [A, B]));
    const router = renderAt(routes, '/seller/orders');
    fireEvent.change(await screen.findByLabelText('Filter by show'), { target: { value: 'show-2' } });
    await waitFor(() => expect(api.calls.some((c) => c.path === '/seller/orders' && c.query.get('showId') === 'show-2')).toBe(true));
    expect(router.state.location.search).toContain('showId=show-2');
    const link = await screen.findByRole('link', { name: /Packing slips/ });
    expect(link.getAttribute('href')).toBe('/seller/orders/print?showId=show-2');
  });

  it('copies the address even without the Clipboard API, and says when it can’t', async () => {
    api.on('GET', '/seller/orders', [A]);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const exec = vi.fn(() => true);
    (document as any).execCommand = exec;
    renderAt(routes, '/seller/orders');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy address' }));
    expect(await screen.findByText('Address copied')).toBeTruthy();
    expect(exec).toHaveBeenCalledWith('copy');
    exec.mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
    expect(await screen.findByText(/Couldn’t copy/)).toBeTruthy();
  });
});

describe('cancel, disputes and fees (SELLER_ADMIN_UX-10 / 12)', () => {
  it('cancel & refund needs a reason and says what it costs', async () => {
    api.on('GET', '/seller/orders', [A]);
    api.on('POST', '/seller/orders/:id/cancel', { ok: true });
    renderAt(routes, '/seller/orders');
    fireEvent.click(await screen.findByRole('button', { name: /Cancel & refund/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Cancel order #aaaaaaaa?' });
    expect(sheet.textContent).toMatch(/₹10,079.*strike/);
    const confirm = within(sheet).getByRole('button', { name: 'Cancel & refund ₹10,079' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Out of stock' }));
    expect(sheet.textContent).toMatch(/No strike/); // before ship-by, out of stock is excused
    fireEvent.click(confirm);
    await waitFor(() => expect(api.sent('POST', `/seller/orders/${A.id}/cancel`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/orders/${A.id}/cancel`)[0].body).toEqual({ reason: 'Sorry, this item is out of stock.', reasonCode: 'out_of_stock' });
  });

  it('cancel reasons (SELLER_ADMIN_UX-10): an excused reason after ship-by, or "other", warns of a strike and keeps typed text', async () => {
    const late = orderFx({ id: 'cccccccc-0000-4000-8000-000000000003', shipBy: new Date(Date.now() - 3_600_000).toISOString() });
    api.on('GET', '/seller/orders', [late]);
    api.on('POST', '/seller/orders/:id/cancel', { ok: true, status: 'refunded', strike: true });
    renderAt(routes, '/seller/orders');
    fireEvent.click(await screen.findByRole('button', { name: /Cancel & refund/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Cancel order #cccccccc?' });
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Damaged before shipping' }));
    expect(within(sheet).getByText(/ship-by date has passed/)).toBeTruthy();
    const msg = within(sheet).getByLabelText(/Message to the buyer/) as HTMLTextAreaElement;
    fireEvent.change(msg, { target: { value: 'Courier refused this pincode' } });
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Other reason' }));
    expect(msg.value).toBe('Courier refused this pincode'); // a preset never overwrites the seller's own words
    expect(within(sheet).getByText(/counts as a strike on your seller account/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: /Cancel & refund/ }));
    await waitFor(() => expect(api.sent('POST', `/seller/orders/${late.id}/cancel`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/orders/${late.id}/cancel`)[0].body).toEqual({ reason: 'Courier refused this pincode', reasonCode: 'other' });
    expect(await screen.findByText(/counts as a strike on your seller account/)).toBeTruthy();
  });

  it('opens on the disputes tab from a deep link and lets the seller answer with evidence visible', async () => {
    const disputed = orderFx({
      id: 'eeeeeeee-0000-4000-8000-000000000005', status: 'disputed', disputeReason: 'damaged', disputeDetails: 'Box crushed',
      disputeEvidenceUrls: ['/uploads/0b8e3a52-4bb0-4c1f-9d55-1a2b3c4d5e6f.jpg'],
    });
    api.on('GET', '/seller/orders', [A, disputed]);
    api.on('POST', '/seller/orders/:id/dispute-response', { ok: true });
    renderAt(routes, '/seller/orders?tab=disputed');
    expect(await screen.findByText(/Box crushed/)).toBeTruthy();
    expect(screen.getAllByText(/@rohan_hw/)).toHaveLength(1); // the 'to ship' order stays on its own tab
    expect(screen.getByRole('img', { name: 'Buyer evidence' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Respond to Boli support' }));
    const sheet = await screen.findByRole('dialog', { name: 'Your side · #eeeeeeee' });
    fireEvent.change(within(sheet).getByLabelText(/Response/), { target: { value: 'Packing video shows the box was intact' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send response' }));
    await waitFor(() => expect(api.sent('POST', `/seller/orders/${disputed.id}/dispute-response`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/orders/${disputed.id}/dispute-response`)[0].body).toEqual({ response: 'Packing video shows the box was intact' });
  });

  it('shows the payout after fees: estimated while open, actual once completed', async () => {
    const done = orderFx({ id: 'ffffffff-0000-4000-8000-000000000006', status: 'completed', commissionPaise: 800_00, gstPaise: 144_00, tdsPaise: 10_08, sellerNetPaise: 9_124_92 });
    api.on('GET', '/seller/orders', [A, done]);
    renderAt(routes, '/seller/orders');
    expect(await screen.findByText('You get ≈ ₹9,124.92 after fees')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }));
    expect(await screen.findByText('You received ₹9,124.92')).toBeTruthy();
  });

  it('prefers the server’s fee split (its configured rates) over the local estimate', async () => {
    api.on('GET', '/seller/orders', [orderFx({ fees: { commission: 800_00, gst: 144_00, tds: 0, sellerNet: 9_135_00, estimated: true } })]);
    renderAt(routes, '/seller/orders');
    expect(await screen.findByText('You get ≈ ₹9,135 after fees')).toBeTruthy();
  });

  it('shows a retryable error when orders fail to load', async () => {
    api.on('GET', '/seller/orders', new Fail(500, 'SERVER_ERROR', 'boom'));
    renderAt(routes, '/seller/orders');
    expect(await screen.findByText('Couldn’t load your orders')).toBeTruthy();
  });
});

describe('packing slips (SELLER_ADMIN_UX-17)', () => {
  it('prints one slip per parcel waiting to ship, with address, return address and item checklist', async () => {
    const packed = orderFx({ id: 'aaaabbbb-0000-4000-8000-000000000007', status: 'packed', buyerHandle: 'kiran', shippingAddress: { name: 'Kiran Rao', phone: '9000000009', line1: '3 Lake View', city: 'Hyderabad', state: 'Telangana', pincode: '500001' } });
    const shipped = orderFx({ status: 'shipped', buyerHandle: 'already_sent' });
    const liveShow = orderFx({ showStatus: 'live', buyerHandle: 'still_live' });
    api.on('GET', '/seller/orders', (req) => (req.query.get('showId') === 'show-1' ? [A, packed, shipped, liveShow] : []));
    api.on('GET', '/seller/me', { storeName: 'Diecast Dada', pickupAddress: { name: 'Arjun', phone: '9000000001', line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560102' } });
    const print = vi.fn();
    window.print = print;
    renderAt(routes, '/seller/orders/print?showId=show-1');
    const slips = await screen.findAllByRole('article');
    expect(slips).toHaveLength(2);
    expect(slips[0].textContent).toMatch(/#aaaaaaaa.*Rohan Iyer.*PIN 411001.*Diecast Dada.*12 MG Road.*'67 Camaro/);
    expect(slips[1].textContent).toMatch(/Kiran Rao.*PIN 500001/);
    expect(screen.queryByText(/already_sent|still_live/)).toBeNull();
    expect(document.querySelector('style')?.textContent).toContain('@media print');
    fireEvent.click(screen.getByRole('button', { name: /Print/ }));
    expect(print).toHaveBeenCalledTimes(1);
  });
});
