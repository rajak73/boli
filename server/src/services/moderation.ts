// Trust & Safety actions on sellers. The admin routes call these and record the action with ctx.audit;
// automatic actions (actorId null, e.g. the strikes job) are audited here as actor 'system'.
// Also the payout hold: no money goes to a suspended or banned seller, or to a bank account changed in the
// last BANK_CHANGE_HOLD_HOURS, unless an admin overrides it (audited).
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/index.ts';
import { badRequest, HttpError, notFound } from '../lib/util.ts';
import { notify } from './notifications.ts';
import { refundOpenOrders } from './orders.ts';
import { adminStopShow, cancelScheduledShow, CLEAR_LIVE_BLOCK, liveBlockedUntil } from './shows.ts';

/** Payouts wait this long after the seller changes their bank account (account-takeover protection). */
export const BANK_CHANGE_HOLD_HOURS = 24;
/** The audit action written when a seller changes their payout bank account. */
export const BANK_CHANGE = 'seller.bank_change';

/** SQL for the seller's last bank change ($seller = SQL expression for the seller id). */
export const bankChangedAtSql = (seller: string) =>
  `(SELECT MAX(bc.created_at) FROM admin_actions bc WHERE bc.action = '${BANK_CHANGE}' AND bc.target_type = 'seller' AND bc.target_id = ${seller})`;

/**
 * Columns describing a seller's payout hold, for a query over `sellers s JOIN users u ON u.id = s.user_id`:
 * seller_status, banned, bank_changed_at, payout_hold_until (end of the bank-change hold, or NULL) and
 * payout_hold_reasons (text[]: suspended | banned | bank_changed; empty when payouts may go out).
 */
export const PAYOUT_HOLD_COLS = `s.status AS seller_status, u.banned,
  ${bankChangedAtSql('s.user_id')} AS bank_changed_at,
  CASE WHEN ${bankChangedAtSql('s.user_id')} > now() - interval '${BANK_CHANGE_HOLD_HOURS} hours'
       THEN ${bankChangedAtSql('s.user_id')} + interval '${BANK_CHANGE_HOLD_HOURS} hours' END AS payout_hold_until,
  array_remove(ARRAY[
    CASE WHEN s.status = 'suspended' THEN 'suspended' END,
    CASE WHEN u.banned THEN 'banned' END,
    CASE WHEN ${bankChangedAtSql('s.user_id')} > now() - interval '${BANK_CHANGE_HOLD_HOURS} hours' THEN 'bank_changed' END
  ], NULL) AS payout_hold_reasons`;

export interface PayoutHold {
  held: boolean;
  reasons: string[];
  bankChangedAt: Date | null;
  holdUntil: Date | null;
}

/** Why payouts to this seller are held right now (empty reasons = not held). 404 for an unknown seller. */
export async function payoutHold(q: Queryable, sellerId: string): Promise<PayoutHold> {
  const { rows } = await q.query(`SELECT ${PAYOUT_HOLD_COLS} FROM sellers s JOIN users u ON u.id = s.user_id WHERE s.user_id = $1`, [sellerId]);
  if (!rows[0]) throw notFound('Seller');
  const reasons: string[] = rows[0].payout_hold_reasons ?? [];
  return {
    held: reasons.length > 0,
    reasons,
    bankChangedAt: rows[0].bank_changed_at ? new Date(rows[0].bank_changed_at) : null,
    holdUntil: rows[0].payout_hold_until ? new Date(rows[0].payout_hold_until) : null,
  };
}

export interface SuspendOpts {
  /** Refund every paid order that hasn't shipped (default false: the seller may still ship them). */
  refundUnshipped?: boolean;
  /** The suspension comes from a ban: the seller can't log in, so the notice must not promise fulfilment. */
  banned?: boolean;
}

async function sellerStatus(ctx: Ctx, sellerId: string) {
  const { rows } = await ctx.db.query<{ status: string }>('SELECT status FROM sellers WHERE user_id = $1', [sellerId]);
  if (!rows[0]) throw notFound('Seller');
  return rows[0].status;
}

/**
 * Refunds every unshipped (paid/packed) order of a seller (or of one show), each in its own transaction (MONEY-7).
 * Used when the seller can't or shouldn't ship: a ban, or a suspension/kill switch with "refund unshipped
 * orders". Buyers are told per order; the seller gets one summary (`notifySeller`), not one per order.
 */
export async function refundSellerUnshipped(
  ctx: Ctx,
  sellerId: string,
  reason: string,
  actorId: string | null,
  opts: { showId?: string; notifySeller?: boolean } = {},
) {
  const out = await refundOpenOrders(ctx.db, ctx.emit, opts.showId ? { showId: opts.showId } : { sellerId }, {
    reason,
    by: actorId ? 'admin' : 'system',
    actorId: actorId ?? undefined,
    notifySeller: false,
  });
  if (opts.notifySeller && out.refunded.length) {
    await notify(ctx.db, ctx.emit, sellerId, {
      kind: 'orders_refunded',
      title: `${out.refunded.length} unshipped order(s) were refunded to the buyers`,
      body: `${reason}. Do not ship them.`,
      link: '/seller/orders',
    }).catch((err) => console.error('[moderation] refund summary notification failed', err));
  }
  return out;
}

