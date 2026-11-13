// Orders, escrow release and refunds.
//
// Every status change goes through transitionOrder(): a conditional UPDATE (... WHERE status = ANY(from))
// on a row the caller has locked, so a refund and a ship (or a dispute and an escrow release) can never
// both win. Money moves only through the double-entry ledger, and before escrow is released or refunded
// the escrow balance must equal what the order says is still held.
import type { AppConfig } from '../config.ts';
import type { Db, Queryable } from '../db/index.ts';
import { settleOrder, type Settlement } from '../lib/money.ts';
import { badRequest, HttpError, notFound, rupees, uid } from '../lib/util.ts';
import type { Emitter } from './emitter.ts';
import { acct, balance, postTxn } from './ledger.ts';
import { createNotification, pushNotifications, type PendingNotification } from './notifications.ts';

export type OrderStatus = 'paid' | 'packed' | 'shipped' | 'delivered' | 'disputed' | 'completed' | 'refunded';
export type RefundBy = 'admin' | 'seller' | 'buyer' | 'system';

export interface OrderRow {
  id: string;
  show_id: string;
  buyer_id: string;
  seller_id: string;
  status: OrderStatus;
  items_total_paise: number;
  shipping_paise: number;
  total_paise: number;
  refunded_paise: number;
  commission_bps: number;
  [column: string]: any;
}

/**
 * Allowed transitions: paid -> packed -> shipped -> delivered -> completed; shipped|delivered -> disputed;
 * disputed -> its previous status (dispute rejected); paid|packed|shipped|delivered|disputed -> refunded.
 * paid -> shipped is allowed too (shipping marks the order packed on the way).
 */
const TRANSITIONS: Record<string, readonly string[]> = {
  paid: ['packed', 'shipped', 'refunded'],
  packed: ['shipped', 'refunded'],
  shipped: ['delivered', 'disputed', 'refunded'],
  delivered: ['completed', 'disputed', 'refunded'],
  disputed: ['shipped', 'delivered', 'refunded'],
  completed: [],
  refunded: [],
};

/** Columns transitionOrder may set alongside the status. */
const SETTABLE = new Set([
  'packed_at', 'shipped_at', 'delivered_at', 'completed_at', 'refunded_at', 'carrier', 'tracking_number', 'sla_flagged',
  'ship_by', 'commission_paise', 'gst_paise', 'tds_paise', 'seller_net_paise', 'refunded_paise', 'cancel_reason',
  'cancelled_by', 'shipping_address',
]);

/** A SQL expression for transitionOrder's `set`, e.g. rawSql('COALESCE(packed_at, now())'). Never pass user input. */
export class RawSql {
  constructor(readonly sql: string) {}
}
export const rawSql = (sql: string) => new RawSql(sql);

const STATUS_WORDS: Record<string, string> = { disputed: 'under dispute' };
const statusWord = (s: string) => STATUS_WORDS[s] ?? s;

export function stateChanged(current: string) {
  return new HttpError(409, 'STATE_CHANGED', `This order is now ${statusWord(current)}. Refresh and try again.`, { status: current });
}

/**
 * UPDATE orders SET status=$to, <set> WHERE id=$id AND status = ANY($from) RETURNING *.
 * Throws HttpError 409 STATE_CHANGED (with extra.status) when the order is no longer in one of `from`,
 * 404 when it doesn't exist. `set` values: plain values are parameters, 'now()' means now(), RawSql is inlined.
 */
export async function transitionOrder(
  q: Queryable,
  orderId: string,
  from: string[],
  to: string,
  set: Record<string, unknown> = {},
): Promise<OrderRow> {
  if (!from.length) throw new Error('transitionOrder: `from` is empty');
  for (const f of from) {
    if (!TRANSITIONS[f]?.includes(to)) throw new Error(`transitionOrder: ${f} -> ${to} is not an allowed order transition`);
  }
  const params: unknown[] = [orderId, to, from];
  const cols: string[] = [];
  for (const [col, v] of Object.entries(set)) {
    if (!SETTABLE.has(col)) throw new Error(`transitionOrder: column ${col} cannot be set`);
    if (v instanceof RawSql) cols.push(`${col} = ${v.sql}`);
    else if (v === 'now()') cols.push(`${col} = now()`);
    else {
      params.push(col === 'shipping_address' && v !== null ? JSON.stringify(v) : v);
      cols.push(`${col} = $${params.length}`);
    }
  }
  const { rows } = await q.query<OrderRow>(
    `UPDATE orders SET status = $2${cols.map((c) => `, ${c}`).join('')} WHERE id = $1 AND status = ANY($3::text[]) RETURNING *`,
    params,
  );
  if (rows[0]) return rows[0];
  const { rows: cur } = await q.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [orderId]);
  if (!cur[0]) throw notFound('Order');
  throw stateChanged(cur[0].status);
}

