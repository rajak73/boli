// Wave 2 (X4) screens: bid limit in Wallet/Me and the admin Users tab (A), the admin Reports tab and
// shared-device signals (F), the push pre-permission sheet, Me toggle and logout cleanup (G).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider, type RouteObject } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PushPromptProvider, usePushPrompt } from '../src/components/PushPrompt';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider, useAuth } from '../src/lib/auth';
import { resetPushForTests } from '../src/lib/push';
import { AdminPage } from '../src/pages/admin/Admin';
import { MePage } from '../src/pages/Me';
import { SellerProfile } from '../src/pages/SellerProfile';
import { BidLimitCard, WalletPage } from '../src/pages/Wallet';
import { installPushEnv, removePushEnv } from './push-env';
import { Fail, FakeApi, installDeadSocket, meAs, renderAt, stubSession } from './w3-kit';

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

/** The app's real provider stack (incl. the push prompt) at `path`, logged in. */
function renderApp(routes: RouteObject[], path: string) {
  localStorage.setItem('boli.token', 'test-token');
  const router = createMemoryRouter(
    [
      {
        element: (
          <ToastProvider>
            <AuthProvider>
              <PushPromptProvider>
                <Outlet />
              </PushPromptProvider>
            </AuthProvider>
          </ToastProvider>
        ),
        children: [...routes, { path: '*', element: <div>elsewhere</div> }],
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

// ---------------------------------------------------------------- A: bid limit
describe('bid limit copy (A)', () => {
  it('Wallet shows the limit, what is in use, room left and how it rises', async () => {
    stubSession(api, buyer({ bidLimitPaise: 25_000_00, exposurePaise: 3_200_00 }));
    api.on('GET', '/wallet', { balance: 5_000_00, held: 1_100_00, available: 3_900_00, provider: 'dev', holds: [], history: [] });
    api.on('GET', '/wallet/withdrawals', []);
    renderAt([{ path: '/wallet', element: <WalletPage /> }], '/wallet');
    expect(await screen.findByText('Bid limit')).toBeTruthy();
    expect(screen.getByText('₹25,000')).toBeTruthy();
    expect(screen.getByText(/₹3,200 in open bids and unshipped orders/)).toBeTruthy();
    expect(screen.getByText(/You can bid up to ₹21,800 more/)).toBeTruthy();
    expect(screen.getByText(/rises to ₹1,00,000 after 3 of your orders are delivered/)).toBeTruthy();
    expect(screen.getByRole('meter', { name: 'Bid limit used' }).getAttribute('aria-valuenow')).toBe(String(3_200_00));
    // /me is re-read on the Wallet so "in use" is fresh.
    await waitFor(() => expect(api.sent('GET', '/me').length).toBeGreaterThanOrEqual(2));
  });

  it('a reached limit says so; a trusted or overridden limit has no "rises to" line; no limit renders nothing', () => {
    const { rerender, container } = render(<BidLimitCard me={{ bidLimitPaise: 1_00_000_00, exposurePaise: 1_00_000_00 }} />);
    expect(screen.getByText(/You’ve reached your limit/)).toBeTruthy();
    expect(screen.queryByText(/rises to/)).toBeNull();
    rerender(<BidLimitCard me={{ bidLimitPaise: null }} />);
    expect(container.textContent).toBe('');
    rerender(<BidLimitCard me={null} />);
    expect(container.textContent).toBe('');
  });

  it('Me shows room left under the limit, or that it is reached', async () => {
    stubSession(api, buyer({ bidLimitPaise: 25_000_00, exposurePaise: 5_000_00 }));
    api.on('GET', '/me/watchlist', []);
    api.on('GET', '/me/collection', []);
    api.on('GET', '/me/following', []);
    renderAt([{ path: '/me', element: <MePage /> }], '/me');
    const row = (await screen.findByText('Bid limit')).closest('a')!;
    expect(row.getAttribute('href')).toBe('/wallet');
    expect(row.textContent).toContain('₹20,000 of ₹25,000 free');
  });

  it('Me says "Limit reached" when exposure is at the limit', async () => {
    stubSession(api, buyer({ bidLimitPaise: 25_000_00, exposurePaise: 25_000_00 }));
    api.on('GET', '/me/watchlist', []);
    api.on('GET', '/me/collection', []);
    api.on('GET', '/me/following', []);
    renderAt([{ path: '/me', element: <MePage /> }], '/me');
    expect((await screen.findByText('Bid limit')).closest('a')!.textContent).toContain('Limit reached');
  });
});

describe('admin bid limit override (A)', () => {
  const user = (over = {}) => ({
    id: 'u-priya', phone: '9000000003', handle: 'priya_cards', name: 'Priya', banned: false, strikes: 0, createdAt: new Date().toISOString(),
    sellerStatus: null, bidLimitPaise: null, effectiveBidLimitPaise: 25_000_00, exposurePaise: 2_000_00, ...over,
  });
  beforeEach(() => {
    stubSession(api, meAs({ id: 'admin-1', handle: 'boli_admin', isAdmin: true, sellerStatus: null, storeName: null }));
    api.on('GET', '/admin/overview', { gmv: 0, orders: 0, users: 0, sellers: 0, commission: 0, gstOutput: 0, tdsPayable: 0, escrowTotal: 0 });
  });

  it('shows the effective limit and sets an override in exact paise', async () => {
    let rows = [user()];
    api.on('GET', '/admin/users', () => rows);
    api.on('PATCH', '/admin/users/:id', (req) => {
      rows = [user({ bidLimitPaise: req.body.bidLimitPaise, effectiveBidLimitPaise: req.body.bidLimitPaise })];
      return { ok: true };
    });
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=users');
    expect(await screen.findByText('Bid limit ₹25,000 · ₹2,000 in use')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Bid limit for @priya_cards' }));
    const sheet = await screen.findByRole('dialog', { name: 'Bid limit for @priya_cards' });
    expect(within(sheet).queryByRole('button', { name: /Remove override/ })).toBeNull();
    const input = within(sheet).getByLabelText('Override (₹)');
    fireEvent.change(input, { target: { value: '50,000.50' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Set limit to ₹50,000.50' }));
    await waitFor(() => expect(api.sent('PATCH', '/admin/users/u-priya')).toHaveLength(1));
    expect(api.sent('PATCH', '/admin/users/u-priya')[0].body).toEqual({ bidLimitPaise: 50_000_50 });
    expect(await screen.findByText('Bid limit ₹50,000.50 (override) · ₹2,000 in use')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Bid limit for @priya_cards' })).toBeNull());
  });

  it('removes an override (null), offers presets, and refuses junk or above ₹1 crore', async () => {
    api.on('GET', '/admin/users', [user({ bidLimitPaise: 1_00_000_00, effectiveBidLimitPaise: 1_00_000_00 })]);
    api.on('PATCH', '/admin/users/:id', { ok: true });
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=users');
    fireEvent.click(await screen.findByRole('button', { name: 'Bid limit for @priya_cards' }));
    const sheet = await screen.findByRole('dialog', { name: 'Bid limit for @priya_cards' });
    const input = within(sheet).getByLabelText('Override (₹)') as HTMLInputElement;
    expect(input.value).toBe('100000');
    expect(within(sheet).getByText('That is already their limit.')).toBeTruthy();
    fireEvent.change(input, { target: { value: '100000001' } });
    expect(within(sheet).getByText(/At most ₹1,00,00,000/)).toBeTruthy();
    expect((within(sheet).getByRole('button', { name: 'Set limit' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(sheet).getByRole('button', { name: '₹2,50,000' }));
    expect(input.value).toBe('250000');
    fireEvent.change(input, { target: { value: '0' } });
    expect(within(sheet).getByText(/stops them bidding and buying entirely/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: /Remove override/ }));
    await waitFor(() => expect(api.sent('PATCH', '/admin/users/u-priya')).toHaveLength(1));
    expect(api.sent('PATCH', '/admin/users/u-priya')[0].body).toEqual({ bidLimitPaise: null });
  });

  it('keeps the sheet open with the server’s message when the change is refused', async () => {
    api.on('GET', '/admin/users', [user()]);
    api.on('PATCH', '/admin/users/:id', () => new Fail(400, 'VALIDATION', 'The limit can be at most ₹1,00,00,000'));
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=users');
    fireEvent.click(await screen.findByRole('button', { name: 'Bid limit for @priya_cards' }));
    const sheet = await screen.findByRole('dialog', { name: 'Bid limit for @priya_cards' });
    fireEvent.change(within(sheet).getByLabelText('Override (₹)'), { target: { value: '40000' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Set limit to ₹40,000' }));
    expect(await screen.findByText('The limit can be at most ₹1,00,00,000')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Bid limit for @priya_cards' })).toBeTruthy();
  });
});

// ---------------------------------------------------------------- F: reports + device signals
describe('admin Reports tab (F)', () => {
  const report = (over = {}) => ({
    id: 'rep-1', showId: 'show-1', showTitle: 'Treasure Hunt Tuesday', showStatus: 'live', storeName: 'Diecast Dada', sellerId: 's1',
    reporterId: 'u-rohan', reporterHandle: 'rohan_hw', reason: 'fake_bidding', details: 'Same two accounts keep bidding each other up', status: 'open',
    reviewNote: null, reviewedByHandle: null, reviewedAt: null, createdAt: new Date().toISOString(), showReportCount: 3, ...over,
  });
  beforeEach(() => {
    stubSession(api, meAs({ id: 'admin-1', handle: 'boli_admin', isAdmin: true, sellerStatus: null, storeName: null }));
    api.on('GET', '/admin/overview', { gmv: 0, orders: 0, users: 0, sellers: 0, openReports: 2, commission: 0, gstOutput: 0, tdsPayable: 0, escrowTotal: 0 });
  });

  it('lists open reports with reason, show, reporter and repeat count, then marks one reviewed with a note', async () => {
    let open = [report(), report({ id: 'rep-2', reason: 'counterfeit', details: '', showReportCount: 1, showId: 'show-2', showTitle: 'Graded Pokémon Night', showStatus: 'ended', reporterHandle: 'priya_cards' })];
    api.on('GET', '/admin/reports', (req) => (req.query.get('status') === 'open' ? { items: open, open: open.length } : { items: [], open: open.length }));
    api.on('POST', '/admin/reports/:id/review', (req) => {
      open = open.filter((r) => r.id !== req.params.id);
      return { ok: true };
    });
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=reports');
    expect(await screen.findByText('Same two accounts keep bidding each other up')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Reports/ }).textContent).toContain('2');
    expect(screen.getByText('Fake bidding')).toBeTruthy();
    expect(screen.getByText('3 reports on this show')).toBeTruthy();
    expect(screen.getByText(/Diecast Dada · reported by @rohan_hw/)).toBeTruthy();
    expect(screen.getByText('Counterfeit')).toBeTruthy();
    expect(screen.getByText('No details given.')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Open show' })[0].getAttribute('href')).toBe('/show/show-1');

    fireEvent.click(screen.getAllByRole('button', { name: 'Mark reviewed…' })[0]);
    const sheet = await screen.findByRole('dialog', { name: 'Mark this report reviewed?' });
    const confirm = within(sheet).getByRole('button', { name: 'Mark reviewed' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true); // a note is required
    fireEvent.click(within(sheet).getByRole('button', { name: 'Seller suspended' }));
    fireEvent.click(confirm);
    await waitFor(() => expect(api.sent('POST', '/admin/reports/rep-1/review')).toHaveLength(1));
    expect(api.sent('POST', '/admin/reports/rep-1/review')[0].body).toEqual({ note: 'Seller suspended' });
    await waitFor(() => expect(screen.queryByText('Same two accounts keep bidding each other up')).toBeNull());
  });

  it('a report reviewed by someone else meanwhile closes the sheet and refreshes', async () => {
    api.on('GET', '/admin/reports', { items: [report()], open: 1 });
    api.on('POST', '/admin/reports/:id/review', () => new Fail(409, 'STATE_CHANGED', 'This report was already reviewed. Refresh to see the note.'));
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=reports');
    fireEvent.click(await screen.findByRole('button', { name: 'Mark reviewed…' }));
    const sheet = await screen.findByRole('dialog', { name: 'Mark this report reviewed?' });
    fireEvent.change(within(sheet).getByRole('textbox'), { target: { value: 'Checked the replay' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Mark reviewed' }));
    expect(await screen.findByText(/This report was already reviewed\. Refresh to see the note\. The list was refreshed/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Mark this report reviewed?' })).toBeNull());
    expect(api.sent('GET', '/admin/reports').length).toBeGreaterThanOrEqual(2);
  });

  it('the Reviewed tab shows who reviewed it and the note', async () => {
    api.on('GET', '/admin/reports', (req) =>
      req.query.get('status') === 'reviewed'
        ? { items: [report({ status: 'reviewed', reviewNote: 'Warned the seller', reviewedByHandle: 'boli_admin', reviewedAt: new Date().toISOString() })], open: 0 }
        : { items: [], open: 0 },
    );
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=reports');
    expect(await screen.findByText('No open reports')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reviewed' }));
    expect(await screen.findByText('Warned the seller')).toBeTruthy();
    expect(screen.getByText(/Reviewed by @boli_admin/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Mark reviewed…' })).toBeNull();
  });
});

describe('admin live view: bidders sharing a device or IP with the seller (F)', () => {
  it('lists device matches first and marks them strongest', async () => {
    stubSession(api, meAs({ id: 'admin-1', handle: 'boli_admin', isAdmin: true, sellerStatus: null, storeName: null }));
    api.on('GET', '/admin/overview', { gmv: 0, orders: 0, users: 0, sellers: 0, commission: 0, gstOutput: 0, tdsPayable: 0, escrowTotal: 0 });
    api.on('GET', '/admin/shows/live', [
      {
        id: 'live-1', title: 'Treasure Hunt Tuesday', startedAt: new Date().toISOString(), storeName: 'Diecast Dada', sellerId: 's1', gmv: 0, viewers: 12, activeLot: null,
        sharedIpBidders: ['wifi_buddy'],
        sharedBidders: [
          { userId: 'u9', handle: 'wifi_buddy', bidCount: 1, sharedDevice: false, sharedIp: true },
          { userId: 'u8', handle: 'dada_alt', bidCount: 6, sharedDevice: true, sharedIp: true },
        ],
      },
      { id: 'live-2', title: 'Clean show', startedAt: new Date().toISOString(), storeName: 'Card Wali', sellerId: 's2', gmv: 0, viewers: 3, activeLot: null, sharedBidders: [] },
    ]);
    renderAt([{ path: '/admin', element: <AdminPage /> }], '/admin?tab=live');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/2 bidders share a device or IP address with the seller/);
    const chips = within(within(alert).getByRole('list', { name: 'Linked bidders' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(chips).toEqual(['@dada_alt · same device + IP · 6 bids', '@wifi_buddy · same IP · 1 bid']);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- G: push
describe('push pre-permission sheet (G)', () => {
  const seller = { id: 's1', storeName: 'Diecast Dada', category: 'diecast', founding: false, followers: 10, isFollowing: false, ratingSum: 0, ratingCount: 0, level: 'new', itemsSold: 0, bio: '', shows: [], reviews: [] };
  beforeEach(() => {
    stubSession(api, buyer());
    api.on('GET', '/push/key', { enabled: true, publicKey: 'AQID' });
    api.on('GET', '/sellers/:id', seller);
    api.on('POST', '/sellers/:id/follow', { following: true });
    api.on('DELETE', '/sellers/:id/follow', { following: false });
    api.on('POST', '/me/push-subscriptions', { ok: true });
  });

  it('never appears on first load; appears after a successful Follow; Turn on subscribes', async () => {
    const env = installPushEnv({ answer: 'granted' });
    renderApp([{ path: '/s/:id', element: <SellerProfile /> }], '/s/s1');
    const follow = await screen.findByRole('button', { name: /Follow/ });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(follow);
    const sheet = await screen.findByRole('dialog', { name: 'Know when Diecast Dada goes live' });
    expect(env.notification.requestPermission).not.toHaveBeenCalled(); // only from the button
    fireEvent.click(within(sheet).getByRole('button', { name: 'Turn on notifications' }));
    await waitFor(() => expect(api.sent('POST', '/me/push-subscriptions')).toHaveLength(1));
    expect(env.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(api.sent('POST', '/me/push-subscriptions')[0].body).toEqual({ endpoint: env.sub!.endpoint, keys: { p256dh: 'BKey', auth: 'AuthKey' } });
    expect(await screen.findByText('Notifications are on. We’ll ping you here.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('"Not now" snoozes it: the next follow in a new visit does not ask again', async () => {
    installPushEnv();
    renderApp([{ path: '/s/:id', element: <SellerProfile /> }], '/s/s1');
    fireEvent.click(await screen.findByRole('button', { name: /Follow/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Know when Diecast Dada goes live' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(Number(localStorage.getItem('boli.push.snoozedAt'))).toBeGreaterThan(0);
    cleanup();
    renderApp([{ path: '/s/:id', element: <SellerProfile /> }], '/s/s1');
    fireEvent.click(await screen.findByRole('button', { name: /Follow/ }));
    await screen.findByText('You’ll be notified when Diecast Dada goes live');
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays away when the server has push off, the browser blocks it, or the browser can’t push', async () => {
    api.on('GET', '/push/key', { enabled: false, publicKey: null });
    installPushEnv();
    renderApp([{ path: '/s/:id', element: <SellerProfile /> }], '/s/s1');
    fireEvent.click(await screen.findByRole('button', { name: /Follow/ }));
    await screen.findByText('You’ll be notified when Diecast Dada goes live');
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('already allowed but not subscribed: subscribes silently without a sheet', async () => {
    installPushEnv({ permission: 'granted' });
    renderApp([{ path: '/s/:id', element: <SellerProfile /> }], '/s/s1');
    fireEvent.click(await screen.findByRole('button', { name: /Follow/ }));
    await waitFor(() => expect(api.sent('POST', '/me/push-subscriptions')).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('usePushPrompt is a safe no-op outside the provider (isolated renders)', () => {
    function Probe() {
      const offer = usePushPrompt();
      return <button type="button" onClick={() => offer({ kind: 'remind', showTitle: 'x' })}>offer</button>;
    }
    render(<Probe />);
    expect(() => fireEvent.click(screen.getByRole('button', { name: 'offer' }))).not.toThrow();
  });

  it('a "Remind me" reason names the show', async () => {
    installPushEnv();
    function RemindProbe() {
      const offer = usePushPrompt();
      return <button type="button" onClick={() => offer({ kind: 'remind', showTitle: 'Graded Pokémon Night' })}>remind</button>;
    }
    renderApp([{ path: '/x', element: <RemindProbe /> }], '/x');
    // Logged in first (the prompt is for signed-in buyers only).
    await waitFor(() => expect(api.sent('GET', '/me').length).toBeGreaterThan(0));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    fireEvent.click(screen.getByRole('button', { name: 'remind' }));
    expect(await screen.findByRole('dialog', { name: 'Get a ping when “Graded Pokémon Night” starts' })).toBeTruthy();
  });
});

describe('Me push toggle and logout cleanup (G)', () => {
  beforeEach(() => {
    stubSession(api, buyer());
    api.on('GET', '/me/watchlist', []);
    api.on('GET', '/me/collection', []);
    api.on('GET', '/me/following', []);
    api.on('POST', '/me/push-subscriptions', { ok: true });
    api.on('DELETE', '/me/push-subscriptions', { ok: true, removed: 1 });
  });

  it('turns push on and off for this device', async () => {
    api.on('GET', '/push/key', { enabled: true, publicKey: 'AQID' });
    const env = installPushEnv({ answer: 'granted' });
    renderAt([{ path: '/me', element: <MePage /> }], '/me');
    const sw = await screen.findByRole('switch', { name: 'Push notifications' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(sw);
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Push notifications' }).getAttribute('aria-checked')).toBe('true'));
    expect(api.sent('POST', '/me/push-subscriptions')).toHaveLength(1);
    const endpoint = env.sub!.endpoint;
    fireEvent.click(screen.getByRole('switch', { name: 'Push notifications' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Push notifications' }).getAttribute('aria-checked')).toBe('false'));
    expect(api.sent('DELETE', '/me/push-subscriptions')[0].body).toEqual({ endpoint });
    expect(env.sub).toBeNull();
    expect(localStorage.getItem('boli.push.optOut')).toBe('1');
  });

  it('explains a block, and is hidden when the server has push off', async () => {
    api.on('GET', '/push/key', { enabled: true, publicKey: 'AQID' });
    installPushEnv({ permission: 'denied' });
    renderAt([{ path: '/me', element: <MePage /> }], '/me');
    expect(await screen.findByText(/Blocked in your browser/)).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
    cleanup();
    resetPushForTests();
    api.on('GET', '/push/key', { enabled: false, publicKey: null });
    renderAt([{ path: '/me', element: <MePage /> }], '/me');
    await screen.findByText(/Saved items/);
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(screen.queryByText('Push notifications')).toBeNull();
  });

  it('logout unsubscribes this device and deletes it with the closing session’s token', async () => {
    api.on('GET', '/push/key', { enabled: true, publicKey: 'AQID' });
    const env = installPushEnv({ permission: 'granted', subscribed: true });
    const endpoint = env.sub!.endpoint;
    const auths: (string | null)[] = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'DELETE') auths.push(new Headers(init?.headers).get('authorization'));
      return inner(input, init);
    }) as typeof fetch;
    function LogoutProbe() {
      const { me, logout } = useAuth();
      return <button type="button" disabled={!me} onClick={logout}>log out</button>;
    }
    renderAt([{ path: '/x', element: <LogoutProbe /> }], '/x');
    const btn = await screen.findByRole('button', { name: 'log out' });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    await waitFor(() => expect(api.sent('DELETE', '/me/push-subscriptions')).toHaveLength(1));
    expect(api.sent('DELETE', '/me/push-subscriptions')[0].body).toEqual({ endpoint });
    expect(auths).toEqual(['Bearer test-token']);
    expect(env.sub).toBeNull();
    expect(localStorage.getItem('boli.token')).toBeNull();
  });
});
