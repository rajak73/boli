// Round 6 (web): the seller's show recap and the login challenge (docs/round-6.md). Scripted fake API (w3-kit).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadTurnstile, resetTurnstileLoader, TURNSTILE_SCRIPT, type TurnstileApi } from '../src/components/Challenge';
import { BidReadySheet } from '../src/components/live/BidReadySheet';
import { duration, recapOf, ShowRecap } from '../src/components/seller/ShowRecap';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider } from '../src/lib/auth';
import { Login } from '../src/pages/Login';
import { ShowEditor } from '../src/pages/seller/ShowEditor';
import { Fail, FakeApi, installDeadSocket, lotFx, renderAt, stubSession } from './w3-kit';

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

const RECAP = {
  durationMinutes: 65,
  audience: { peak: 42, peakAt: '2026-11-20T15:35:00.000Z', unique: 120, reminders: 2, newFollowers: 5 },
  lots: { listed: 6, offered: 4, sold: 3, notRun: 1, itemsSold: 4, sellThrough: 0.75 },
  activity: { bids: 10, bidders: 2, chatMessages: 3 },
  buyers: { total: 2, firstOrderOnBoli: 1, returning: 1 },
  sales: { averageItemPaise: 475_00, topItem: { lotId: 'lot-top', title: 'Skyline R34', pricePaise: 1000_00, bids: 7, viewersAtClose: 30 } },
};

describe('recapOf and duration', () => {
  it('reads the recap defensively', () => {
    expect(recapOf({})).toBeNull();
    expect(recapOf({ recap: null })).toBeNull();
    expect(recapOf({ recap: RECAP })).toEqual(RECAP);
    // A malformed or partial recap reads as zeros and nulls, never NaN.
    const r = recapOf({ recap: { audience: { peak: 'x' }, lots: { sellThrough: NaN }, sales: { topItem: null } } })!;
    expect(r.audience).toEqual({ peak: 0, peakAt: null, unique: 0, reminders: 0, newFollowers: 0 });
    expect(r.lots.sellThrough).toBeNull();
    expect(r.durationMinutes).toBeNull();
    expect(r.sales).toEqual({ averageItemPaise: null, topItem: null });
  });

  it('formats a duration', () => {
    expect(duration(0)).toBe('0 min');
    expect(duration(45)).toBe('45 min');
    expect(duration(60)).toBe('1 h');
    expect(duration(125)).toBe('2 h 5 min');
  });
});

describe('ShowRecap', () => {
  it('shows audience, sell-through, bids, buyers and the top item', () => {
    render(<ShowRecap recap={RECAP} />);
    const card = screen.getByRole('region', { name: 'Show recap' });
    const stat = (label: string) => within(card).getByText(label).parentElement!.textContent;
    expect(within(card).getByText('Live for 1 h 5 min')).toBeTruthy();
    expect(stat('Peak viewers')).toBe('Peak viewers42at 9:05 pm');
    expect(stat('Watched')).toBe('Watched120people');
    expect(stat('Sell-through')).toBe('Sell-through75%3 of 4 lots');
    expect(stat('Bids')).toBe('Bids10from 2 bidders');
    expect(stat('Buyers')).toBe('Buyers21 new to Boli · 1 bought from you before');
    expect(stat('New followers')).toBe('New followers5during the show');
    expect(card.textContent).toContain('Top item: Skyline R34 ₹1,000 · 7 bids · 30 watching');
    expect(card.textContent).toContain('4 items sold · ₹475 average · 1 lot not run · 2 reminders set · 3 chat messages');
  });

  it('shows a dash for sell-through when nothing was offered, and leaves out empty extras', () => {
    render(
      <ShowRecap
        recap={{
          ...RECAP,
          durationMinutes: null,
          lots: { listed: 2, offered: 0, sold: 0, notRun: 2, itemsSold: 0, sellThrough: null },
          activity: { bids: 0, bidders: 0, chatMessages: 0 },
          buyers: { total: 0, firstOrderOnBoli: 0, returning: 0 },
          audience: { peak: 0, peakAt: null, unique: 0, reminders: 0, newFollowers: 0 },
          sales: { averageItemPaise: null, topItem: null },
        }}
      />,
    );
    const card = screen.getByRole('region', { name: 'Show recap' });
    expect(within(card).getByText('Sell-through').parentElement!.textContent).toBe('Sell-through—0 of 0 lots');
    expect(card.textContent).not.toContain('Live for');
    expect(card.textContent).not.toContain('Top item');
    expect(card.textContent).toContain('2 lots not run');
    expect(card.textContent).not.toContain('items sold');
  });
});