/**
 * Suspends an approved seller (guarded: 404 unknown, 409 STATE_CHANGED if not approved) and cascades:
 * live shows are stopped (running lot cancelled, holds released, orders get a ship-by date), scheduled
 * shows are cancelled (reminder holders told), unshipped orders are refunded when asked, and the seller is
 * notified. Suspended sellers keep access to fulfilment (orders, pack, ship, cancel) but can't create shows
 * or go live, and their payouts are held.
 */
export async function suspendSeller(ctx: Ctx, sellerId: string, reason: string, actorId: string | null, opts: SuspendOpts = {}) {
  const why = reason.trim();
  if (why.length < 3) throw badRequest('REASON_REQUIRED', 'Give a reason for the suspension');
  const { rows } = await ctx.db.query(
    `UPDATE sellers SET status = 'suspended', suspended_reason = $2 WHERE user_id = $1 AND status = 'approved' RETURNING user_id`,
    [sellerId, why],
  );
  if (!rows[0]) {
    const status = await sellerStatus(ctx, sellerId);
    throw new HttpError(409, 'STATE_CHANGED', `This seller is ${status}, not approved`, { status });
  }

  const stoppedShows: string[] = [];
  const { rows: live } = await ctx.db.query<{ id: string }>(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'live'`, [sellerId]);
  for (const s of live) {
    try {
      await adminStopShow(ctx, s.id);
      stoppedShows.push(s.id);
    } catch (err) {
      if (!(err instanceof HttpError && ['BAD_STATE', 'STATE_CHANGED'].includes(err.code))) console.error('[moderation] stop show failed', s.id, err);
    }
  }
  const cancelledShows: string[] = [];
  const { rows: scheduled } = await ctx.db.query<{ id: string }>(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled'`, [
    sellerId,
  ]);
  for (const s of scheduled) {
    try {
      if (await cancelScheduledShow(ctx, s.id, 'The seller is not available right now. Sorry!')) cancelledShows.push(s.id);
    } catch (err) {
      console.error('[moderation] cancel show failed', s.id, err);
    }
  }

  let refundedOrders: string[] = [];
  let skippedOrders: string[] = [];
  if (opts.refundUnshipped) {
    const refundWhy = opts.banned ? 'The seller can no longer fulfil this order' : 'The seller is suspended and cannot ship this order';
    ({ refunded: refundedOrders, skipped: skippedOrders } = await refundSellerUnshipped(ctx, sellerId, refundWhy, actorId));
  }

  const fulfilment = opts.refundUnshipped
    ? `${refundedOrders.length} paid order(s) that had not shipped were refunded to the buyers${opts.banned ? '' : ': do not ship them'}.`
    : opts.banned
      ? ''
      : 'You can still pack and ship your paid orders.';
  await notify(ctx.db, ctx.emit, sellerId, {
    kind: 'seller_suspended',
    title: opts.banned ? 'Your Boli account was closed' : 'Your seller account is suspended',
    body: [`${why}.`, fulfilment, 'Payouts are on hold. Contact Boli support to appeal.'].filter(Boolean).join(' '),
    link: opts.banned ? '/seller' : '/seller/orders',
  }).catch((err) => console.error('[moderation] suspension notification failed', err));
  if (actorId === null) {
    await ctx.audit('system', 'seller.suspend', 'seller', sellerId, { reason: why, automatic: true, stoppedShows, cancelledShows, refundedOrders });
  }
  return { stoppedShows, cancelledShows, refundedOrders, skippedOrders };
}

/** Restores a suspended seller to approved. Founding status and commission are kept. */
export async function reinstateSeller(ctx: Ctx, sellerId: string, actorId: string | null) {
  const { rows } = await ctx.db.query(
    `UPDATE sellers SET status = 'approved', suspended_reason = NULL, reinstated_at = now()
     WHERE user_id = $1 AND status = 'suspended' RETURNING user_id`,
    [sellerId],
  );
  if (!rows[0]) {
    const status = await sellerStatus(ctx, sellerId);
    throw new HttpError(409, 'STATE_CHANGED', `This seller is ${status}, not suspended`, { status });
  }
  // Reinstating is the admin's decision that the seller may sell again, so it also lifts a kill-switch go-live block.
  if (await liveBlockedUntil(ctx.db, sellerId)) {
    await ctx.audit(actorId ?? 'system', CLEAR_LIVE_BLOCK, 'seller', sellerId, { via: 'reinstate' });
  }
  await notify(ctx.db, ctx.emit, sellerId, {
    kind: 'seller_reinstated',
    title: 'Your seller account is active again',
    body: 'You can schedule shows and go live.',
    link: '/seller',
  }).catch((err) => console.error('[moderation] reinstatement notification failed', err));
  if (actorId === null) await ctx.audit('system', 'seller.reinstate', 'seller', sellerId, { automatic: true });
}
