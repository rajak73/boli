// A user's own data (round 3, DPDP Act 2023): "Download my data" (GET /api/me/export) and "Delete account"
// (DELETE /api/me). See docs/round-3.md contracts 8 and 9.
//
// Deletion anonymises the user row and keeps orders, the ledger, bids and the audit log (tax law requires 8 years
// of retention; the rows point at the anonymised user). It is refused while money or orders are open, so nothing
// a deleted account would need to act on (a parcel, a refund, a payout) can still be pending.
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/index.ts';
import { HttpError, rupees } from '../lib/util.ts';
import { OPEN_ORDER_STATUSES } from '../routes/route-utils.ts';
import { acct, balance } from './ledger.ts';
import { createReminderNotifications, pushNotifications, type PendingNotification } from './notifications.ts';
import { TOPUP_COOLING_DAYS, withdrawableBalance } from './wallet.ts';

/** Exports per user per 24 hours (each one is recorded in admin_actions as 'account.export'). */
export const EXPORTS_PER_DAY = 3;
/** Notifications older than this are not part of the export. */
export const EXPORT_NOTIFICATION_DAYS = 90;
/** Long lists are capped (newest first) so one export stays a reasonable download. */
const EXPORT_ROW_CAP = 10_000;

export type AccountBusyCode =
  | 'OPEN_ORDERS'
  | 'ACTIVE_BIDS'
  | 'WALLET_BALANCE'
  | 'PENDING_WITHDRAWAL'
  | 'OPEN_DISPUTES'
  | 'SELLER_OPEN_ORDERS'
  | 'SELLER_UNSETTLED'
  | 'LIVE_SHOW'
  | 'LAST_ADMIN';

