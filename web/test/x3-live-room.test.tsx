// Wave 2, live room (X3), full stack: the real ShowPage talking to the real Express app and Socket.IO
// handlers in one process. Up next card (I), undo start seen by viewers (E), bidding without leaving the
// room (D), the real bid cost and "Shipping paid ✓" (C), Report this show (F), reactions and the outbid
// flash (H), and the push offer after Follow (G).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider } from '../src/lib/auth';
import { setSocketFactory } from '../src/lib/socket';
import { ShowPage } from '../src/pages/ShowPage';
import { loadStack } from './load-stack';
import { bridgeFactory, currentBridge } from './socket-bridge';
import type { Stack } from './stack';

const offerPush = vi.hoisted(() => vi.fn());
vi.mock('../src/components/PushPrompt', () => ({ usePushPrompt: () => offerPush }));

function Root() {
  return (
    <ToastProvider>
      <AuthProvider>
        <Outlet />
      </AuthProvider>
    </ToastProvider>
  );
}
const routes = [
  {
    element: <Root />,
    children: [
      { path: '/show/:id', element: <ShowPage /> },
      { path: '/login', element: <p>Login page</p> },
      { path: '/', element: <p>Home page</p> },
    ],
  },
];

let stack: Stack;
let realFetch: typeof fetch;
let showId: string;
let sellerId: string;
let lotIds: Record<string, string>;

const CAMARO = "'67 Camaro Super Treasure Hunt";
const SKYLINE = 'Nissan Skyline GT-R R34 (RLC)';
const PORSCHE = 'Porsche 911 GT3 Car Culture';
const DATSUN = 'Datsun 510 Wagon (Japan card)';
const ADDRESS = { name: 'Test Buyer', phone: '9111111100', line1: '1 MG Road', city: 'Pune', state: 'Maharashtra', pincode: '411001' };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = () => stack.built.ctx.db;

