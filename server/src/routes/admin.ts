// Trust & Safety / operations console.
// Every action that moves money or punishes someone runs in a transaction that locks the row it acts on,
// re-checks the state the admin was looking at (409 STATE_CHANGED when it moved on), and writes the
// audit log inside the same transaction, so an action is never recorded without happening or vice versa.
import { Router } from 'express';
import { z } from 'zod';
import { MAX_COMMISSION_BPS } from '../config.ts';
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/index.ts';
import { authMiddleware } from '../lib/auth.ts';
import { decryptField, sellerBankContext } from '../lib/crypto.ts';
import { badRequest, camel, conflict, forbidden, HttpError, notFound, rupees, uid } from '../lib/util.ts';
import { bidLimit, bidLimits, type BidLimit } from '../services/auction.ts';
import { growth } from '../services/growth.ts';
import { acct, balance, balancesByPrefix, postTxn } from '../services/ledger.ts';
import {
  bankChangedAtSql,
  PAYOUT_HOLD_COLS,
  payoutHold,
  refundSellerUnshipped,
  reinstateSeller,
  suspendSeller,
} from '../services/moderation.ts';
import { createNotification, notify, pushNotifications, type PendingNotification } from '../services/notifications.ts';
import { addStrike, rawSql, refundOrder, transitionOrder, type RefundResult } from '../services/orders.ts';
import { adminStopShow, CLEAR_LIVE_BLOCK, liveBlockedUntil, liveBlockedUntilSql } from '../services/shows.ts';
import { isUniqueViolation, OPEN_ORDER_STATUSES, ORDER_STATUSES, refundable } from './route-utils.ts';

const note = (min = 3, max = 1000) => z.string().trim().min(min, `Write at least ${min} characters`).max(max);
/** Highest exposure limit an admin can set for one account (₹1 crore). */
const MAX_BID_LIMIT_PAISE = 1_00_00_000_00;

/** The exposure fields shown to admins: effective limit, what counts against it, and whether it's an override. */
function limitView(l: BidLimit | null) {
  return {
    bidLimitPaise: l?.overridePaise ?? null,
    effectiveBidLimitPaise: l?.bidLimitPaise ?? null,
    exposurePaise: l?.exposurePaise ?? null,
    qualified: l?.qualified ?? false,
  };
}


/**
 * Trust signals for the live view (wave 2 F): per live show, the bidders who share a device id or an IP with
 * the seller (devices and IPs from logins and socket connects in user_devices, and from the show's bids).
 * A shared device is a strong shill signal; a shared IP is weak on its own (mobile carriers put many users
 * behind one address), so both are reported separately.
 */
async function sharedWithSeller(db: Queryable) {
  const { rows } = await db.query<{
    show_id: string; user_id: string; handle: string; bid_count: number; shared_device: boolean; shared_ip: boolean;
  }>(
    `WITH live AS (SELECT id, seller_id FROM shows WHERE status = 'live'),
          live_bids AS (SELECT b.user_id, b.device_id, b.ip, l.show_id FROM bids b JOIN lots l ON l.id = b.lot_id JOIN live ON live.id = l.show_id),
          bidders AS (SELECT lb.show_id, lb.user_id, COUNT(*)::int AS bid_count FROM live_bids lb JOIN live ON live.id = lb.show_id
                      WHERE lb.user_id <> live.seller_id GROUP BY lb.show_id, lb.user_id),
          people AS (SELECT user_id FROM bidders UNION SELECT seller_id FROM live),
          devs AS (SELECT d.user_id, d.device_id FROM user_devices d JOIN people p ON p.user_id = d.user_id
                   UNION SELECT user_id, device_id FROM live_bids WHERE device_id IS NOT NULL),
          ips AS (SELECT d.user_id, d.first_ip AS ip FROM user_devices d JOIN people p ON p.user_id = d.user_id WHERE d.first_ip IS NOT NULL
                  UNION SELECT d.user_id, d.last_ip FROM user_devices d JOIN people p ON p.user_id = d.user_id WHERE d.last_ip IS NOT NULL
                  UNION SELECT u.id, u.last_ip FROM users u JOIN people p ON p.user_id = u.id WHERE u.last_ip IS NOT NULL
                  UNION SELECT user_id, ip FROM live_bids WHERE ip IS NOT NULL)
     SELECT * FROM (
       SELECT bd.show_id, bd.user_id, u.handle, bd.bid_count,
              EXISTS (SELECT 1 FROM devs a JOIN devs s ON s.device_id = a.device_id
                      WHERE a.user_id = bd.user_id AND s.user_id = live.seller_id) AS shared_device,
              EXISTS (SELECT 1 FROM ips a JOIN ips s ON s.ip = a.ip
                      WHERE a.user_id = bd.user_id AND s.user_id = live.seller_id) AS shared_ip
       FROM bidders bd JOIN live ON live.id = bd.show_id JOIN users u ON u.id = bd.user_id
     ) x
     WHERE shared_device OR shared_ip
     ORDER BY shared_device DESC, bid_count DESC, handle`,
  );
  const byShow = new Map<string, { userId: string; handle: string; bidCount: number; sharedDevice: boolean; sharedIp: boolean }[]>();
  for (const r of rows) {
    const list = byShow.get(r.show_id) ?? [];
    list.push({ userId: r.user_id, handle: r.handle, bidCount: r.bid_count, sharedDevice: r.shared_device, sharedIp: r.shared_ip });
    byShow.set(r.show_id, list);
  }
  return byShow;
}
const LEVELS = ['new', 'verified', 'pro', 'partner'] as const;