export interface AccountBusyReason {
  code: AccountBusyCode;
  message: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const istDay = (iso: string) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** "ABCDE1234F" -> "ABCDE****F" (the same masking as the seller statement). */
export const maskPan = (pan: string | null | undefined) => (pan && pan.length === 10 ? `${pan.slice(0, 5)}****${pan.slice(9)}` : null);

/** The handle a deleted account gets. A user can't pick it (PATCH /api/me refuses handles starting "deleted"). */
export const deletedHandle = (userId: string) => `deleted_${userId.replace(/-/g, '').slice(0, 8)}`;

// ---------------------------------------------------------------- export (contract 8)

/**
 * Starts an export: under the user's row lock, checks the daily limit (when `limit` is on) and records the export
 * ('account.export' audit row) in the same transaction, so parallel requests are counted one after the other
 * (round 4 review: they used to all read the count before any of them recorded, and all got through).
 * Returns the seconds to wait (0 = go ahead, already recorded).
 */
export async function startExport(ctx: Ctx, userId: string, limit: boolean): Promise<number> {
  return ctx.db.tx(async (q) => {
    await q.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const wait = limit ? await exportWaitSeconds(q, userId) : 0;
    if (wait === 0) await ctx.audit(userId, 'account.export', 'user', userId, {}, q);
    return wait;
  });
}

/** Seconds until the user may download another export (0 = now; at most EXPORTS_PER_DAY in 24 hours). */
export async function exportWaitSeconds(q: Queryable, userId: string): Promise<number> {
  const { rows } = await q.query<{ n: number; oldest: Date | string | null }>(
    `SELECT COUNT(*)::int AS n, MIN(created_at) AS oldest FROM admin_actions
     WHERE action = 'account.export' AND actor_id = $1 AND created_at > now() - interval '24 hours'`,
    [userId],
  );
  if (rows[0].n < EXPORTS_PER_DAY || !rows[0].oldest) return 0;
  return Math.max(60, Math.ceil((new Date(rows[0].oldest).getTime() + 86_400_000 - Date.now()) / 1000));
}

/**
 * Everything Boli holds about the user, in one JSON document: profile and address, orders as buyer (items and
 * statuses), bids, max bids, wallet history (ledger, top-ups, withdrawals), notifications from the last 90 days,
 * reports filed, disputes opened, reviews written, follows, saved lots, reminders, chat messages, devices and
 * push subscriptions (endpoint host only, never the keys).
 *
 * Never other users' personal data: orders show the store name, not the seller's address or phone; orders
 * the user sold (their buyers' names and addresses) are not included; report review notes and admin ids are left out.
 */
export async function buildExport(q: Queryable, userId: string) {
  const one = async (sql: string, params: unknown[] = [userId]) => (await q.query(sql, params)).rows;
  const [u] = await one(
    `SELECT id, phone, handle, name, interests, is_adult, onboarded, address, strikes, banned, last_ip, created_at,
            terms_accepted_at, terms_version
     FROM users WHERE id = $1`,
  );
  if (!u) throw new HttpError(404, 'NOT_FOUND', 'Account not found');

  const [s] = await one(
    `SELECT store_name, legal_name, bio, instagram, category, gstin, pan, bank_account_last4, bank_ifsc, bank_account_name,
            pickup_address, status, level, commission_bps, shipping_fee_paise, seller_terms_version, seller_terms_accepted_at,
            created_at, approved_at
     FROM sellers WHERE user_id = $1`,
  );

  const orders = await one(
    `SELECT o.id, o.status, o.items_total_paise, o.shipping_paise, o.total_paise, o.refunded_paise, o.shipping_address,
            o.carrier, o.tracking_number, o.cancel_reason, o.paid_at, o.ship_by, o.packed_at, o.shipped_at, o.delivered_at,
            o.completed_at, o.refunded_at, sh.title AS show_title, se.store_name
     FROM orders o JOIN shows sh ON sh.id = o.show_id LEFT JOIN sellers se ON se.user_id = o.seller_id
     WHERE o.buyer_id = $1 ORDER BY o.created_at DESC LIMIT ${EXPORT_ROW_CAP}`,
  );
  const items = orders.length
    ? await one(
        `SELECT order_id, title, price_paise, kind, created_at FROM order_items WHERE order_id = ANY($1::text[]) ORDER BY created_at`,
        [orders.map((o) => o.id)],
      )
    : [];
  const itemsByOrder = new Map<string, unknown[]>();
  for (const i of items) {
    const list = itemsByOrder.get(i.order_id) ?? [];
    list.push({ title: i.title, pricePaise: i.price_paise, kind: i.kind, at: iso(i.created_at) });
    itemsByOrder.set(i.order_id, list);
  }

  const bids = await one(
    `SELECT b.amount_paise, b.auto, b.created_at, l.title AS lot_title, sh.title AS show_title
     FROM bids b JOIN lots l ON l.id = b.lot_id JOIN shows sh ON sh.id = l.show_id
     WHERE b.user_id = $1 ORDER BY b.created_at DESC LIMIT ${EXPORT_ROW_CAP}`,
  );
  const maxBids = await one(
    `SELECT a.max_paise, a.created_at, l.title AS lot_title, l.status AS lot_status
     FROM auto_bids a JOIN lots l ON l.id = a.lot_id WHERE a.user_id = $1 ORDER BY a.created_at DESC`,
  );
  const ledger = await one(
    `SELECT e.amount_paise, x.kind, x.ref_type, x.ref_id, x.memo, x.created_at
     FROM ledger_entries e JOIN ledger_txns x ON x.id = e.txn_id
     WHERE e.account = $1 ORDER BY e.id DESC LIMIT ${EXPORT_ROW_CAP}`,
    [acct.wallet(userId)],
  );
  const walletBalance = await balance(q, acct.wallet(userId));
  const topups = await one(
    `SELECT id, amount_paise, provider, status, created_at, paid_at FROM topups WHERE user_id = $1 ORDER BY created_at DESC LIMIT ${EXPORT_ROW_CAP}`,
  );
  const withdrawals = await one(
    `SELECT id, amount_paise, upi_id, status, reference, created_at, resolved_at FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC`,
  );
  const notifications = await one(
    `SELECT kind, title, body, link, read, created_at FROM notifications
     WHERE user_id = $1 AND created_at > now() - ($2::int * interval '1 day') ORDER BY created_at DESC LIMIT ${EXPORT_ROW_CAP}`,
    [userId, EXPORT_NOTIFICATION_DAYS],
  );
  const reports = await one(
    `SELECT r.show_id, sh.title AS show_title, r.reason, r.details, r.status, r.created_at, r.reviewed_at
     FROM reports r JOIN shows sh ON sh.id = r.show_id WHERE r.reporter_id = $1 ORDER BY r.created_at DESC`,
  );
  const disputes = await one(
    `SELECT d.order_id, d.reason, d.details, d.evidence_urls, d.status, d.refund_paise, d.created_at, d.resolved_at
     FROM disputes d WHERE d.opened_by = $1 ORDER BY d.created_at DESC`,
  );
  const reviews = await one(
    `SELECT r.order_id, se.store_name, r.rating, r.comment, r.created_at
     FROM reviews r LEFT JOIN sellers se ON se.user_id = r.seller_id WHERE r.buyer_id = $1 ORDER BY r.created_at DESC`,
  );
  const follows = await one(
    `SELECT f.seller_id, se.store_name, f.created_at FROM follows f JOIN sellers se ON se.user_id = f.seller_id
     WHERE f.follower_id = $1 ORDER BY f.created_at DESC`,
  );
  const watchlist = await one(
    `SELECT w.lot_id, l.title, w.created_at FROM watchlist w JOIN lots l ON l.id = w.lot_id WHERE w.user_id = $1 ORDER BY w.created_at DESC`,
  );
  const reminders = await one(
    `SELECT r.show_id, sh.title, sh.scheduled_at FROM show_reminders r JOIN shows sh ON sh.id = r.show_id WHERE r.user_id = $1`,
  );
  const chat = await one(
    `SELECT c.show_id, sh.title AS show_title, c.text, c.created_at FROM chat_messages c JOIN shows sh ON sh.id = c.show_id
     WHERE c.user_id = $1 AND NOT c.system ORDER BY c.created_at DESC LIMIT ${EXPORT_ROW_CAP}`,
  );
  const devices = await one(
    `SELECT device_id, first_ip, last_ip, first_seen, last_seen FROM user_devices WHERE user_id = $1 ORDER BY last_seen DESC`,
  );
  const subs = await one('SELECT endpoint, created_at, last_used_at FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at');

  const host = (endpoint: string) => {
    try {
      return new URL(endpoint).host;
    } catch {
      return 'unknown';
    }
  };
  const capped = (list: unknown[]) => list.length >= EXPORT_ROW_CAP;

  return {
    format: 'boli-data-export/1',
    exportedAt: new Date().toISOString(),
    notes: [
      'Amounts are in paise (100 paise = ₹1).',
      `Notifications cover the last ${EXPORT_NOTIFICATION_DAYS} days. Long lists hold the newest ${EXPORT_ROW_CAP.toLocaleString('en-IN')} entries.`,
      'Orders you sold as a seller are in your monthly statements; they are not included here because they contain your buyers’ details.',
    ],
    profile: {
      id: u.id,
      phone: u.phone,
      handle: u.handle,
      name: u.name,
      interests: u.interests,
      isAdult: u.is_adult,
      onboarded: u.onboarded,
      address: u.address,
      strikes: u.strikes,
      suspended: u.banned,
      lastIp: u.last_ip,
      createdAt: iso(u.created_at),
      termsAcceptedAt: iso(u.terms_accepted_at),
      termsVersion: u.terms_version ?? null,
    },
    seller: s
      ? {
          storeName: s.store_name,
          legalName: s.legal_name ?? null,
          bio: s.bio,
          instagram: s.instagram,
          category: s.category,
          gstin: s.gstin ?? null,
          panMasked: maskPan(s.pan),
          bankAccountLast4: s.bank_account_last4,
          bankIfsc: s.bank_ifsc,
          bankAccountName: s.bank_account_name,
          pickupAddress: s.pickup_address,
          status: s.status,
          level: s.level,
          commissionBps: s.commission_bps,
          shippingFeePaise: s.shipping_fee_paise,
          sellerTermsVersion: s.seller_terms_version ?? null,
          sellerTermsAcceptedAt: iso(s.seller_terms_accepted_at),
          appliedAt: iso(s.created_at),
          approvedAt: iso(s.approved_at),
        }
      : null,
    ordersAsBuyer: orders.map((o) => ({
      id: o.id,
      status: o.status,
      show: o.show_title,
      store: o.store_name,
      itemsTotalPaise: o.items_total_paise,
      shippingPaise: o.shipping_paise,
      totalPaise: o.total_paise,
      refundedPaise: o.refunded_paise,
      shippingAddress: o.shipping_address,
      carrier: o.carrier,
      trackingNumber: o.tracking_number,
      cancelReason: o.cancel_reason,
      paidAt: iso(o.paid_at),
      shipBy: iso(o.ship_by),
      packedAt: iso(o.packed_at),
      shippedAt: iso(o.shipped_at),
      deliveredAt: iso(o.delivered_at),
      completedAt: iso(o.completed_at),
      refundedAt: iso(o.refunded_at),
      items: itemsByOrder.get(o.id) ?? [],
    })),
    bids: bids.map((b) => ({ item: b.lot_title, show: b.show_title, amountPaise: b.amount_paise, maxBid: b.auto, at: iso(b.created_at) })),
    maxBids: maxBids.map((a) => ({ item: a.lot_title, itemStatus: a.lot_status, maxPaise: a.max_paise, setAt: iso(a.created_at) })),
    wallet: {
      balancePaise: walletBalance,
      history: ledger.map((e) => ({ at: iso(e.created_at), kind: e.kind, amountPaise: Number(e.amount_paise), memo: e.memo, refType: e.ref_type, refId: e.ref_id })),
      topups: topups.map((t) => ({ id: t.id, amountPaise: t.amount_paise, provider: t.provider, status: t.status, createdAt: iso(t.created_at), paidAt: iso(t.paid_at) })),
      withdrawals: withdrawals.map((w) => ({
        id: w.id, amountPaise: w.amount_paise, upiId: w.upi_id, status: w.status, reference: w.reference, createdAt: iso(w.created_at), resolvedAt: iso(w.resolved_at),
      })),
    },
    notifications: notifications.map((n) => ({ kind: n.kind, title: n.title, body: n.body, link: n.link, read: n.read, at: iso(n.created_at) })),
    reportsFiled: reports.map((r) => ({ showId: r.show_id, show: r.show_title, reason: r.reason, details: r.details, status: r.status, at: iso(r.created_at), reviewedAt: iso(r.reviewed_at) })),
    disputesOpened: disputes.map((d) => ({
      orderId: d.order_id, reason: d.reason, details: d.details, evidenceUrls: d.evidence_urls, status: d.status, refundPaise: d.refund_paise,
      at: iso(d.created_at), resolvedAt: iso(d.resolved_at),
    })),
    reviewsWritten: reviews.map((r) => ({ orderId: r.order_id, store: r.store_name, rating: r.rating, comment: r.comment, at: iso(r.created_at) })),
    follows: follows.map((f) => ({ sellerId: f.seller_id, store: f.store_name, since: iso(f.created_at) })),
    savedItems: watchlist.map((w) => ({ lotId: w.lot_id, item: w.title, savedAt: iso(w.created_at) })),
    showReminders: reminders.map((r) => ({ showId: r.show_id, show: r.title, scheduledAt: iso(r.scheduled_at) })),
    chatMessages: chat.map((c) => ({ showId: c.show_id, show: c.show_title, text: c.text, at: iso(c.created_at) })),
    devices: devices.map((d) => ({ deviceId: d.device_id, firstIp: d.first_ip, lastIp: d.last_ip, firstSeen: iso(d.first_seen), lastSeen: iso(d.last_seen) })),
    pushSubscriptions: subs.map((p) => ({ host: host(p.endpoint), createdAt: iso(p.created_at), lastUsedAt: iso(p.last_used_at) })),
    truncated: [
      ...(capped(orders) ? ['ordersAsBuyer'] : []),
      ...(capped(bids) ? ['bids'] : []),
      ...(capped(ledger) ? ['wallet.history'] : []),
      ...(capped(chat) ? ['chatMessages'] : []),
      ...(capped(notifications) ? ['notifications'] : []),
    ],
  };
}

// ---------------------------------------------------------------- deletion (contract 9)

/**
 * Why the account can't be deleted right now (empty: it can). Call inside the deletion transaction after the
 * user row and the seller's open shows are locked, so nothing can slip in between the checks and the deletion.
 */
export async function accountBusyReasons(q: Queryable, userId: string): Promise<AccountBusyReason[]> {
  const reasons: AccountBusyReason[] = [];
  const open = [...OPEN_ORDER_STATUSES];

  const { rows: buyer } = await q.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM orders WHERE buyer_id = $1 AND status = ANY($2::text[])`,
    [userId, open],
  );
  if (buyer[0].n > 0) {
    reasons.push({
      code: 'OPEN_ORDERS',
      message: `You have ${plural(buyer[0].n, 'order')} still in progress. You can delete your account once ${buyer[0].n === 1 ? 'it is' : 'they are'} delivered and complete.`,
    });
  }

  // Top bidder now (money held), or a max bid on a lot that is running (the engine keeps those in memory).
  const { rows: bids } = await q.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT h.lot_id FROM wallet_holds h WHERE h.user_id = $1 AND h.status = 'active'
       UNION
       SELECT a.lot_id FROM auto_bids a JOIN lots l ON l.id = a.lot_id WHERE a.user_id = $1 AND l.status = 'live'
     ) t`,
    [userId],
  );
  if (bids[0].n > 0) {
    reasons.push({
      code: 'ACTIVE_BIDS',
      message: `You are bidding on ${plural(bids[0].n, 'item')} right now. Wait for ${bids[0].n === 1 ? 'that auction' : 'those auctions'} to end.`,
    });
  }

