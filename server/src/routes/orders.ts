// Buyer side of orders: list, details, confirm delivery, late cancellation, disputes, reviews.
// Every change locks the order row first and moves the status through the guarded state machine,
// so a refund, a ship and a dispute can never both land on the same order.
// Banned buyers keep the MONEY-11 allow-list here (see their orders, confirm delivery, cancel a late
// order, raise an issue); only reviews need an account in good standing.
import { Router } from 'express';
import { z } from 'zod';
import { MAX_EVIDENCE_PHOTOS } from '../config.ts';
import type { Ctx } from '../context.ts';
import { authMiddleware } from '../lib/auth.ts';
import { moderateText } from '../lib/moderation.ts';
import { badRequest, camel, conflict, notFound, uid } from '../lib/util.ts';
import { createNotification, pushNotifications } from '../services/notifications.ts';
import { loadOrder, markDelivered, refundOrder, transitionOrder } from '../services/orders.ts';
import { isUniqueViolation, lockOrder, maskedAddress, receiptNumber, requireStatus, sellerAddressMaskedSql, uploadUrl } from './route-utils.ts';

/** A review moves the seller's rating only for a real purchase: ₹200+ of items that spent a day in transit (FLOWS-14). */
const RATED_MIN_ITEMS_PAISE = 200_00;
const RATED_MIN_TRANSIT_MS = 24 * 3_600_000;

/** What a buyer may see of an order: never the seller's commission terms or net payout (SECURITY-16). */
const BUYER_ORDER_FIELDS = [
  'id', 'show_id', 'seller_id', 'seller_user_id', 'store_name', 'show_title', 'show_status', 'status',
  'items_total_paise', 'shipping_paise', 'total_paise', 'refunded_paise', 'shipping_address', 'carrier', 'tracking_number',
  'sla_flagged', 'paid_at', 'ship_by', 'packed_at', 'shipped_at', 'delivered_at', 'completed_at', 'refunded_at', 'created_at',
  'cancel_reason', 'cancelled_by', 'dispute_id', 'dispute_status', 'dispute_reason', 'dispute_details', 'review_rating',
] as const;
const BUYER_ITEM_FIELDS = ['id', 'lot_id', 'title', 'image_url', 'price_paise', 'kind', 'created_at'] as const;

/**
 * A postal address for paperwork: street, city, state and pincode only. Stored addresses also carry a contact name
 * and phone number for the courier; receipts never show a phone number (round 3, contract 5).
 */
function postalAddress(a: unknown) {
  const o = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
  const text = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).trim() : '');
  const line2 = text('line2');
  return { line1: text('line1'), ...(line2 ? { line2 } : {}), city: text('city'), state: text('state'), pincode: text('pincode') };
}

function pick(row: Record<string, unknown>, keys: readonly string[]) {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (k in row) out[k] = row[k];
  return out;
}

