// "Real bid cost" (wave 2 C): what the viewer already has in this show's parcel.
//
// Every win and Buy Now in one show goes into one order (one parcel), and shipping is charged once, with the
// first item. Before that first item the live room shows "Bid ₹110 · +₹79 shipping once"; after it,
// "Shipping paid ✓ · N items".
import type { Queryable } from '../db/index.ts';

export interface MyBundle {
  orderId: string;
  /** Items in the order (wins and Buy Now). */
  itemCount: number;
  /** Item value in paise (without shipping). */
  itemsTotalPaise: number;
  /** Shipping for this show is already paid: the next win adds the item price only. */
  shippingPaid: boolean;
  /** Order status (paid | packed | shipped | delivered | disputed | completed). */
  status: string;
  /** More items can still join this parcel (it hasn't shipped). */
  open: boolean;
}

/** The viewer's order from this show (the latest one not fully refunded), or null when they haven't won anything. */
export async function loadMyBundle(q: Queryable, showId: string, userId: string): Promise<MyBundle | null> {
  const { rows } = await q.query<{ id: string; status: string; items_total_paise: number; shipping_paise: number; item_count: number }>(
    `SELECT o.id, o.status, o.items_total_paise, o.shipping_paise,
            (SELECT COUNT(*)::int FROM order_items oi WHERE oi.order_id = o.id) AS item_count
     FROM orders o
     WHERE o.show_id = $1 AND o.buyer_id = $2 AND o.status <> 'refunded'
     ORDER BY o.created_at DESC LIMIT 1`,
    [showId, userId],
  );
  const o = rows[0];
  if (!o) return null;
  return {
    orderId: o.id,
    itemCount: Number(o.item_count),
    itemsTotalPaise: Number(o.items_total_paise),
    // The order exists, so its shipping was charged with the first item (a seller with free shipping charges 0,
    // which is "paid" too: nothing more will be added for shipping).
    shippingPaid: true,
    status: o.status,
    open: o.status === 'paid' || o.status === 'packed',
  };
}