describe('the ended show page', () => {
  const show = (over: Record<string, unknown>) => ({
    id: 'show-old', sellerId: 'seller-1', title: 'Last week', description: '', category: 'diecast', thumbnailUrl: null,
    scheduledAt: '2026-11-01T15:30:00.000Z', status: 'ended', shippingFeePaise: 79_00, pinnedMessage: null, startedAt: null,
    gmv: 900_00, buyers: 1, summary: { gmv: 979_00, refunded: 0, orders: 1, commission: 72_00, gst: 12_96, tds: 98, sellerNet: 893_06 },
    ...over,
  });

  it('shows the recap above the money summary, and who was watching at each close', async () => {
    stubSession(api);
    api.on('GET', '/seller/shows/show-old', show({
      recap: RECAP,
      lots: [
        lotFx({ id: 'lot-a', showId: 'show-old', title: 'Sold Skyline', position: 1, status: 'sold', finalPricePaise: 900_00, winnerHandle: 'rohan_hw', viewersAtClose: 30 }),
        lotFx({ id: 'lot-b', showId: 'show-old', title: 'Passed Supra', position: 2, status: 'unsold', viewersAtClose: 25 }),
        lotFx({ id: 'lot-c', showId: 'show-old', title: 'Old Camaro', position: 3, status: 'sold', finalPricePaise: 100_00 }), // closed before round 6
      ],
    }));
    renderAt([{ path: '/seller/shows/:id', element: <ShowEditor /> }], '/seller/shows/show-old');
    const recap = await screen.findByRole('region', { name: 'Show recap' });
    const summary = screen.getByRole('region', { name: 'Show summary' });
    expect(recap.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('Sold ₹900 to @rohan_hw · 30 watching')).toBeTruthy();
    expect(screen.getByText('Passed (no bids) · 25 watching')).toBeTruthy();
    expect(screen.getByText('Sold ₹100')).toBeTruthy();
  });

  it('shows no recap from an older server, or for a show that is still live', async () => {
    stubSession(api);
    api.on('GET', '/seller/shows/show-old', show({ lots: [] }));
    renderAt([{ path: '/seller/shows/:id', element: <ShowEditor /> }], '/seller/shows/show-old');
    await screen.findByRole('region', { name: 'Show summary' });
    expect(screen.queryByRole('region', { name: 'Show recap' })).toBeNull();
    cleanup();

    api.on('GET', '/seller/shows/show-old', show({ status: 'live', recap: RECAP, lots: [] }));
    renderAt([{ path: '/seller/shows/:id', element: <ShowEditor /> }], '/seller/shows/show-old');
    await screen.findByRole('region', { name: 'Show summary' });
    expect(screen.queryByRole('region', { name: 'Show recap' })).toBeNull();
  });
});