export function adminRoutes(ctx: Ctx) {
  const r = Router();
  r.use(authMiddleware(ctx).admin);
  const actor = (req: { user?: { id: string } }) => req.user!.id;
  const id = (req: { params: Record<string, string | string[]> }) => String(req.params.id);

  r.get('/overview', async (_req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT
         (SELECT COALESCE(SUM(total_paise - refunded_paise),0)::float8 FROM orders WHERE status <> 'refunded') AS gmv,
         (SELECT COUNT(*)::int FROM orders) AS orders,
         (SELECT COUNT(*)::int FROM users) AS users,
         (SELECT COUNT(*)::int FROM sellers WHERE status='approved') AS sellers,
         (SELECT COUNT(*)::int FROM sellers WHERE status='pending') AS pending_sellers,
         (SELECT COUNT(*)::int FROM shows WHERE status='live') AS live_shows,
         (SELECT COUNT(*)::int FROM disputes WHERE status='open') AS open_disputes,
         (SELECT COUNT(*)::int FROM orders WHERE sla_flagged AND status IN ('paid','packed')) AS late_orders,
         (SELECT COUNT(*)::int FROM withdrawals WHERE status='pending') AS pending_withdrawals,
         (SELECT COUNT(*)::int FROM reports WHERE status='open') AS open_reports -- the Reports tab badge (firstlaunch-6)
       `,
    );
    res.json({
      ...camel(rows[0]),
      commission: await balance(ctx.db, acct.commission),
      gstOutput: await balance(ctx.db, acct.gst),
      tdsPayable: await balance(ctx.db, acct.tds),
      escrowTotal: Object.values(await balancesByPrefix(ctx.db, 'escrow:')).reduce((a, b) => a + b, 0),
    });
  });

  // ---------------------------------------------------------------- growth (round 7)
  /** Founder metrics week by week (IST, Monday to Sunday), newest first: ?weeks=1..26, default 8. */
  r.get('/growth', async (req, res) => {
    const weeks = z.coerce.number().int().min(1).max(26).catch(8).parse(req.query.weeks ?? 8);
    res.json(await growth(ctx.db, ctx.clock(), weeks));
  });

  // ---------------------------------------------------------------- audit log
  r.get('/audit', async (req, res) => {
    const q = z
      .object({ targetId: z.string().max(80).optional(), action: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(500).optional() })
      .parse(req.query);
    const { rows } = await ctx.db.query(
      `SELECT a.id, a.actor_id, u.handle AS actor_handle, a.action, a.target_type, a.target_id, a.details, a.created_at
       FROM admin_actions a LEFT JOIN users u ON u.id = a.actor_id
       WHERE ($1::text IS NULL OR a.target_id = $1) AND ($2::text IS NULL OR a.action = $2)
       ORDER BY a.created_at DESC LIMIT $3`,
      [q.targetId ?? null, q.action ?? null, q.limit ?? 200],
    );
    res.json(camel(rows));
  });

  // ---------------------------------------------------------------- sellers
  const SELLER_COLS = `s.user_id, s.store_name, s.legal_name, s.seller_terms_version, s.seller_terms_accepted_at, s.bio, s.instagram, s.category, s.pan, s.gstin, s.bank_account_last4, s.bank_ifsc,
    s.bank_account_name, s.pickup_address, s.status, s.level, s.founding, s.commission_bps, s.rating_sum, s.rating_count,
    s.review_note, s.suspended_reason, s.created_at, s.approved_at, s.reinstated_at, s.shipping_fee_paise,
    u.phone, u.handle, u.strikes, u.deleted_at, (s.bank_account_enc IS NOT NULL) AS has_full_bank,
    ${liveBlockedUntilSql('s.user_id')} AS live_blocked_until, ${bankChangedAtSql('s.user_id')} AS bank_changed_at`;

  r.get('/sellers', async (req, res) => {
    const status = z.enum(['pending', 'approved', 'rejected', 'suspended', 'closed']).catch('pending').parse(req.query.status);
    const { rows } = await ctx.db.query(
      `SELECT ${SELLER_COLS} FROM sellers s JOIN users u ON u.id = s.user_id WHERE s.status = $1 ORDER BY s.created_at`,
      [status],
    );
    res.json(camel(rows));
  });

  /** Decrypts the payout account for a bank transfer. Every reveal is audited. */
  r.get('/sellers/:id/bank', async (req, res) => {
    const { rows } = await ctx.db.query(
      'SELECT user_id, store_name, bank_account_enc, bank_account_last4, bank_ifsc, bank_account_name FROM sellers WHERE user_id = $1',
      [id(req)],
    );
    const s = rows[0];
    if (!s) throw notFound('Seller');
    if (!s.bank_account_enc) {
      throw new HttpError(409, 'NO_BANK_DETAILS', 'Only the last 4 digits are on file for this seller. Ask them to re-enter their bank details.');
    }
    let accountNumber: string;
    try {
      accountNumber = decryptField(ctx.config.dataEncryptionKey, s.bank_account_enc, sellerBankContext(s.user_id));
    } catch {
      throw new HttpError(500, 'DECRYPT_FAILED', 'The bank details could not be decrypted (wrong DATA_ENCRYPTION_KEY?)');
    }
    await ctx.audit(actor(req), 'seller.bank_reveal', 'seller', s.user_id, { last4: s.bank_account_last4 });
    res.json({ accountNumber, ifsc: s.bank_ifsc, accountName: s.bank_account_name, storeName: s.store_name });
  });

  r.post('/sellers/:id/approve', async (req, res) => {
    const body = z
      .object({ founding: z.boolean().optional().default(false), commissionBps: z.number().int().min(0).max(MAX_COMMISSION_BPS).optional() })
      .parse(req.body ?? {});
    const bps = body.commissionBps ?? (body.founding ? 0 : ctx.config.fees.defaultCommissionBps);
    const sellerId = id(req);
    const pending = await ctx.db.tx(async (q) => {
      const { rows } = await q.query(
        `UPDATE sellers SET status='approved', approved_at=now(), founding=$2, commission_bps=$3, level='verified', review_note=NULL
         WHERE user_id=$1 AND status='pending' RETURNING user_id`,
        [sellerId, body.founding, bps],
      );
      if (!rows[0]) throw await sellerNotIn(q, sellerId, 'pending');
      await ctx.audit(actor(req), 'seller.approve', 'seller', sellerId, { founding: body.founding, commissionBps: bps }, q);
      return createNotification(q, sellerId, {
        kind: 'seller_approved',
        title: 'You are approved to sell on Boli!',
        body: body.founding ? `Founding seller: ${bps / 100}% commission.` : 'Schedule your first show.',
        link: '/seller',
      });
    });
    pushNotifications(ctx.emit, [pending]);
    res.json({ ok: true });
  });

  r.post('/sellers/:id/reject', async (req, res) => {
    const reason = note(3, 500).parse(req.body?.note);
    const sellerId = id(req);
    const pending = await ctx.db.tx(async (q) => {
      const { rows } = await q.query(`UPDATE sellers SET status='rejected', review_note=$2 WHERE user_id=$1 AND status='pending' RETURNING user_id`, [
        sellerId, reason,
      ]);
      if (!rows[0]) throw await sellerNotIn(q, sellerId, 'pending');
      await ctx.audit(actor(req), 'seller.reject', 'seller', sellerId, { note: reason }, q);
      return createNotification(q, sellerId, { kind: 'seller_rejected', title: 'Seller application not approved', body: reason, link: '/seller' });
    });
    pushNotifications(ctx.emit, [pending]);
    res.json({ ok: true });
  });

  /** Commercial terms of an approved (or suspended) seller. Founding terms are only changed explicitly. */
  r.patch('/sellers/:id', async (req, res) => {
    const body = z
      .object({
        commissionBps: z.number().int().min(0).max(MAX_COMMISSION_BPS).optional(),
        level: z.enum(LEVELS).optional(),
        founding: z.boolean().optional(),
      })
      .refine((b) => Object.keys(b).length > 0, 'Nothing to change')
      .parse(req.body ?? {});
    const sellerId = id(req);
    await ctx.db.tx(async (q) => {
      const { rows: before } = await q.query(
        `SELECT commission_bps, level, founding, status FROM sellers WHERE user_id = $1 FOR UPDATE`,
        [sellerId],
      );
      if (!before[0]) throw notFound('Seller');
      if (!['approved', 'suspended'].includes(before[0].status)) {
        throw new HttpError(409, 'STATE_CHANGED', `Terms can be changed for approved sellers (this one is ${before[0].status})`, { status: before[0].status });
      }
      await q.query(
        `UPDATE sellers SET commission_bps = COALESCE($2, commission_bps), level = COALESCE($3, level), founding = COALESCE($4, founding)
         WHERE user_id = $1`,
        [sellerId, body.commissionBps ?? null, body.level ?? null, body.founding ?? null],
      );
      await ctx.audit(actor(req), 'seller.terms', 'seller', sellerId, {
        before: { commissionBps: before[0].commission_bps, level: before[0].level, founding: before[0].founding },
        after: body,
      }, q);
    });
    // New orders use the new commission; orders already placed keep the rate they were placed at.
    res.json({ ok: true });
  });

  r.post('/sellers/:id/suspend', async (req, res) => {
    const body = z.object({ reason: note(3, 500), refundUnshipped: z.boolean().optional().default(false) }).parse(req.body ?? {});
    const sellerId = id(req);
    // Stops their live show (kill switch), cancels scheduled shows and tells the seller. Paid orders stay by
    // default (a suspended seller can still ship them); with refundUnshipped they are refunded now (MONEY-7).
    const out = await suspendSeller(ctx, sellerId, body.reason, actor(req), { refundUnshipped: body.refundUnshipped });
    await ctx.audit(actor(req), 'seller.suspend', 'seller', sellerId, { reason: body.reason, refundUnshipped: body.refundUnshipped, ...out });
    res.json({ ok: true, refundedOrders: out.refundedOrders, skippedOrders: out.skippedOrders });
  });

  /** Lifts the 24h go-live block a kill switch puts on the seller (FLOWS-13). */
  r.post('/sellers/:id/clear-live-block', async (req, res) => {
    const why = z.string().trim().max(500).optional().parse(req.body?.note);
    const sellerId = id(req);
    const told = await ctx.db.tx(async (q) => {
      // The seller row lock serialises this with goLive, which reads the block under the same lock.
      const { rows } = await q.query('SELECT user_id FROM sellers WHERE user_id = $1 FOR UPDATE', [sellerId]);
      if (!rows[0]) throw notFound('Seller');
      const until = await liveBlockedUntil(q, sellerId);
      if (!until) throw conflict('NOT_BLOCKED', 'This seller is not blocked from going live');
      await ctx.audit(actor(req), CLEAR_LIVE_BLOCK, 'seller', sellerId, { until: until.toISOString(), ...(why ? { note: why } : {}) }, q);
      return createNotification(q, sellerId, {
        kind: 'seller_live_unblocked',
        title: 'You can go live again',
        body: 'Boli Trust & Safety cleared the pause on your live shows.',
        link: '/seller',
      });
    });
    pushNotifications(ctx.emit, [told]);
    res.json({ ok: true });
  });

  r.post('/sellers/:id/reinstate', async (req, res) => {
    const sellerId = id(req);
    await reinstateSeller(ctx, sellerId, actor(req));
    await ctx.audit(actor(req), 'seller.reinstate', 'seller', sellerId);
    res.json({ ok: true });
  });

  // Runs on the transaction's own connection: a query on ctx.db while a transaction is open deadlocks on PGlite.
  async function sellerNotIn(q: Queryable, sellerId: string, expected: string) {
    const { rows } = await q.query('SELECT status FROM sellers WHERE user_id = $1', [sellerId]);
    if (!rows[0]) return notFound('Seller');
    return new HttpError(409, 'STATE_CHANGED', `This seller is ${rows[0].status}, not ${expected}. Refresh and try again.`, { status: rows[0].status });
  }

  // ---------------------------------------------------------------- live monitoring
  r.get('/shows/live', async (_req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT sh.id, sh.title, sh.started_at, s.store_name, s.user_id AS seller_id,
              (SELECT COALESCE(SUM(total_paise - refunded_paise),0)::float8 FROM orders WHERE show_id = sh.id AND status <> 'refunded') AS gmv,
              (SELECT COALESCE(json_agg(DISTINCT bu.handle), '[]'::json)
                 FROM bids b JOIN lots l ON l.id = b.lot_id JOIN users bu ON bu.id = b.user_id JOIN users su ON su.id = sh.seller_id
                 WHERE l.show_id = sh.id AND b.user_id <> sh.seller_id AND su.last_ip IS NOT NULL
                   AND (b.ip = su.last_ip OR bu.last_ip = su.last_ip)) AS shared_ip_bidders
       FROM shows sh JOIN sellers s ON s.user_id = sh.seller_id WHERE sh.status = 'live' ORDER BY sh.started_at`,
    );
    const signals = await sharedWithSeller(ctx.db);
    res.json(
      camel<any[]>(rows).map((s) => ({
        ...s,
        viewers: ctx.viewerCount(s.id),
        activeLot: ctx.engine.activeLot(s.id),
        sharedBidders: signals.get(s.id) ?? [],
      })),
    );
  });

  /**
   * Kill switch. The seller can't go live again for 24h unless an admin clears it. Options (MONEY-7, FLOWS-13):
   * refundUnshipped (alias refundAll) refunds the show's paid orders now; suspendSeller also suspends the store
   * (needs a reason) and, with refundUnshipped, refunds all of the seller's unshipped orders.
   */
  r.post('/shows/:id/stop', async (req, res) => {
    const body = z
      .object({
        reason: z.string().trim().max(500).optional(),
        refundUnshipped: z.boolean().optional(),
        refundAll: z.boolean().optional(),
        suspendSeller: z.boolean().optional().default(false),
      })
      .refine((b) => !b.suspendSeller || (b.reason?.length ?? 0) >= 3, { message: 'Give a reason for the suspension', path: ['reason'] })
      .parse(req.body ?? {});
    const refund = body.refundUnshipped ?? body.refundAll ?? false;
    const showId = id(req);
    const { rows } = await ctx.db.query<{ seller_id: string }>('SELECT seller_id FROM shows WHERE id = $1', [showId]);
    if (!rows[0]) throw notFound('Show');
    const sellerId = rows[0].seller_id;
    await adminStopShow(ctx, showId);
    let refunded: string[] = [];
    let skipped: string[] = [];
    let suspended = false;
    if (body.suspendSeller) {
      try {
        const out = await suspendSeller(ctx, sellerId, body.reason!, actor(req), { refundUnshipped: refund });
        ({ refundedOrders: refunded, skippedOrders: skipped } = out);
        suspended = true;
        await ctx.audit(actor(req), 'seller.suspend', 'seller', sellerId, { reason: body.reason, via: 'show.stop', showId, ...out });
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 409)) throw err; // already suspended: still refund below
      }
    }
    if (refund && !suspended) {
      const why = 'This show was stopped by Boli Trust & Safety';
      ({ refunded, skipped } = await refundSellerUnshipped(ctx, sellerId, why, actor(req), { showId, notifySeller: true }));
    }
    await ctx.audit(actor(req), 'show.stop', 'show', showId, {
      ...(body.reason ? { reason: body.reason } : {}), refundUnshipped: refund, suspendSeller: body.suspendSeller, refundedOrders: refunded,
    });
    res.json({ ok: true, refundedOrders: refunded, skippedOrders: skipped, suspended });
  });

  // ---------------------------------------------------------------- disputes
  r.get('/disputes', async (req, res) => {
    // partially_refunded: refunded disputes whose order stayed open (part of the money went to the buyer).
    const status = z.enum(['open', 'refunded', 'rejected', 'partially_refunded']).catch('open').parse(req.query.status);
    const where = status === 'partially_refunded' ? `d.status = 'refunded' AND o.status <> 'refunded'` : 'd.status = $1';
    const { rows } = await ctx.db.query(
      `SELECT d.*, o.total_paise, o.refunded_paise, o.status AS order_status, o.carrier, o.tracking_number, o.shipped_at, o.delivered_at,
              o.seller_id, o.buyer_id, s.store_name, b.handle AS buyer_handle,
              (SELECT json_agg(json_build_object('title', oi.title, 'pricePaise', oi.price_paise, 'imageUrl', oi.image_url) ORDER BY oi.created_at)
                 FROM order_items oi WHERE oi.order_id = o.id) AS items
       FROM disputes d JOIN orders o ON o.id = d.order_id JOIN sellers s ON s.user_id = o.seller_id JOIN users b ON b.id = o.buyer_id
       WHERE ${where} ORDER BY d.created_at ${status === 'open' ? 'ASC' : 'DESC'} LIMIT 200`,
      status === 'partially_refunded' ? [] : [status],
    );
    res.json(camel(rows));
  });

  r.post('/disputes/:id/resolve', async (req, res) => {
    const body = z
      .object({
        action: z.enum(['refund', 'partial_refund', 'reject']),
        amountPaise: z.number().int().min(1).optional(),
        note: note(3, 1000),
        strikeSeller: z.boolean().optional().default(false),
      })
      .refine((b) => b.action !== 'partial_refund' || b.amountPaise !== undefined, 'Enter the amount to refund')
      .parse(req.body);
    const disputeId = id(req);
    let refundOut: RefundResult | null = null;
    const pending = await ctx.db.tx(async (q) => {
      const { rows } = await q.query(
        `SELECT d.*, o.status AS order_status, o.seller_id, o.buyer_id, o.total_paise, o.refunded_paise
         FROM disputes d JOIN orders o ON o.id = d.order_id WHERE d.id = $1 FOR UPDATE OF d, o`,
        [disputeId],
      );
      const d = rows[0];
      if (!d) throw notFound('Dispute');
      if (d.status !== 'open') throw new HttpError(409, 'STATE_CHANGED', `This dispute was already ${d.status}`, { status: d.status });
      if (d.order_status !== 'disputed') {
        throw new HttpError(409, 'STATE_CHANGED', `The order is ${d.order_status} now, not under dispute. Refresh and try again.`, { status: d.order_status });
      }
      // Where the order goes back to when the claim is rejected or only partly refunded.
      const back = d.prev_status === 'shipped' ? 'shipped' : 'delivered';
      const notes: PendingNotification[] = [];
      let refunded = 0;

      if (body.action === 'reject') {
        await transitionOrder(q, d.order_id, ['disputed'], back, back === 'delivered' ? { delivered_at: rawSql('COALESCE(delivered_at, now())') } : {});
        notes.push(await createNotification(q, d.buyer_id, { kind: 'dispute_rejected', title: 'Issue reviewed: no refund', body: body.note, link: `/orders/${d.order_id}` }));
      } else {
        const remaining = refundable(d);
        const amount = body.action === 'refund' ? remaining : body.amountPaise!;
        if (amount > remaining) throw badRequest('BAD_AMOUNT', `At most the ₹${(remaining / 100).toFixed(2)} still held can be refunded`, { maxPaise: remaining });
        // The seller hears about it once, through the "dispute resolved" notification below (not from refundOrder),
        // and the buyer's refund notification goes out only after COMMIT.
        const out = await refundOrder(q, ctx.emit, d.order_id, `Issue resolved in your favour: ${body.note}`, {
          from: ['disputed'],
          amountPaise: amount,
          by: 'admin',
          actorId: actor(req),
          notifySeller: false,
          deferNotify: true,
        });
        refundOut = out;
        refunded = out.amountPaise;
        // A partial refund keeps the order open: back to where it was, and the rest is paid to the seller as usual.
        if (!out.full) await transitionOrder(q, d.order_id, ['disputed'], back);
        if (body.strikeSeller) await addStrike(q, d.seller_id, 'dispute_lost', d.order_id);
      }

      await q.query(
        `UPDATE disputes SET status = $2, resolution_note = $3, refund_paise = $4, resolved_at = COALESCE(resolved_at, now()) WHERE id = $1`,
        [d.id, body.action === 'reject' ? 'rejected' : 'refunded', body.note, refunded || null],
      );
      await ctx.audit(actor(req), 'dispute.resolve', 'dispute', d.id, {
        orderId: d.order_id, action: body.action, refundPaise: refunded, strikeSeller: body.strikeSeller, note: body.note,
      }, q);
      notes.push(
        await createNotification(q, d.seller_id, {
          kind: 'dispute_resolved',
          title: body.action === 'reject' ? 'Dispute resolved in your favour' : `Dispute resolved: buyer refunded ${rupees(refunded)}`,
          body: body.note,
          link: '/seller/orders',
        }),
      );
      return notes;
    });
    (refundOut as RefundResult | null)?.publish();
    pushNotifications(ctx.emit, pending);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- orders
  const ORDER_LIST_COLS = `o.id, o.status, o.total_paise, o.refunded_paise, o.items_total_paise, o.shipping_paise, o.created_at, o.ship_by,
    o.sla_flagged, s.store_name, u.handle AS buyer_handle, sh.title AS show_title,
    (SELECT COUNT(*)::int FROM order_items oi WHERE oi.order_id = o.id) AS item_count`;

  r.get('/orders', async (req, res) => {
    const f = z
      .object({ q: z.string().trim().max(60).optional().default(''), status: z.enum(['', ...ORDER_STATUSES]).catch('') })
      .parse(req.query);
    const term = f.q.replace(/^[#@]/, '');
    const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const { rows } = await ctx.db.query(
      `SELECT ${ORDER_LIST_COLS}
       FROM orders o JOIN sellers s ON s.user_id = o.seller_id JOIN users u ON u.id = o.buyer_id JOIN shows sh ON sh.id = o.show_id
       WHERE ($1 = '' OR o.id LIKE $2 OR u.handle ILIKE $3 OR s.store_name ILIKE $3 OR sh.title ILIKE $3 OR u.phone = $1)
         AND ($4 = '' OR o.status = $4)
       ORDER BY o.created_at DESC LIMIT 100`,
      [term, `${term.toLowerCase()}%`, like, f.status],
    );
    res.json(camel(rows));
  });

  r.get('/orders/late', async (_req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT ${ORDER_LIST_COLS}
       FROM orders o JOIN sellers s ON s.user_id = o.seller_id JOIN users u ON u.id = o.buyer_id JOIN shows sh ON sh.id = o.show_id
       WHERE o.sla_flagged AND o.status IN ('paid','packed') ORDER BY o.ship_by`,
    );
    res.json(camel(rows));
  });

  /**
   * Full or partial refund. The client sends the status it was looking at; if the order moved on
   * (shipped, completed, refunded) since, the refund is refused with 409 instead of refunding blindly.
   */
  r.post('/orders/:id/refund', async (req, res) => {
    const body = z
      .object({
        expectedStatuses: z.array(z.enum(OPEN_ORDER_STATUSES)).min(1),
        amountPaise: z.number().int().min(1).optional(),
        note: note(3, 500),
      })
      .parse(req.body);
    const orderId = id(req);
    const out = await ctx.db.tx(async (q) => {
      const out = await refundOrder(q, ctx.emit, orderId, body.note, {
        from: body.expectedStatuses,
        amountPaise: body.amountPaise,
        by: 'admin',
        actorId: actor(req),
        deferNotify: true,
      });
      await ctx.audit(actor(req), 'order.refund', 'order', orderId, { amountPaise: out.amountPaise, full: out.full, note: body.note }, q);
      return out;
    });
    out.publish();
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- users
  /**
   * Users, with their exposure limit: bidLimitPaise (the admin override, null = default rule) and the effective limit,
   * and deletedAt (when the user deleted their account, else null; round 5 B3, also in the sellers list).
   */
  r.get('/users', async (req, res) => {
    const term = z.string().trim().max(60).catch('').parse(req.query.q ?? '').replace(/^@/, '');
    const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const { rows } = await ctx.db.query(
      `SELECT u.id, u.phone, u.handle, u.name, u.banned, u.strikes, u.created_at, u.is_admin, s.status AS seller_status,
              u.bid_limit_paise, u.deleted_at
       FROM users u LEFT JOIN sellers s ON s.user_id = u.id
       WHERE ($1 = '' OR u.handle ILIKE $2 OR u.phone LIKE $2 OR u.name ILIKE $2) ORDER BY u.created_at DESC LIMIT 50`,
      [term, like],
    );
    const limits = await bidLimits(ctx.db, rows.map((u) => u.id as string), ctx.config.rules);
    res.json(camel<any[]>(rows).map((u) => ({ ...u, ...limitView(limits.get(u.id) ?? null) })));
  });

  /**
   * Sets or clears a user's exposure limit override (wave 2 A). bidLimitPaise: paise (0 blocks new bids and
   * purchases) or null for the default rule. Audited with the old and new value; a reason is required.
   */
  r.patch('/users/:id', async (req, res) => {
    const body = z
      .object({
        bidLimitPaise: z
          .number()
          .int('Enter the limit in whole paise')
          .min(0)
          .max(MAX_BID_LIMIT_PAISE, `The limit can be at most ${rupees(MAX_BID_LIMIT_PAISE)}`)
          .nullable(),
        reason: note(3, 500).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    const userId = id(req);
    const out = await ctx.db.tx(async (q) => {
      const { rows } = await q.query<{ bid_limit_paise: number | null }>('SELECT bid_limit_paise FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!rows[0]) throw notFound('User');
      const before = rows[0].bid_limit_paise === null ? null : Number(rows[0].bid_limit_paise);
      if (before === body.bidLimitPaise) return { before, changed: false };
      await q.query('UPDATE users SET bid_limit_paise = $2 WHERE id = $1', [userId, body.bidLimitPaise]);
      await ctx.audit(actor(req), 'user.bid_limit', 'user', userId, {
        from: before,
        to: body.bidLimitPaise,
        ...(body.reason ? { reason: body.reason } : {}),
      }, q);
      return { before, changed: true };
    });
    const limit = await bidLimit(ctx.db, userId, ctx.config.rules);
    res.json({ ok: true, changed: out.changed, id: userId, ...limitView(limit) });
  });

  /**
   * Ban: signs the user out everywhere (token version bump + open sockets dropped) and, for a seller,
   * suspends the store (live show stopped, scheduled shows cancelled). Unban only lifts the ban;
   * a suspended store is reinstated separately.
   */
  r.post('/users/:id/ban', async (req, res) => {
    const body = z.object({ banned: z.boolean(), reason: note(3, 500), refundUnshipped: z.boolean().optional() }).parse(req.body);
    const userId = id(req);
    if (userId === actor(req)) throw forbidden("You can't ban yourself");
    const seller = await ctx.db.tx(async (q) => {
      const { rows: u } = await q.query('SELECT banned, is_admin FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!u[0]) throw notFound('User');
      if (u[0].is_admin) throw forbidden('Admins cannot be banned here');
      if (u[0].banned === body.banned) throw conflict('STATE_CHANGED', body.banned ? 'Already banned' : 'Not banned');
      await q.query(
        `UPDATE users SET banned = $2, token_version = token_version + CASE WHEN $2 THEN 1 ELSE 0 END WHERE id = $1`,
        [userId, body.banned],
      );
      await ctx.audit(actor(req), body.banned ? 'user.ban' : 'user.unban', 'user', userId, { reason: body.reason }, q);
      const { rows: s } = await q.query('SELECT status FROM sellers WHERE user_id = $1', [userId]);
      return s[0]?.status as string | undefined;
    });
    let refundedOrders: string[] = [];
    if (body.banned) {
      ctx.disconnectUser(userId);
      // A banned seller can't log in to ship, so by default their unshipped orders are refunded right away
      // instead of waiting days for the SLA auto-refund.
      const refund = body.refundUnshipped ?? true;
      let suspended = false;
      if (seller === 'approved') {
        const reason = `Account banned: ${body.reason}`;
        try {
          const out = await suspendSeller(ctx, userId, reason, actor(req), { banned: true, refundUnshipped: refund });
          refundedOrders = out.refundedOrders;
          suspended = true;
          await ctx.audit(actor(req), 'seller.suspend', 'seller', userId, { reason, via: 'user.ban', ...out });
        } catch (err) {
          if (!(err instanceof HttpError && err.status === 409)) throw err;
        }
      }
      if (seller && refund && !suspended) {
        const out = await refundSellerUnshipped(ctx, userId, 'The seller can no longer fulfil this order', actor(req), { notifySeller: true });
        refundedOrders = out.refunded;
        if (out.refunded.length) await ctx.audit(actor(req), 'seller.refund_unshipped', 'seller', userId, { via: 'user.ban', ...out });
      }
    }
    res.json({ ok: true, refundedOrders });
  });

  // ---------------------------------------------------------------- show reports (wave 2 F)
  /** Reports from "Report this show", newest first: open (default), reviewed or all. */
  r.get('/reports', async (req, res) => {
    const q = z
      .object({
        status: z.enum(['open', 'reviewed', 'all']).catch('open'),
        showId: z.string().max(64).optional(),
        limit: z.coerce.number().int().min(1).max(200).catch(100),
      })
      .parse(req.query);
    const { rows } = await ctx.db.query(
      `SELECT r.id, r.show_id, r.reporter_id, r.reason, r.details, r.status, r.review_note, r.reviewed_by, r.reviewed_at, r.created_at,
              ru.handle AS reporter_handle, sh.title AS show_title, sh.status AS show_status, sh.seller_id,
              se.store_name, rv.handle AS reviewed_by_handle,
              (SELECT COUNT(*)::int FROM reports o WHERE o.show_id = r.show_id) AS show_report_count
       FROM reports r
       JOIN users ru ON ru.id = r.reporter_id
       JOIN shows sh ON sh.id = r.show_id
       LEFT JOIN sellers se ON se.user_id = sh.seller_id
       LEFT JOIN users rv ON rv.id = r.reviewed_by
       WHERE ($1 = 'all' OR r.status = $1) AND ($2::text IS NULL OR r.show_id = $2)
       ORDER BY r.created_at DESC LIMIT $3`,
      [q.status, q.showId ?? null, q.limit],
    );
    const { rows: c } = await ctx.db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM reports WHERE status = 'open'`);
    res.json({ items: camel(rows), open: c[0].n });
  });

  /** Marks an open report reviewed with a note (what was found / done). Audited; 409 when already reviewed. */
  r.post('/reports/:id/review', async (req, res) => {
    const body = z.object({ note: note(3, 1000) }).strict().parse(req.body ?? {});
    const reportId = id(req);
    const row = await ctx.db.tx(async (q) => {
      const { rows } = await q.query<{ status: string; show_id: string; reason: string }>(
        'SELECT status, show_id, reason FROM reports WHERE id = $1 FOR UPDATE',
        [reportId],
      );
      if (!rows[0]) throw notFound('Report');
      if (rows[0].status !== 'open') {
        throw new HttpError(409, 'STATE_CHANGED', 'This report was already reviewed. Refresh to see the note.', { status: rows[0].status });
      }
      const { rows: upd } = await q.query(
        `UPDATE reports SET status = 'reviewed', review_note = $2, reviewed_by = $3, reviewed_at = now()
         WHERE id = $1 AND status = 'open' RETURNING *`,
        [reportId, body.note, actor(req)],
      );
      if (!upd[0]) throw conflict('STATE_CHANGED', 'This report changed in the meantime. Refresh and try again.');
      await ctx.audit(actor(req), 'report.review', 'report', reportId, { showId: rows[0].show_id, reason: rows[0].reason, note: body.note }, q);
      return upd[0];
    });
    res.json(camel(row));
  });

  // ---------------------------------------------------------------- payouts
  /**
   * Sellers with money to pay out. Held sellers (suspended, banned, or bank account changed in the last 24h)
   * are listed too, flagged with `held` and `payoutHoldReasons`, after the ones that can be paid.
   */
  r.get('/payouts', async (_req, res) => {
    const balances = await balancesByPrefix(ctx.db, 'seller:');
    const ids = Object.keys(balances).map((a) => a.slice('seller:'.length));
    const { rows } = ids.length
      ? await ctx.db.query(
          `SELECT s.user_id, s.store_name, s.bank_account_last4, s.bank_ifsc, s.bank_account_name,
                  (s.bank_account_enc IS NOT NULL) AS has_full_bank, ${PAYOUT_HOLD_COLS}
           FROM sellers s JOIN users u ON u.id = s.user_id WHERE s.user_id = ANY($1::text[])`,
          [ids],
        )
      : { rows: [] as any[] };
    res.json(
      camel<any[]>(rows)
        .map((s) => ({ ...s, payoutHoldReasons: s.payoutHoldReasons ?? [], held: (s.payoutHoldReasons ?? []).length > 0, payable: balances[`seller:${s.userId}`] ?? 0 }))
        .filter((s) => s.payable > 0)
        .sort((a, b) => Number(a.held) - Number(b.held) || b.payable - a.payable),
    );
  });

  const HOLD_WORDS: Record<string, string> = {
    suspended: 'the seller is suspended',
    banned: 'the account is banned',
    bank_changed: 'the bank account was changed recently',
  };

  /**
   * Records a bank payout (production: trigger it through the RazorpayX Payouts API, then record).
   * The seller row is locked so two "Mark paid" clicks can't both pass the balance check, and a bank
   * reference (UTR) can only be used once.
   */
  r.post('/payouts', async (req, res) => {
    const body = z
      .object({
        sellerId: z.string(),
        amountPaise: z.number().int().min(1),
        reference: z.string().trim().min(3).max(100),
        /** Pay a held seller anyway (e.g. a cleared bank change). Audited with the hold reasons. */
        override: z.boolean().optional().default(false),
        note: z.string().trim().max(500).optional(),
      })
      .parse(req.body);
    await ctx.db.tx(async (q) => {
      const { rows: s } = await q.query('SELECT user_id FROM sellers WHERE user_id = $1 FOR UPDATE', [body.sellerId]);
      if (!s[0]) throw notFound('Seller');
      const hold = await payoutHold(q, body.sellerId);
      if (hold.held && !body.override) {
        const until = hold.holdUntil ? ` (the bank-change hold ends ${hold.holdUntil.toISOString()})` : '';
        throw new HttpError(409, 'PAYOUT_HELD', `Payouts to this seller are on hold: ${hold.reasons.map((r) => HOLD_WORDS[r] ?? r).join(', ')}${until}.`, {
          reasons: hold.reasons,
          holdUntil: hold.holdUntil?.toISOString() ?? null,
        });
      }
      // One UTR is one bank transfer, whether it paid a seller or a wallet withdrawal.
      const { rows: dup } = await q.query(
        'SELECT 1 FROM payouts WHERE reference = $1 UNION ALL SELECT 1 FROM withdrawals WHERE reference = $1 LIMIT 1',
        [body.reference],
      );
      if (dup[0]) throw conflict('DUPLICATE_REFERENCE', 'This bank reference was already recorded for another payout');
      const payable = await balance(q, acct.seller(body.sellerId));
      if (body.amountPaise > payable) throw badRequest('TOO_MUCH', 'Amount exceeds the seller balance', { payablePaise: payable });
      const payoutId = uid();
      await q.query('INSERT INTO payouts (id, seller_id, amount_paise, reference, created_by) VALUES ($1,$2,$3,$4,$5)', [
        payoutId, body.sellerId, body.amountPaise, body.reference, actor(req),
      ]);
      await postTxn(q, 'payout', { type: 'payout', id: payoutId }, [
        { account: acct.seller(body.sellerId), amount: -body.amountPaise },
        { account: acct.payouts, amount: body.amountPaise },
      ]);
      await ctx.audit(actor(req), 'payout.record', 'seller', body.sellerId, {
        payoutId, amountPaise: body.amountPaise, reference: body.reference,
        ...(hold.held ? { override: true, holdReasons: hold.reasons } : {}), ...(body.note ? { note: body.note } : {}),
      }, q);
    }).catch((err) => {
      // The same UTR posted for two sellers at the same moment: each pre-check passed under its own seller lock.
      if (isUniqueViolation(err)) throw conflict('DUPLICATE_REFERENCE', 'This bank reference was already recorded for another payout');
      throw err;
    });
    notify(ctx.db, ctx.emit, body.sellerId, {
      kind: 'payout_sent',
      title: `Payout of ${rupees(body.amountPaise)} sent to your bank`,
      body: `Reference ${body.reference}`,
      link: '/seller',
    }).catch((err) => console.error('[admin] payout notification failed', err));
    res.json({ ok: true });
  });

  return r;
}

