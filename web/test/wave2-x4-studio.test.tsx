// Wave 2 (X4) Studio speed (E): start-price override, undo a just-started lot, auto-advance.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Studio } from '../src/pages/seller/Studio';
import { deferred, Fail, FakeApi, installDeadSocket, lotFx, renderAt, stubSession } from './w3-kit';

// ---- live state: a tiny store standing in for the socket-driven hook (same pattern as w3-studio)
const live = vi.hoisted(() => {
  const base = () => ({
    status: null as string | null,
    activeLot: null as any,
    lastResult: null as any,
    chat: [] as any[],
    viewers: 0,
    connected: true,
    lotsVersion: 0,
    buyNowStock: {} as Record<string, number>,
    applyLotState: (() => undefined) as (st: unknown) => void,
  });
  let state = base();
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(patch: Partial<ReturnType<typeof base>>) {
      state = { ...state, ...patch };
      listeners.forEach((l) => l());
    },
    reset() {
      state = base();
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
});
vi.mock('../src/lib/useLiveShow', async () => {
  const { useSyncExternalStore } = await import('react');
  return { useLiveShow: () => useSyncExternalStore(live.subscribe, live.get) };
});
vi.mock('../src/components/LazyVideoStage', async () => {
  const React = await import('react');
  return { LazyVideoStage: () => React.createElement('div', { 'data-testid': 'stage' }) };
});

const SHOW = 'show-1';
const routes = [{ path: '/seller/shows/:id/studio', element: <Studio /> }];
let api: FakeApi;
let seq = 0;

function showFx(over: Record<string, unknown> = {}) {
  return {
    id: SHOW, sellerId: 'seller-1', title: 'Treasure Hunt Tuesday', description: '', category: 'diecast', thumbnailUrl: null,
    scheduledAt: new Date().toISOString(), status: 'live', shippingFeePaise: 79_00, pinnedMessage: null,
    startedAt: new Date(Date.now() - 60_000).toISOString(), lots: [] as unknown[], gmv: 0, buyers: 0, activeLot: null,
    ...over,
  };
}
const L1 = lotFx({ id: 'lot-skyline', title: 'Nissan Skyline R34', position: 1, timerSeconds: 30, startPricePaise: 500_00 });
const L2 = lotFx({ id: 'lot-porsche', title: 'Porsche 911 GT3', position: 2, timerSeconds: 15 });
const running = (over: Record<string, unknown> = {}) => ({
  lotId: L1.id, showId: SHOW, title: L1.title, imageUrl: null, condition: 'Mint', type: 'auction', startPrice: 500_00, price: 500_00,
  highBidder: null, bidCount: 0, minNextBid: 500_00, endsAt: Date.now() + 25_000, timerSeconds: 30, serverNow: Date.now(), ...over,
});
const ended = (result: string, lotId = L1.id) => ({ lotId, showId: SHOW, result, title: L1.title, seq: ++seq, ...(result === 'sold' ? { winner: { id: 'u2', handle: 'rohan_hw' }, price: 900_00 } : {}) });

let show: ReturnType<typeof showFx>;
function mount(s = showFx({ lots: [L1, L2] })) {
  show = s;
  api.on('GET', `/seller/shows/${SHOW}`, () => show);
  return renderAt(routes, `/seller/shows/${SHOW}/studio`);
}

beforeEach(() => {
  installDeadSocket();
  live.reset();
  api = new FakeApi().install();
  stubSession(api);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('start-price override', () => {
  it('sends startPricePaise with start-next once, shows it on the button, then resets', async () => {
    api.on('POST', `/seller/shows/${SHOW}/start-next`, null);
    mount();
    const input = (await screen.findByLabelText('Start price for the next lot')) as HTMLInputElement;
    expect(input.placeholder).toBe('Start at 500');
    fireEvent.change(input, { target: { value: '₹50' } });
    expect(input.value).toBe('50');
    expect(screen.getByRole('button', { name: /Start next/ }).textContent).toContain('Nissan Skyline R34 · 30s · from ₹50');
    fireEvent.click(screen.getByRole('button', { name: /Start next/ }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)[0].body).toEqual({ startPricePaise: 50_00 });
    await waitFor(() => expect((screen.getByLabelText('Start price for the next lot') as HTMLInputElement).value).toBe(''));
  });

  it('applies to a lot started from the run sheet too', async () => {
    api.on('POST', '/seller/lots/:id/start', null);
    mount();
    fireEvent.change(await screen.findByLabelText('Start price for the next lot'), { target: { value: '1.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open run sheet' }));
    fireEvent.click(await screen.findByRole('button', { name: `Start ${L2.title}` }));
    await waitFor(() => expect(api.sent('POST', `/seller/lots/${L2.id}/start`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/lots/${L2.id}/start`)[0].body).toEqual({ startPricePaise: 1_50 });
  });

  it('an invalid price is explained and nothing is started', async () => {
    mount();
    fireEvent.change(await screen.findByLabelText('Start price for the next lot'), { target: { value: '0.5' } });
    expect(screen.getByRole('alert').textContent).toBe('The start price must be at least ₹1');
    fireEvent.click(screen.getByRole('button', { name: /Start next/ }));
    await waitFor(() => expect(screen.getAllByText('The start price must be at least ₹1').length).toBe(2)); // inline + toast
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(0);
  });
});

describe('undo a just-started lot', () => {
  it('offers Undo while nobody has bid, and calls undo-start', async () => {
    api.on('POST', '/seller/lots/:id/undo-start', { ok: true, lotId: L1.id, showId: SHOW, status: 'pending' });
    live.set({ activeLot: running() });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /Undo start/ }));
    await waitFor(() => expect(api.sent('POST', `/seller/lots/${L1.id}/undo-start`)).toHaveLength(1));
    expect(await screen.findByText('Nissan Skyline R34 is back in Up next')).toBeTruthy();
    // The engine then ends it as 'withdrawn': the room says so and nothing auto-starts.
    act(() => live.set({ activeLot: null, lastResult: ended('withdrawn') }));
    expect(await screen.findByText('You pulled Nissan Skyline R34 back to Up next.')).toBeTruthy();
  });

  it('hides Undo once there is a bid, and shows the server’s answer if a bid raced in', async () => {
    api.on('POST', '/seller/lots/:id/undo-start', () => new Fail(409, 'HAS_BIDS', 'Someone has already bid on this item, so it can’t be pulled back'));
    live.set({ activeLot: running() });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /Undo start/ }));
    expect(await screen.findByText('Someone has already bid on this item, so it can’t be pulled back')).toBeTruthy();
    act(() => live.set({ activeLot: running({ bidCount: 1, price: 550_00, highBidder: { id: 'u2', handle: 'rohan_hw' } }) }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Undo start/ })).toBeNull());
    expect(screen.getByText('Auction running…')).toBeTruthy();
  });
});

describe('auto-advance', () => {
  it('is off by default; the toggle is remembered on this device', async () => {
    mount();
    const toggle = await screen.findByRole('button', { name: /Auto-advance/ });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: /Auto-advance/ }).getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('boli.studio.autoAdvance')).toBe('1');
    cleanup();
    mount();
    expect((await screen.findByRole('button', { name: /Auto-advance/ })).getAttribute('aria-pressed')).toBe('true');
  });

  it('after a sale: a visible 5 s countdown, then start-next', async () => {
    localStorage.setItem('boli.studio.autoAdvance', '1');
    const started = deferred();
    api.on('POST', `/seller/shows/${SHOW}/start-next`, () => started.promise);
    live.set({ activeLot: running({ bidCount: 2 }) });
    mount();
    await screen.findByText('Auction running…');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    act(() => live.set({ activeLot: null, lastResult: ended('sold') }));
    const countdown = await screen.findByRole('button', { name: /Starting Nissan Skyline R34 in 5 seconds/ });
    expect(countdown.textContent).toContain('Next in 5s');
    act(() => vi.advanceTimersByTime(2_100));
    expect(screen.getByRole('button', { name: /Starting Nissan Skyline R34 in 3 seconds/ })).toBeTruthy();
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(0);
    act(() => vi.advanceTimersByTime(3_000));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(1));
    // Fires once, however long the request takes.
    act(() => vi.advanceTimersByTime(10_000));
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(1);
    started.resolve(null);
  });

  it('one tap cancels the countdown; the manual Start next is back', async () => {
    localStorage.setItem('boli.studio.autoAdvance', '1');
    api.on('POST', `/seller/shows/${SHOW}/start-next`, null);
    mount();
    await screen.findByRole('button', { name: /Start next/ });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    act(() => live.set({ lastResult: ended('unsold') }));
    fireEvent.click(await screen.findByRole('button', { name: /tap to cancel/i }));
    act(() => vi.advanceTimersByTime(10_000));
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(0);
    expect(screen.getByRole('button', { name: /Start next/ })).toBeTruthy();
  });

  it('does not roll on after an undo or an admin cancel, or when switched off', async () => {
    mount();
    await screen.findByRole('button', { name: /Start next/ });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    act(() => live.set({ lastResult: ended('sold') })); // switched off
    expect(screen.queryByRole('button', { name: /tap to cancel/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Auto-advance/ }));
    act(() => live.set({ lastResult: ended('withdrawn') }));
    act(() => live.set({ lastResult: ended('cancelled') }));
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByRole('button', { name: /tap to cancel/i })).toBeNull();
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(0);
    // Switching it off mid-countdown stops it.
    act(() => live.set({ lastResult: ended('sold') }));
    expect(await screen.findByRole('button', { name: /tap to cancel/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Auto-advance/ }));
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByRole('button', { name: /tap to cancel/i })).toBeNull();
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(0);
  });

  it('a lot started on another device cancels the countdown', async () => {
    localStorage.setItem('boli.studio.autoAdvance', '1');
    mount();
    await screen.findByRole('button', { name: /Start next/ });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    act(() => live.set({ lastResult: ended('sold') }));
    await screen.findByRole('button', { name: /tap to cancel/i });
    act(() => live.set({ activeLot: running({ lotId: L2.id, title: L2.title }) }));
    act(() => vi.advanceTimersByTime(10_000));
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(0);
  });

  it('pauses while the run sheet is empty and resumes when an item is queued', async () => {
    localStorage.setItem('boli.studio.autoAdvance', '1');
    api.on('POST', `/seller/shows/${SHOW}/start-next`, null);
    mount(showFx({ lots: [{ ...L1, status: 'sold' }] }));
    await screen.findByRole('button', { name: 'Run sheet empty' });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    act(() => live.set({ lastResult: ended('sold') }));
    expect(await screen.findByText(/Auto-advance is paused: the run sheet is empty/)).toBeTruthy();
    act(() => vi.advanceTimersByTime(10_000));
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(0);
    // The seller adds an item (another device or + Quick): the lots refresh and the countdown starts.
    show = showFx({ lots: [{ ...L1, status: 'sold' }, L2] });
    act(() => live.set({ lotsVersion: 1 }));
    expect(await screen.findByRole('button', { name: /Starting Porsche 911 GT3 in 5 seconds/ })).toBeTruthy();
    act(() => vi.advanceTimersByTime(5_200));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(1));
  });
});
