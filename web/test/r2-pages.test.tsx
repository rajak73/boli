// Review round 2 (web): page-level regressions, against the scripted fake API (w3-kit).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router';
import { readFileSync } from 'node:fs';
import { ShareButton, TopBar } from '../src/components/ui';
import { ChatFeed } from '../src/components/live/ChatFeed';
import { AppError } from '../src/components/AppError';
import { Outlet } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSocketFactory } from '../src/lib/socket';
import { routes } from '../src/App';
import { DEFAULT_TITLE } from '../src/lib/title';
import { PushPromptProvider, PushToggle, unsupportedHint, usePushPrompt } from '../src/components/PushPrompt';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider } from '../src/lib/auth';
import { resetPushForTests } from '../src/lib/push';
import { installPushEnv, removePushEnv } from './push-env';
import { Login } from '../src/pages/Login';
import { NotificationsPage } from '../src/pages/Notifications';
import { OrderDetail } from '../src/pages/OrderDetail';
import { ScriptedSocket } from './fake-socket';
import { WithdrawSheet } from '../src/pages/Wallet';
import { ShowPreview } from '../src/components/live/ShowPreview';
import type { ShowDetail } from '../src/components/live/types';
import type { LiveShow } from '../src/lib/useLiveShow';
import { ApiError } from '../src/lib/api';
import { Fail, FakeApi, installDeadSocket, meAs, orderFx, renderAt, stubSession } from './w3-kit';

let api: FakeApi;

beforeEach(() => {
  installDeadSocket();
  api = new FakeApi().install();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  resetPushForTests();
  removePushEnv();
  vi.restoreAllMocks();
});

const buyer = (over = {}) => meAs({ id: 'u-rohan', handle: 'rohan_hw', name: 'Rohan', sellerStatus: null, storeName: null, ...over });

describe('order detail: disputes (MONEY-10)', () => {
  it('a rejected issue no longer blocks a new one: "Report another problem" opens the sheet', async () => {
    stubSession(api, buyer());
    const o = orderFx({ status: 'delivered', deliveredAt: new Date().toISOString(), disputeId: 'd-1', disputeStatus: 'rejected', disputeReason: 'not_received' });
    api.on('GET', '/orders/:id', o);
    renderAt([{ path: '/orders/:id', element: <OrderDetail /> }], `/orders/${o.id}`);
    expect(await screen.findByText(/did not approve a refund/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Report another problem' }));
    expect(within(screen.getByRole('dialog', { name: 'Report a problem' })).getByLabelText(/Details/)).toBeTruthy();
  });

  it('an open issue still hides the button', async () => {
    stubSession(api, buyer());
    const o = orderFx({ status: 'disputed', disputeId: 'd-1', disputeStatus: 'open', disputeReason: 'damaged' });
    api.on('GET', '/orders/:id', o);
    renderAt([{ path: '/orders/:id', element: <OrderDetail /> }], `/orders/${o.id}`);
    expect(await screen.findByText(/Under review by Boli/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Report (a|another) problem/ })).toBeNull());
  });
});

describe('links from outside the code stay on Boli', () => {
  it('login ?next=/\\evil.com lands on the home page instead of crashing or leaving', async () => {
    stubSession(api, buyer());
    const router = renderAt([{ path: '/login', element: <Login /> }, { path: '/', element: <div>home page</div> }], `/login?next=${encodeURIComponent('/\\evil.com')}`);
    expect(await screen.findByText('home page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/');
  });

  it('a notification toast only offers "View" for an in-app link', async () => {
    let sock!: ScriptedSocket;
    setSocketFactory((getToken) => (sock = new ScriptedSocket(getToken)));
    stubSession(api, buyer());
    renderAt([{ path: '/', element: <div>home page</div> }], '/');
    await screen.findByText('home page');
    await waitFor(() => expect(api.sent('GET', '/me').length).toBeGreaterThan(0));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    act(() => sock.fire('notify', { kind: 'shipped', title: 'Your order shipped', link: '//evil.com/phish' }));
    expect(await screen.findByText('Your order shipped')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'View' })).toBeNull();
    act(() => sock.fire('notify', { kind: 'shipped', title: 'Another order shipped', link: '/orders/o-2' }));
    expect(await screen.findByText('Another order shipped')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View' })).toBeTruthy();
  });
});

