// Full-stack UI tests: real React app + real Express API + real socket handlers, in one process.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bridgeFactory } from './socket-bridge';
import { startStack, type Stack } from './stack';

let stack: Stack;
let routes: any;

beforeAll(async () => {
  stack = await startStack();
  // lib/socket's test seam: the app's socket talks to the real server handlers in-process.
  const socketLib = await import('../src/lib/socket');
  socketLib.setSocketFactory(bridgeFactory(stack.io));
  routes = (await import('../src/App')).routes;
});
afterAll(async () => {
  await stack?.close();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function renderAt(path: string, handle?: string) {
  if (handle) localStorage.setItem('boli.token', await stack.tokenFor(handle));
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

async function showIdOf(store: string) {
  const { rows } = await stack.built.ctx.db.query(
    `SELECT sh.id FROM shows sh JOIN sellers s ON s.user_id = sh.seller_id WHERE s.store_name = $1 ORDER BY sh.created_at LIMIT 1`,
    [store],
  );
  return rows[0].id as string;
}

describe('buyer screens', () => {
  it('home lists upcoming shows for guests', async () => {
    await renderAt('/');
    expect(await screen.findByText(/Treasure Hunt Tuesday/)).toBeTruthy();
    expect(screen.getByText(/Pokémon Friday/)).toBeTruthy();
    expect(screen.getByText('Log in')).toBeTruthy();
  });

  it('logs in with OTP and lands on home with wallet balance', async () => {
    const router = await renderAt('/login');
    fireEvent.change(await screen.findByPlaceholderText('Mobile number'), { target: { value: '9000000002' } });
    fireEvent.click(screen.getByText('Get OTP'));
    fireEvent.change(await screen.findByPlaceholderText('••••••'), { target: { value: '123456' } });
    fireEvent.click(screen.getByText('Verify & continue'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(await screen.findByText(/₹10,000/)).toBeTruthy();
  });

  it('renders wallet, orders, me, notifications, search, address and seller profile', async () => {
    await renderAt('/wallet', 'rohan_hw');
    expect(await screen.findByText('Available to bid')).toBeTruthy();
    cleanup();
    await renderAt('/orders', 'rohan_hw');
    expect(await screen.findByText('No orders yet')).toBeTruthy();
    cleanup();
    await renderAt('/me', 'rohan_hw');
    expect(await screen.findByText(/My collection/)).toBeTruthy();
    cleanup();
    await renderAt('/notifications', 'rohan_hw');
    await screen.findByText('Notifications');
    cleanup();
    await renderAt('/search', 'rohan_hw');
    expect(await screen.findByText('Find your next grail')).toBeTruthy();
    cleanup();
    await renderAt('/me/address', 'rohan_hw');
    expect(await screen.findByDisplayValue('Rohan Iyer')).toBeTruthy();
    cleanup();
    const sellerId = await stack.userId('diecast_dada');
    await renderAt(`/s/${sellerId}`, 'rohan_hw');
    expect((await screen.findAllByText(/Rare Hot Wheels/)).length).toBeGreaterThan(0);
  });

  it('shows a scheduled show preview with Remind me', async () => {
    await renderAt(`/show/${await showIdOf('Card Wali')}`, 'rohan_hw');
    expect(await screen.findByText(/Remind me/)).toBeTruthy();
    expect(screen.getByText(/Charizard EX/)).toBeTruthy();
  });
});

describe('seller and admin screens', () => {
  it('renders dashboard, show editor, studio and orders', async () => {
    const id = await showIdOf('Card Wali');
    await renderAt('/seller', 'card_wali');
    expect(await screen.findByText('Ready for payout')).toBeTruthy();
    cleanup();
    await renderAt(`/seller/shows/${id}`, 'card_wali');
    expect(await screen.findByText(/Run sheet/)).toBeTruthy();
    cleanup();
    await renderAt(`/seller/shows/${id}/studio`, 'card_wali');
    expect(await screen.findByText(/Go live now/)).toBeTruthy();
    cleanup();
    await renderAt('/seller/orders', 'card_wali');
    expect(await screen.findByText('Orders & shipping')).toBeTruthy();
  });

  it('routes the packing slips page (not the home redirect) for sellers', async () => {
    const router = await renderAt('/seller/orders/print?showId=x', 'card_wali');
    expect(await screen.findByRole('heading', { name: 'Packing slips' })).toBeTruthy();
    expect(router.state.location.pathname).toBe('/seller/orders/print');
    // Printed without the bottom tab bar.
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  });

  it('renders the admin console', async () => {
    await renderAt('/admin', 'boli_admin');
    expect(await screen.findByText('Commission earned')).toBeTruthy();
  });

  it('keeps buyers out of seller and admin areas', async () => {
    const router = await renderAt('/admin', 'rohan_hw');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });
});

describe('live auction end-to-end', () => {
  it('buyer bids from the live room, gets outbid, re-bids and wins', async () => {
    const { ctx } = stack.built;
    const showId = await showIdOf('Diecast Dada');
    const sellerId = await stack.userId('diecast_dada');
    const priyaId = await stack.userId('priya_cards');
    const { goLive } = await import('../../server/src/services/shows.ts');
    await goLive(ctx, sellerId, showId);
    const camaro = (await ctx.db.query(`SELECT id FROM lots WHERE show_id=$1 AND title LIKE '%Camaro%'`, [showId])).rows[0].id;
    await ctx.engine.startLot(sellerId, camaro, { timerSeconds: 60 });

    await renderAt(`/show/${showId}`, 'rohan_hw');
    const bid1 = await screen.findByRole('button', { name: /Bid ₹1$/ });
    fireEvent.click(bid1);
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();

    // Priya outbids from another device.
    await act(async () => {
      await ctx.engine.placeBid(priyaId, camaro, 1100);
    });
    const bid2 = await screen.findByRole('button', { name: /Bid ₹21$/ });
    await new Promise((r) => setTimeout(r, 300));
    fireEvent.click(bid2);
    expect(await screen.findByRole('button', { name: /winning/i })).toBeTruthy();

    await act(async () => {
      await ctx.engine.finalizeNow(camaro);
    });
    expect(await screen.findByText('You won!')).toBeTruthy();
    const order = (await ctx.db.query(`SELECT total_paise FROM orders WHERE show_id=$1 AND buyer_id=$2`, [showId, await stack.userId('rohan_hw')])).rows[0];
    expect(order.total_paise).toBe(2100 + 7900);
  });

  it('sends a broke bidder to add money', async () => {
    const { ctx } = stack.built;
    const showId = await showIdOf('Diecast Dada');
    const sellerId = await stack.userId('diecast_dada');
    // a fresh, onboarded user with an address but an empty wallet
    await ctx.db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address)
       VALUES ('broke1','9111111111','broke_buyer','Broke',TRUE,TRUE,'{"name":"B","phone":"9111111111","line1":"x","city":"Pune","state":"MH","pincode":"411001"}'::jsonb)`,
    );
    const lot = (await ctx.db.query(`SELECT id FROM lots WHERE show_id=$1 AND status='pending' AND type<>'buy_now' ORDER BY position LIMIT 1`, [showId])).rows[0].id;
    await ctx.engine.startLot(sellerId, lot, { timerSeconds: 60 });
    await renderAt(`/show/${showId}`, 'broke_buyer');
    fireEvent.click(await screen.findByRole('button', { name: /^Bid ₹/ }));
    expect(await screen.findByText('Add money')).toBeTruthy();
    await act(async () => {
      await ctx.engine.cancelActive(showId, 'pending');
    });
  });
});