async function renderAt(path: string, handle?: string) {
  if (handle) localStorage.setItem('boli.token', await stack.tokenFor(handle));
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

/** A buyer with no money (and optionally no 18+ or address). */
async function makeUser(handle: string, opts: { adult?: boolean; address?: boolean } = {}) {
  const phone = `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  await db().query(
    `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address) VALUES ($1, $2, $3, 'Test', $4, TRUE, $5::jsonb)`,
    [randomUUID(), phone, handle, opts.adult ?? true, opts.address === false ? null : JSON.stringify(ADDRESS)],
  );
}

async function start(title: string, timerSeconds = 60) {
  await act(async () => {
    await stack.built.ctx.engine.startLot(sellerId, lotIds[title], { timerSeconds });
  });
}

beforeAll(async () => {
  const { startStack } = await loadStack();
  stack = await startStack();
  realFetch = globalThis.fetch;
  const { rows } = await db().query(
    `SELECT sh.id FROM shows sh JOIN sellers s ON s.user_id = sh.seller_id WHERE s.store_name = 'Diecast Dada' ORDER BY sh.created_at LIMIT 1`,
  );
  showId = rows[0].id;
  sellerId = await stack.userId('diecast_dada');
  const { goLive } = await import('../../server/src/services/shows.ts');
  await goLive(stack.built.ctx, sellerId, showId);
  const lots = await db().query('SELECT id, title FROM lots WHERE show_id=$1', [showId]);
  lotIds = Object.fromEntries(lots.rows.map((r: { id: string; title: string }) => [r.title, r.id]));
});
afterAll(async () => {
  setSocketFactory(null);
  await stack?.close();
});
beforeEach(() => {
  setSocketFactory(bridgeFactory(stack.io));
  offerPush.mockClear();
});
afterEach(async () => {
  cleanup();
  globalThis.fetch = realFetch;
  localStorage.clear();
  await act(async () => {
    await stack.built.ctx.engine.cancelActive(showId, 'pending');
  });
});

describe('live room, wave 2 (full stack)', () => {
  it('between lots shows the next item with its start price and Save, instead of dead air (I)', async () => {
    await renderAt(`/show/${showId}`);
    const card = await screen.findByRole('group', { name: 'Up next' });
    expect(within(card).getByText(CAMARO)).toBeTruthy();
    expect(within(card).getByText('Starts at ₹1')).toBeTruthy();
    expect(within(card).getByText('+3 more after this')).toBeTruthy();
    expect(screen.queryByText(/Waiting for the next item/)).toBeNull();
    // A guest saving logs in right here instead of leaving the room.
    fireEvent.click(within(card).getByRole('button', { name: `Save ${CAMARO}` }));
    expect(await screen.findByRole('dialog', { name: 'Log in to save this item' })).toBeTruthy();
    cleanup();

    await renderAt(`/show/${showId}`, 'priya_cards');
    const mine = await screen.findByRole('group', { name: 'Up next' });
    fireEvent.click(await within(mine).findByRole('button', { name: `Save ${CAMARO}` }));
    await waitFor(() => expect(within(mine).getByRole('button', { name: `Remove ${CAMARO} from saved` }).getAttribute('aria-pressed')).toBe('true'));
    const { rows } = await db().query('SELECT 1 FROM watchlist WHERE user_id = $1 AND lot_id = $2', [await stack.userId('priya_cards'), lotIds[CAMARO]]);
    expect(rows).toHaveLength(1);
  });

  it('viewers see "Seller pulled this item" when the seller undoes a start, and the item is back in Up next (E)', async () => {
    await start(DATSUN);
    await renderAt(`/show/${showId}`, 'rohan_hw');
    await screen.findByRole('button', { name: /Bid ₹1$/ });
    await act(async () => {
      await stack.built.ctx.engine.cancelUnbidLot(sellerId, lotIds[DATSUN]);
    });
    // A visible pill (aria-hidden) plus the screen-reader announcement.
    const pulled = await screen.findAllByText('Seller pulled this item');
    expect(pulled.some((n) => n.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(pulled.some((n) => n.closest('[aria-live]'))).toBe(true);
    expect(screen.queryByRole('button', { name: /Bid ₹1$/ })).toBeNull();
    const card = await screen.findByRole('group', { name: 'Up next' });
    expect(within(card).getByText('+3 more after this')).toBeTruthy(); // Camaro first; Datsun is pending again
  });

  it('a guest logs in, sets a handle + 18+, adds an address and money without leaving the room, and the tapped bid goes in (D)', async () => {
    await start(PORSCHE);
    const router = await renderAt(`/show/${showId}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Log in to bid ₹1' }));

    let sheet = await screen.findByRole('dialog', { name: 'Log in to bid' });
    // The lot and its countdown stay in view over the video.
    expect(within(sheet).getByText(PORSCHE)).toBeTruthy();
    expect(within(sheet).getByRole('timer')).toBeTruthy();
    fireEvent.change(within(sheet).getByLabelText('Mobile number'), { target: { value: '+91 93333 00001' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Get OTP' }));
    fireEvent.change(await within(sheet).findByLabelText('6-digit OTP'), { target: { value: '123456' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Verify & continue' }));

    sheet = await screen.findByRole('dialog', { name: 'Your bidder profile' }, { timeout: 4000 });
    expect(within(sheet).getByText('✓ Log in')).toBeTruthy();
    fireEvent.change(within(sheet).getByLabelText(/Your handle/), { target: { value: 'room_guest1' } });
    fireEvent.click(within(sheet).getByRole('checkbox'));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));

    sheet = await screen.findByRole('dialog', { name: 'Delivery address' });
    fireEvent.change(within(sheet).getByLabelText('Full name'), { target: { value: 'Asha Rao' } });
    fireEvent.change(within(sheet).getByLabelText('Phone'), { target: { value: '9333300001' } });
    fireEvent.change(within(sheet).getByLabelText('House / flat, street'), { target: { value: '12 MG Road' } });
    fireEvent.change(within(sheet).getByLabelText('City'), { target: { value: 'Pune' } });
    fireEvent.change(within(sheet).getByLabelText('Pincode'), { target: { value: '411001' } });
    fireEvent.change(within(sheet).getByLabelText('State'), { target: { value: 'Maharashtra' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save address' }));

    // A new account has no money: the bid is tried, refused, and the money step follows.
    sheet = await screen.findByRole('dialog', { name: 'Add money' }, { timeout: 4000 });
    expect(within(sheet).getByText(/Add ₹80 to bid ₹1 \(includes ₹79 shipping/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add ₹100 via UPI' }));

    expect(await screen.findByRole('button', { name: /winning/i }, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(router.state.location.pathname).toBe(`/show/${showId}`);
    const { rows } = await db().query(`SELECT is_adult, onboarded, address->>'city' AS city FROM users WHERE handle = 'room_guest1'`);
    expect(rows[0]).toEqual({ is_adult: true, onboarded: true, city: 'Pune' });
    const placed = currentBridge().of('bid:place');
    expect(placed.at(-1)).toMatchObject({ lotId: lotIds[PORSCHE], amount: 100 });
  });

  it('if someone bid meanwhile, the sheet shows the new minimum instead of bidding more on its own (D)', async () => {
    await makeUser('moved_buyer');
    await start(SKYLINE);
    await renderAt(`/show/${showId}`, 'moved_buyer');
    fireEvent.click(await screen.findByRole('button', { name: /Bid ₹500$/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Add money' });
    await act(async () => {
      await stack.built.ctx.engine.placeBid(await stack.userId('priya_cards'), lotIds[SKYLINE], 550_00);
    });
    fireEvent.change(within(sheet).getByLabelText('Amount to add in rupees'), { target: { value: '2000' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add ₹2,000 via UPI' }));

    const moved = await screen.findByRole('dialog', { name: 'The price moved' });
    const sent = currentBridge().of('bid:place').length;
    const again = within(moved).getByRole('button', { name: /^Bid ₹\d/ });
    expect(again.textContent).not.toBe('Bid ₹500');
    await sleep(50);
    expect(currentBridge().of('bid:place')).toHaveLength(sent); // nothing more until the buyer says so
    fireEvent.click(again);
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();
    expect(currentBridge().of('bid:place').at(-1)!.amount).toBeGreaterThan(550_00);
  });

  it('if the lot closed meanwhile, the sheet says so and bids nothing (D)', async () => {
    await makeUser('late_buyer');
    await start(DATSUN);
    await renderAt(`/show/${showId}`, 'late_buyer');
    fireEvent.click(await screen.findByRole('button', { name: /Bid ₹1$/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Add money' });
    await act(async () => {
      await stack.built.ctx.engine.finalizeNow(lotIds[DATSUN]);
    });
    const sent = currentBridge().of('bid:place').length;
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add ₹100 via UPI' }));
    const closed = await screen.findByRole('dialog', { name: 'That item has closed' });
    expect(currentBridge().of('bid:place')).toHaveLength(sent);
    fireEvent.click(within(closed).getByRole('button', { name: 'Back to the show' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows the real cost before the first win, then "Shipping paid ✓ · N items", Buy Now included (C)', async () => {
    await start(CAMARO);
    await renderAt(`/show/${showId}`, 'priya_cards');
    const bid = await screen.findByRole('button', { name: /Bid ₹1$/ });
    expect(within(bid).getByText('+₹79 shipping once')).toBeTruthy();
    expect(screen.getByText('Shipping ₹79 once per show')).toBeTruthy();
    fireEvent.click(bid);
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();
    expect(screen.queryByText('+₹79 shipping once')).toBeNull();

    await act(async () => {
      await stack.built.ctx.engine.finalizeNow(lotIds[CAMARO]);
    });
    expect(await screen.findByText('You won!')).toBeTruthy();
    expect(screen.getByText(/\+ ₹79 shipping \(once for this show\)/)).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Shipping paid ✓ · 1 item' })).toBeTruthy();

    await start(PORSCHE);
    const next = await screen.findByRole('button', { name: /Bid ₹1$/ });
    expect(within(next).queryByText(/shipping once/)).toBeNull(); // every next win ships free

    // A Buy Now joins the same bundle.
    fireEvent.click(screen.getByRole('button', { name: /^Items and Buy Now, 1 item in your order/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Buy Now \(/ }));
    const buy = await screen.findByRole('button', { name: 'Buy Protector case (pack of 10) for ₹199' });
    await waitFor(() => expect(buy.hasAttribute('disabled')).toBe(false));
    fireEvent.click(buy);
    const confirm = await screen.findByRole('dialog', { name: 'Buy Protector case (pack of 10)?' });
    expect(within(confirm).getByText('already covered')).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Pay ₹199 from wallet' }));
    expect(await screen.findByRole('button', { name: 'Shipping paid ✓ · 2 items' })).toBeTruthy();

    // A fresh room knows it from the server (myBundle), Buy Now included.
    cleanup();
    await renderAt(`/show/${showId}`, 'priya_cards');
    expect(await screen.findByRole('button', { name: 'Shipping paid ✓ · 2 items' })).toBeTruthy();
    expect(screen.queryByText('+₹79 shipping once')).toBeNull();
  });

  it('"Report this show" from the ⋯ menu files a report; "Something else" needs a few words (F)', async () => {
    await renderAt(`/show/${showId}`, 'rohan_hw');
    fireEvent.click(await screen.findByRole('button', { name: 'More options' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'More options' })).getByRole('button', { name: /Report this show/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Report this show' });
    const send = within(sheet).getByRole('button', { name: 'Send report' });
    expect(send.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(sheet).getByRole('radio', { name: /Something else/ }));
    expect(send.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(sheet).getByRole('radio', { name: /Fake bidding/ }));
    fireEvent.change(within(sheet).getByLabelText(/Details/), { target: { value: 'Same two accounts keep raising each other' } });
    fireEvent.click(send);
    expect(await screen.findByText('Thanks for telling us. Our team will look into this show.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Report this show' })).toBeNull());
    const { rows } = await db().query('SELECT reason, details FROM reports WHERE show_id = $1 AND reporter_id = $2', [showId, await stack.userId('rohan_hw')]);
    expect(rows).toEqual([{ reason: 'fake_bidding', details: 'Same two accounts keep raising each other' }]);
  });

  it('reactions float over the video, one per second is sent, and mine don’t float twice (H)', async () => {
    await renderAt(`/show/${showId}`, 'priya_cards');
    fireEvent.click(await screen.findByRole('button', { name: 'Send a reaction' }));
    const tray = await screen.findByRole('group', { name: 'Reactions' });
    await waitFor(() => expect(currentBridge().of('show:join').length).toBeGreaterThan(0));
    await sleep(50);
    fireEvent.click(within(tray).getByRole('button', { name: 'React 🔥' }));
    fireEvent.click(within(tray).getByRole('button', { name: 'React 🔥' }));
    const floats = (e: string) => [...document.querySelectorAll('.boli-float')].filter((n) => n.textContent === e).length;
    expect(floats('🔥')).toBe(2); // every tap floats at once…
    expect(currentBridge().of('reaction')).toEqual([{ showId, emoji: '🔥' }]); // …one is sent
    await sleep(700); // the server's 500 ms batch comes back with my own 🔥: not floated again
    expect(floats('🔥')).toBeLessThanOrEqual(2);
    act(() => currentBridge().serverEvent('reactions', { showId, counts: { '😍': 3 } }));
    expect(floats('😍')).toBe(3);
  });

  it('the price pulses red when I’m outbid, and Follow offers push notifications (H, G)', async () => {
    await start(PORSCHE);
    await renderAt(`/show/${showId}`, 'priya_cards');
    fireEvent.click(await screen.findByRole('button', { name: /Bid ₹1$/ }));
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();
    expect(document.querySelector('.boli-outbid')).toBeNull();
    await act(async () => {
      await stack.built.ctx.engine.placeBid(await stack.userId('rohan_hw'), lotIds[PORSCHE], 11_00); // ₹1 + the ₹10 step
    });
    await waitFor(() => expect(document.querySelector('.boli-outbid')?.textContent).toBe('₹11'));

    let follow = screen.getByRole('button', { name: /^Follow(ing)?$/ });
    if (follow.textContent === 'Following') {
      fireEvent.click(follow);
      follow = await screen.findByRole('button', { name: 'Follow' });
    }
    expect(offerPush).not.toHaveBeenCalled();
    fireEvent.click(follow);
    expect(await screen.findByRole('button', { name: 'Following' })).toBeTruthy();
    expect(offerPush).toHaveBeenCalledWith({ kind: 'follow', storeName: 'Diecast Dada' });
  });
});