describe('the login challenge', () => {
  afterEach(() => {
    delete window.turnstile;
    resetTurnstileLoader();
    document.head.querySelectorAll('script[src*="challenges.cloudflare.com"]').forEach((n) => n.remove());
  });

  /** A stand-in for Cloudflare's widget: answers with the next token right away (or reports an error). */
  function fakeTurnstile(tokens: string[], opts: { fail?: boolean } = {}) {
    const rendered: { el: HTMLElement; sitekey: string }[] = [];
    const removed: string[] = [];
    const api: TurnstileApi = {
      render(el, o) {
        rendered.push({ el, sitekey: o.sitekey });
        const id = `w${rendered.length}`;
        setTimeout(() => (opts.fail ? o['error-callback']?.() : o.callback(tokens.shift() ?? 'none')), 0);
        return id;
      },
      remove: (id) => void removed.push(id),
    };
    window.turnstile = api;
    return { rendered, removed };
  }

  const mount = (path = '/login', element: ReactElement = <Login />) =>
    render(
      <RouterProvider
        router={createMemoryRouter(
          [
            {
              element: (
                <ToastProvider>
                  <AuthProvider>
                    <Outlet />
                  </AuthProvider>
                </ToastProvider>
              ),
              children: [{ path, element }, { path: '*', element: <div>elsewhere</div> }],
            },
          ],
          { initialEntries: [path] },
        )}
      />,
    );

  const askForCode = async () => {
    fireEvent.change(await screen.findByLabelText('Mobile number'), { target: { value: '9000000002' } });
    fireEvent.click(screen.getByRole('button', { name: 'Get OTP' }));
  };

  it('shows the check when the server asks, then sends the answer and moves on to the code', async () => {
    const widget = fakeTurnstile(['tok-1']);
    api.on('POST', '/auth/otp/request', (call: any) =>
      call.body.captchaToken === 'tok-1' ? { resendAfterSeconds: 30 } : new Fail(403, 'CAPTCHA_REQUIRED', "Confirm you're a person to get a code.", { siteKey: 'site-key-1' }),
    );
    mount();
    await askForCode();
    expect(await screen.findByLabelText('6-digit OTP')).toBeTruthy();
    const sent = api.sent('POST', '/auth/otp/request');
    expect(sent.map((c) => c.body)).toEqual([{ phone: '9000000002' }, { phone: '9000000002', captchaToken: 'tok-1' }]);
    expect(widget.rendered.map((r) => r.sitekey)).toEqual(['site-key-1']);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Security check' })).toBeNull());
    expect(widget.removed).toEqual(['w1']);
  });

  it('shows a fresh check after a failed answer, and says so', async () => {
    const widget = fakeTurnstile(['stale', 'tok-2']);
    api.on('POST', '/auth/otp/request', (call: any) => {
      if (call.body.captchaToken === 'tok-2') return { resendAfterSeconds: 30 };
      if (call.body.captchaToken) return new Fail(403, 'CAPTCHA_FAILED', "That check didn't go through. Try it once more.", { siteKey: 'k' });
      return new Fail(403, 'CAPTCHA_REQUIRED', "Confirm you're a person to get a code.", { siteKey: 'k' });
    });
    mount();
    await askForCode();
    expect(await screen.findByText("That check didn't go through. Try it once more.")).toBeTruthy();
    expect(await screen.findByLabelText('6-digit OTP')).toBeTruthy();
    expect(widget.rendered).toHaveLength(2);
    expect(api.sent('POST', '/auth/otp/request').map((c) => c.body.captchaToken)).toEqual([undefined, 'stale', 'tok-2']);
  });

  it('offers a retry when the check cannot run', async () => {
    const widget = fakeTurnstile([], { fail: true });
    api.on('POST', '/auth/otp/request', new Fail(403, 'CAPTCHA_REQUIRED', 'Check', { siteKey: 'k' }));
    mount();
    await askForCode();
    expect(await screen.findByText("The check couldn't run. Check your connection and try again.")).toBeTruthy();
    // While the check shows, "Get OTP" waits for it (a request without an answer would only drop the check).
    expect((screen.getByRole('button', { name: 'Get OTP' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(widget.rendered).toHaveLength(2));
    expect(api.sent('POST', '/auth/otp/request')).toHaveLength(1); // no code request without an answer
  });

  it('the in-room login sheet shows the check too, and sends its answer', async () => {
    const widget = fakeTurnstile(['tok-room']);
    api.on('POST', '/auth/otp/request', (call: any) =>
      call.body.captchaToken === 'tok-room' ? { resendAfterSeconds: 30 } : new Fail(403, 'CAPTCHA_REQUIRED', "Confirm you're a person to get a code.", { siteKey: 'site-key-1' }),
    );
    mount(
      '/show/s-1',
      <BidReadySheet
        open
        intent={{ kind: 'action', label: 'follow', needs: 'login' }}
        initial={{ funds: null, forced: [] }}
        lot={null}
        connected={false}
        isHost={false}
        onBid={async () => 'ok'}
        onClose={() => undefined}
      />,
    );
    const sheet = await screen.findByRole('dialog', { name: 'Log in to follow' });
    await askForCode();
    expect(await within(sheet).findByLabelText('6-digit OTP')).toBeTruthy();
    expect(api.sent('POST', '/auth/otp/request').map((c) => c.body)).toEqual([{ phone: '9000000002' }, { phone: '9000000002', captchaToken: 'tok-room' }]);
    expect(widget.rendered.map((r) => r.sitekey)).toEqual(['site-key-1']);
  });

  it('loads Cloudflare\'s script once, and can retry a failed load', async () => {
    const first = loadTurnstile();
    const second = loadTurnstile();
    const scripts = () => [...document.head.querySelectorAll<HTMLScriptElement>('script')].filter((n) => n.src === TURNSTILE_SCRIPT);
    expect(scripts()).toHaveLength(1);
    scripts()[0].dispatchEvent(new Event('error'));
    await expect(first).rejects.toThrow('Turnstile did not load');
    await expect(second).rejects.toThrow('Turnstile did not load');
    scripts()[0].remove();
    const again = loadTurnstile();
    expect(scripts()).toHaveLength(1);
    window.turnstile = { render: () => 'w', remove: () => undefined };
    scripts()[0].dispatchEvent(new Event('load'));
    expect(await again).toBe(window.turnstile);
  });
});