export interface AddToOrderInput {
  showId: string;
  sellerId: string;
  buyerId: string;
  lotId: string;
  title: string;
  imageUrl: string | null;
  pricePaise: number;
  kind: 'auction' | 'buy_now';
  shippingFeePaise: number;
  commissionBps: number;
  /** ship_by for an order created after its show has ended (safety net; normally set when the show closes). */
  shipWithinHours?: number;
}

/**
 * Adds a won/bought item to the buyer's OPEN order for this show (refunded orders don't count) and moves
 * the money from the buyer's wallet into that order's escrow. Shipping is charged once per show: when the
 * order is created, the shipping part of the buyer's other active holds in the show is dropped.
 * Caller must run this inside a transaction that has locked the buyer (lockUser).
 */
export async function addToOrder(
  q: Queryable,
  i: AddToOrderInput,
): Promise<{ orderId: string; charged: number; created: boolean }> {
  const { rows } = await q.query<{ id: string; status: string }>(
    `SELECT id, status FROM orders WHERE show_id = $1 AND buyer_id = $2 AND status <> 'refunded' FOR UPDATE`,
    [i.showId, i.buyerId],
  );
  let orderId: string;
  let charged: number;
  const created = !rows[0];
  if (created) {
    orderId = uid();
    charged = i.pricePaise + i.shippingFeePaise;
    const { rows: ins } = await q.query(
      `INSERT INTO orders (id, show_id, buyer_id, seller_id, items_total_paise, shipping_paise, total_paise, commission_bps,
                           shipping_address, ship_by)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, u.address,
              CASE WHEN sh.status = 'live' THEN NULL ELSE now() + make_interval(hours => $9::int) END
       FROM users u, shows sh WHERE u.id = $3 AND sh.id = $2
       RETURNING id`,
      [orderId, i.showId, i.buyerId, i.sellerId, i.pricePaise, i.shippingFeePaise, charged, i.commissionBps, i.shipWithinHours ?? 48],
    );
    if (!ins[0]) throw new Error(`addToOrder: buyer ${i.buyerId} or show ${i.showId} not found`);
    await q.query(
      `UPDATE wallet_holds h SET amount_paise = h.amount_paise - h.shipping_paise, shipping_paise = 0, updated_at = now()
       FROM lots l
       WHERE l.id = h.lot_id AND l.show_id = $1 AND h.user_id = $2 AND h.status = 'active' AND h.shipping_paise > 0`,
      [i.showId, i.buyerId],
    );
  } else {
    if (!['paid', 'packed'].includes(rows[0].status)) {
      throw badRequest('ORDER_CLOSED', 'Your order from this show has already shipped, so nothing more can be added to it');
    }
    orderId = rows[0].id;
    charged = i.pricePaise;
    await q.query(`UPDATE orders SET items_total_paise = items_total_paise + $2, total_paise = total_paise + $2 WHERE id = $1`, [
      orderId, i.pricePaise,
    ]);
  }
  await q.query(
    `INSERT INTO order_items (id, order_id, lot_id, title, image_url, price_paise, kind) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [uid(), orderId, i.lotId, i.title, i.imageUrl, i.pricePaise, i.kind],
  );
  await postTxn(q, 'sale', { type: 'order', id: orderId }, [
    { account: acct.wallet(i.buyerId), amount: -charged },
    { account: acct.escrow(orderId), amount: charged },
  ], `${i.kind} ${i.lotId}`);
  return { orderId, charged, created };
}

async function getOrderForUpdate(q: Queryable, orderId: string): Promise<OrderRow> {
  const { rows } = await q.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

/** Escrow must hold exactly what the order says is still held; anything else means money went missing. */
async function assertEscrow(q: Queryable, o: OrderRow) {
  const held = await balance(q, acct.escrow(o.id));
  const expected = o.total_paise - o.refunded_paise;
  if (held !== expected) {
    console.error('[orders] ESCROW MISMATCH', JSON.stringify({ orderId: o.id, status: o.status, held, expected }));
    throw new HttpError(409, 'ESCROW_MISMATCH', "This order's money does not reconcile, so it was not moved. Support has been alerted.", {
      orderId: o.id,
    });
  }
}

/**
 * Releases escrow: seller gets net, platform keeps commission + GST, TDS is set aside. Settles what is left after
 * refunds. The seller's "released" notification is written here and returned in `pending`: push it (with
 * pushNotifications) AFTER the transaction commits, so a rolled-back release never tells anyone anything.
 */
export async function completeOrder(
  q: Queryable,
  _emit: Emitter,
  config: AppConfig,
  orderId: string,
): Promise<Settlement & { gross: number; pending: PendingNotification[] }> {
  const o = await getOrderForUpdate(q, orderId);
  if (o.status !== 'delivered') throw stateChanged(o.status);
  await assertEscrow(q, o);
  const s = settleOrder(
    { itemsTotal: o.items_total_paise, shipping: o.shipping_paise, refunded: o.refunded_paise },
    o.commission_bps,
    config.fees.gstOnCommissionBps,
    config.fees.tdsBps,
  );
  await postTxn(q, 'release', { type: 'order', id: o.id }, [
    { account: acct.escrow(o.id), amount: -s.gross },
    { account: acct.seller(o.seller_id), amount: s.sellerNet },
    { account: acct.commission, amount: s.commission },
    { account: acct.gst, amount: s.gst },
    { account: acct.tds, amount: s.tds },
  ]);
  await transitionOrder(q, o.id, ['delivered'], 'completed', {
    completed_at: 'now()',
    commission_paise: s.commission,
    gst_paise: s.gst,
    tds_paise: s.tds,
    seller_net_paise: s.sellerNet,
  });
  const pending = [
    await createNotification(q, o.seller_id, {
      kind: 'payout_ready',
      title: `${rupees(s.sellerNet)} released to your earnings`,
      body: `Order ${o.id.slice(0, 8)} completed`,
      link: '/seller',
    }),
  ];
  return { ...s, pending };
}

export interface RefundOpts {
  /** Statuses the caller expects the order to be in (checked on the locked row). */
  from: string[];
  /** Partial refund; defaults to everything still in escrow (a full refund). */
  amountPaise?: number;
  by: RefundBy;
  actorId?: string;
  /** Tell the seller (default true; never when the seller made the refund). False when the caller tells them itself. */
  notifySeller?: boolean;
  /**
   * Don't push the notifications and socket events: the caller calls result.publish() AFTER its transaction
   * commits, so a rollback later in that transaction never announces a refund that didn't happen.
   * Without it they are pushed at once (legacy behaviour, unsafe when the caller does more work in the tx).
   */
  deferNotify?: boolean;
}

export interface RefundResult {
  order: OrderRow;
  amountPaise: number;
  full: boolean;
  /** Notification rows written by the refund (pushed by publish()). */
  pending: PendingNotification[];
  /** Pushes the notifications and wallet/order events. Call once, after COMMIT. Idempotent. */
  publish(): void;
}

/**
 * Refunds escrowed money to the buyer's wallet.
 * - Full (default, or amountPaise = everything left): status -> 'refunded', any open dispute is closed.
 * - Partial (amountPaise < what is left): status stays, refunded_paise grows; the seller is later paid the rest.
 * Notifies the buyer and the seller (see opts.notifySeller / opts.deferNotify). 409 STATE_CHANGED if the order
 * is not in one of opts.from.
 */
export async function refundOrder(q: Queryable, emit: Emitter, orderId: string, reason: string, opts: RefundOpts): Promise<RefundResult> {
  if (!opts || !Array.isArray(opts.from) || !opts.from.length || !opts.by) {
    throw new Error('refundOrder: opts { from, by } is required');
  }
  const o = await getOrderForUpdate(q, orderId);
  if (!opts.from.includes(o.status)) throw stateChanged(o.status);
  const remaining = o.total_paise - o.refunded_paise;
  const amount = opts.amountPaise ?? remaining;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > remaining) {
    throw badRequest(
      'BAD_AMOUNT',
      remaining > 0 ? `A refund must be between ₹0.01 and ${rupees(remaining)}` : 'Nothing is left to refund on this order',
      { maxPaise: remaining },
    );
  }
  await assertEscrow(q, o);
  const full = amount === remaining;
  await postTxn(q, 'refund', { type: 'order', id: o.id }, [
    { account: acct.escrow(o.id), amount: -amount },
    { account: acct.wallet(o.buyer_id), amount },
  ], `${full ? '' : 'partial: '}${reason} (by ${opts.by}${opts.actorId ? ` ${opts.actorId}` : ''})`);

  let order: OrderRow;
  if (full) {
    order = await transitionOrder(q, o.id, [o.status], 'refunded', {
      refunded_at: 'now()',
      refunded_paise: o.total_paise,
      cancel_reason: reason,
      cancelled_by: opts.by,
    });
    await q.query(
      `UPDATE disputes SET status = 'refunded', resolution_note = COALESCE(resolution_note, $2),
         refund_paise = COALESCE(refund_paise, $3), resolved_at = now()
       WHERE order_id = $1 AND status = 'open'`,
      [o.id, reason, amount],
    );
  } else {
    const { rows } = await q.query<OrderRow>(
      `UPDATE orders SET refunded_paise = refunded_paise + $2 WHERE id = $1 AND status = $3 RETURNING *`,
      [o.id, amount, o.status],
    );
    if (!rows[0]) throw stateChanged(o.status);
    order = rows[0];
  }

  const id8 = o.id.slice(0, 8);
  const pending: PendingNotification[] = [
    await createNotification(q, o.buyer_id, {
      kind: 'refund',
      title: `${full ? 'Refund' : 'Partial refund'} of ${rupees(amount)} added to your wallet`,
      body: reason,
      link: `/orders/${o.id}`,
    }),
  ];
  if (opts.by !== 'seller' && opts.notifySeller !== false) {
    const unshipped = o.status === 'paid' || o.status === 'packed';
    pending.push(
      await createNotification(q, o.seller_id, {
        kind: full ? 'order_refunded' : 'order_partially_refunded',
        title: full
          ? unshipped
            ? `Order ${id8} cancelled and refunded: do not ship it`
            : `Order ${id8} was refunded to the buyer`
          : `Partial refund of ${rupees(amount)} on order ${id8}`,
        body: reason,
        link: '/seller/orders',
      }),
    );
  }
  let published = false;
  const publish = () => {
    if (published) return;
    published = true;
    pushNotifications(emit, pending);
    emit.toUser(o.buyer_id, 'wallet:changed', {});
    emit.toUser(o.seller_id, 'orders:changed', { orderId: o.id });
  };
  if (!opts.deferNotify) publish();
  return { order, amountPaise: amount, full, pending, publish };
}

export interface RefundOpenOrdersOpts {
  /** Shown to the buyer (and the seller) as the refund reason. */
  reason: string;
  by: RefundBy;
  actorId?: string;
  /** Tell the seller about each refunded order (default true). False when the caller sends one summary. */
  notifySeller?: boolean;
}

export interface RefundOpenOrdersResult {
  refunded: string[];
  /** Orders that shipped, were refunded or otherwise changed meanwhile, or failed (logged). */
  skipped: string[];
  totalPaise: number;
}

/**
 * Refunds every unshipped (paid/packed) order of a show or a seller, each in its own transaction
 * (kill switch with "refund unshipped", seller suspension or ban). Orders that changed meanwhile are skipped.
 * Each refund's notifications go out after its own COMMIT. Call it OUTSIDE any transaction (it opens its own),
 * typically right after the suspension / kill-switch transaction committed.
 */
export async function refundOpenOrders(
  db: Db,
  emit: Emitter,
  filter: { showId?: string; sellerId?: string },
  opts: RefundOpenOrdersOpts,
): Promise<RefundOpenOrdersResult>;
export async function refundOpenOrders(
  db: Db,
  emit: Emitter,
  filter: { showId?: string; sellerId?: string },
  reason: string,
  by: RefundBy,
  actorId?: string,
): Promise<RefundOpenOrdersResult>;
export async function refundOpenOrders(
  db: Db,
  emit: Emitter,
  filter: { showId?: string; sellerId?: string },
  reasonOrOpts: string | RefundOpenOrdersOpts,
  byArg?: RefundBy,
  actorArg?: string,
): Promise<RefundOpenOrdersResult> {
  const o: RefundOpenOrdersOpts =
    typeof reasonOrOpts === 'string' ? { reason: reasonOrOpts, by: byArg as RefundBy, actorId: actorArg } : reasonOrOpts;
  if (!o.reason || !o.by) throw new Error('refundOpenOrders needs a reason and `by`');
  if (!filter.showId && !filter.sellerId) throw new Error('refundOpenOrders needs a showId or a sellerId');
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM orders WHERE status IN ('paid','packed')
       AND ($1::text IS NULL OR show_id = $1) AND ($2::text IS NULL OR seller_id = $2)
     ORDER BY created_at`,
    [filter.showId ?? null, filter.sellerId ?? null],
  );
  const refunded: string[] = [];
  const skipped: string[] = [];
  let totalPaise = 0;
  for (const { id } of rows) {
    try {
      const r = await db.tx((q) =>
        refundOrder(q, emit, id, o.reason, {
          from: ['paid', 'packed'],
          by: o.by,
          actorId: o.actorId,
          notifySeller: o.notifySeller,
          deferNotify: true,
        }),
      );
      r.publish();
      refunded.push(id);
      totalPaise += r.amountPaise;
    } catch (err) {
      skipped.push(id);
      if (!(err instanceof HttpError && err.code === 'STATE_CHANGED')) console.error('[orders] bulk refund failed', id, err);
    }
  }
  return { refunded, skipped, totalPaise };
}

