// Live room, full stack: the real ShowPage + useLiveShow + socket client talking to the real
// Express app and Socket.IO handlers in one process (see stack.ts and socket-bridge.ts).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider } from '../src/lib/auth';
import { setSocketFactory } from '../src/lib/socket';
import { ShowPage } from '../src/pages/ShowPage';
import { loadStack } from './load-stack';
import { bridgeFactory, currentBridge } from './socket-bridge';
import type { Stack } from './stack';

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
      { path: '/orders', element: <p>Orders page</p> },
      { path: '/onboarding', element: <p>Onboarding page</p> },
    ],
  },
];

let stack: Stack;
let realFetch: typeof fetch;
let showId: string;
let sellerId: string;
let lotIds: Record<string, string>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function renderAt(path: string, handle?: string) {
  if (handle) localStorage.setItem('boli.token', await stack.tokenFor(handle));
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

async function showOf(store: string) {
  const { rows } = await stack.built.ctx.db.query(
    `SELECT sh.id FROM shows sh JOIN sellers s ON s.user_id = sh.seller_id WHERE s.store_name = $1 ORDER BY sh.created_at LIMIT 1`,
    [store],
  );
  return rows[0].id as string;
}

async function start(title: string, timerSeconds = 60) {
  await act(async () => {
    await stack.built.ctx.engine.startLot(sellerId, lotIds[title], { timerSeconds });
  });
}

/** Ends whatever lot is running in the show (cancelled lots go back to pending). */
async function stopRunningLot() {
  await act(async () => {
    await stack.built.ctx.engine.cancelActive(showId, 'pending');
  });
}

beforeAll(async () => {
  const { startStack } = await loadStack();
  stack = await startStack();
  realFetch = globalThis.fetch;
  showId = await showOf('Diecast Dada');
  sellerId = await stack.userId('diecast_dada');
  const { goLive } = await import('../../server/src/services/shows.ts');
  await goLive(stack.built.ctx, sellerId, showId);
  const { rows } = await stack.built.ctx.db.query('SELECT id, title FROM lots WHERE show_id=$1', [showId]);
  lotIds = Object.fromEntries(rows.map((r: { id: string; title: string }) => [r.title, r.id]));
});
afterAll(async () => {
  setSocketFactory(null);
  await stack?.close();
});
beforeEach(() => {
  // A fresh connection per test, made with the token the test sets.
  setSocketFactory(bridgeFactory(stack.io));
});
afterEach(async () => {
  cleanup();
  globalThis.fetch = realFetch;
  localStorage.clear();
  await stopRunningLot();
});

describe('live room (full stack)', () => {
  it('guests get a tappable "Log in to bid" button, never a fake "You’re winning" (BUYER_UX-2)', async () => {
    await start("'67 Camaro Super Treasure Hunt");
    const router = await renderAt(`/show/${showId}`);
    const btn = await screen.findByRole('button', { name: 'Log in to bid ₹1' });
    expect(btn.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText(/winning/i)).toBeNull();
    fireEvent.click(btn);
    // Wave 2 D: logging in happens over the video, without leaving the room.
    const sheet = await screen.findByRole('dialog', { name: 'Log in to bid' });
    expect(within(sheet).getByLabelText('Mobile number')).toBeTruthy();
    expect(router.state.location.pathname).toBe(`/show/${showId}`);
  });

  it('bids, alerts when outbid in the room, wins, and the win overlay never covers the next lot (BUYER_UX-1, -11)', async () => {
    const { ctx } = stack.built;
    const camaro = lotIds["'67 Camaro Super Treasure Hunt"];
    await start("'67 Camaro Super Treasure Hunt");
    await renderAt(`/show/${showId}`, 'rohan_hw');
    fireEvent.click(await screen.findByRole('button', { name: /Bid ₹1$/ }));
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();
    expect(currentBridge().of('bid:place')[0]).toMatchObject({ lotId: camaro, amount: 100, requestId: expect.any(String) });

    const priya = await stack.userId('priya_cards');
    await act(async () => {
      await ctx.engine.placeBid(priya, camaro, 1100);
    });
    expect(await screen.findByText(/Outbid! Bid ₹21/)).toBeTruthy();
    const bid2 = await screen.findByRole('button', { name: /Bid ₹21$/ });
    await sleep(300); // the engine's per-user bid throttle
    fireEvent.click(bid2);
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();

    await act(async () => {
      await ctx.engine.finalizeNow(camaro);
    });
    expect(await screen.findByText('You won!')).toBeTruthy();
    expect(screen.getByText(/₹79 shipping/)).toBeTruthy(); // first win in this show pays shipping
    const order = (await ctx.db.query(`SELECT total_paise FROM orders WHERE show_id=$1 AND buyer_id=$2`, [showId, await stack.userId('rohan_hw')])).rows[0];
    expect(order.total_paise).toBe(2100 + 7900);

    // The seller starts the next item right away: the overlay must not stay on top of it.
    await start('Nissan Skyline GT-R R34 (RLC)');
    expect(await screen.findByRole('button', { name: /Bid ₹500$/ })).toBeTruthy();
    expect(screen.queryByText('You won!')).toBeNull();
    await sleep(3400);
    expect(screen.queryByText('You won!')).toBeNull();
  });

  it('the custom bid keeps what the buyer typed when others bid, submits with Enter, and closes when the lot ends (BUYER_UX-4)', async () => {
    const { ctx } = stack.built;
    const skyline = lotIds['Nissan Skyline GT-R R34 (RLC)'];
    await start('Nissan Skyline GT-R R34 (RLC)');
    await renderAt(`/show/${showId}`, 'rohan_hw');
    await screen.findByRole('button', { name: /Bid ₹500$/ });
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    const input = (await screen.findByLabelText('Bid amount in rupees')) as HTMLInputElement;
    expect(input.value).toBe('500');
    fireEvent.change(input, { target: { value: '900' } });

    const priya = await stack.userId('priya_cards');
    await act(async () => {
      await ctx.engine.placeBid(priya, skyline, 50_000);
    });
    const dialog = screen.getByRole('dialog', { name: 'Custom bid' });
    await within(dialog).findByText('Your bid · minimum ₹550'); // the live minimum moved…
    expect(input.value).toBe('900'); // …the typed amount did not

    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();
    expect(currentBridge().of('bid:place').at(-1)).toMatchObject({ lotId: skyline, amount: 90_000 });
    expect(screen.queryByRole('dialog', { name: 'Custom bid' })).toBeNull();

    // Opened for this lot, so it closes (with a note) when the lot ends.
    await new Promise((r) => setTimeout(r, 300)); // priya's per-user bid throttle
    await act(async () => {
      await ctx.engine.placeBid(priya, skyline, 95_000);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Custom' }));
    await screen.findByRole('dialog', { name: 'Custom bid' });
    await act(async () => {
      await ctx.engine.finalizeNow(skyline);
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Custom bid' })).toBeNull());
    expect(await screen.findByText('That item has closed')).toBeTruthy();
  });

  it('Buy Now asks for confirmation with the total, and sends the price the buyer saw (BUYER_UX-8)', async () => {
    const pack = lotIds['Hot Wheels Mainline 5-pack'];
    await renderAt(`/show/${showId}`, 'rohan_hw');
    fireEvent.click(await screen.findByRole('button', { name: /^Items and Buy Now/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Buy Now \(/ }));
    const buy = await screen.findByRole('button', { name: 'Buy Hot Wheels Mainline 5-pack for ₹349' });
    await waitFor(() => expect(buy.hasAttribute('disabled')).toBe(false));
    fireEvent.click(buy);
    const confirm = await screen.findByRole('dialog', { name: 'Buy Hot Wheels Mainline 5-pack?' });
    expect(currentBridge().of('buynow:purchase')).toHaveLength(0); // nothing charged yet
    // rohan already won in this show, so shipping is covered
    expect(within(confirm).getByText('already covered')).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Pay ₹349 from wallet' }));
    expect(await screen.findByText(/Bought Hot Wheels Mainline 5-pack!/)).toBeTruthy();
    expect(currentBridge().of('buynow:purchase')[0]).toMatchObject({ lotId: pack, qty: 1, expectedPricePaise: 34_900, requestId: expect.any(String) });
    const { rows } = await stack.built.ctx.db.query(
      `SELECT COUNT(*)::int AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.buyer_id=$1 AND oi.lot_id=$2`,
      [await stack.userId('rohan_hw'), pack],
    );
    expect(rows[0].n).toBe(1);
  });

  it('lot events patch the list in place; only a real list change re-fetches the show (FLOWS-15)', async () => {
    const { ctx } = stack.built;
    const showPath = `/api/shows/${showId}`;
    let fetches = 0;
    const base = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (url.replace(/^https?:\/\/[^/]+/, '') === showPath) fetches += 1;
      return base(input, init);
    }) as typeof fetch;

    await renderAt(`/show/${showId}`, 'priya_cards');
    fireEvent.click(await screen.findByRole('button', { name: /^Items and Buy Now/ }));
    await screen.findByText(/Up next \(\d+\)/);
    const upNextBefore = Number(/Up next \((\d+)\)/.exec(screen.getByText(/Up next \(\d+\)/).textContent!)![1]);
    expect(fetches).toBe(1);

    await start('Datsun 510 Wagon (Japan card)');
    await act(async () => {
      await ctx.engine.buyNow(await stack.userId('rohan_hw'), lotIds['Protector case (pack of 10)'], 1);
    });
    await act(async () => {
      await ctx.engine.finalizeNow(lotIds['Datsun 510 Wagon (Japan card)']);
    });
    // The list follows the events: the Datsun left "Up next" without a refetch.
    await waitFor(() => expect(screen.getByText(`Up next (${upNextBefore - 1})`)).toBeTruthy());
    await sleep(1700);
    expect(fetches).toBe(1);

    act(() => ctx.emit.toShow(showId, 'lots:changed', { showId }));
    await waitFor(() => expect(fetches).toBe(2), { timeout: 2500 });
  });

  it('a failed refresh keeps the live room on screen (BUYER_UX-3)', async () => {
    await start('Porsche 911 GT3 Car Culture');
    await renderAt(`/show/${showId}`, 'priya_cards');
    await screen.findByRole('button', { name: /Bid ₹1$/ });
    const base = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (url.endsWith(`/api/shows/${showId}`)) return Promise.reject(new TypeError('Failed to fetch'));
      return base(input, init);
    }) as typeof fetch;
    act(() => stack.built.ctx.emit.toShow(showId, 'lots:changed', { showId }));
    await sleep(2000);
    expect(screen.queryByText('Show not found')).toBeNull();
    expect(screen.getByRole('button', { name: /Bid ₹1$/ })).toBeTruthy();
    expect(screen.getByText('Porsche 911 GT3 Car Culture')).toBeTruthy();
  });

  it('says "not found" only for a 404, and offers a retry when the first load fails (BUYER_UX-3)', async () => {
    await renderAt('/show/00000000-0000-4000-8000-000000000000', 'priya_cards');
    expect(await screen.findByText('Show not found')).toBeTruthy();
    cleanup();

    const base = globalThis.fetch;
    let down = true;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (down && url.endsWith(`/api/shows/${showId}`)) return Promise.reject(new TypeError('Failed to fetch'));
      return base(input, init);
    }) as typeof fetch;
    await renderAt(`/show/${showId}`, 'priya_cards');
    expect(await screen.findByText('Couldn’t load this show')).toBeTruthy();
    expect(screen.queryByText('Show not found')).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: /^Items and Buy Now/ })).toBeTruthy();
  });

  it('pauses money buttons while offline and re-joins when the connection is back (REALTIME-2 / -11)', async () => {
    await start('Porsche 911 GT3 Car Culture');
    await renderAt(`/show/${showId}`, 'priya_cards');
    await screen.findByRole('button', { name: /Bid ₹1$/ });
    act(() => currentBridge().drop());
    const paused = await screen.findByRole('button', { name: 'Reconnecting…' });
    expect(paused.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Custom' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Reconnecting… bids are paused')).toBeTruthy();
    const joinsBefore = currentBridge().of('show:join').length;
    act(() => currentBridge().restore());
    const back = await screen.findByRole('button', { name: /Bid ₹1$/ });
    expect(back.hasAttribute('disabled')).toBe(false);
    expect(currentBridge().of('show:join').length).toBe(joinsBefore + 1);
  });

  it('running out of money opens an in-room top-up with the shortfall; paying keeps the buyer in the show (BUYER_UX-7)', async () => {
    const { ctx } = stack.built;
    await ctx.db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address)
       VALUES ('00000000-0000-4000-8000-0000000b0001','9111111112','broke_room','Broke',TRUE,TRUE,'{"name":"B","phone":"9111111112","line1":"x","city":"Pune","state":"MH","pincode":"411001"}'::jsonb)`,
    );
    await start('Porsche 911 GT3 Car Culture');
    const router = await renderAt(`/show/${showId}`, 'broke_room');
    fireEvent.click(await screen.findByRole('button', { name: /Bid ₹1$/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Add money' });
    expect(within(sheet).getByText(/Add ₹80 to bid ₹1 \(includes ₹79 shipping/)).toBeTruthy();
    expect((within(sheet).getByLabelText('Amount to add in rupees') as HTMLInputElement).value).toBe('100'); // ₹100 minimum
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add ₹100 via UPI' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add money' })).toBeNull());
    expect(router.state.location.pathname).toBe(`/show/${showId}`);
    // Wave 2 D: the bid the buyer tapped goes in by itself once the money is there.
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();
    expect(await screen.findByText('₹20 available')).toBeTruthy(); // ₹100 - (₹1 bid + ₹79 shipping) held
  });

  it('moving to another show starts a fresh room (BUYER_UX-10 / REALTIME-12)', async () => {
    await start('Porsche 911 GT3 Car Culture');
    const router = await renderAt(`/show/${showId}`, 'priya_cards');
    await screen.findByRole('button', { name: /Bid ₹1$/ });
    const other = await showOf('Card Wali');
    await act(async () => {
      await router.navigate(`/show/${other}`);
    });
    expect(await screen.findByText(/Remind me/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Bid ₹/ })).toBeNull();
    expect(screen.queryByText('Porsche 911 GT3 Car Culture')).toBeNull();
    await waitFor(() => expect(currentBridge().of('show:leave').some((p) => p.showId === showId)).toBe(true));
  });

  it('a bid over the exposure limit is explained, and the room keeps showing how far the buyer can go (wave 2 A)', async () => {
    const rohan = await stack.userId('rohan_hw');
    // An admin override that leaves exactly ₹15 of room for a bid, whatever rohan already has open.
    const auth = { headers: { Authorization: `Bearer ${await stack.tokenFor('rohan_hw')}` } };
    const meNow = await (await globalThis.fetch('/api/me', auth)).json();
    const showNow = await (await globalThis.fetch(`/api/shows/${showId}`, auth)).json();
    const shipping = showNow.myBundle?.shippingPaid ? 0 : showNow.shippingFeePaise;
    await stack.built.ctx.db.query('UPDATE users SET bid_limit_paise = $2 WHERE id = $1', [rohan, meNow.exposurePaise + shipping + 1500]);
    try {
      await start('Porsche 911 GT3 Car Culture');
      await renderAt(`/show/${showId}`, 'rohan_hw');
      await screen.findByRole('button', { name: /Bid ₹1$/ });
      fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
      const input = (await screen.findByLabelText('Bid amount in rupees')) as HTMLInputElement;
      fireEvent.change(input, { target: { value: '25' } });
      // /me carries the limit: the sheet warns before the tap, but the server has the final say.
      expect(await screen.findByText(/^Over your ₹[\d,]+ bid limit: you can bid up to ₹15 right now\.$/)).toBeTruthy();
      fireEvent.submit(input.closest('form')!);
      expect(await screen.findByText(/Your limit is ₹[\d,]+ across/)).toBeTruthy(); // the server's own explanation
      expect(currentBridge().of('bid:place').at(-1)).toMatchObject({ amount: 2500 });
      expect(await screen.findByText('Your bid limit allows up to ₹15 right now')).toBeTruthy();
      expect(screen.queryByText(/New accounts/)).toBeNull();
    } finally {
      await stack.built.ctx.db.query('UPDATE users SET bid_limit_paise = NULL WHERE id = $1', [rohan]);
    }
  });

  it('an under-18 profile confirms 18+ right in the room, and the bid goes in (BUYER_UX-17, wave 2 D)', async () => {
    await stack.built.ctx.db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address)
       VALUES ('minor1','9111111199','young_buyer','Young',FALSE,TRUE,'{"name":"Y","phone":"9111111199","line1":"x","city":"Pune","state":"MH","pincode":"411001"}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
    );
    await start('Porsche 911 GT3 Car Culture');
    const router = await renderAt(`/show/${showId}`, 'young_buyer');
    fireEvent.click(await screen.findByRole('button', { name: /^Bid ₹/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Your bidder profile' });
    expect(router.state.location.pathname).toBe(`/show/${showId}`);
    const cont = within(sheet).getByRole('button', { name: 'Continue' });
    expect(cont.hasAttribute('disabled')).toBe(true); // 18+ must be ticked
    fireEvent.click(within(sheet).getByRole('checkbox'));
    fireEvent.click(cont);
    // Adult now; the wallet is empty, so the money step follows in the same sheet.
    expect(await screen.findByRole('dialog', { name: 'Add money' })).toBeTruthy();
    expect((await stack.built.ctx.db.query(`SELECT is_adult FROM users WHERE id = 'minor1'`)).rows[0].is_adult).toBe(true);
    expect(router.state.location.pathname).toBe(`/show/${showId}`);
  });

  it('a logged-in buyer whose /me can’t be reached sees "Reconnecting…", not "Log in to bid"', async () => {
    await start('Porsche 911 GT3 Car Culture');
    const base = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (url.endsWith('/api/me')) return Promise.reject(new TypeError('Failed to fetch'));
      return base(input, init);
    }) as typeof fetch;
    await renderAt(`/show/${showId}`, 'priya_cards');
    const btn = await screen.findByRole('button', { name: 'Reconnecting…' });
    expect(btn.hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: /Log in to bid/ })).toBeNull();
  });

  it('back from a freshly opened link goes home instead of nowhere (BUYER_UX-16)', async () => {
    const router = await renderAt(`/show/${showId}`, 'priya_cards');
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });
});