  const w = await withdrawableBalance(q, userId);
  if (w.balance > 0) {
    const cooling =
      w.coolingPaise > 0 && w.nextReleaseAt
        ? ` Top-ups from the last ${TOPUP_COOLING_DAYS} days can be withdrawn from ${istDay(w.nextReleaseAt)}.`
        : '';
    reasons.push({ code: 'WALLET_BALANCE', message: `Your wallet still has ${rupees(w.balance)}. Withdraw it to your UPI ID first.${cooling}` });
  } else if (w.balance < 0) {
    reasons.push({
      code: 'WALLET_BALANCE',
      message: `Your wallet balance is ${rupees(w.balance)} after a top-up was refunded or charged back. Add money or contact support to settle it first.`,
    });
  } else {
    // A gateway payment that may still be credited after the account is gone.
    const { rows: paying } = await q.query(
      `SELECT 1 FROM topups WHERE user_id = $1 AND provider = 'razorpay' AND status = 'created' AND created_at > now() - interval '1 hour' LIMIT 1`,
      [userId],
    );
    if (paying[0]) {
      reasons.push({ code: 'WALLET_BALANCE', message: 'A wallet top-up is still being confirmed by the bank. Try again in an hour.' });
    }
  }

  const { rows: wd } = await q.query<{ n: number; s: number }>(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_paise), 0)::float8 AS s FROM withdrawals WHERE user_id = $1 AND status = 'pending'`,
    [userId],
  );
  if (wd[0].n > 0) {
    reasons.push({
      code: 'PENDING_WITHDRAWAL',
      message: `${wd[0].n === 1 ? `Your withdrawal of ${rupees(wd[0].s)} is` : `${wd[0].n} withdrawals (${rupees(wd[0].s)}) are`} still being processed. Wait until it is paid.`,
    });
  }

  const { rows: disputes } = await q.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM disputes d JOIN orders o ON o.id = d.order_id
     WHERE d.status = 'open' AND (o.buyer_id = $1 OR o.seller_id = $1 OR d.opened_by = $1)`,
    [userId],
  );
  if (disputes[0].n > 0) {
    reasons.push({
      code: 'OPEN_DISPUTES',
      message: `${plural(disputes[0].n, 'dispute')} on your orders ${disputes[0].n === 1 ? 'is' : 'are'} still open. Wait until ${disputes[0].n === 1 ? 'it is' : 'they are'} resolved.`,
    });
  }

  const { rows: seller } = await q.query<{ status: string }>('SELECT status FROM sellers WHERE user_id = $1', [userId]);
  if (seller[0]) {
    const { rows: so } = await q.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM orders WHERE seller_id = $1 AND status = ANY($2::text[])`,
      [userId, open],
    );
    if (so[0].n > 0) {
      reasons.push({
        code: 'SELLER_OPEN_ORDERS',
        message: `Your store has ${plural(so[0].n, 'open order')}. Ship ${so[0].n === 1 ? 'it' : 'them'} and wait until the buyer's money is released to you.`,
      });
    }
    const earnings = await balance(q, acct.seller(userId));
    if (earnings > 0) {
      reasons.push({ code: 'SELLER_UNSETTLED', message: `Your store has ${rupees(earnings)} in earnings not yet paid out. Wait for the payout first.` });
    } else if (earnings < 0) {
      reasons.push({ code: 'SELLER_UNSETTLED', message: `Your store owes ${rupees(-earnings)} to Boli. Contact support to settle it first.` });
    }
    const { rows: live } = await q.query<{ title: string }>(`SELECT title FROM shows WHERE seller_id = $1 AND status = 'live' LIMIT 1`, [userId]);
    if (live[0]) reasons.push({ code: 'LIVE_SHOW', message: `Your show “${live[0].title}” is live. End it first.` });
  }
  // Pre-launch audit firstlaunch-9: the last admin (not banned, not deleted) can't remove themselves, as the admin CLI's
  // revoke refuses it too: nobody could run the platform afterwards. deleteAccount locks the admins before this runs.
  const { rows: admin } = await q.query<{ is_admin: boolean; others: number }>(
    `SELECT u.is_admin,
            (SELECT COUNT(*)::int FROM users o WHERE o.is_admin AND NOT o.banned AND o.deleted_at IS NULL AND o.id <> u.id) AS others
     FROM users u WHERE u.id = $1`,
    [userId],
  );
  if (admin[0]?.is_admin && admin[0].others === 0) {
    reasons.push({
      code: 'LAST_ADMIN',
      message: 'You’re the only admin. Make someone else an admin first: on the server, npm run admin -- grant <their phone>.',
    });
  }
  return reasons;
}