/**
 * MONEY-7: payouts to a suspended or banned seller are held (their earnings stay in the ledger until an
 * admin decides; an override is audited by the route). 404 for an unknown seller. The full hold, with the
 * bank-change hold and its reasons, is moderation.payoutHold().
 */
export async function isPayoutHeld(q: Queryable, sellerId: string): Promise<boolean> {
  const { rows } = await q.query<{ held: boolean }>(
    `SELECT (se.status = 'suspended' OR u.banned) AS held FROM sellers se JOIN users u ON u.id = se.user_id WHERE se.user_id = $1`,
    [sellerId],
  );
  if (!rows[0]) throw notFound('Seller');
  return rows[0].held;
}

/**
 * shipped -> delivered. When someone other than the buyer marks it, the buyer's notification is written here and
 * returned in `pending`: push it AFTER the transaction commits (pushNotifications).
 */
export async function markDelivered(
  q: Queryable,
  _emit: Emitter,
  orderId: string,
  by: 'buyer' | 'courier' | 'admin' | 'system',
  /** config.rules.disputeWindowHours: the window the buyer's notification quotes (round 4: no hard-coded copy). */
  disputeWindowHours = 48,
): Promise<{ order: OrderRow; pending: PendingNotification[] }> {
  const o = await getOrderForUpdate(q, orderId);
  if (o.status !== 'shipped') throw stateChanged(o.status);
  const order = await transitionOrder(q, o.id, ['shipped'], 'delivered', { delivered_at: 'now()' });
  const pending: PendingNotification[] = [];
  if (by !== 'buyer') {
    pending.push(
      await createNotification(q, o.buyer_id, {
        kind: 'delivered',
        title: 'Your order was delivered',
        body: `Something wrong? You can raise an issue within ${disputeWindowHours} hours.`,
        link: `/orders/${o.id}`,
      }),
    );
  }
  return { order, pending };
}

