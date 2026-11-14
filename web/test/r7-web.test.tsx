// Round 7 (web): the admin Growth tab (docs/round-7.md). Scripted fake API (w3-kit).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { change, Growth, weekLabel, type GrowthData, type GrowthWeek } from '../src/pages/admin/Growth';
import { SellerDashboard } from '../src/pages/seller/Dashboard';
import { FakeApi, installDeadSocket, renderAt, stubSession } from './w3-kit';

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

const week = (start: string, over: Partial<GrowthWeek> = {}): GrowthWeek => ({
  start, partial: false, signups: 0, buyers: 0, firstTimeBuyers: 0, repeatBuyers: 0, orders: 0, gmv: 0, shows: 0,
  avgPeakViewers: null, offered: 0, sold: 0, sellThrough: null, newSellers: 0, ...over,
});

const DATA: GrowthData = {
  weeks: [
    week('2030-06-09T18:30:00.000Z', { partial: true, signups: 2, buyers: 2, firstTimeBuyers: 2, orders: 2, gmv: 650_00, shows: 2, avgPeakViewers: 25, offered: 3, sold: 2, sellThrough: 2 / 3 }),
    week('2030-06-02T18:30:00.000Z', { signups: 12, buyers: 6, firstTimeBuyers: 4, repeatBuyers: 2, orders: 9, gmv: 12_000_00, shows: 3, avgPeakViewers: 40, offered: 10, sold: 8, sellThrough: 0.8, newSellers: 1 }),
    week('2030-05-26T18:30:00.000Z', { signups: 15, buyers: 4, orders: 6, gmv: 10_000_00, shows: 2 }),
  ],
  repeatRate: { buyers: 3, repeatBuyers: 1, rate: 1 / 3 },
  topSellers: [{ sellerId: 's1', storeName: 'Diecast Dada', orders: 3, gmv: 1600_00, shows: 3, avgPeakViewers: 23.3 }],
};

describe('helpers', () => {
  it('labels a week by its Monday in IST, and describes a change', () => {
    expect(weekLabel('2030-06-09T18:30:00.000Z')).toBe('10 Jun');
    expect(change(120, 100)).toBe('+20%');
    expect(change(80, 100)).toBe('−20%');
    expect(change(100, 100)).toBe('±0%');
    expect(change(5, 0)).toBe('new');
    expect(change(0, 0)).toBe('');
  });
});

describe('the Growth tab', () => {
  it('compares the last full week with the one before, and lists every week, repeat buyers and top sellers', async () => {
    api.on('GET', '/admin/growth', DATA);
    render(<Growth />);
    const last = await screen.findByRole('region', { name: 'Last week' });
    expect(within(last).getByText('Last full week (from 3 Jun), against the week before')).toBeTruthy();
    const tile = (label: string) => within(last).getByText(label).parentElement!.textContent;
    expect(tile('GMV')).toBe('GMV₹12,000+20%');
    expect(tile('Orders')).toBe('Orders9+50%');
    expect(tile('Buyers')).toBe('Buyers6+50%');
    expect(tile('Signups')).toBe('Signups12−20%');

    const rows = within(screen.getByRole('region', { name: 'Week by week' })).getAllByRole('row');
    expect(rows.map((r) => r.textContent)).toEqual([
      'Week ofSignupsBuyers (new · repeat)OrdersGMVShowsAvg peak viewersSell-throughNew sellers',
      '10 Junso far22 (2 · 0)2₹65022567% (2/3)0',
      '3 Jun126 (4 · 2)9₹12,00034080% (8/10)1',
      '27 May154 (0 · 0)6₹10,0002——0',
    ]);
    expect(screen.getByRole('region', { name: 'Repeat buyers' }).textContent).toBe('Repeat buyers: 33% · 1 of 3 buyers have ordered more than once (all time)');
    expect(within(screen.getByRole('region', { name: 'Top sellers' })).getAllByRole('row')[1].textContent).toBe('Diecast Dada₹1,6003323.3');
    expect(api.sent('GET', '/admin/growth')[0].query.get('weeks')).toBe('8');

    fireEvent.click(screen.getByRole('button', { name: '26 weeks' }));
    await waitFor(() => expect(api.sent('GET', '/admin/growth').at(-1)!.query.get('weeks')).toBe('26'));
    expect(screen.getByRole('button', { name: '26 weeks' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('works on day one: no full week yet and no sellers', async () => {
    api.on('GET', '/admin/growth', { weeks: [week('2030-06-09T18:30:00.000Z', { partial: true, signups: 1 })], repeatRate: { buyers: 0, repeatBuyers: 0, rate: null }, topSellers: [] });
    render(<Growth />);
    expect(await screen.findByText('No orders in the last 30 days yet.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Last week' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Repeat buyers' }).textContent).toContain('Repeat buyers: —');
  });

  it('shows a retry when it cannot load', async () => {
    let fail = true;
    api.on('GET', '/admin/growth', () => {
      if (fail) throw new Error('boom');
      return DATA;
    });
    render(<Growth />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    fail = false;
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'Week by week' })).toBeTruthy();
  });
});

describe('seller dashboard', () => {
  it('shows the peak viewers of each ended show', async () => {
    stubSession(api);
    api.on('GET', '/seller/me', {
      status: 'approved', storeName: 'Diecast Dada', category: 'diecast', founding: false, commissionBps: 800,
      toShip: 0, disputes: 0, inEscrow: 0, inEscrowNet: 0, payable: 0, shippingFeePaise: 79_00, payouts: [],
    });
    api.on('GET', '/seller/shows', [
      { id: 'sh-1', title: 'Last week', status: 'ended', scheduledAt: '2030-06-01T15:30:00.000Z', lotCount: 12, gmv: 900_00, peakViewers: 42 },
      { id: 'sh-2', title: 'Before round 6', status: 'ended', scheduledAt: '2030-05-01T15:30:00.000Z', lotCount: 3, gmv: 0, peakViewers: 0 },
    ]);
    renderAt([{ path: '/seller', element: <SellerDashboard /> }], '/seller');
    expect(await screen.findByText(/12 items · ₹900 sold · 42 peak viewers/)).toBeTruthy();
    expect(screen.getByText(/3 items$/)).toBeTruthy();
  });
});