export function orderRoutes(ctx: Ctx) {
  const r = Router();
  const auth = authMiddleware(ctx);
  // MONEY-11 allow-list routes use auth.requiredAllowBanned (banned users included); the rest auth.required.
  const paramId = (req: { params: Record<string, string | string[]> }) => String(req.params.id);

  /**
   * The buyer's projection of an order, with its latest dispute (evidence and outcome, not the seller's private
   * reply). An order can have several disputes over time (a new one after a rejected one), so the dispute_*
   * fields always describe the newest.
   */
  async function buyerOrder(orderId: string, buyerId: string) {
    const o = await loadOrder(ctx.db, orderId);
    if (o.buyer_id !== buyerId) throw notFound('Order'); // strangers can't tell it exists (round 4 B7)
    const { rows } = await ctx.db.query(
      `SELECT id, status, reason, details, evidence_urls, resolution_note, refund_paise, created_at, resolved_at
       FROM disputes WHERE order_id = $1 ORDER BY created_at DESC, id LIMIT 1`,
      [orderId],
    );
    const d = rows[0] ?? null;
    return camel({
      ...pick(o, BUYER_ORDER_FIELDS),
      dispute_id: d?.id ?? null,
      dispute_status: d?.status ?? null,
      dispute_reason: d?.reason ?? null,
      dispute_details: d?.details ?? null,
      items: (o.items as Record<string, unknown>[]).map((i) => pick(i, BUYER_ITEM_FIELDS)),
      dispute: d,
    });
  }

  r.get('/', auth.requiredAllowBanned, async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT o.id, o.status, o.total_paise, o.items_total_paise, o.shipping_paise, o.refunded_paise, o.created_at, o.ship_by,
              o.sla_flagged, o.show_id, s.store_name, sh.title AS show_title,
              (SELECT COUNT(*)::int FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
              (SELECT oi.image_url FROM order_items oi WHERE oi.order_id = o.id ORDER BY oi.created_at LIMIT 1) AS cover_image,
              (SELECT oi.title FROM order_items oi WHERE oi.order_id = o.id ORDER BY oi.created_at LIMIT 1) AS first_title
       FROM orders o JOIN sellers s ON s.user_id = o.seller_id JOIN shows sh ON sh.id = o.show_id
       WHERE o.buyer_id = $1 ORDER BY o.created_at DESC LIMIT 200`,
      [req.user!.id],
    );
    res.json(camel(rows));
  });

  r.get('/:id', auth.requiredAllowBanned, async (req, res) => {
    res.json(await buyerOrder(paramId(req), req.user!.id));
  });

  /**
   * Order receipt (round 3, contract 5): not a tax invoice. Prices are GST-inclusive and a GST-registered seller puts
   * their own tax invoice in the parcel. For the buyer, the order's seller and admins; anyone else gets a 404 (the
   * order's existence is not confirmed). Seller: legal name, GSTIN and pickup address; buyer: the name and address
   * the order shipped to. No phone numbers anywhere.
   */
  r.get('/:id/receipt', auth.requiredAllowBanned, async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT o.id, o.receipt_no, o.buyer_id, o.seller_id, o.status, o.paid_at, o.items_total_paise, o.shipping_paise, o.total_paise,
              o.refunded_paise, o.shipping_address, b.name AS buyer_name, b.address AS buyer_address,
              s.store_name, s.legal_name, s.gstin, s.pickup_address, ${sellerAddressMaskedSql('o')} AS address_masked
       FROM orders o JOIN users b ON b.id = o.buyer_id JOIN sellers s ON s.user_id = o.seller_id
       WHERE o.id = $1`,
      [paramId(req)],
    );
    const o = rows[0];
    const me = req.user!;
    if (!o || (o.buyer_id !== me.id && o.seller_id !== me.id && !me.isAdmin)) throw notFound('Order');
    const { rows: items } = await ctx.db.query<{ title: string; price_paise: number; kind: 'auction' | 'buy_now' }>(
      'SELECT title, price_paise, kind FROM order_items WHERE order_id = $1 ORDER BY created_at, id',
      [o.id],
    );
    // The address the parcel went to, as captured when the order was placed (the profile address only for old rows).
    const shipTo = o.shipping_address ?? o.buyer_address;
    const shipToName = typeof shipTo?.name === 'string' && shipTo.name.trim() ? shipTo.name.trim() : null;
    // Round 4 B5: the seller's copy of an order refunded before shipping, or completed 30+ days ago, keeps only the
    // buyer's name, city, state and pincode. The buyer and admins always see the full address.
    const sellerView = o.seller_id === me.id && o.buyer_id !== me.id && !me.isAdmin;
    const buyerAddress = sellerView && o.address_masked ? maskedAddress(shipTo) : postalAddress(shipTo);
    const platform = ctx.config.platform;
    res.json({
      orderId: o.id,
      receiptNumber: receiptNumber(o.receipt_no),
      issuedAt: new Date(o.paid_at).toISOString(),
      status: o.status,
      platform: { companyLegalName: platform.companyLegalName, companyAddress: platform.companyAddress, gstin: platform.gstin },
      seller: {
        legalName: o.legal_name || o.store_name,
        storeName: o.store_name,
        gstin: o.gstin || null,
        address: postalAddress(o.pickup_address),
      },
      buyer: { name: shipToName ?? o.buyer_name ?? '', address: buyerAddress },
      items: items.map((i) => ({ title: i.title, pricePaise: i.price_paise, kind: i.kind })),
      itemsTotalPaise: o.items_total_paise,
      shippingPaise: o.shipping_paise,
      totalPaise: o.total_paise,
      refundedPaise: o.refunded_paise ?? 0,
      paidVia: 'wallet',
    });
  });

  r.post('/:id/confirm-delivery', auth.requiredAllowBanned, async (req, res) => {
    await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, paramId(req));
      if (o.buyer_id !== req.user!.id) throw notFound('Order');
      if (o.status === 'delivered') return; // a double tap: already done
      requireStatus(o, ['shipped'], 'Only shipped orders can be marked delivered');
      await markDelivered(q, ctx.emit, o.id, 'buyer');
    });
    res.json(await buyerOrder(paramId(req), req.user!.id));
  });

  /** Buyer may cancel for a full refund once the seller has missed the ship-by deadline. */
  r.post('/:id/cancel-late', auth.requiredAllowBanned, async (req, res) => {
    const refund = await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, paramId(req));
      if (o.buyer_id !== req.user!.id) throw notFound('Order');
      requireStatus(o, ['paid', 'packed'], 'Only orders that have not shipped yet can be cancelled');
      if (!o.sla_flagged) throw badRequest('NOT_ALLOWED', 'You can cancel only if the seller missed the shipping deadline');
      return refundOrder(q, ctx.emit, o.id, 'Seller missed the shipping deadline', {
        from: ['paid', 'packed'],
        by: 'buyer',
        actorId: req.user!.id,
        deferNotify: true,
      });
    });
    refund.publish();
    res.json(await buyerOrder(paramId(req), req.user!.id));
  });

  /**
   * Raises an issue on a shipped or delivered order. Only an OPEN dispute blocks a new one (MONEY-10): after a
   * rejected claim (say "not received") the buyer can still report the parcel damaged within the window.
   */
  r.post('/:id/dispute', auth.requiredAllowBanned, async (req, res) => {
    const body = z
      .object({
        reason: z.enum(['not_received', 'not_as_described', 'damaged', 'counterfeit', 'other']),
        details: z.string().trim().min(10, 'Please describe the problem (10+ characters)').max(2000),
        evidenceUrls: z.array(uploadUrl).max(MAX_EVIDENCE_PHOTOS, `Attach up to ${MAX_EVIDENCE_PHOTOS} photos`).optional().default([]),
      })
      .parse(req.body);
    const hours = ctx.config.rules.disputeWindowHours;
    const { o, told } = await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, paramId(req));
      if (o.buyer_id !== req.user!.id) throw notFound('Order');
      // Checked under the order lock: a concurrent dispute for the same order waits here and then sees this one.
      const { rows: existing } = await q.query(`SELECT 1 FROM disputes WHERE order_id = $1 AND status = 'open'`, [o.id]);
      if (existing[0]) throw conflict('ALREADY_DISPUTED', 'An issue is already open for this order');
      if (['paid', 'packed'].includes(o.status)) {
        throw badRequest('NOT_SHIPPED', 'You can raise an issue once the order ships. If the seller is late, you can cancel it instead.');
      }
      requireStatus(o, ['shipped', 'delivered'], 'Issues can be raised only for shipped or delivered orders');
      if (o.status === 'delivered') {
        // Database time, so the window can't be stretched by a skewed app clock.
        const { rows } = await q.query<{ closed: boolean }>(
          `SELECT ($1::timestamptz < now() - ($2::float8 * interval '1 hour')) AS closed`,
          [o.delivered_at, hours],
        );
        if (rows[0].closed) throw badRequest('WINDOW_CLOSED', `Issues must be raised within ${hours} hours of delivery`);
      }
      await q.query(
        `INSERT INTO disputes (id, order_id, opened_by, reason, details, evidence_urls, prev_status)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
        [uid(), o.id, req.user!.id, body.reason, body.details, JSON.stringify(body.evidenceUrls), o.status],
      );
      await transitionOrder(q, o.id, ['shipped', 'delivered'], 'disputed');
      const told = await createNotification(q, o.seller_id, {
        kind: 'dispute',
        title: 'A buyer raised an issue',
        body: `Order ${o.id.slice(0, 8)}: ${body.reason.replace(/_/g, ' ')}. Add your side from the order.`,
        link: '/seller/orders',
      });
      return { o, told };
    }).catch((err) => {
      // A database that still has the old one-dispute-per-order constraint refuses a second dispute.
      if (isUniqueViolation(err)) throw conflict('ALREADY_DISPUTED', 'An issue was already raised and reviewed for this order');
      throw err;
    });
    pushNotifications(ctx.emit, [told]);
    res.json(await buyerOrder(o.id, req.user!.id));
  });

  r.post('/:id/review', auth.required, async (req, res) => {
    const body = z
      .object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(500).optional().default('') })
      .parse(req.body);
    // Reviews are public on the seller's profile: no phone numbers, UPI IDs, links or abuse (SECURITY-10).
    const comment = moderateText(body.comment, 500).text;
    await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, paramId(req));
      if (o.buyer_id !== req.user!.id) throw notFound('Order');
      if (!['delivered', 'completed'].includes(o.status)) throw badRequest('BAD_STATE', 'You can rate after delivery');
      const { rows } = await q.query(
        `INSERT INTO reviews (order_id, buyer_id, seller_id, rating, comment) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (order_id) DO NOTHING RETURNING order_id`,
        [o.id, req.user!.id, o.seller_id, body.rating, comment],
      );
      if (!rows[0]) throw conflict('ALREADY_RATED', 'You already rated this order');
      const transitMs = o.shipped_at && o.delivered_at ? new Date(o.delivered_at).getTime() - new Date(o.shipped_at).getTime() : 0;
      const counts = o.items_total_paise - (o.refunded_paise ?? 0) >= RATED_MIN_ITEMS_PAISE && transitMs >= RATED_MIN_TRANSIT_MS;
      if (counts) {
        await q.query('UPDATE sellers SET rating_sum = rating_sum + $2, rating_count = rating_count + 1 WHERE user_id = $1', [
          o.seller_id, body.rating,
        ]);
      }
    });
    res.json(await buyerOrder(paramId(req), req.user!.id));
  });

  return r;
}