export class AccountBusyError extends HttpError {
  constructor(reasons: AccountBusyReason[]) {
    super(
      409,
      'ACCOUNT_BUSY',
      reasons.length === 1 ? `Your account can't be deleted yet. ${reasons[0].message}` : "Your account can't be deleted yet. Finish these first.",
      { reasons },
    );
  }
}

/**
 * Deletes (anonymises) the account, or throws AccountBusyError (409 ACCOUNT_BUSY with every reason).
 * One transaction: lock the user and the seller's open shows, check, then
 * - phone -> "deleted:<id>" (frees the number for a new signup), handle -> deleted_<8>, name -> "Deleted user",
 *   address, interests, last IP and any admin role cleared, deleted_at set, token_version bumped (every JWT dies);
 * - push subscriptions, devices, follows (both ways), saved lots, max bids, reminders, notifications, Buy Now
 *   request ids and any pending OTP for the old number deleted;
 * - a seller: status 'closed', bio/Instagram and the encrypted full bank account cleared (legal name, PAN and
 *   GSTIN stay: the TDS and statement records need them), scheduled shows cancelled with their reminder holders told;
 * - audited ('account.delete', actor = the user).
 * After COMMIT: notifications pushed, cancelled shows announced, every socket of the user disconnected.
 * Orders, ledger entries, bids, reviews, reports and the audit log are kept (8-year retention).
 */
