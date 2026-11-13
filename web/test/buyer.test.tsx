// Buyer pages, full stack: the real React app against the real Express API (in-process).
// Endpoints that other implementers are still landing (withdrawals, watchlist) are exercised against
// their spec contract through a fetch interceptor, so these UI tests don't depend on server timing.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { createMemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Stack } from './stack';

type Ledger = typeof import('../../server/src/services/ledger.ts');
let acct: Ledger['acct'];
let postTxn: Ledger['postTxn'];

/**
 * server/src/config.ts computes SERVER_ROOT with fileURLToPath(new URL('..', import.meta.url)). Under this
 * jsdom harness Vite's web transform rewrites that to new URL('/@fs/<dir>', location), an http: URL, so
 * importing the server throws. While the server modules load, map that one form back to a file: URL.
 * Harmless once config.ts uses dirname(fileURLToPath(import.meta.url)) (reported to the server owner).
 */
async function importServerSide() {
  const { URL: NodeURL } = await import('node:url');
  const viteFs = (input: unknown): input is string => typeof input === 'string' && input.startsWith('/@fs/');
  class FsURL extends NodeURL {
    constructor(input: string | URL, base?: string | URL) {
      super(viteFs(input) ? `file://${input.slice(4)}` : input, viteFs(input) ? undefined : base);
    }
  }
  const JsdomURL = globalThis.URL;
  globalThis.URL = FsURL as unknown as typeof URL;
  try {
    const stackMod = await import('./stack');
    ({ acct, postTxn } = await import('../../server/src/services/ledger.ts'));
    return stackMod;
  } finally {
    globalThis.URL = JsdomURL;
  }
}

let stack: Stack;
let routes: RouteObject[];
let stackFetch: typeof fetch;

beforeAll(async () => {
  const { startStack } = await importServerSide();
  stack = await startStack();
  stackFetch = globalThis.fetch;
  routes = (await import('../src/App')).routes;
  // These pages have no live room: a quiet in-memory socket (lib/socket's test seam) keeps the
  // AuthProvider's personal-event subscriptions happy without any connection attempts.
  const socketLib: Record<string, any> = await import('../src/lib/socket');
  const noop = () => undefined;
  socketLib.setSocketFactory?.(() => ({
    connected: true,
    active: true,
    on: noop,
    off: noop,
    emit: noop,
    timeout: () => ({ emit: noop }),
    connect: noop,
    disconnect: noop,
  }));
});
afterAll(async () => {
  await stack?.close();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  globalThis.fetch = stackFetch;
  vi.restoreAllMocks();
});

async function renderAt(path: string, handle?: string) {
  if (handle) localStorage.setItem('boli.token', await stack.tokenFor(handle));
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

type Next = () => Promise<Response>;
/** Wraps the in-process fetch; return undefined from the handler to pass the request through. */
function intercept(handler: (url: URL, method: string, body: any, next: Next) => Promise<Response | undefined> | Response | undefined) {
  const prev = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, 'http://localhost');
    let body: any = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        /* not JSON */
      }
    }
    const next = () => prev(input, init);
    return (await handler(url, (init?.method ?? 'GET').toUpperCase(), body, next)) ?? next();
  }) as typeof fetch;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const offline = () => {
  throw new TypeError('Failed to fetch');
};
const db = () => stack.built.ctx.db;

