// Admin console (W3): dispute resolution with partial refunds, guarded refunds, withdrawals,
// seller detail (bank reveal, terms, suspend/reinstate), shill signal, bans, audit log.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminPage } from '../src/pages/admin/Admin';
import { Fail, FakeApi, installDeadSocket, meAs, renderAt, stubSession } from './w3-kit';

let api: FakeApi;
const routes = [{ path: '/admin', element: <AdminPage /> }];
const open = (tab: string) => renderAt(routes, `/admin?tab=${tab}`);

beforeEach(() => {
  installDeadSocket();
  api = new FakeApi().install();
  stubSession(api, meAs({ id: 'admin-1', handle: 'boli_admin', isAdmin: true, sellerStatus: null, storeName: null }));
  api.on('GET', '/admin/overview', { gmv: 0, orders: 0, users: 0, sellers: 0, pendingSellers: 1, liveShows: 1, openDisputes: 1, lateOrders: 0, pendingWithdrawals: 1, commission: 0, gstOutput: 0, tdsPayable: 0, escrowTotal: 0 });
  vi.spyOn(window, 'confirm').mockImplementation(() => {
    throw new Error('window.confirm must not be used');
  });
  vi.spyOn(window, 'prompt').mockImplementation(() => {
    throw new Error('window.prompt must not be used');
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const dispute = (over: Record<string, unknown> = {}) => ({
  id: 'disp-1', orderId: 'ord12345-0000-4000-8000-000000000000', reason: 'damaged', details: 'One card arrived creased', status: 'open',
  createdAt: new Date().toISOString(), totalPaise: 15_079_00, refundedPaise: 0, prevStatus: 'delivered', storeName: 'Card Wali', buyerHandle: 'rohan_hw',
  shippedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(), deliveredAt: new Date(Date.now() - 86_400_000).toISOString(), carrier: 'Delhivery', trackingNumber: 'DL1',
  evidenceUrls: ['/uploads/0b8e3a52-4bb0-4c1f-9d55-1a2b3c4d5e6f.jpg'], sellerResponse: 'Packed in a top loader',
  items: [{ title: 'Charizard EX', price: 300_00 }, { title: 'Pikachu promo', price: 14_700_00 }],
  ...over,
});

describe('dispute resolution (SELLER_ADMIN_UX-5)', () => {
  beforeEach(() => {
    api.on('GET', '/admin/disputes', (req) => (req.query.get('status') === 'open' ? [dispute()] : []));
    api.on('POST', '/admin/disputes/:id/resolve', { ok: true });
  });

  it('shows evidence and the seller’s side; Cancel always aborts', async () => {
    open('disputes');
    expect(await screen.findByText(/One card arrived creased/)).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Buyer evidence' })).toBeTruthy();
    expect(screen.getByText(/Packed in a top loader/)).toBeTruthy();
    expect(screen.getByText(/was delivered/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resolve…' }));
    const sheet = await screen.findByRole('dialog', { name: 'Resolve · #ord12345' });
    fireEvent.change(within(sheet).getByLabelText('Note to buyer & seller'), { target: { value: 'Changed my mind' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.sent('POST', '/admin/disputes/disp-1/resolve')).toHaveLength(0);
  });

  it('refunds just the damaged item, with the amount on the final button', async () => {
    open('disputes');
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve…' }));
    const sheet = await screen.findByRole('dialog', { name: /Resolve/ });
    expect(within(sheet).getByRole('button', { name: 'Refund ₹15,079 to @rohan_hw' })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Partial' }));
    fireEvent.click(within(sheet).getByRole('checkbox', { name: /Charizard EX/ }));
    expect((within(sheet).getByLabelText('Refund amount (₹)') as HTMLInputElement).value).toBe('300');
    fireEvent.change(within(sheet).getByLabelText('Note to buyer & seller'), { target: { value: 'Creased card refunded' } });
    fireEvent.click(within(sheet).getByRole('checkbox', { name: /strike/ }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Refund ₹300 to @rohan_hw' }));
    await waitFor(() => expect(api.sent('POST', '/admin/disputes/disp-1/resolve')).toHaveLength(1));
    expect(api.sent('POST', '/admin/disputes/disp-1/resolve')[0].body).toEqual({ action: 'partial_refund', amountPaise: 300_00, note: 'Creased card refunded', strikeSeller: true });
  });

  it('won’t send a “partial” refund of everything, and reject sends no amount or strike', async () => {
    open('disputes');
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve…' }));
    const sheet = await screen.findByRole('dialog', { name: /Resolve/ });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Partial' }));
    fireEvent.change(within(sheet).getByLabelText('Refund amount (₹)'), { target: { value: '15079' } });
    fireEvent.change(within(sheet).getByLabelText('Note to buyer & seller'), { target: { value: 'All of it' } });
    expect(within(sheet).getByText(/choose Full refund instead/)).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Refund ₹15,079 to @rohan_hw' }).hasAttribute('disabled')).toBe(true);

    fireEvent.click(within(sheet).getByRole('button', { name: 'Reject' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Reject claim · no refund' }));
    await waitFor(() => expect(api.sent('POST', '/admin/disputes/disp-1/resolve')).toHaveLength(1));
    expect(api.sent('POST', '/admin/disputes/disp-1/resolve')[0].body).toEqual({ action: 'reject', note: 'All of it', strikeSeller: false });
  });
});

describe('orders search and guarded refunds (MONEY-3 / SELLER_ADMIN_UX-1)', () => {
  const order = { id: 'abcd1234-0000-4000-8000-000000000000', status: 'packed', totalPaise: 2_079_00, refundedPaise: 0, buyerHandle: 'priya_cards', storeName: 'Diecast Dada', showTitle: 'Treasure Hunt', createdAt: new Date().toISOString() };

  it('searches and refunds with the status the admin saw', async () => {
    api.on('GET', '/admin/orders', (req) => (req.query.get('q') === 'priya' ? [order] : []));
    api.on('POST', '/admin/orders/:id/refund', { ok: true });
    open('orders');
    fireEvent.change(await screen.findByLabelText('Search orders'), { target: { value: '@priya' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Refund…' }));
    const sheet = await screen.findByRole('dialog', { name: 'Refund order #abcd1234' });
    fireEvent.change(within(sheet).getByLabelText('Note to buyer & seller'), { target: { value: 'Buyer asked to cancel' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Refund ₹2,079 to @priya_cards' }));
    await waitFor(() => expect(api.sent('POST', `/admin/orders/${order.id}/refund`)).toHaveLength(1));
    expect(api.sent('POST', `/admin/orders/${order.id}/refund`)[0].body).toEqual({ expectedStatuses: ['packed'], note: 'Buyer asked to cancel' });
  });

  it('explains and refreshes when the order moved on meanwhile (409)', async () => {
    let gets = 0;
    api.on('GET', '/admin/orders/late', () => (++gets === 1 ? [{ ...order, status: 'paid', slaFlagged: true, shipBy: new Date().toISOString() }] : []));
    api.on('POST', '/admin/orders/:id/refund', new Fail(409, 'STATE_CHANGED', 'This order was shipped meanwhile'));
    open('late');
    fireEvent.click(await screen.findByRole('button', { name: 'Refund…' }));
    const sheet = await screen.findByRole('dialog', { name: /Refund order/ });
    expect((within(sheet).getByLabelText('Note to buyer & seller') as HTMLTextAreaElement).value).toBe('Seller did not ship in time');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Partial' }));
    fireEvent.change(within(sheet).getByLabelText('Amount to refund (₹)'), { target: { value: '1000.50' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Refund ₹1,000.50 to @priya_cards' }));
    expect(await screen.findByText(/shipped meanwhile\. The list was refreshed/)).toBeTruthy();
    expect(api.sent('POST', `/admin/orders/${order.id}/refund`)[0].body).toEqual({ expectedStatuses: ['paid'], note: 'Seller did not ship in time', amountPaise: 100_050 });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('No late orders')).toBeTruthy();
  });
});

describe('withdrawals (F6)', () => {
  it('records the UPI reference, or rejects with a note back to the wallet', async () => {
    api.on('GET', '/admin/withdrawals', [
      { id: 'w1', userId: 'u1', handle: 'rohan_hw', amountPaise: 1_500_00, upiId: 'rohan@okhdfc', status: 'pending', createdAt: new Date().toISOString() },
      { id: 'w2', userId: 'u2', handle: 'priya_cards', amountPaise: 200_00, upiId: 'priya@ybl', status: 'pending', createdAt: new Date().toISOString() },
    ]);
    api.on('POST', '/admin/withdrawals/:id/paid', { ok: true });
    api.on('POST', '/admin/withdrawals/:id/reject', { ok: true });
    open('withdrawals');
    const [pay1] = await screen.findAllByRole('button', { name: 'Mark paid…' });
    fireEvent.click(pay1);
    const sheet = await screen.findByRole('dialog', { name: 'Mark ₹1,500 paid?' });
    expect(sheet.textContent).toContain('rohan@okhdfc');
    fireEvent.change(within(sheet).getByLabelText(/UPI reference/), { target: { value: 'UPI4242424242' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Mark ₹1,500 paid' }));
    await waitFor(() => expect(api.sent('POST', '/admin/withdrawals/w1/paid')).toHaveLength(1));
    expect(api.sent('POST', '/admin/withdrawals/w1/paid')[0].body).toEqual({ reference: 'UPI4242424242' });

    fireEvent.click(screen.getAllByRole('button', { name: 'Reject…' })[1]);
    const rej = await screen.findByRole('dialog', { name: 'Reject ₹200 withdrawal?' });
    fireEvent.change(within(rej).getByLabelText(/Note to the user/), { target: { value: 'UPI ID is not valid' } });
    fireEvent.click(within(rej).getByRole('button', { name: 'Reject & return to wallet' }));
    await waitFor(() => expect(api.sent('POST', '/admin/withdrawals/w2/reject')).toHaveLength(1));
    expect(api.sent('POST', '/admin/withdrawals/w2/reject')[0].body).toEqual({ note: 'UPI ID is not valid' });
  });
});

describe('fixable conflicts keep the sheet open', () => {
  it('a duplicate UTR is reported and the typed reference stays for correction', async () => {
    api.on('GET', '/admin/withdrawals', [{ id: 'w1', userId: 'u1', handle: 'rohan_hw', amountPaise: 1_500_00, upiId: 'rohan@okhdfc', status: 'pending', createdAt: new Date().toISOString() }]);
    api.on('POST', '/admin/withdrawals/:id/paid', new Fail(409, 'DUPLICATE_REFERENCE', 'This UTR / reference is already recorded'));
    open('withdrawals');
    fireEvent.click(await screen.findByRole('button', { name: 'Mark paid…' }));
    const sheet = await screen.findByRole('dialog', { name: 'Mark ₹1,500 paid?' });
    fireEvent.change(within(sheet).getByLabelText(/UPI reference/), { target: { value: 'UPI4242424242' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Mark ₹1,500 paid' }));
    expect(await screen.findByText('This UTR / reference is already recorded')).toBeTruthy();
    const still = screen.getByRole('dialog', { name: 'Mark ₹1,500 paid?' });
    expect((within(still).getByLabelText(/UPI reference/) as HTMLInputElement).value).toBe('UPI4242424242');
  });
});

describe('seller detail (SELLER_ADMIN_UX-16, F9)', () => {
  const seller = (over: Record<string, unknown> = {}) => ({
    userId: 'sel-1', storeName: 'Card Wali', handle: 'card_wali', phone: '9000000004', category: 'trading_cards', instagram: '@cardwali', bio: '',
    pan: 'ABCDE1234F', gstin: null, bankAccountLast4: '4321', bankIfsc: 'HDFC0001234', bankAccountName: 'Sana Shaikh',
    pickupAddress: { city: 'Mumbai', state: 'Maharashtra', pincode: '400050' }, status: 'approved', level: 'verified', founding: true,
    commissionBps: 0, strikes: 1, createdAt: new Date().toISOString(), approvedAt: new Date().toISOString(),
    ...over,
  });

  it('reveals the bank account only on request, edits commission, and suspends with a reason', async () => {
    api.on('GET', '/admin/sellers', (req) => (req.query.get('status') === 'approved' ? [seller()] : []));
    api.on('GET', '/admin/sellers/:id/bank', { bankAccount: '50100012344321', bankIfsc: 'HDFC0001234', bankAccountName: 'Sana Shaikh' });
    api.on('PATCH', '/admin/sellers/:id', { ok: true });
    api.on('POST', '/admin/sellers/:id/suspend', { ok: true });
    api.on('GET', '/admin/audit', [
      { id: 'a1', actorHandle: 'boli_admin', action: 'seller.approve', targetType: 'seller', targetId: 'sel-1', details: { commissionBps: 0 }, createdAt: new Date().toISOString() },
      { id: 'a2', actorHandle: 'boli_admin', action: 'user.ban', targetType: 'user', targetId: 'someone-else', details: {}, createdAt: new Date().toISOString() },
    ]);
    open('sellers');
    fireEvent.click(await screen.findByRole('button', { name: 'Approved' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Manage seller' }));
    const sheet = await screen.findByRole('dialog', { name: 'Card Wali · @card_wali' });
    expect(within(sheet).getByText(/••••4321/)).toBeTruthy();
    expect(api.sent('GET', '/admin/sellers/sel-1/bank')).toHaveLength(0);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Reveal full number' }));
    expect(await within(sheet).findByText(/50100012344321/)).toBeTruthy();

    expect(await within(sheet).findByText(/seller approve/i)).toBeTruthy();
    expect(within(sheet).queryByText(/user ban/i)).toBeNull(); // history is about this seller only

    fireEvent.change(within(sheet).getByLabelText('Commission (%)'), { target: { value: '8' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save terms' }));
    await waitFor(() => expect(api.sent('PATCH', '/admin/sellers/sel-1')).toHaveLength(1));
    expect(api.sent('PATCH', '/admin/sellers/sel-1')[0].body).toEqual({ commissionBps: 800 });

    fireEvent.click(within(sheet).getByRole('button', { name: 'Suspend seller…' }));
    const ask = await screen.findByRole('dialog', { name: 'Suspend Card Wali?' });
    const go = within(ask).getByRole('button', { name: 'Suspend seller' });
    expect(go.hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(ask).getByLabelText(/Reason/), { target: { value: 'Selling replicas' } });
    fireEvent.click(go);
    await waitFor(() => expect(api.sent('POST', '/admin/sellers/sel-1/suspend')).toHaveLength(1));
    expect(api.sent('POST', '/admin/sellers/sel-1/suspend')[0].body).toEqual({ reason: 'Selling replicas', refundUnshipped: false });
  });

  it('reinstates a suspended seller after confirming, and approves applicants on chosen terms', async () => {
    api.on('GET', '/admin/sellers', (req) =>
      req.query.get('status') === 'suspended' ? [seller({ status: 'suspended', suspendedReason: 'Late shipping' })]
        : req.query.get('status') === 'pending' ? [seller({ userId: 'sel-2', storeName: 'Coin Ghar', handle: 'coinghar', status: 'pending', founding: false, commissionBps: 800 })]
          : []);
    api.on('GET', '/admin/audit', []);
    api.on('POST', '/admin/sellers/:id/reinstate', { ok: true });
    api.on('POST', '/admin/sellers/:id/approve', { ok: true });
    open('sellers');
    fireEvent.click(await screen.findByRole('button', { name: 'Review application' }));
    let sheet = await screen.findByRole('dialog', { name: 'Coin Ghar · @coinghar' });
    fireEvent.change(within(sheet).getByLabelText('Custom commission (%)'), { target: { value: '6.5' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.sent('POST', '/admin/sellers/sel-2/approve')).toHaveLength(1));
    expect(api.sent('POST', '/admin/sellers/sel-2/approve')[0].body).toEqual({ founding: false, commissionBps: 650 });

    fireEvent.click(screen.getByRole('button', { name: 'Suspended' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Manage seller' }));
    sheet = await screen.findByRole('dialog', { name: 'Card Wali · @card_wali' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Reinstate seller' }));
    const ask = await screen.findByRole('dialog', { name: 'Reinstate Card Wali?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Reinstate' }));
    await waitFor(() => expect(api.sent('POST', '/admin/sellers/sel-1/reinstate')).toHaveLength(1));
  });
});

describe('live monitoring (ENGINE-9 shill signal)', () => {
  it('flags bidders sharing the seller’s IP and asks before the kill switch', async () => {
    api.on('GET', '/admin/shows/live', [
      { id: 'live-1', title: 'Treasure Hunt Tuesday', startedAt: new Date().toISOString(), storeName: 'Diecast Dada', sellerId: 's1', gmv: 0, viewers: 12, activeLot: null, sharedIpBidders: [{ handle: 'dada_alt' }, 'dada_alt2'] },
    ]);
    api.on('POST', '/admin/shows/:id/stop', { ok: true });
    open('live');
    expect((await screen.findByRole('alert')).textContent).toMatch(/2 bidders share an IP address with the seller.*@dada_alt · same IP.*@dada_alt2 · same IP/);
    fireEvent.click(screen.getByRole('button', { name: 'Kill switch' }));
    const ask = await screen.findByRole('dialog', { name: 'Stop “Treasure Hunt Tuesday”?' });
    expect(api.sent('POST', '/admin/shows/live-1/stop')).toHaveLength(0);
    fireEvent.click(within(ask).getByRole('button', { name: 'Stop show' }));
    await waitFor(() => expect(api.sent('POST', '/admin/shows/live-1/stop')).toHaveLength(1));
  });
});

describe('users and audit log', () => {
  it('bans only with a recorded reason', async () => {
    api.on('GET', '/admin/users', [{ id: 'u-troll', phone: '9111111111', handle: 'troll', name: 'T', banned: false, strikes: 0, createdAt: new Date().toISOString(), sellerStatus: null }]);
    api.on('POST', '/admin/users/:id/ban', { ok: true });
    open('users');
    fireEvent.click(await screen.findByRole('button', { name: 'Ban…' }));
    const ask = await screen.findByRole('dialog', { name: 'Ban @troll?' });
    fireEvent.change(within(ask).getByLabelText(/Reason/), { target: { value: 'Shill bidding' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Ban user' }));
    await waitFor(() => expect(api.sent('POST', '/admin/users/u-troll/ban')).toHaveLength(1));
    expect(api.sent('POST', '/admin/users/u-troll/ban')[0].body).toEqual({ banned: true, reason: 'Shill bidding' });
  });

  it('lists admin actions with who, what and money in rupees, and filters them', async () => {
    api.on('GET', '/admin/audit', [
      { id: 'a1', actorHandle: 'boli_admin', action: 'order.refund', targetType: 'order', targetId: 'abcd1234-0000', details: { amountPaise: 30_000, note: 'creased' }, createdAt: new Date().toISOString() },
      { id: 'a2', actorHandle: 'ops_2', action: 'seller.bank_reveal', targetType: 'seller', targetId: 'sel-1', details: {}, createdAt: new Date().toISOString() },
    ]);
    open('audit');
    expect(await screen.findByText(/order refund/i)).toBeTruthy();
    expect(screen.getByText('₹300')).toBeTruthy();
    expect(screen.getByText('by @ops_2')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Filter audit log'), { target: { value: 'bank' } });
    expect(screen.queryByText(/order refund/i)).toBeNull();
    expect(screen.getByText(/seller bank reveal/i)).toBeTruthy();
  });
});

describe('fix round 1: admin', () => {
  it('the Partial tab lists only partially refunded disputes, labelled as such', async () => {
    api.on('GET', '/admin/disputes', (req) => {
      const s = req.query.get('status');
      if (s === 'partially_refunded') return [dispute({ id: 'd-part', status: 'refunded', refundPaise: 300_00, orderStatus: 'delivered', details: 'Partly refunded claim' })];
      if (s === 'refunded') return [dispute({ id: 'd-full', status: 'refunded', refundPaise: 15_079_00, orderStatus: 'refunded', details: 'Fully refunded claim' })];
      return [dispute()];
    });
    open('disputes');
    await screen.findByText(/One card arrived creased/);
    fireEvent.click(screen.getByRole('button', { name: 'Partial' }));
    expect(await screen.findByText(/Partly refunded claim/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resolve…' })).toBeNull(); // no open disputes under "Partial"
    expect(screen.getByText('partially refunded')).toBeTruthy();
    expect(api.sent('GET', '/admin/disputes').at(-1)!.query.get('status')).toBe('partially_refunded');
  });

  it('an older server answering "Partial" with open disputes shows nothing rather than open ones', async () => {
    api.on('GET', '/admin/disputes', [dispute()]);
    open('disputes');
    await screen.findByText(/One card arrived creased/);
    fireEvent.click(screen.getByRole('button', { name: 'Partial' }));
    expect(await screen.findByText('Nothing here')).toBeTruthy();
  });

  it('kill switch can refund unshipped orders (MONEY-7)', async () => {
    api.on('GET', '/admin/shows/live', [{ id: 'live-1', title: 'Fake Funko night', startedAt: new Date().toISOString(), storeName: 'Fakes R Us', sellerId: 's1', gmv: 0, viewers: 3, activeLot: null }]);
    api.on('POST', '/admin/shows/:id/stop', { ok: true, refundedOrders: ['o1'] });
    open('live');
    fireEvent.click(await screen.findByRole('button', { name: 'Kill switch' }));
    const ask = await screen.findByRole('dialog', { name: 'Stop “Fake Funko night”?' });
    const box = within(ask).getByRole('checkbox', { name: /Refund unshipped orders/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.change(within(ask).getByLabelText(/Reason/), { target: { value: 'Counterfeit stock' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Stop show' }));
    await waitFor(() => expect(api.sent('POST', '/admin/shows/live-1/stop')).toHaveLength(1));
    expect(api.sent('POST', '/admin/shows/live-1/stop')[0].body).toEqual({ reason: 'Counterfeit stock', refundUnshipped: true });
  });

  it('banning a seller refunds their unshipped orders by default (they can no longer ship)', async () => {
    api.on('GET', '/admin/users', [{ id: 'u-sel', phone: '9111111112', handle: 'fakes_r_us', name: 'F', banned: false, strikes: 2, createdAt: new Date().toISOString(), sellerStatus: 'approved' }]);
    api.on('POST', '/admin/users/:id/ban', { ok: true });
    open('users');
    fireEvent.click(await screen.findByRole('button', { name: 'Ban…' }));
    const ask = await screen.findByRole('dialog', { name: 'Ban @fakes_r_us?' });
    expect((within(ask).getByRole('checkbox', { name: /Refund unshipped orders/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(within(ask).getByLabelText(/Reason/), { target: { value: 'Counterfeit goods' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Ban user' }));
    await waitFor(() => expect(api.sent('POST', '/admin/users/u-sel/ban')).toHaveLength(1));
    expect(api.sent('POST', '/admin/users/u-sel/ban')[0].body).toEqual({ banned: true, reason: 'Counterfeit goods', refundUnshipped: true });
  });

  it('flags held payouts and records one only with an explicit, audited override', async () => {
    api.on('GET', '/admin/payouts', [
      { userId: 'sel-h', storeName: 'Held Store', payable: 2_000_00, bankAccountLast4: '1111', held: true, payoutHoldReasons: ['suspended'] },
    ]);
    api.on('POST', '/admin/payouts', { ok: true });
    open('payouts');
    expect(await screen.findByText('Payout held')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Record payout…' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payout · Held Store' });
    fireEvent.change(within(sheet).getByLabelText('Bank UTR / reference'), { target: { value: 'UTR99887766' } });
    const record = within(sheet).getByRole('button', { name: /Record ₹2,000 paid/ });
    expect(record.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(sheet).getByRole('checkbox', { name: /Record this payout anyway/ }));
    fireEvent.click(record);
    await waitFor(() => expect(api.sent('POST', '/admin/payouts')).toHaveLength(1));
    expect(api.sent('POST', '/admin/payouts')[0].body).toEqual({ sellerId: 'sel-h', amountPaise: 2_000_00, reference: 'UTR99887766', override: true });
  });

  it('a stale list: PAYOUT_HELD from the server keeps the sheet open and offers the override', async () => {
    api.on('GET', '/admin/payouts', [{ userId: 'sel-2', storeName: 'Fresh Store', payable: 500_00, bankAccountLast4: '2222' }]);
    api.on('POST', '/admin/payouts', new Fail(409, 'PAYOUT_HELD', 'Payouts to this seller are on hold: the bank account was changed recently.'));
    open('payouts');
    fireEvent.click(await screen.findByRole('button', { name: 'Record payout…' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payout · Fresh Store' });
    fireEvent.change(within(sheet).getByLabelText('Bank UTR / reference'), { target: { value: 'UTR11223344' } });
    fireEvent.click(within(sheet).getByRole('button', { name: /Record ₹500 paid/ }));
    expect(await within(sheet).findByRole('checkbox', { name: /Record this payout anyway/ })).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Payout · Fresh Store' })).toBeTruthy();
  });
});