describe('404 page and page titles', () => {
  const app = (path: string) => {
    const router = createMemoryRouter(routes, { initialEntries: [path] });
    render(<RouterProvider router={router} />);
    return router;
  };

  it('an unknown URL shows "page not found" with a way home, instead of silently jumping to Home', async () => {
    stubSession(api, buyer());
    api.on('GET', '/home', { live: [], upcoming: [], startingAtOne: [] });
    const router = app('/this/does/not/exist');
    expect(await screen.findByText('This page doesn’t exist')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/this/does/not/exist');
    expect(document.title).toBe('Page not found · Boli');
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Go to live shows' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    await waitFor(() => expect(document.title).toBe(DEFAULT_TITLE));
  });

  it('each page names the browser tab', async () => {
    localStorage.setItem('boli.token', 'test-token');
    stubSession(api, buyer());
    api.on('GET', '/orders', []);
    api.on('GET', '/search', { shows: [], lots: [], sellers: [] });
    const router = app('/orders');
    expect(await screen.findByText('No orders yet')).toBeTruthy();
    expect(document.title).toBe('My orders · Boli');
    await act(() => router.navigate('/search'));
    await waitFor(() => expect(document.title).toBe('Search · Boli'));
    await act(() => router.navigate('/login'));
    await waitFor(() => expect(document.title).not.toBe('Search · Boli'));
  });
});

describe('Me push toggle follows the real permission (G)', () => {
  it('allowing notifications in site settings and coming back shows the switch without a reload', async () => {
    stubSession(api, buyer());
    api.on('GET', '/push/key', { enabled: true, publicKey: 'AQID' });
    const env = installPushEnv({ permission: 'denied' });
    renderAt([{ path: '/', element: <PushToggle /> }], '/');
    expect(await screen.findByText(/Blocked in your browser/)).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
    env.permission = 'granted';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    const sw = await screen.findByRole('switch', { name: 'Push notifications' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  it('explains the iPhone "Add to Home Screen first" case only on iOS', () => {
    expect(unsupportedHint(true, false)).toMatch(/Add to Home Screen/);
    expect(unsupportedHint(true, true)).toMatch(/iOS 16\.4/);
    expect(unsupportedHint(false, false)).not.toMatch(/iPhone/);
  });
});

describe('mobile chrome: safe areas and touch targets', () => {
  it('the TopBar clears the iPhone status bar and its back button has a 44 px touch area', () => {
    render(
      <MemoryRouter>
        <TopBar title="Wallet" back />
      </MemoryRouter>,
    );
    expect(screen.getByRole('banner').className).toContain('safe-top');
    expect(screen.getByRole('button', { name: 'Back' }).className).toContain('tap-44');
    const css = readFileSync(`${process.cwd()}/src/index.css`, 'utf8');
    expect(css).toMatch(/\.tap-44::after\s*{[^}]*width: max\(100%, 44px\)/);
  });

  it('an icon ShareButton placed absolutely (show cards) keeps its position: no competing "relative"', () => {
    render(
      <>
        <ShareButton className="absolute right-2 top-2" title="A" url="/show/a" label="Share A" />
        <ShareButton title="B" url="/show/b" label="Share B" />
      </>,
    );
    const placed = screen.getByRole('button', { name: 'Share A' }).className.split(/\s+/);
    expect(placed).toContain('absolute');
    expect(placed).not.toContain('relative');
    expect(screen.getByRole('button', { name: 'Share B' }).className.split(/\s+/)).toContain('relative');
  });
});

describe('withdrawals: cooling top-ups (TOPUP_COOLING)', () => {
  it('a refusal that says how much can go now pre-fills exactly that, and Max stops there', async () => {
    stubSession(api, buyer());
    let tries = 0;
    api.on('POST', '/wallet/withdrawals', (req) => {
      tries += 1;
      if (req.body.amountPaise > 1_500_00) {
        return new Fail(400, 'TOPUP_COOLING', '₹3,500 of your balance was added in the last 7 days and can be withdrawn after that. You can withdraw up to ₹1,500 now.', {
          available: 5_000_00,
          withdrawable: 1_500_00,
          coolingPaise: 3_500_00,
        });
      }
      return { id: 'w-1', amountPaise: req.body.amountPaise, upiId: req.body.upiId, status: 'pending' };
    });
    const onDone = vi.fn();
    renderAt([{ path: '/', element: <WithdrawSheet open available={5_000_00} onClose={() => undefined} onDone={onDone} /> }], '/');
    const sheet = await screen.findByRole('dialog', { name: 'Withdraw to UPI' });
    fireEvent.change(within(sheet).getByPlaceholderText('name@okaxis'), { target: { value: 'rohan@okaxis' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw ₹5,000' }));
    expect(await screen.findByText(/You can withdraw up to ₹1,500 now/)).toBeTruthy();
    const amount = screen.getByLabelText('Amount to withdraw in rupees') as HTMLInputElement;
    expect(amount.value).toBe('1500');
    fireEvent.change(amount, { target: { value: '5000' } });
    expect(screen.getByText('You can withdraw up to ₹1,500 right now')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Max' }));
    expect(amount.value).toBe('1500');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw ₹1,500' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(1_500_00, 'rohan@okaxis'));
    expect(tries).toBe(2);
  });
});

describe('page error boundary', () => {
  it('a crash in one screen keeps the app shell and "Try again" re-mounts the screen in place', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let broken = true;
    function Flaky() {
      if (broken) throw new Error('lot is undefined');
      return <div>order page</div>;
    }
    const router = createMemoryRouter(
      [
        {
          element: (
            <div>
              <span>app shell</span>
              <Outlet />
            </div>
          ),
          errorElement: <AppError />,
          children: [{ errorElement: <AppError page />, children: [{ path: '/orders/:id', element: <Flaky /> }] }],
        },
      ],
      { initialEntries: ['/orders/o-1?tab=items'] },
    );
    render(<RouterProvider router={router} />);
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByText('app shell')).toBeTruthy(); // providers and live connection live on
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('order page')).toBeTruthy();
    expect(router.state.location.pathname + router.state.location.search).toBe('/orders/o-1?tab=items');
  });

  it('a chunk from an old build still asks for a reload, not a retry', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function Gone(): never {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/Studio-abc.js');
    }
    const router = createMemoryRouter([{ errorElement: <AppError page />, children: [{ path: '/', element: <Gone /> }] }]);
    render(<RouterProvider router={router} />);
    expect(screen.getByRole('button', { name: 'Tap to reload' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('show preview: a max bid that needs a profile step leads to it (no dead end)', () => {
  const show = (): ShowDetail => ({
    id: 'show-9', title: 'Graded Pokémon Night', category: 'trading_cards', thumbnailUrl: null, scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
    status: 'scheduled', startedAt: null, shippingFeePaise: 79_00, sellerId: 'seller-1', storeName: 'Card Kingdom', ratingSum: 0, ratingCount: 0,
    level: 'New', viewers: 0, description: null, pinnedMessage: null, endedAt: null, isFollowing: false, reminded: false, activeLot: null, myBundle: null,
    lots: [{ id: 'lot-9', position: 1, title: 'Charizard PSA 9', description: null, condition: 'PSA 9', imageUrl: null, type: 'auction', startPricePaise: 100,
      buyNowPricePaise: null, quantity: 1, quantitySold: 0, timerSeconds: 20, status: 'pending', finalPricePaise: null, bidCount: 0, winnerHandle: null }],
  });
  const fakeLive = (code: string, message: string) =>
    ({ autoBids: {}, setAutoBid: async () => { throw new ApiError(message, code, 400); }, clearAutoBid: async () => null }) as unknown as LiveShow;

  for (const [code, message, action, where] of [
    ['NO_ADDRESS', 'Add a delivery address before bidding', 'Add address', '/me/address'],
    ['NOT_ADULT', 'Bidding is for users 18+ only', 'Confirm 18+', '/onboarding'],
  ] as const) {
    it(`${code}: the toast offers "${action}" and comes back to the show`, async () => {
      stubSession(api, buyer());
      api.on('GET', '/wallet', { balance: 5_000_00, held: 0, available: 5_000_00 });
      const router = renderAt([{ path: '/show/:id', element: <ShowPreview show={show()} live={fakeLive(code, message)} saved={() => false} onSaved={() => undefined} /> }], '/show/show-9');
      await waitFor(() => expect(api.sent('GET', '/me').length).toBeGreaterThan(0));
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      fireEvent.click(await screen.findByText('Charizard PSA 9'));
      fireEvent.click(await screen.findByRole('button', { name: 'Set a max bid' }));
      fireEvent.change(screen.getByLabelText('Maximum bid in rupees'), { target: { value: '500' } });
      fireEvent.click(screen.getByRole('button', { name: 'Set max bid ₹500' }));
      fireEvent.click(await screen.findByRole('button', { name: action }));
      await waitFor(() => expect(router.state.location.pathname).toBe(where));
      expect(router.state.location.search).toBe(`?next=${encodeURIComponent('/show/show-9')}`);
    });
  }
});

describe('iPhone Safari: "Add to Home Screen first" (G)', () => {
  // The test's own userAgent sits on the instance; deleting it brings back jsdom's.
  afterEach(() => {
    delete (navigator as unknown as Record<string, unknown>).userAgent;
  });
  function RemindProbe() {
    const offer = usePushPrompt();
    return <button type="button" onClick={() => offer({ kind: 'remind', showTitle: 'Graded Pokémon Night' })}>remind</button>;
  }
  const renderProbe = () => {
    localStorage.setItem('boli.token', 'test-token');
    const router = createMemoryRouter(
      [{ element: <ToastProvider><AuthProvider><PushPromptProvider><Outlet /></PushPromptProvider></AuthProvider></ToastProvider>, children: [{ path: '/', element: <RemindProbe /> }] }],
      { initialEntries: ['/'] },
    );
    render(<RouterProvider router={router} />);
  };

  it('after "Remind me", explains the Home Screen step instead of silently doing nothing', async () => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1', configurable: true });
    stubSession(api, buyer());
    api.on('GET', '/push/key', { enabled: true, publicKey: 'AQID' });
    renderProbe(); // no Push API: Safari outside an installed app
    await waitFor(() => expect(api.sent('GET', '/me').length).toBeGreaterThan(0));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    fireEvent.click(screen.getByRole('button', { name: 'remind' }));
    const sheet = await screen.findByRole('dialog', { name: 'Get a ping when “Graded Pokémon Night” starts' });
    expect(within(sheet).getByText('Choose “Add to Home Screen”.')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(Number(localStorage.getItem('boli.push.snoozedAt'))).toBeGreaterThan(0); // not every reminder
  });

  it('a desktop browser without push still gets nothing', async () => {
    stubSession(api, buyer());
    api.on('GET', '/push/key', { enabled: true, publicKey: 'AQID' });
    renderProbe();
    await waitFor(() => expect(api.sent('GET', '/me').length).toBeGreaterThan(0));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    fireEvent.click(screen.getByRole('button', { name: 'remind' }));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('chat: a 200-character word wraps instead of scrolling sideways over the video', () => {
  it('rows wrap anywhere and the box never scrolls horizontally', () => {
    const spam = 'a'.repeat(200);
    render(<ChatFeed messages={[{ id: 'm1', text: spam, system: false, createdAt: new Date().toISOString(), user: { id: 'u1', handle: 'spammer' } }]} />);
    const row = screen.getByText(spam).parentElement!;
    expect(row.className).toContain('[overflow-wrap:anywhere]');
    expect(screen.getByRole('log', { name: 'Chat' }).className).toContain('overflow-x-hidden');
  });
});

describe('notifications page stays current', () => {
  it('a notification that arrives while the page is open appears in the list and is marked read', async () => {
    let sock!: ScriptedSocket;
    setSocketFactory((getToken) => (sock = new ScriptedSocket(getToken)));
    stubSession(api, buyer());
    const first = { id: 'n1', kind: 'won', title: 'You won ’67 Camaro', body: null, read: true, createdAt: new Date().toISOString(), link: '/orders/o1' };
    let items = [first];
    let unread = 0;
    api.on('GET', '/me/notifications', () => ({ items, unread }));
    api.on('POST', '/me/notifications/read', () => {
      unread = 0;
      return { ok: true };
    });
    renderAt([{ path: '/notifications', element: <NotificationsPage /> }], '/notifications');
    expect(await screen.findByText('You won ’67 Camaro')).toBeTruthy();
    const reads = api.sent('POST', '/me/notifications/read').length;
    items = [{ id: 'n2', kind: 'shipped', title: 'Your order shipped', body: 'Delhivery · AWB123', read: false, createdAt: new Date().toISOString(), link: '/orders/o2' }, first];
    unread = 1;
    act(() => sock.fire('notify', { kind: 'shipped', title: 'Your order shipped', link: '/orders/o2' }));
    expect(await screen.findByText('Delhivery · AWB123')).toBeTruthy();
    await waitFor(() => expect(api.sent('POST', '/me/notifications/read').length).toBe(reads + 1));
  });
});