let fixtureN = 0;
/** An order for `buyer` from Diecast Dada in its own (ended) show, with the money in escrow. */
async function makeOrder(buyer: string, opts: { status: string; slaFlagged?: boolean; items?: number; tracking?: string }) {
  fixtureN += 1;
  const sellerId = await stack.userId('diecast_dada');
  const buyerId = await stack.userId(buyer);
  const showId = randomUUID();
  const orderId = randomUUID();
  const items = opts.items ?? 1;
  const price = 25000;
  await db().query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise) VALUES ($1,$2,$3,'diecast',now(),'ended',7900)`,
    [showId, sellerId, `Fixture show ${fixtureN}`],
  );
  await db().query(
    `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, commission_bps,
                         shipping_address, sla_flagged, ship_by, shipped_at, carrier, tracking_number)
     VALUES ($1,$2,$3,$4,$5,$6,7900,$7,0,'{"name":"Rohan Iyer","phone":"9000000002","line1":"12 MG Road","city":"Pune","state":"Maharashtra","pincode":"411001"}'::jsonb,
             $8, now() - interval '1 hour', CASE WHEN $5 = 'shipped' THEN now() END, CASE WHEN $9::text IS NOT NULL THEN 'Delhivery' END, $9)`,
    [orderId, showId, buyerId, sellerId, opts.status, price * items, price * items + 7900, opts.slaFlagged ?? false, opts.tracking ?? null],
  );
  for (let i = 0; i < items; i++) {
    const lotId = randomUUID();
    await db().query(
      `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, quantity, timer_seconds, status) VALUES ($1,$2,$3,$4,'auction',100,1,20,'sold')`,
      [lotId, showId, i + 1, `Fixture car ${fixtureN}.${i + 1}`],
    );
    await db().query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,$4,$5,'auction')`, [
      randomUUID(), orderId, lotId, `Fixture car ${fixtureN}.${i + 1}`, price,
    ]);
  }
  await db().tx((q) =>
    postTxn(q, 'sale', { type: 'order', id: orderId }, [
      { account: acct.wallet(buyerId), amount: -(price * items + 7900) },
      { account: acct.escrow(orderId), amount: price * items + 7900 },
    ]),
  );
  return orderId;
}
/** A fresh onboarded buyer with an address and `walletPaise` in the wallet; returns the handle. */
/** `cooled`: the top-up is 8 days old, past the 7-day withdrawal cooling (GET /wallet withdrawablePaise). */
async function makeBuyer(walletPaise: number, opts: { cooled?: boolean } = {}) {
  fixtureN += 1;
  const id = randomUUID();
  const handle = `buyer_${fixtureN}_${id.slice(0, 6)}`;
  await db().query(
    `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address)
     VALUES ($1,$2,$3,'Test Buyer',TRUE,TRUE,'{"name":"Test Buyer","phone":"9333333333","line1":"1 Main Rd","city":"Pune","state":"Maharashtra","pincode":"411001"}'::jsonb)`,
    [id, `93${String(10_000_000 + fixtureN).slice(-8)}`, handle],
  );
  if (walletPaise) {
    const topupId = randomUUID();
    await db().tx((q) =>
      postTxn(q, 'topup', { type: 'topup', id: topupId }, [
        { account: acct.gateway, amount: -walletPaise },
        { account: acct.wallet(id), amount: walletPaise },
      ]),
    );
    if (opts.cooled) await db().query(`UPDATE ledger_txns SET created_at = now() - interval '8 days' WHERE ref_type = 'topup' AND ref_id = $1`, [topupId]);
  }
  return handle;
}
const orderStatus = async (id: string) => (await db().query('SELECT status FROM orders WHERE id=$1', [id])).rows[0].status as string;