export async function addStrike(q: Queryable, userId: string, reason: string, refId?: string) {
  await q.query('INSERT INTO strikes (id, user_id, reason, ref_id) VALUES ($1,$2,$3,$4)', [uid(), userId, reason, refId ?? null]);
  await q.query('UPDATE users SET strikes = strikes + 1 WHERE id = $1', [userId]);
}

/** Full order view with items, used by buyer, seller and admin screens. */
export async function loadOrder(q: Queryable, orderId: string) {
  const { rows } = await q.query(
    `SELECT o.*, s.store_name, s.user_id AS seller_user_id, sh.title AS show_title, sh.status AS show_status,
            b.handle AS buyer_handle, b.name AS buyer_name, b.phone AS buyer_phone,
            d.id AS dispute_id, d.status AS dispute_status, d.reason AS dispute_reason, d.details AS dispute_details,
            d.evidence_urls AS dispute_evidence_urls, d.seller_response AS dispute_seller_response,
            d.resolution_note AS dispute_resolution_note, d.prev_status AS dispute_prev_status,
            d.refund_paise AS dispute_refund_paise,
            r.rating AS review_rating
     FROM orders o
     JOIN sellers s ON s.user_id = o.seller_id
     JOIN shows sh ON sh.id = o.show_id
     JOIN users b ON b.id = o.buyer_id
     -- An order can have several disputes over time (MONEY-10): show the open one, else the latest.
     LEFT JOIN LATERAL (
       SELECT * FROM disputes dd WHERE dd.order_id = o.id ORDER BY (dd.status = 'open') DESC, dd.created_at DESC LIMIT 1
     ) d ON TRUE
     LEFT JOIN reviews r ON r.order_id = o.id
     WHERE o.id = $1`,
    [orderId],
  );
  if (!rows[0]) throw notFound('Order');
  const { rows: items } = await q.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY created_at', [orderId]);
  return { ...rows[0], items };
}