export async function deleteAccount(ctx: Ctx, userId: string): Promise<{ deleted: true }> {
  const out = await ctx.db.tx(async (q) => {
    // The admins first, in id order: two last admins deleting themselves at once (or a deletion racing the admin CLI's
    // revoke, which locks them FOR UPDATE) can't both pass the LAST_ADMIN check (firstlaunch-9). FOR NO KEY UPDATE, not
    // FOR UPDATE: it still serialises those, but doesn't block the KEY SHARE locks that foreign-key checks take, e.g. a
    // report or a risk alert inserting a notification for an admin (fix review rest-4: no lock-order deadlocks).
    await q.query('SELECT id FROM users WHERE is_admin AND deleted_at IS NULL ORDER BY id FOR NO KEY UPDATE');
    const { rows: users } = await q.query<{ id: string; phone: string; handle: string; deleted_at: string | null; banned: boolean }>(
      'SELECT id, phone, handle, deleted_at, banned FROM users WHERE id = $1 FOR UPDATE',
      [userId],
    );
    const u = users[0];
    if (!u || u.deleted_at) throw new HttpError(401, 'UNAUTHENTICATED', 'Please log in');
    // Checked again under the lock (round 4 review): a ban that commits after the route's auth check must still stop
    // the deletion, or the banned phone number would be freed for a fresh signup (ban evasion).
    if (u.banned) throw new HttpError(403, 'BANNED', 'Your account is suspended');
    // Going live (and everything a live show starts) waits for this transaction; a show that went live before
    // the lock is seen as live.
    await q.query(`SELECT id FROM shows WHERE seller_id = $1 AND status IN ('scheduled', 'live') FOR UPDATE`, [userId]);

    const reasons = await accountBusyReasons(q, userId);
    if (reasons.length) throw new AccountBusyError(reasons);

    let handle = deletedHandle(userId);
    const { rows: taken } = await q.query('SELECT 1 FROM users WHERE handle = $1 AND id <> $2', [handle, userId]);
    if (taken[0]) handle = `deleted_${userId.replace(/-/g, '')}`;
    await q.query(
      `UPDATE users SET phone = 'deleted:' || id, handle = $2, name = 'Deleted user', address = NULL, interests = '[]'::jsonb,
              last_ip = NULL, is_admin = FALSE, bid_limit_paise = NULL, deleted_at = now(), token_version = token_version + 1
       WHERE id = $1 AND deleted_at IS NULL`,
      [userId, handle],
    );
    await q.query('DELETE FROM otp_codes WHERE phone = $1', [u.phone]);
    await q.query('DELETE FROM push_subscriptions WHERE user_id = $1', [userId]);
    await q.query('DELETE FROM user_devices WHERE user_id = $1', [userId]);
    await q.query('DELETE FROM follows WHERE follower_id = $1 OR seller_id = $1', [userId]);
    await q.query('DELETE FROM watchlist WHERE user_id = $1', [userId]);
    await q.query('DELETE FROM auto_bids WHERE user_id = $1', [userId]);
    await q.query('DELETE FROM show_reminders WHERE user_id = $1', [userId]);
    await q.query('DELETE FROM notifications WHERE user_id = $1', [userId]);
    await q.query('DELETE FROM purchase_requests WHERE user_id = $1', [userId]);

    const pending: PendingNotification[] = [];
    const cancelled: string[] = [];
    const { rows: seller } = await q.query<{ status: string }>(
      `UPDATE sellers SET status = 'closed', bio = '', instagram = '', bank_account_enc = NULL WHERE user_id = $1 RETURNING status`,
      [userId],
    );
    if (seller[0]) {
      const { rows: shows } = await q.query<{ id: string; title: string }>(
        `UPDATE shows SET status = 'cancelled' WHERE seller_id = $1 AND status = 'scheduled' RETURNING id, title`,
        [userId],
      );
      for (const sh of shows) {
        pending.push(
          ...(await createReminderNotifications(q, sh.id, {
            kind: 'show_cancelled',
            title: `${sh.title} was cancelled`,
            body: 'The seller closed their store.',
            link: `/show/${sh.id}`,
            showId: sh.id,
          })),
        );
        cancelled.push(sh.id);
      }
      if (cancelled.length) await q.query('DELETE FROM show_reminders WHERE show_id = ANY($1::text[])', [cancelled]);
    }
    await ctx.audit(userId, 'account.delete', 'user', userId, { seller: !!seller[0], cancelledShows: cancelled.length }, q);
    return { pending, cancelled };
  });
  // After COMMIT.
  pushNotifications(ctx.emit, out.pending);
  for (const showId of out.cancelled) ctx.emit.toShow(showId, 'show:status', { showId, status: 'cancelled' });
  ctx.disconnectUser(userId);
  return { deleted: true };
}