// ------------------------------------------------------------------------------------------------
describe('auth guard (BUYER_UX-12, BUYER_UX-17)', () => {
  it('sends guests to login with the full return URL, query included', async () => {
    const router = await renderAt('/wallet?need=107900&back=%2Fshow%2Fabc');
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(new URLSearchParams(router.state.location.search).get('next')).toBe('/wallet?need=107900&back=%2Fshow%2Fabc');
  });

  it('keeps a logged-in buyer logged in when /me fails on a bad network', async () => {
    let failures = 2;
    intercept((url) => (url.pathname === '/api/me' && failures-- > 0 ? offline() : undefined));
    const router = await renderAt('/orders', 'rohan_hw');
    const visited: string[] = [];
    const unsub = router.subscribe((s) => visited.push(s.location.pathname));
    try {
      // Either the retry screen (then we retry) or an automatic retry by the auth layer: never the login page.
      await waitFor(() => expect(screen.queryByText('Can’t reach Boli') ?? screen.queryByText('No orders yet')).toBeTruthy(), { timeout: 15_000 });
      expect(localStorage.getItem('boli.token')).toBeTruthy();
      if (screen.queryByText('Can’t reach Boli')) {
        expect(screen.getByText(/You’re still logged in/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        if (failures > 0) {
          await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' }).hasAttribute('disabled')).toBe(false));
          fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        }
      }
      expect(await screen.findByText('No orders yet', {}, { timeout: 15_000 })).toBeTruthy();
      expect(router.state.location.pathname).toBe('/orders');
      expect(visited).not.toContain('/login');
    } finally {
      unsub();
    }
  });

  it('a rejected token (401) goes to login', async () => {
    localStorage.setItem('boli.token', 'not-a-valid-token');
    const router = await renderAt('/orders');
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(localStorage.getItem('boli.token')).toBeNull();
  });
});

describe('seller status in memory can be stale (FLOWS-12 / SELLER_ADMIN_UX-6)', () => {
  it('a seller approved while the app was open reaches seller pages without reloading', async () => {
    const priya = await stack.userId('priya_cards');
    await db().query(
      `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status)
       VALUES ($1,'Priya Cards','trading_cards','ABCDE1234F','1234','HDFC0001234','{}'::jsonb,'pending')`,
      [priya],
    );
    try {
      const router = await renderAt('/me', 'priya_cards');
      expect(await screen.findByText('Pending')).toBeTruthy(); // loaded as pending
      expect(screen.queryByText('Sell')).toBeNull();
      await db().query(`UPDATE sellers SET status='approved', approved_at=now() WHERE user_id=$1`, [priya]);
      await act(async () => {
        await router.navigate('/seller/orders');
      });
      expect(await screen.findByText('Sell', {}, { timeout: 10_000 })).toBeTruthy(); // /me was refreshed
      expect(router.state.location.pathname).toBe('/seller/orders');
    } finally {
      await db().query(`UPDATE sellers SET status='rejected' WHERE user_id=$1`, [priya]);
    }
  });

  it('still redirects when the refreshed status is not approved', async () => {
    const router = await renderAt('/me', 'rohan_hw');
    await screen.findByText('Become a seller');
    await act(async () => {
      await router.navigate(`/seller/shows/${randomUUID()}`);
    });
    await waitFor(() => expect(router.state.location.pathname).toBe('/seller'));
  });

  it('suspended sellers keep orders & shipping but not the show editor', async () => {
    const cardWali = await stack.userId('card_wali');
    await db().query(`UPDATE sellers SET status='suspended' WHERE user_id=$1`, [cardWali]);
    try {
      const router = await renderAt('/seller/orders', 'card_wali');
      expect(await screen.findByText('Sell')).toBeTruthy();
      await new Promise((r) => setTimeout(r, 50));
      expect(router.state.location.pathname).toBe('/seller/orders');
      await act(async () => {
        await router.navigate(`/seller/shows/${randomUUID()}`);
      });
      await waitFor(() => expect(router.state.location.pathname).toBe('/seller'));
    } finally {
      await db().query(`UPDATE sellers SET status='approved' WHERE user_id=$1`, [cardWali]);
    }
  });
});

describe('login (BUYER_UX-17)', () => {
  it('accepts a pasted +91 number and explains an invalid one inline', async () => {
    await renderAt('/login');
    const input = (await screen.findByLabelText('Mobile number')) as HTMLInputElement;
    expect(input.getAttribute('autocomplete')).toBe('tel-national');
    expect(input.hasAttribute('maxlength')).toBe(false);
    fireEvent.change(input, { target: { value: '+91 98765 43210' } });
    expect(input.value).toBe('9876543210');
    expect(screen.getByRole('button', { name: 'Get OTP' }).hasAttribute('disabled')).toBe(false);
    fireEvent.change(input, { target: { value: '5123456789' } });
    expect(screen.getByText('Indian mobile numbers start with 6, 7, 8 or 9')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Get OTP' }).hasAttribute('disabled')).toBe(true);
  });

  it('offers Resend OTP after a 30 s countdown', async () => {
    await renderAt('/login');
    fireEvent.change(await screen.findByLabelText('Mobile number'), { target: { value: '9000000002' } });
    fireEvent.click(screen.getByRole('button', { name: 'Get OTP' }));
    expect(await screen.findByText(/Resend OTP in (30|29)s/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resend OTP' })).toBeNull();
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31_000);
    fireEvent.click(await screen.findByRole('button', { name: 'Resend OTP' }, { timeout: 3000 }));
    expect(await screen.findByText('New OTP sent to +91 9000000002')).toBeTruthy();
    expect(await screen.findByText(/Resend OTP in \d+s/)).toBeTruthy();
    // And the code still works.
    fireEvent.change(screen.getByLabelText('6-digit OTP'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify & continue' }));
    expect(await screen.findByText(/₹10,000/)).toBeTruthy();
  });

  it('a logged-in buyer opening /login goes straight to where they were headed', async () => {
    const router = await renderAt('/login?next=%2Forders', 'rohan_hw');
    await waitFor(() => expect(router.state.location.pathname).toBe('/orders'));
  });

  it('onboarding pre-fills the saved address and returns to the page that asked for it', async () => {
    await db().query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address)
       VALUES ($1,'9222222222','newbie_22','',FALSE,FALSE,'{"name":"Neha","phone":"9222222222","line1":"5 Park St","city":"Kolkata","state":"West Bengal","pincode":"700016"}'::jsonb)`,
      [randomUUID()],
    );
    const router = await renderAt('/me/address?next=%2Fwallet', 'newbie_22');
    await waitFor(() => expect(router.state.location.pathname).toBe('/onboarding'));
    expect(new URLSearchParams(router.state.location.search).get('next')).toBe('/me/address?next=%2Fwallet');
    fireEvent.change(await screen.findByLabelText('Your name'), { target: { value: 'Neha Das' } });
    fireEvent.change(screen.getByLabelText(/Handle/), { target: { value: 'Neha Das!' } });
    expect((screen.getByLabelText(/Handle/) as HTMLInputElement).value).toBe('nehadas');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByDisplayValue('700016')).toBeTruthy();
    expect(screen.getByDisplayValue('5 Park St')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save & start bidding' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/me/address'));
  });
});

describe('loaders show errors with Retry instead of spinning (BUYER_UX-12)', () => {
  it('orders', async () => {
    let fail = true;
    intercept((url) => (url.pathname === '/api/orders' && fail ? ((fail = false), offline()) : undefined));
    await renderAt('/orders', 'rohan_hw');
    expect(await screen.findByText('Couldn’t load your orders')).toBeTruthy();
    expect(screen.getByText(/No internet connection/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No orders yet')).toBeTruthy();
  });

  it('home', async () => {
    let fail = true;
    intercept((url) => (url.pathname === '/api/home' && fail ? ((fail = false), json({ code: 'SERVER_ERROR', error: 'boom' }, 503)) : undefined));
    await renderAt('/');
    expect(await screen.findByText('Couldn’t load shows')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Treasure Hunt Tuesday/)).toBeTruthy();
  });

  it('notifications', async () => {
    let fail = true; // AuthProvider also reads this endpoint for the badge, so keep failing until Retry
    intercept((url) => (url.pathname === '/api/me/notifications' && fail ? offline() : undefined));
    await renderAt('/notifications', 'rohan_hw');
    expect(await screen.findByText('Couldn’t load notifications')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('All caught up')).toBeTruthy();
  });

  it('seller profile: "not found" only for a real 404', async () => {
    await renderAt(`/s/${randomUUID()}`, 'rohan_hw');
    expect(await screen.findByText('Seller not found')).toBeTruthy();
    cleanup();
    let fail = true;
    const sellerId = await stack.userId('diecast_dada');
    intercept((url) => (url.pathname === `/api/sellers/${sellerId}` && fail ? ((fail = false), offline()) : undefined));
    await renderAt(`/s/${sellerId}`, 'rohan_hw');
    expect(await screen.findByText('Couldn’t load this store')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Shipping in hard cases/)).toBeTruthy();
  });

  it('seller profile: a failed follow says why; share is offered', async () => {
    const sellerId = await stack.userId('card_wali');
    intercept((url, method) => (url.pathname === `/api/sellers/${sellerId}/follow` && method === 'POST' ? offline() : undefined));
    await renderAt(`/s/${sellerId}`, 'rohan_hw');
    fireEvent.click(await screen.findByRole('button', { name: 'Follow · get live alerts' }));
    expect(await screen.findByText(/No internet connection/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Follow · get live alerts' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Share Card Wali' })).toBeTruthy();
  });

  it('search: a slow answer to an older query never replaces the newer one', async () => {
    const pending: Record<string, (r: Response) => void> = {};
    const seller = (name: string) => ({ shows: [], lots: [], sellers: [{ id: randomUUID(), storeName: name, ratingSum: 0, ratingCount: 0 }] });
    intercept((url) => {
      if (url.pathname !== '/api/search') return undefined;
      const q = url.searchParams.get('q')!;
      if (q === 'zz') return offline();
      if (q === 'ca') return new Promise<Response>((r) => (pending.ca = r));
      return json(seller(`Result for ${q}`));
    });
    await renderAt('/search', 'rohan_hw');
    const box = await screen.findByLabelText('Search');
    fireEvent.change(box, { target: { value: 'ca' } });
    await waitFor(() => expect(pending.ca).toBeTruthy());
    fireEvent.change(box, { target: { value: 'cam' } });
    expect(await screen.findByText('Result for cam')).toBeTruthy();
    await act(async () => pending.ca(json(seller('Result for ca'))));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Result for ca')).toBeNull();
    expect(screen.getByText('Result for cam')).toBeTruthy();
    fireEvent.change(box, { target: { value: 'zz' } });
    expect(await screen.findByText('Search failed. Check your connection.')).toBeTruthy();
    expect(screen.queryByText('Result for cam')).toBeNull();
  });
});

describe('order detail', () => {
  it('shows "Order not found" for missing and for other buyers’ orders', async () => {
    await renderAt(`/orders/${randomUUID()}`, 'rohan_hw');
    expect(await screen.findByText('Order not found')).toBeTruthy();
    cleanup();
    const priyasOrder = await makeOrder('priya_cards', { status: 'paid' });
    await renderAt(`/orders/${priyasOrder}`, 'rohan_hw');
    expect(await screen.findByText('Order not found')).toBeTruthy();
  });

  it('asks before confirming delivery (money is released to the seller after it)', async () => {
    const id = await makeOrder('rohan_hw', { status: 'shipped', tracking: 'DLV123456' });
    await renderAt(`/orders/${id}`, 'rohan_hw');
    expect(await screen.findByText('DLV123456')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'I received my order' }));
    const sheet = screen.getByRole('dialog', { name: 'Got your order?' });
    expect(await orderStatus(id)).toBe('shipped'); // nothing happens on the first tap
    fireEvent.click(within(sheet).getByRole('button', { name: 'Yes, I received it' }));
    expect(await screen.findByText('Thanks! Enjoy your item 🎉')).toBeTruthy();
    await waitFor(async () => expect(await orderStatus(id)).toBe('delivered'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('cancelling a late order says it cancels every item and how much comes back', async () => {
    const id = await makeOrder('rohan_hw', { status: 'paid', slaFlagged: true, items: 2 });
    // UI contract: nothing is sent until the buyer confirms, then exactly one request; the screen shows the result.
    const calls: string[] = [];
    intercept(async (url, method) => {
      if (url.pathname !== `/api/orders/${id}/cancel-late` || method !== 'POST') return undefined;
      calls.push(url.pathname);
      const current = await (await stackFetch(`/api/orders/${id}`, { headers: { Authorization: `Bearer ${localStorage.getItem('boli.token')}` } })).json();
      return json({ ...current, status: 'refunded', refundedPaise: current.totalPaise, cancelReason: 'Seller missed the shipping deadline' });
    });
    await renderAt(`/orders/${id}`, 'rohan_hw');
    fireEvent.click(await screen.findByRole('button', { name: 'Seller is late · cancel & refund' }));
    const sheet = screen.getByRole('dialog', { name: 'Cancel this order?' });
    expect(sheet.textContent).toContain('all 2 items');
    expect(sheet.textContent).toContain('₹579');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Seller is late · cancel & refund' }));
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel & refund ₹579' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByText('Order cancelled and refunded')).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(await screen.findByText(/₹579 was refunded to your Boli wallet · Seller missed the shipping deadline/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Seller is late · cancel & refund' })).toBeNull();
  });

  it('a dispute can carry evidence photos and explains the 10-character minimum (BUYER_UX-18)', async () => {
    const id = await makeOrder('rohan_hw', { status: 'shipped' });
    let sent: any = null;
    intercept((url, method, body) => {
      if (url.pathname === `/api/orders/${id}/dispute` && method === 'POST') sent = body;
      return undefined;
    });
    await renderAt(`/orders/${id}`, 'rohan_hw');
    fireEvent.click(await screen.findByRole('button', { name: 'Report a problem' }));
    const sheet = screen.getByRole('dialog', { name: 'Report a problem' });
    fireEvent.change(within(sheet).getByRole('combobox'), { target: { value: 'counterfeit' } });
    fireEvent.change(within(sheet).getByLabelText(/Details/), { target: { value: 'Fake' } });
    expect(within(sheet).getByText(/4\/10 characters minimum/)).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(sheet).getByLabelText(/Details/), { target: { value: 'The slab is fake: wrong font on the label.' } });
    // A real PNG (magic bytes) so the server's upload check accepts it.
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])], 'slab.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('evidence-input'), { target: { files: [png] } });
    await waitFor(() => expect(within(sheet).getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(false), { timeout: 10_000 });
    expect(within(sheet).getByText('Photos (1/6)')).toBeTruthy(); // the server's maxEvidencePhotos (round 5: was a bundled 4)
    fireEvent.change(within(sheet).getByLabelText(/Unboxing video link/), { target: { value: 'drive.google.com/x' } });
    expect(within(sheet).getByText('Paste a link that starts with https://')).toBeTruthy();
    fireEvent.change(within(sheet).getByLabelText(/Unboxing video link/), { target: { value: 'https://drive.google.com/file/d/abc' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(sent).toBeTruthy());
    expect(sent.reason).toBe('counterfeit');
    expect(sent.details).toBe('The slab is fake: wrong font on the label.\n\nUnboxing video: https://drive.google.com/file/d/abc');
    expect(sent.evidenceUrls).toHaveLength(1);
    expect(sent.evidenceUrls[0]).toMatch(/^\/uploads\/[0-9a-f-]{36}\.png$|^https:\/\//);
    expect(await screen.findByText('Issue raised. Our team will review within 24 hours.')).toBeTruthy();
    await waitFor(async () => expect(await orderStatus(id)).toBe('disputed'));
  });
});

describe('wallet', () => {
  it('pre-fills the shortfall for a bid, not the bid’s full price (BUYER_UX-7)', async () => {
    // ₹10,000 available; the bid needs ₹10,790.
    await renderAt('/wallet?need=1079000&back=%2Fshow%2Fabc', await makeBuyer(10_000_00));
    expect(await screen.findByText('You need at least ₹790 more for that bid.')).toBeTruthy();
    expect((screen.getByLabelText('Amount to add in rupees') as HTMLInputElement).value).toBe('790');
    expect(screen.getByRole('button', { name: 'Add ₹790 via UPI' })).toBeTruthy();
  });

  it('shows what a hold is made of and links purchases to their order (BUYER_UX-15)', async () => {
    const orderId = randomUUID();
    intercept(async (url, method, _b, next) => {
      if (url.pathname !== '/api/wallet' || method !== 'GET') return undefined;
      const real = await (await next()).json();
      return json({
        ...real,
        holds: [{ lotId: 'l1', title: "'67 Camaro STH", amountPaise: 18900, shippingPaise: 7900, showId: 's1' }],
        history: [{ amountPaise: -107900, createdAt: new Date().toISOString(), kind: 'sale', refType: 'order', refId: orderId, showTitle: 'Treasure Hunt Tuesday' }, ...real.history],
      });
    });
    await renderAt('/wallet', await makeBuyer(10_000_00));
    expect(await screen.findByText('₹110 bid + ₹79 shipping')).toBeTruthy();
    const purchase = screen.getByText('Purchase').closest('a')!;
    expect(purchase.getAttribute('href')).toBe(`/orders/${orderId}`);
    expect(within(purchase).getByText(/Treasure Hunt Tuesday/)).toBeTruthy();
    expect(within(purchase).getByText('−₹1,079')).toBeTruthy();
    expect(screen.getByText('+₹10,000')).toBeTruthy();
  });

  it('withdraws to UPI with exact paise, after a confirmation step, and can cancel a pending request (F6)', async () => {
    // Contract of POST/GET /api/wallet/withdrawals and POST /:id/cancel (server/src/routes/withdrawals.ts).
    const list: any[] = [];
    const posted: any[] = [];
    intercept((url, method, body) => {
      if (url.pathname === '/api/wallet/withdrawals' && method === 'GET') return json(list);
      if (url.pathname === '/api/wallet/withdrawals' && method === 'POST') {
        posted.push(body);
        const w = { id: randomUUID(), amountPaise: body.amountPaise, upiId: body.upiId, status: 'pending', createdAt: new Date().toISOString() };
        list.unshift({ ...w, reference: null, note: null, resolvedAt: null });
        return json(w);
      }
      const m = /^\/api\/wallet\/withdrawals\/([^/]+)\/cancel$/.exec(url.pathname);
      if (m && method === 'POST') {
        const w = list.find((x) => x.id === m[1]);
        w.status = 'cancelled';
        return json(w);
      }
      return undefined;
    });
    await renderAt('/wallet', await makeBuyer(10_000_00, { cooled: true }));
    fireEvent.click(await screen.findByRole('button', { name: /Withdraw to UPI/ }));
    let sheet = screen.getByRole('dialog', { name: 'Withdraw to UPI' });
    const amount = within(sheet).getByLabelText('Amount to withdraw in rupees') as HTMLInputElement;
    expect(amount.value).toBe('10000'); // everything available
    fireEvent.change(amount, { target: { value: '20000' } });
    expect(within(sheet).getByText('You can withdraw up to ₹10,000')).toBeTruthy();
    fireEvent.change(amount, { target: { value: '250.505' } });
    expect(amount.value).toBe('250.50');
    const upi = within(sheet).getByLabelText(/UPI ID/);
    fireEvent.change(upi, { target: { value: 'rohan' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    expect(within(sheet).getByText('Enter your UPI ID, e.g. name@okaxis')).toBeTruthy();
    fireEvent.change(upi, { target: { value: 'Rohan.Iyer@OKHDFCBANK' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    sheet = screen.getByRole('dialog', { name: 'Confirm withdrawal' });
    expect(sheet.textContent).toContain('₹250.50');
    expect(sheet.textContent).toContain('rohan.iyer@okhdfcbank');
    expect(posted).toHaveLength(0);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Withdraw ₹250.50' }));
    expect(await screen.findByText('Withdrawal of ₹250.50 to rohan.iyer@okhdfcbank requested')).toBeTruthy();
    expect(posted).toEqual([{ amountPaise: 25050, upiId: 'rohan.iyer@okhdfcbank' }]);
    expect(await screen.findByText('Processing')).toBeTruthy();
    expect(screen.getByText('To rohan.iyer@okhdfcbank')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Cancel this withdrawal?' })).getByRole('button', { name: 'Cancel withdrawal' }));
    expect(await screen.findByText('₹250.50 is back in your wallet')).toBeTruthy();
    expect(await screen.findByText('Cancelled')).toBeTruthy();
  });

  it('shows the server’s reason when a withdrawal is refused', async () => {
    intercept((url, method) => {
      if (url.pathname !== '/api/wallet/withdrawals') return undefined;
      if (method === 'GET') return json([]);
      return json({ code: 'TOO_MANY_PENDING', error: '3 withdrawals are already in progress. Wait for one to be paid first.' }, 409);
    });
    await renderAt('/wallet', await makeBuyer(10_000_00, { cooled: true }));
    fireEvent.click(await screen.findByRole('button', { name: /Withdraw to UPI/ }));
    fireEvent.change(screen.getByLabelText(/UPI ID/), { target: { value: 'rohan@ybl' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw ₹10,000' }));
    expect(await screen.findByText(/3 withdrawals are already in progress/)).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Withdraw to UPI' })).toBeTruthy(); // back on the form to fix it
  });
});

describe('saved items in Me (F5)', () => {
  const saved = (over: Record<string, unknown> = {}) => ({
    lotId: randomUUID(),
    title: 'Toyota Supra (Car Culture)',
    imageUrl: null,
    type: 'auction',
    startPricePaise: 100,
    buyNowPricePaise: null,
    status: 'pending',
    showId: randomUUID(),
    showTitle: 'Treasure Hunt Tuesday',
    showStatus: 'scheduled',
    scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
    storeName: 'Diecast Dada',
    ...over,
  });

  it('lists saved lots and removes one', async () => {
    const a = saved();
    const b = saved({ title: 'Skyline R34', status: 'live', showStatus: 'live' });
    const deleted: string[] = [];
    intercept((url, method) => {
      if (url.pathname === '/api/me/watchlist') return json([a, b]);
      const m = /^\/api\/lots\/([^/]+)\/watch$/.exec(url.pathname);
      if (m && method === 'DELETE') {
        deleted.push(m[1]);
        return json({ watching: false });
      }
      return undefined;
    });
    await renderAt('/me', 'rohan_hw');
    expect(await screen.findByText('Saved items (2)')).toBeTruthy();
    expect(screen.getByText('Toyota Supra (Car Culture)').closest('a')!.getAttribute('href')).toBe(`/show/${a.showId}`);
    expect(screen.getByText('Bidding now')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Toyota Supra (Car Culture) from saved' }));
    await waitFor(() => expect(screen.queryByText('Toyota Supra (Car Culture)')).toBeNull());
    expect(deleted).toEqual([a.lotId]);
    expect(screen.getByText('Saved items (1)')).toBeTruthy();
  });

  it('puts the item back if removing fails', async () => {
    const a = saved();
    intercept((url, method) => {
      if (url.pathname === '/api/me/watchlist') return json({ items: [a] });
      if (url.pathname === `/api/lots/${a.lotId}/watch` && method === 'DELETE') return offline();
      return undefined;
    });
    await renderAt('/me', 'rohan_hw');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Toyota Supra (Car Culture) from saved' }));
    expect(await screen.findByText(/No internet connection/)).toBeTruthy();
    expect(screen.getByText('Toyota Supra (Car Culture)')).toBeTruthy();
  });

  it('a failed section load offers a retry without hiding the rest of the page', async () => {
    let fail = true;
    intercept((url) => {
      if (url.pathname !== '/api/me/watchlist') return undefined;
      if (fail) return ((fail = false), offline());
      return json([]);
    });
    await renderAt('/me', 'rohan_hw');
    expect(await screen.findByText('Couldn’t load saved items')).toBeTruthy();
    expect(await screen.findByText(/My collection/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Tap the bookmark on an upcoming item/)).toBeTruthy();
  });
});
