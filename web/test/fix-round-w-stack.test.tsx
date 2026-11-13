// Fix round 1 (web) against the real API: the seller's dispute response reaches the admin, and the
// buyer's order page shows the nested dispute (evidence photos, refunded amount).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bridgeFactory } from './socket-bridge';
import { startStack, type Stack } from './stack';

let stack: Stack;
let routes: any;

beforeAll(async () => {
  stack = await startStack();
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

async function renderAt(path: string, handle: string) {
  localStorage.setItem('boli.token', await stack.tokenFor(handle));
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

/** A shipped order of `buyer` from card_wali's first show, with a dispute on it. */
async function disputedOrder(buyer: string, dispute: { status: string; orderStatus: string; refundPaise?: number; evidence?: string[] }) {
  const { db } = stack.built.ctx;
  const sellerId = await stack.userId('card_wali');
  const buyerId = await stack.userId(buyer);
  const show = (await db.query('SELECT id FROM shows WHERE seller_id = $1 ORDER BY created_at LIMIT 1', [sellerId])).rows[0];
  const lot = (await db.query('SELECT id, title FROM lots WHERE show_id = $1 ORDER BY position LIMIT 1', [show.id])).rows[0];
  const orderId = randomUUID();
  const refunded = dispute.refundPaise ?? 0;
  await db.query(
    `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, refunded_paise,
                         commission_bps, carrier, tracking_number, shipped_at)
     VALUES ($1,$2,$3,$4,$5,50000,7900,57900,$6,800,'Delhivery','DL12345678',now())`,
    [orderId, show.id, buyerId, sellerId, dispute.orderStatus, refunded],
  );
  await db.query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,$4,50000,'auction')`, [
    randomUUID(), orderId, lot.id, lot.title,
  ]);
  const disputeId = randomUUID();
  await db.query(
    `INSERT INTO disputes (id, order_id, opened_by, reason, details, evidence_urls, status, refund_paise, prev_status, resolved_at)
     VALUES ($1,$2,$3,'damaged','The box arrived crushed',$4::jsonb,$5,$6,'delivered',CASE WHEN $5 = 'open' THEN NULL ELSE now() END)`,
    [disputeId, orderId, buyerId, JSON.stringify(dispute.evidence ?? []), dispute.status, dispute.refundPaise ?? null],
  );
  return { orderId, disputeId };
}

describe('seller dispute response (NEW high: {response} reaches Boli support)', () => {
  it('sends the response from Orders & shipping and the admin dispute list shows it', async () => {
    const { orderId } = await disputedOrder('rohan_hw', { status: 'open', orderStatus: 'disputed' });
    await renderAt('/seller/orders?tab=disputed', 'card_wali');
    // Generous timeouts: the whole suite runs in parallel and this goes through the real API twice.
    fireEvent.click(await screen.findByRole('button', { name: 'Respond to Boli support' }, { timeout: 10_000 }));
    const sheet = await screen.findByRole('dialog', { name: `Your side · #${orderId.slice(0, 8)}` }, { timeout: 5_000 });
    fireEvent.change(within(sheet).getByLabelText(/Response/), { target: { value: 'Packing video shows the box was intact' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send response' }));
    await waitFor(async () => {
      const { rows } = await stack.built.ctx.db.query('SELECT seller_response FROM disputes WHERE order_id = $1', [orderId]);
      expect(rows[0].seller_response).toBe('Packing video shows the box was intact');
    }, { timeout: 10_000 });

    const res = await fetch('/api/admin/disputes?status=open', { headers: { Authorization: `Bearer ${await stack.tokenFor('boli_admin')}` } });
    const rows = (await res.json()) as { orderId: string; sellerResponse: string | null }[];
    expect(rows.find((d) => d.orderId === orderId)?.sellerResponse).toBe('Packing video shows the box was intact');
  });
});

describe('buyer order page reads the nested dispute (NEW low: evidence and refund amount)', () => {
  it('shows the buyer’s evidence photos and the refunded amount of a resolved dispute', async () => {
    const photo = '/uploads/0b8e3a52-4bb0-4c1f-9d55-1a2b3c4d5e6f.jpg';
    const { orderId } = await disputedOrder('priya_cards', { status: 'refunded', orderStatus: 'delivered', refundPaise: 300_00, evidence: [photo] });
    await renderAt(`/orders/${orderId}`, 'priya_cards');
    expect(await screen.findByText(/Resolved: ₹300 refunded to your wallet/, {}, { timeout: 10_000 })).toBeTruthy();
    const links = screen.getAllByRole('link', { name: 'Open evidence photo, opens in a new tab' });
    expect(links.map((a) => a.getAttribute('href'))).toEqual([photo]);
  });
});
