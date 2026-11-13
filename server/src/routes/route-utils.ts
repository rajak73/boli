// Shared pieces of the order, seller and admin routes: row locks and state guards for orders,
// upload-only image URLs and the seller's fee breakdown.
import { z } from 'zod';
import type { AppConfig } from '../config.ts';
import type { Queryable } from '../db/index.ts';
import { settleOrder } from '../lib/money.ts';
import { HttpError, isUploadUrl, notFound, pgCode } from '../lib/util.ts';

export const ORDER_STATUSES = ['paid', 'packed', 'shipped', 'delivered', 'disputed', 'completed', 'refunded'] as const;
/** Orders whose money is still in escrow. */
export const OPEN_ORDER_STATUSES = ['paid', 'packed', 'shipped', 'delivered', 'disputed'] as const;

const STATUS_WORDS: Record<string, string> = { disputed: 'under dispute' };
export const statusWord = (status: string) => STATUS_WORDS[status] ?? status;

/**
 * Locks an order row until the transaction ends, so a pack, ship, refund, dispute or cancel
 * can't interleave with another one. Includes the show status: fulfilment waits for the show to end.
 */
export async function lockOrder(q: Queryable, orderId: string) {
  const { rows } = await q.query(
    `SELECT o.*, sh.status AS show_status FROM orders o JOIN shows sh ON sh.id = o.show_id WHERE o.id = $1 FOR UPDATE OF o`,
    [orderId],
  );
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

/**
 * 409 STATE_CHANGED when a (locked) order is no longer in a state that allows the action, e.g. it was
 * refunded or shipped while a stale screen was open. Like the order service's errors, `status` in the
 * reply carries the current status so the client can refresh.
 */
export function requireStatus(o: { status: string }, allowed: readonly string[], rule: string) {
  if (!allowed.includes(o.status)) {
    throw new HttpError(409, 'STATE_CHANGED', `${rule} (this one is ${statusWord(o.status)}).`, { status: o.status });
  }
}

/**
 * Data minimisation (round 4 B5): how long after escrow release (or after a refund of a shipped order) the seller
 * still sees the buyer's full address (a reprinted slip, a late courier query). The buyer and admins always see it.
 */
export const SELLER_ADDRESS_DAYS = 30;

/**
 * SQL (for orders alias `o`): true when the seller should see only the buyer's name, city, state and pincode: the
 * order was refunded before it ever shipped, it was refunded after shipping more than SELLER_ADDRESS_DAYS ago, or it
 * completed more than SELLER_ADDRESS_DAYS ago (database time).
 */
export const sellerAddressMaskedSql = (o = 'o') =>
  `((${o}.status = 'refunded' AND (${o}.shipped_at IS NULL OR ` +
  `COALESCE(${o}.refunded_at, ${o}.shipped_at) < now() - interval '${SELLER_ADDRESS_DAYS} days')) OR (${o}.status = 'completed' AND ` +
  `COALESCE(${o}.completed_at, ${o}.delivered_at, ${o}.created_at) < now() - interval '${SELLER_ADDRESS_DAYS} days'))`;

/** What a seller keeps of a minimised address: { name, city, state, pincode, masked: true } (no street, no phone). */
export function maskedAddress(a: unknown) {
  const o = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
  const text = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).trim() : '');
  return { name: text('name'), city: text('city'), state: text('state'), pincode: text('pincode'), masked: true as const };
}

/**
 * Document numbers (round 5 B1), from the serials of migration 007 instead of id prefixes (which could collide):
 * receipts "BOLI-R-" + orders.receipt_no, at least 6 digits (BOLI-R-000042, BOLI-R-1000000);
 * statements "BOLI-S-<YYYYMM>-" + sellers.seller_no, at least 5 digits (BOLI-S-202611-00007).
 */
export const receiptNumber = (receiptNo: number | string) => `BOLI-R-${String(receiptNo).padStart(6, '0')}`;
export const statementNumber = (month: string, sellerNo: number | string) =>
  `BOLI-S-${month.replace('-', '')}-${String(sellerNo).padStart(5, '0')}`;

/** Money still held in escrow for an order (total minus partial refunds). */
export const refundable = (o: { total_paise: number; refunded_paise?: number | null }) => o.total_paise - (o.refunded_paise ?? 0);

/** Image / evidence URLs: only files that went through our upload checks (type and magic bytes). */
export const uploadUrl = z
  .string()
  .max(500)
  .refine((u) => isUploadUrl(u), 'Upload the photo to Boli first (links to other sites are not allowed)');

export interface OrderFees {
  commission: number;
  gst: number;
  tds: number;
  sellerNet: number;
  /** true while the order is open: the figures are what completion would pay out today. */
  estimated: boolean;
}

interface FeeInput {
  status: string;
  items_total_paise: number;
  total_paise: number;
  refunded_paise?: number | null;
  commission_bps: number;
  commission_paise?: number | null;
  gst_paise?: number | null;
  tds_paise?: number | null;
  seller_net_paise?: number | null;
}

/**
 * The seller's side of an order: the stored settlement once completed, otherwise the same split
 * completeOrder will make (on the total minus refunds, commission on the items minus refunds).
 */
export function orderFees(o: FeeInput, fees: AppConfig['fees']): OrderFees {
  if (o.status === 'completed' && o.seller_net_paise != null) {
    return { commission: o.commission_paise ?? 0, gst: o.gst_paise ?? 0, tds: o.tds_paise ?? 0, sellerNet: o.seller_net_paise, estimated: false };
  }
  if (o.status === 'refunded') return { commission: 0, gst: 0, tds: 0, sellerNet: 0, estimated: false };
  const { commission, gst, tds, sellerNet } = settleOrder(
    { itemsTotal: o.items_total_paise, shipping: o.total_paise - o.items_total_paise, refunded: o.refunded_paise ?? 0 },
    o.commission_bps,
    fees.gstOnCommissionBps,
    fees.tdsBps,
  );
  return { commission, gst, tds, sellerNet, estimated: true };
}

/** Postgres unique violation (23505), e.g. a UNIQUE index that lost a race the pre-check could not see. */
export const isUniqueViolation = (err: unknown) => pgCode(err) === '23505';

/** Fires a non-critical side effect (e.g. a chat system message) without holding up the response; failures are logged. */
export function later(label: string, work: Promise<unknown>) {
  work.catch((err) => console.error(`[${label}] failed`, err));
}
