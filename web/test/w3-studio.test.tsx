// Seller Studio (W3): phone layout behaviour, start rules, run sheet, chat moderation, quick lot.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatPanel, type StudioChatMsg } from '../src/components/seller/StudioChat';
import { Studio } from '../src/pages/seller/Studio';
import { Fail, FakeApi, installDeadSocket, lotFx, renderAt, stubSession } from './w3-kit';

// ---- live state: a tiny store standing in for the socket-driven hook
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

const stage = vi.hoisted(() => ({ props: [] as any[] }));
vi.mock('../src/components/LazyVideoStage', async () => {
  const React = await import('react');
  return {
    LazyVideoStage: (p: any) => {
      stage.props.push(p);
      return React.createElement('div', { 'data-testid': 'stage', 'data-publish': String(p.publish) }, React.createElement('video'));
    },
  };
});

const SHOW = 'show-1';
const routes = [{ path: '/seller/shows/:id/studio', element: <Studio /> }];
let api: FakeApi;

function showFx(over: Record<string, unknown> = {}) {
  return {
    id: SHOW, sellerId: 'seller-1', title: 'Treasure Hunt Tuesday', description: '', category: 'diecast', thumbnailUrl: null,
    scheduledAt: new Date().toISOString(), status: 'live', shippingFeePaise: 79_00, pinnedMessage: null,
    startedAt: new Date(Date.now() - 60_000).toISOString(), lots: [] as unknown[], gmv: 0, buyers: 0, activeLot: null,
    ...over,
  };
}

const L1 = lotFx({ id: 'lot-skyline', title: 'Nissan Skyline R34', position: 1, timerSeconds: 30, startPricePaise: 500_00 });
const L2 = lotFx({ id: 'lot-porsche', title: 'Porsche 911 GT3', position: 2, type: 'sudden_death', timerSeconds: 15 });
const UNSOLD = lotFx({ id: 'lot-camaro', title: "'67 Camaro", position: 3, status: 'unsold', startPricePaise: 500_00 });
const BN = lotFx({ id: 'lot-5pack', title: 'Mainline 5-pack', position: 4, type: 'buy_now', buyNowPricePaise: 299_00, startPricePaise: 0, quantity: 10, quantitySold: 1 });

function mount(show = showFx({ lots: [L1, L2, UNSOLD, BN] })) {
  api.on('GET', `/seller/shows/${SHOW}`, () => show);
  return renderAt(routes, `/seller/shows/${SHOW}/studio`);
}

beforeEach(() => {
  installDeadSocket();
  live.reset();
  stage.props = [];
  api = new FakeApi().install();
  stubSession(api);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('camera privacy (SELLER_ADMIN_UX-14 / REALTIME-9)', () => {
  it('previews privately before going live, asks before going live, then publishes', async () => {
    api.on('POST', `/seller/shows/${SHOW}/go-live`, { ok: true });
    mount(showFx({ status: 'scheduled', lots: [L1] }));
    const cam = await screen.findByTestId('stage');
    expect(cam.dataset.publish).toBe('false');
    expect(screen.getByText(/Only you can see this camera/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Go live now/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Go live now?' });
    expect(api.sent('POST', `/seller/shows/${SHOW}/go-live`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: /Go live/ }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/go-live`)).toHaveLength(1));

    act(() => live.set({ status: 'live' }));
    await waitFor(() => expect(screen.getByTestId('stage').dataset.publish).toBe('true'));
  });
});

describe('starting lots (SELLER_ADMIN_UX-7)', () => {
  it('Start next uses each lot’s own timer and type; overrides apply once, then reset', async () => {
    api.on('POST', `/seller/shows/${SHOW}/start-next`, null);
    mount();
    const start = await screen.findByRole('button', { name: /Start next/ });
    expect(start.textContent).toContain('Nissan Skyline R34 · 30s');

    fireEvent.click(start);
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)[0].body).toEqual({});

    const timer = screen.getByLabelText('Timer for the next lot') as HTMLSelectElement;
    fireEvent.change(timer, { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: /Sudden death/ }));
    expect(screen.getByRole('button', { name: /Start next/ }).textContent).toContain('45s · ⚡ sudden death');
    fireEvent.click(screen.getByRole('button', { name: /Start next/ }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)).toHaveLength(2));
    expect(api.sent('POST', `/seller/shows/${SHOW}/start-next`)[1].body).toEqual({ timerSeconds: 45, type: 'sudden_death' });
    await waitFor(() => expect((screen.getByLabelText('Timer for the next lot') as HTMLSelectElement).value).toBe(''));
    expect(screen.getByRole('button', { name: /Sudden death/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('shows the started lot at once from the REST reply', async () => {
    const applied: unknown[] = [];
    live.set({ applyLotState: (st) => applied.push(st) });
    const st = { lotId: L1.id, showId: SHOW, title: L1.title, endsAt: Date.now() + 30_000, price: 500_00 };
    api.on('POST', `/seller/shows/${SHOW}/start-next`, st);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /Start next/ }));
    await waitFor(() => expect(applied).toEqual([st]));
  });

  it('run sheet: per-lot start sends no overrides, remove asks first', async () => {
    api.on('POST', '/seller/lots/:id/start', null);
    api.on('DELETE', '/seller/lots/:id', { ok: true });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Open run sheet' }));
    const drawer = await screen.findByRole('dialog', { name: 'Run sheet' });
    expect(within(drawer).getByText(/from ₹1 · 15s · Sudden death/)).toBeTruthy();
    fireEvent.click(within(drawer).getByRole('button', { name: `Start ${L2.title}` }));
    await waitFor(() => expect(api.sent('POST', `/seller/lots/${L2.id}/start`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/lots/${L2.id}/start`)[0].body).toEqual({});

    fireEvent.click(await screen.findByRole('button', { name: 'Open run sheet' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Run sheet' })).getByRole('button', { name: `Remove ${L1.title}` }));
    const ask = await screen.findByRole('dialog', { name: `Remove ${L1.title}?` });
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(api.sent('DELETE', `/seller/lots/${L1.id}`)).toHaveLength(0);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Run sheet' })).getByRole('button', { name: `Remove ${L1.title}` }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: `Remove ${L1.title}?` })).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.sent('DELETE', `/seller/lots/${L1.id}`)).toHaveLength(1));
  });

  it('End show asks first and waits for the running auction', async () => {
    api.on('POST', `/seller/shows/${SHOW}/end`, { ok: true });
    live.set({ status: 'live', activeLot: { lotId: L1.id, showId: SHOW, title: L1.title, imageUrl: null, condition: 'Mint', type: 'auction', startPrice: 100, price: 900_00, highBidder: { id: 'u2', handle: 'rohan_hw' }, bidCount: 3, minNextBid: 950_00, endsAt: Date.now() + 20_000, timerSeconds: 30, serverNow: Date.now() } });
    mount();
    expect((await screen.findByRole('button', { name: /End show \(after this auction\)/ })).hasAttribute('disabled')).toBe(true);
    act(() => live.set({ activeLot: null }));
    fireEvent.click(await screen.findByRole('button', { name: 'End show' }));
    const ask = await screen.findByRole('dialog', { name: 'End the show?' });
    expect(ask.textContent).toMatch(/2 items in Up next won’t be auctioned/);
    fireEvent.click(within(ask).getByRole('button', { name: 'End show' }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/end`)).toHaveLength(1));
  });
});

describe('current lot and bid history', () => {
  it('pins price, leader and countdown under the camera and lists recent bids', async () => {
    live.set({
      activeLot: {
        lotId: L1.id, showId: SHOW, title: L1.title, imageUrl: null, condition: 'Mint', type: 'auction', startPrice: 500_00, price: 1_200_00,
        highBidder: { id: 'u3', handle: 'priya_cards' }, bidCount: 2, minNextBid: 1_250_00, endsAt: Date.now() + 15_000, timerSeconds: 30, serverNow: Date.now(),
        recentBids: [{ handle: 'priya_cards', amount: 1_200_00, at: Date.now(), auto: true }, { handle: 'rohan_hw', amount: 1_100_00, at: Date.now() - 2000 }],
      },
    });
    mount();
    expect(await screen.findByText(/@priya_cards leads · 2 bids/)).toBeTruthy();
    const history = screen.getByRole('list', { name: 'Bid history' });
    const rows = within(history).getAllByRole('listitem');
    expect(rows[0].textContent).toMatch(/@priya_cards.*max bid.*₹1,200/);
    expect(rows[1].textContent).toMatch(/@rohan_hw.*₹1,100/);
    expect(screen.getByText('Auction running…')).toBeTruthy();
  });
});

describe('chat moderation (SELLER_ADMIN_UX-3)', () => {
  it('tapping a message asks before muting; the host’s own lines and system lines aren’t tappable', async () => {
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView');
    api.on('POST', `/seller/shows/${SHOW}/mute`, { ok: true });
    live.set({
      chat: [
        { id: 'c1', text: 'Diecast Dada is live!', system: true, createdAt: '', user: null },
        { id: 'c2', text: 'call me on 98xxxx', system: false, createdAt: '', user: { id: 'troll-1', handle: 'troll' } },
        { id: 'c3', text: 'welcome all', system: false, createdAt: '', user: { id: 'seller-1', handle: 'diecast_dada' } },
      ],
    });
    mount();
    const overlay = await screen.findByLabelText('Recent chat');
    expect(within(overlay).queryByRole('button', { name: /welcome all/ })).toBeNull();
    fireEvent.click(within(overlay).getByRole('button', { name: /@troll call me/ }));
    const ask = await screen.findByRole('dialog', { name: 'Mute @troll?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(api.sent('POST', `/seller/shows/${SHOW}/mute`)).toHaveLength(0);

    fireEvent.click(within(overlay).getByRole('button', { name: /@troll call me/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Mute @troll?' })).getByRole('button', { name: 'Mute' }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/mute`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/shows/${SHOW}/mute`)[0].body).toEqual({ userId: 'troll-1' });

    act(() => live.set({ chat: [...live.get().chat, { id: 'c4', text: 'new msg', system: false, createdAt: '', user: { id: 'u9', handle: 'x' } }] }));
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('chat panel auto-scroll (REALTIME-13)', () => {
  const msg = (i: number): StudioChatMsg => ({ id: `m${i}`, text: `message ${i}`, system: false, user: { id: `u${i}`, handle: `user${i}` } });
  let push: (m: StudioChatMsg) => void = () => undefined;
  function Harness({ initial }: { initial: StudioChatMsg[] }) {
    const [chat, setChat] = useState(initial);
    // mimic the client cap: the buffer length stops changing once full
    push = (m) => setChat((c) => [...c.slice(1), m]);
    return <ChatPanel chat={chat} hostId="seller-1" onPick={() => undefined} className="h-64" />;
  }
  const metrics = (el: HTMLElement, m: { scrollHeight: number; clientHeight: number }) => {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => m.scrollHeight });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => m.clientHeight });
  };

  it('follows new messages at the bottom, even with a full buffer, and only the box scrolls', () => {
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(<Harness initial={Array.from({ length: 100 }, (_, i) => msg(i))} />);
    const box = screen.getByTestId('studio-chat');
    const m = { scrollHeight: 4000, clientHeight: 300 };
    metrics(box, m);
    box.scrollTop = 3700; // at the bottom
    fireEvent.scroll(box);
    m.scrollHeight = 4040;
    act(() => push(msg(100)));
    expect(box.scrollTop).toBe(4040);
    m.scrollHeight = 4080;
    act(() => push(msg(101)));
    expect(box.scrollTop).toBe(4080);
    expect(spy).not.toHaveBeenCalled();
  });

  it('leaves a reader who scrolled up alone and offers a jump pill', () => {
    render(<Harness initial={Array.from({ length: 100 }, (_, i) => msg(i))} />);
    const box = screen.getByTestId('studio-chat');
    const m = { scrollHeight: 4000, clientHeight: 300 };
    metrics(box, m);
    box.scrollTop = 1200;
    fireEvent.scroll(box);
    act(() => push(msg(100)));
    act(() => push(msg(101)));
    expect(box.scrollTop).toBe(1200);
    fireEvent.click(screen.getByRole('button', { name: /2 new messages/ }));
    expect(box.scrollTop).toBe(4000);
    expect(screen.queryByRole('button', { name: /new message/ })).toBeNull();
  });
});

describe('quick lot (SELLER_ADMIN_UX-8)', () => {
  it('can be prepared during an auction, keeps the typed item on failure, and queues it next', async () => {
    live.set({ activeLot: { lotId: L1.id, showId: SHOW, title: L1.title, imageUrl: null, condition: 'Mint', type: 'auction', startPrice: 100, price: 100, highBidder: null, bidCount: 0, minNextBid: 100, endsAt: Date.now() + 20_000, timerSeconds: 20, serverNow: Date.now() } });
    let attempts = 0;
    api.on('POST', `/seller/shows/${SHOW}/lots`, () => (++attempts === 1 ? new Fail(400, 'BAD_STATE', 'Could not add the item, try again') : { id: 'lot-new' }));
    api.on('POST', `/seller/shows/${SHOW}/reorder`, { ok: true });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '+ Quick' }));
    const sheet = await screen.findByRole('dialog', { name: 'Prepare the next item' });
    fireEvent.change(within(sheet).getByLabelText('Item title'), { target: { value: 'Lamborghini Countach' } });
    fireEvent.change(within(sheet).getByLabelText('Starting bid (₹)'), { target: { value: '250.50' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Queue as next item' }));
    expect(await screen.findByText('Could not add the item, try again')).toBeTruthy();
    expect((within(screen.getByRole('dialog', { name: 'Prepare the next item' })).getByLabelText('Item title') as HTMLInputElement).value).toBe('Lamborghini Countach');

    fireEvent.click(within(screen.getByRole('dialog', { name: 'Prepare the next item' })).getByRole('button', { name: 'Queue as next item' }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/reorder`)).toHaveLength(1));
    const created = api.sent('POST', `/seller/shows/${SHOW}/lots`)[1].body;
    expect(created).toMatchObject({ title: 'Lamborghini Countach', type: 'auction', startPricePaise: 25_050 });
    expect(created.startNow).toBeUndefined();
    const order: string[] = api.sent('POST', `/seller/shows/${SHOW}/reorder`)[0].body.lotIds;
    expect(order.indexOf('lot-new')).toBeLessThan(order.indexOf(L2.id));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Prepare the next item' })).toBeNull());
  });

  it('starts at once when nothing is running', async () => {
    api.on('POST', `/seller/shows/${SHOW}/lots`, { id: 'lot-new' });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '+ Quick' }));
    const sheet = await screen.findByRole('dialog', { name: /Quick lot/ });
    fireEvent.change(within(sheet).getByLabelText('Item title'), { target: { value: 'Ferrari F40' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Start auction now' }));
    await waitFor(() => expect(api.sent('POST', `/seller/shows/${SHOW}/lots`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/shows/${SHOW}/lots`)[0].body).toMatchObject({ title: 'Ferrari F40', startNow: true });
  });

  it('opens empty after a successful listing (no duplicate of the item just sold)', async () => {
    api.on('POST', `/seller/shows/${SHOW}/lots`, { id: 'lot-new' });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '+ Quick' }));
    let sheet = await screen.findByRole('dialog', { name: /Quick lot/ });
    fireEvent.change(within(sheet).getByLabelText('Item title'), { target: { value: 'Ferrari F40' } });
    fireEvent.change(within(sheet).getByLabelText('Starting bid (₹)'), { target: { value: '300' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Start auction now' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Quick lot/ })).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '+ Quick' }));
    sheet = await screen.findByRole('dialog', { name: /Quick lot/ });
    expect((within(sheet).getByLabelText('Item title') as HTMLInputElement).value).toBe('');
    // A second tap can't start a copy of the sold item: the form asks for a title first.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Start auction now' }));
    expect(await within(sheet).findByRole('alert')).toBeTruthy();
    expect(api.sent('POST', `/seller/shows/${SHOW}/lots`)).toHaveLength(1);
  });

  it('keeps a half-typed draft when the sheet is closed without listing', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '+ Quick' }));
    let sheet = await screen.findByRole('dialog', { name: /Quick lot/ });
    fireEvent.change(within(sheet).getByLabelText('Item title'), { target: { value: 'Half typed' } });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Quick lot/ })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '+ Quick' }));
    sheet = await screen.findByRole('dialog', { name: /Quick lot/ });
    expect((within(sheet).getByLabelText('Item title') as HTMLInputElement).value).toBe('Half typed');
  });
});

describe('editing the run sheet live (SELLER_ADMIN_UX-9 / 10)', () => {
  it('relists an unsold item at a new price from the last result', async () => {
    api.on('POST', '/seller/lots/:id/relist', { id: 'lot-relisted' });
    live.set({ lastResult: { lotId: UNSOLD.id, showId: SHOW, result: 'unsold', seq: 1 } });
    mount();
    expect(await screen.findByText(/'67 Camaro passed with no bids/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '↻ Relist' }));
    const sheet = await screen.findByRole('dialog', { name: "Relist · '67 Camaro" });
    const price = within(sheet).getByLabelText('New starting bid (₹)') as HTMLInputElement;
    expect(price.value).toBe('500');
    fireEvent.change(price, { target: { value: '99.50' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Relist at ₹99.50' }));
    await waitFor(() => expect(api.sent('POST', `/seller/lots/${UNSOLD.id}/relist`)).toHaveLength(1));
    expect(api.sent('POST', `/seller/lots/${UNSOLD.id}/relist`)[0].body).toEqual({ startPricePaise: 9_950 });
  });

  it('edits a pending lot sending only the changed fields', async () => {
    api.on('PATCH', '/seller/lots/:id', { ok: true });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${L1.title}` }));
    const sheet = await screen.findByRole('dialog', { name: `Edit · ${L1.title}` });
    fireEvent.change(within(sheet).getByLabelText('Starting bid (₹)'), { target: { value: '450' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.sent('PATCH', `/seller/lots/${L1.id}`)).toHaveLength(1));
    expect(api.sent('PATCH', `/seller/lots/${L1.id}`)[0].body).toEqual({ startPricePaise: 45_000 });
  });

  it('Buy Now stock can be lowered (not below sold) and the listing withdrawn after asking', async () => {
    api.on('PATCH', '/seller/lots/:id', { ok: true });
    api.on('DELETE', '/seller/lots/:id', { ok: true });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${BN.title}` }));
    let sheet = await screen.findByRole('dialog', { name: `Edit · ${BN.title}` });
    const qty = within(sheet).getByLabelText('Quantity (1 sold)') as HTMLInputElement;
    fireEvent.change(qty, { target: { value: '0' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save changes' }));
    expect(await within(sheet).findByRole('alert')).toBeTruthy();
    fireEvent.change(qty, { target: { value: '8' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.sent('PATCH', `/seller/lots/${BN.id}`)).toHaveLength(1));
    expect(api.sent('PATCH', `/seller/lots/${BN.id}`)[0].body).toEqual({ quantity: 8 });

    fireEvent.click(screen.getAllByRole('button', { name: 'Withdraw' })[0]);
    sheet = await screen.findByRole('dialog', { name: `Withdraw ${BN.title}?` });
    expect(sheet.textContent).toMatch(/1 already sold stay valid/);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Withdraw' }));
    await waitFor(() => expect(api.sent('DELETE', `/seller/lots/${BN.id}`)).toHaveLength(1));
  });
});

describe('load failures', () => {
  it('shows a retryable error instead of spinning forever', async () => {
    let fail = true;
    api.on('GET', `/seller/shows/${SHOW}`, () => (fail ? new Fail(503, 'UNAVAILABLE', 'Server busy') : showFx({ lots: [L1] })));
    renderAt(routes, `/seller/shows/${SHOW}/studio`);
    expect(await screen.findByText('Couldn’t open the Studio')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: /Start next/ })).toBeTruthy();
  });
});

describe('fix round 1: Studio', () => {
  it('hides Withdraw on a sold-out Buy Now listing (the server refuses it)', async () => {
    const soldOut = lotFx({ id: 'lot-gone', title: 'Sold-out 5-pack', position: 5, type: 'buy_now', buyNowPricePaise: 299_00, startPricePaise: 0, quantity: 3, quantitySold: 3, status: 'sold_out' });
    mount(showFx({ lots: [L1, BN, soldOut] }));
    await screen.findByText('Sold-out 5-pack');
    expect(screen.getAllByRole('button', { name: 'Withdraw' })).toHaveLength(1); // only the listing with stock
    fireEvent.click(screen.getByRole('button', { name: 'Open run sheet' }));
    const drawer = await screen.findByRole('dialog', { name: 'Run sheet' });
    fireEvent.click(within(drawer).getByRole('button', { name: /Buy Now/ }));
    expect(within(drawer).getAllByRole('button', { name: 'Withdraw' })).toHaveLength(1);
  });

  it('"Controls only" stops publishing from this device and watches silently; the choice is remembered (REALTIME-4)', async () => {
    mount();
    await screen.findByRole('button', { name: /Start next/ });
    expect(screen.getByTestId('stage').dataset.publish).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Controls only/ }));
    const ask = await screen.findByRole('dialog', { name: 'Stop the camera on this device?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Controls only' }));
    await waitFor(() => expect(screen.getByTestId('stage').dataset.publish).toBe('undefined'));
    const last = stage.props.at(-1);
    expect(last).toMatchObject({ isHost: false, listen: false });
    expect(localStorage.getItem(`boli.studio.camera.${SHOW}`)).toBe('elsewhere');
    cleanup();
    stage.props = [];
    mount();
    await screen.findByRole('button', { name: /Start next/ });
    expect(screen.getByRole('button', { name: /Controls only/ }).getAttribute('aria-pressed')).toBe('true');
    expect(stage.props.every((p) => p.isHost === false)).toBe(true);
  });

  it('lists muted viewers and unmutes one (SELLER_ADMIN_UX-3)', async () => {
    api.on('GET', `/seller/shows/${SHOW}/mutes`, [{ userId: 'troll-1', handle: 'troll', name: 'T' }]);
    api.on('DELETE', `/seller/shows/${SHOW}/mute/:userId`, { ok: true, unmuted: true });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /Muted viewers/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Muted in this show' });
    expect(await within(sheet).findByText('@troll')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Unmute' }));
    await waitFor(() => expect(api.sent('DELETE', `/seller/shows/${SHOW}/mute/troll-1`)).toHaveLength(1));
    expect(await within(sheet).findByText(/Nobody is muted/)).toBeTruthy();
  });

  it('the ended card shows the per-show money summary (SELLER_ADMIN_UX-12)', async () => {
    mount(showFx({ status: 'ended', lots: [L1], gmv: 10_000_00, buyers: 2, summary: { gmv: 10_000_00, refunded: 0, orders: 2, commission: 800_00, gst: 144_00, tds: 10_00, sellerNet: 9_046_00 } }));
    const summary = await screen.findByRole('region', { name: 'Show summary' });
    expect(summary.textContent).toMatch(/2 orders/);
    expect(summary.textContent).toMatch(/Your payout₹9,046/);
  });
});
