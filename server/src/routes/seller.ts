// Seller tools: apply, dashboard, shows + lots, live controls, fulfilment.
// Suspended sellers keep access to fulfilment (orders they were already paid for), but can't create
// shows or lots or go live. Every order change locks the order row and goes through the order state machine.
import { Router } from 'express';
import { z } from 'zod';
import { GSTIN_RE, MAX_SHIPPING_FEE_PAISE, TERMS_VERSION } from '../config.ts';
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/index.ts';
import { authMiddleware } from '../lib/auth.ts';
import { encryptField, sellerBankContext } from '../lib/crypto.ts';
import { assertNoContactInfo, containsContactInfo, moderateChat } from '../lib/moderation.ts';
import { badRequest, camel, CATEGORY_IDS, conflict, forbidden, HttpError, notFound, rupees, uid } from '../lib/util.ts';
import { acct, balance } from '../services/ledger.ts';
import { SHOW_STARTING_PUSH_MINUTES } from '../services/jobs.ts';
import { BANK_CHANGE, BANK_CHANGE_HOLD_HOURS, PAYOUT_HOLD_COLS } from '../services/moderation.ts';
import { createNotification, createNotifications, pushNotifications, type PendingNotification } from '../services/notifications.ts';
import { addStrike, rawSql, refundOrder, transitionOrder } from '../services/orders.ts';
import { showRecap } from '../services/recap.ts';
import { cancelScheduledShow, endShow, getOwnedShow, goLive, hostNote, liveBlockedUntilSql } from '../services/shows.ts';
import { addressSchema } from './me.ts';
import {
  lockOrder, maskedAddress, OPEN_ORDER_STATUSES, ORDER_STATUSES, orderFees, refundable, requireStatus, sellerAddressMaskedSql, statementNumber,
  uploadUrl,
} from './route-utils.ts';

const paise = z.number().int().min(0).max(10_000_000_00);
const LOT_TYPES = ['auction', 'sudden_death', 'buy_now'] as const;
type LotType = (typeof LOT_TYPES)[number];

const lotFields = {
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000),
  condition: z.string().trim().max(60),
  imageUrl: uploadUrl.nullable(),
  type: z.enum(LOT_TYPES),
  startPricePaise: paise.min(100, 'The starting price must be at least ₹1'),
  buyNowPricePaise: paise.min(100, 'The Buy Now price must be at least ₹1'),
  quantity: z.number().int().min(1).max(500),
  timerSeconds: z.number().int().min(5).max(300),
};
const lotCreateSchema = z.object({
  ...lotFields,
  description: lotFields.description.optional().default(''),
  condition: lotFields.condition.optional().default(''),
  imageUrl: lotFields.imageUrl.optional(),
  startPricePaise: lotFields.startPricePaise.optional(),
  buyNowPricePaise: lotFields.buyNowPricePaise.optional(),
  quantity: lotFields.quantity.optional().default(1),
  timerSeconds: lotFields.timerSeconds.optional().default(20),
});
/** Edits: every field optional and WITHOUT defaults, so fields left out keep their stored values (SECURITY-15). */
const lotPatchSchema = z.object(lotFields).partial().strict();
type LotInput = z.infer<typeof lotCreateSchema>;

interface LotDraft {
  type: LotType;
  startPricePaise?: number | null;
  buyNowPricePaise?: number | null;
  quantity: number;
}

/** The create rules, re-run on the merged lot for every edit, so an edit can't leave a lot without a valid price (FLOWS-5). */
function validateLot(l: LotDraft, quantitySold = 0) {
  if (l.type === 'buy_now') {
    if (!l.buyNowPricePaise || l.buyNowPricePaise < 100) throw badRequest('PRICE_REQUIRED', 'Set a Buy Now price of at least ₹1');
    if (l.quantity < quantitySold) throw badRequest('BAD_QUANTITY', `Stock can't go below the ${quantitySold} already sold`);
  } else if (!l.startPricePaise || l.startPricePaise < 100) {
    throw badRequest('PRICE_REQUIRED', 'Set a starting price of at least ₹1');
  }
}

/** Buy Now lots store no start price; auction lots are always quantity 1. */
function lotPrices(l: LotDraft) {
  const buyNow = l.type === 'buy_now';
  return {
    start: buyNow ? 0 : (l.startPricePaise as number),
    buyNow: buyNow ? (l.buyNowPricePaise as number) : null,
    quantity: buyNow ? l.quantity : 1,
  };
}

const isJoiner = (c: string) => c === '‌' || c === '‍';
const WHITESPACE = /\s/u;
const COMBINING_MARK = /^\p{M}$/u;
/** The character (a whole code point) that ends just before index `i` of `s`. */
function charBefore(s: string, i: number): string {
  const lo = s.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(i - 2, i);
  }
  return s.slice(i - 1, i);
}

/**
 * Trims a legal name in linear time (web/src/components/seller/LegalName.tsx has the same loop): leading whitespace and
 * joiners go; at the end whitespace goes, and so does a joiner unless it follows a combining mark (a Malayalam chillu
 * spelt virama + ZWJ). Runs of whitespace inside become one space.
 */
export function trimLegalName(raw: string): string {
  let start = 0;
  while (start < raw.length && (WHITESPACE.test(raw[start]) || isJoiner(raw[start]))) start++;
  const s = raw.slice(start);
  let end = s.length;
  while (end > 0) {
    const c = s[end - 1];
    if (WHITESPACE.test(c) || (isJoiner(c) && !(end > 1 && COMBINING_MARK.test(charBefore(s, end - 1))))) end--;
    else break;
  }
  return s.slice(0, end).replace(/\s+/g, ' ');
}

/**
 * The seller's legal name as on PAN / GST registration (a person or a business). Shown to buyers with the GSTIN and
 * the pickup city (E-Commerce Rules 2020), and printed on receipts and monthly statements.
 * Round 5 B2: ZWNJ / ZWJ (U+200C / U+200D) are allowed too. Indian-language keyboards insert them to pick a letter
 * form (Malayalam chillus, Devanagari half forms, Kannada and Telugu conjuncts), so names in those scripts need them.
 * Trimming: at the start a joiner means nothing and is dropped; at the end only one that does NOT follow a combining
 * mark is dropped. A final consonant + virama + ZWJ is an old-style Malayalam chillu (Arjun and Menon end in one), so
 * that joiner is part of the spelling printed on receipts and statements. A name of joiners alone is then empty.
 * Every other invisible or direction-changing character stays refused. The web's client-side check mirrors this.
 * Pre-launch audit: the raw text is capped BEFORE trimming, and the trim is a linear loop. The earlier end-anchored
 * regex was quadratic on a long run of spaces (a 200 KB name blocked the event loop for minutes).
 */
const LEGAL_NAME_RAW_MAX = 300;
const legalName = z
  .string({ error: 'Enter your legal name (as on PAN or GST registration)' })
  .max(LEGAL_NAME_RAW_MAX, 'Legal name: at most 120 characters')
  .transform(trimLegalName)
  .pipe(
    z
      .string()
      .min(2, 'Enter your legal name (as on PAN or GST registration)')
      .max(120, 'Legal name: at most 120 characters')
      .regex(/^[\p{L}\p{M}\d .,&'()\/\u200C\u200D-]+$/u, 'Legal name: letters, digits, spaces and . , & \' ( ) / - only'),
  );
const bankAccount = z.string().regex(/^\d{9,18}$/, 'Bank account number: 9-18 digits');
const bankAccountName = z.string().trim().min(2, 'Enter the account holder name as printed on the passbook').max(100);
const bankIfsc = z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Enter a valid IFSC');

const IST_OFFSET_MS = 330 * 60_000;
const istDateTime = (iso: string) => new Date(Date.parse(iso) + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
/** One CSV cell: quoted when needed, and text that a spreadsheet would run as a formula is defused. */
function csvCell(v: string) {
  const text = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const MAX_SCHEDULE_DAYS = 60;
/** A start time in the past would pin a show to the top of "Upcoming" forever (FLOWS-6). */
const startTime = (now: number) =>
  z
    .string()
    .datetime({ offset: true })
    .refine((s) => {
      const t = Date.parse(s);
      return t >= now - 5 * 60_000 && t <= now + MAX_SCHEDULE_DAYS * 86_400_000;
    }, `Pick a start time within the next ${MAX_SCHEDULE_DAYS} days`);
const showTitle = z.string().trim().min(3).max(100);
const showDescription = z.string().trim().max(1000);
const shippingFee = z.number().int().min(0).max(MAX_SHIPPING_FEE_PAISE, `Shipping can be at most ${rupees(MAX_SHIPPING_FEE_PAISE)}`);

/** Couriers sellers use in India. A known name is stored in this exact spelling, whatever the case typed. */
export const CARRIERS = [
  'Delhivery', 'India Post', 'Blue Dart', 'DTDC', 'Ekart', 'Xpressbees', 'Shadowfax', 'Ecom Express', 'Amazon Shipping',
  'Professional Couriers', 'Trackon', 'Gati', 'Shree Maruti', 'Smartr', 'Shiprocket', 'Speed Post',
] as const;
const carrierKey = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
const KNOWN_CARRIERS = new Map(CARRIERS.map((c) => [carrierKey(c), c]));
/**
 * The carrier is shown to the buyer, so it can't carry contact details (SECURITY-10): one of CARRIERS, or for a
 * courier not on the list a short name with letters only (no digits, no phone numbers, UPI IDs, links or app names).
 */
const carrier = z
  .string()
  .trim()
  .min(2, 'Pick the courier')
  .max(40)
  .transform((s) => KNOWN_CARRIERS.get(carrierKey(s)) ?? s.replace(/\s+/g, ' '))
  .refine(
    (s) => (KNOWN_CARRIERS.has(carrierKey(s)) || /^[\p{L} .&'()-]+$/u.test(s)) && !containsContactInfo(s),
    'Pick the courier from the list, or type just its name (letters only)',
  );
const trackingNumber = z
  .string()
  .max(60)
  .transform((s) => s.replace(/\s+/g, '').toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9-]{4,40}$/, 'Tracking number: 4-40 letters, digits or dashes'));
const shipmentSchema = z.object({ carrier, trackingNumber });

/** Why a seller cancels a paid order. The first two, before the ship-by deadline, carry no strike. */
const CANCEL_REASONS = ['out_of_stock', 'damaged_before_shipping', 'other'] as const;
const EXCUSED_CANCEL_REASONS = ['out_of_stock', 'damaged_before_shipping'] as const;
const CANCEL_REASON_WORDS: Record<(typeof CANCEL_REASONS)[number], string> = {
  out_of_stock: 'out of stock',
  damaged_before_shipping: 'damaged before shipping',
  other: 'other reason',
};

const istTime = (t: Date | string) =>
  new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** Seller-written text is public: no phone numbers, UPI IDs or links (deals stay on Boli). */
function assertShowText(s: { title?: string; description?: string }) {
  assertNoContactInfo(s.title, 'show title');
  assertNoContactInfo(s.description, 'show description');
}
function assertLotText(l: { title?: string; description?: string; condition?: string }) {
  assertNoContactInfo(l.title, 'item title');
  assertNoContactInfo(l.description, 'item description');
  assertNoContactInfo(l.condition, 'item condition');
}

/** Fulfilment waits for the show to end (orders keep collecting wins until then). */
function lockedSellerOrder(o: { seller_id: string; show_status: string }, sellerId: string) {
  if (o.seller_id !== sellerId) throw notFound('Order'); // someone else's: same answer as an unknown id (round 4 B7)
  if (o.show_status === 'live') throw badRequest('SHOW_LIVE', 'Orders can be handled after the show ends');
}

export function sellerRoutes(ctx: Ctx) {
  const r = Router();
  const auth = authMiddleware(ctx);
  /** Approved or suspended sellers: a suspension stops selling, not fulfilling orders already paid for. */
  const fulfilment = Router();
  fulfilment.use(auth.sellerFulfilment);
  /** Approved sellers only: shows, lots, going live. */
  const selling = Router();
  selling.use(auth.seller);

  // ---------------------------------------------------------------- onboarding
  r.post('/apply', auth.required, async (req, res) => {
    const body = z
      .object({
        storeName: z.string().trim().min(3).max(60),
        legalName,
        acceptedSellerTermsVersion: z.literal(TERMS_VERSION, {
          error: (iss) =>
            iss.input === undefined ? 'Accept the Seller Terms to apply' : 'The Seller Terms were updated: reload the page and accept the current version',
        }),
        bio: z.string().trim().max(500).optional().default(''),
        instagram: z.string().trim().max(100).optional().default(''),
        category: z.enum(CATEGORY_IDS),
        pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'Enter a valid PAN (e.g. ABCDE1234F)'),
        gstin: z.string().regex(GSTIN_RE, 'Enter a valid GSTIN').optional().or(z.literal('')),
        bankAccount,
        bankAccountName,
        bankIfsc,
        pickupAddress: addressSchema,
      })
      .parse(req.body);
    assertNoContactInfo(body.storeName, 'store name');
    assertNoContactInfo(body.legalName, 'legal name');
    assertNoContactInfo(body.bio, 'bio');
    const userId = req.user!.id;
    // The full account number is needed to pay the seller. It is stored encrypted (AES-256-GCM, bound to this
    // seller) and only an audited admin action can reveal it; screens show the last 4 digits.
    const bankEnc = encryptField(ctx.config.dataEncryptionKey, body.bankAccount, sellerBankContext(userId));
    await ctx.db.tx(async (q) => {
      // Round 5 B6: under the user's row lock, which account deletion takes too. A deletion that committed after
      // the auth check is seen here (no pending application for an anonymised account); one that comes later waits
      // for this application and then closes it with the rest of the seller account. A ban is re-checked the same way.
      const { rows: me } = await q.query<{ deleted_at: string | null; banned: boolean }>(
        'SELECT deleted_at, banned FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (!me[0] || me[0].deleted_at) throw new HttpError(401, 'UNAUTHENTICATED', 'Please log in');
      if (me[0].banned) throw new HttpError(403, 'BANNED', 'Your account is suspended');
      const { rows } = await q.query(
        `INSERT INTO sellers (user_id, store_name, bio, instagram, category, pan, gstin, bank_account_last4, bank_account_enc,
                              bank_account_name, bank_ifsc, pickup_address, commission_bps, legal_name, seller_terms_version,
                              seller_terms_accepted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,now())
         ON CONFLICT (user_id) DO UPDATE SET store_name=EXCLUDED.store_name, bio=EXCLUDED.bio, instagram=EXCLUDED.instagram,
           category=EXCLUDED.category, pan=EXCLUDED.pan, gstin=EXCLUDED.gstin, bank_account_last4=EXCLUDED.bank_account_last4,
           bank_account_enc=EXCLUDED.bank_account_enc, bank_account_name=EXCLUDED.bank_account_name, bank_ifsc=EXCLUDED.bank_ifsc,
           pickup_address=EXCLUDED.pickup_address, legal_name=EXCLUDED.legal_name, seller_terms_version=EXCLUDED.seller_terms_version,
           seller_terms_accepted_at=EXCLUDED.seller_terms_accepted_at, status='pending', review_note=NULL
         WHERE sellers.status = 'rejected'
         RETURNING status`,
        [userId, body.storeName, body.bio, body.instagram, body.category, body.pan, body.gstin || null, body.bankAccount.slice(-4),
          bankEnc, body.bankAccountName, body.bankIfsc, JSON.stringify(body.pickupAddress), ctx.config.fees.defaultCommissionBps,
          body.legalName, body.acceptedSellerTermsVersion],
      );
      if (!rows[0]) {
        const { rows: cur } = await q.query('SELECT status FROM sellers WHERE user_id = $1', [userId]);
        throw conflict('ALREADY_APPLIED', `Application already ${cur[0]?.status ?? 'submitted'}`);
      }
    });
    res.json({ status: 'pending' });
  });

  /** Dashboard: profile (never PAN or the bank account number), balances with the fee breakdown, payouts. */
  r.get('/me', auth.required, async (req, res) => {
    const userId = req.user!.id;
    const { rows } = await ctx.db.query(
      `SELECT s.user_id, s.store_name, s.legal_name, s.bio, s.instagram, s.category, s.gstin, s.bank_account_last4, s.bank_account_name,
              s.bank_ifsc, (s.bank_account_enc IS NOT NULL) AS has_full_bank, s.pickup_address, s.status, s.level, s.founding,
              s.commission_bps, s.rating_sum, s.rating_count,
              s.review_note, s.suspended_reason, s.shipping_fee_paise, s.created_at, s.approved_at, u.strikes,
              (SELECT COUNT(*)::int FROM strikes st
               WHERE st.user_id = s.user_id AND st.created_at > now() - ($2::int * interval '1 day')) AS recent_strikes,
              ${liveBlockedUntilSql('s.user_id')} AS live_blocked_until, ${PAYOUT_HOLD_COLS}
       FROM sellers s JOIN users u ON u.id = s.user_id WHERE s.user_id = $1`,
      [userId, ctx.config.rules.strikeWindowDays],
    );
    const s = rows[0];
    if (!s) return res.json({ status: 'none' });
    delete s.seller_status;
    delete s.banned;
    const payable = await balance(ctx.db, acct.seller(userId));
    const { rows: stats } = await ctx.db.query(
      `SELECT COALESCE(SUM(o.total_paise - o.refunded_paise) FILTER (WHERE o.status <> 'refunded'), 0)::float8 AS gmv,
              COUNT(*) FILTER (WHERE o.status IN ('paid','packed') AND sh.status <> 'live')::int AS to_ship,
              COUNT(*) FILTER (WHERE o.status IN ('paid','packed') AND sh.status = 'live')::int AS awaiting_show_end,
              COUNT(*) FILTER (WHERE o.status IN ('paid','packed') AND o.sla_flagged)::int AS late,
              COUNT(*) FILTER (WHERE o.status = 'disputed')::int AS disputes
       FROM orders o JOIN shows sh ON sh.id = o.show_id WHERE o.seller_id = $1`,
      [userId],
    );
    // Money in escrow, gross and after fees (what completion would pay out today).
    const { rows: open } = await ctx.db.query(
      `SELECT status, items_total_paise, total_paise, refunded_paise, commission_bps FROM orders
       WHERE seller_id = $1 AND status = ANY($2::text[])`,
      [userId, OPEN_ORDER_STATUSES],
    );
    const escrow = { gross: 0, commission: 0, gst: 0, tds: 0, net: 0 };
    for (const o of open) {
      const f = orderFees(o, ctx.config.fees);
      escrow.gross += refundable(o);
      escrow.commission += f.commission;
      escrow.gst += f.gst;
      escrow.tds += f.tds;
      escrow.net += f.sellerNet;
    }
    const { rows: payouts } = await ctx.db.query(
      'SELECT id, amount_paise, reference, created_at FROM payouts WHERE seller_id = $1 ORDER BY created_at DESC LIMIT 20',
      [userId],
    );
    res.json({
      ...camel(s),
      ...camel(stats[0]),
      payable,
      inEscrow: escrow.gross,
      inEscrowNet: escrow.net,
      escrowFees: { commission: escrow.commission, gst: escrow.gst, tds: escrow.tds },
      fees: { commissionBps: s.commission_bps, gstOnCommissionBps: ctx.config.fees.gstOnCommissionBps, tdsBps: ctx.config.fees.tdsBps },
      defaultShippingFeePaise: s.shipping_fee_paise ?? ctx.config.fees.shippingFeePaise,
      payouts: camel(payouts),
    });
  });

  /**
   * Changes the payout bank account (SELLER_ADMIN_UX-2), e.g. a seller who applied before full numbers were
   * stored, or who moved banks. Re-encrypts the number; payouts are then held for BANK_CHANGE_HOLD_HOURS
   * (account-takeover protection), the change is in the audit log for admins and the seller is notified.
   */
  r.put('/bank', auth.required, async (req, res) => {
    const body = z.object({ bankAccount, bankAccountName, bankIfsc }).strict().parse(req.body ?? {});
    const userId = req.user!.id;
    const bankEnc = encryptField(ctx.config.dataEncryptionKey, body.bankAccount, sellerBankContext(userId));
    const out = await ctx.db.tx(async (q) => {
      const { rows } = await q.query('SELECT status, bank_account_last4, bank_ifsc FROM sellers WHERE user_id = $1 FOR UPDATE', [userId]);
      const before = rows[0];
      if (!before) throw notFound('Seller account');
      if (before.status === 'rejected') throw conflict('STATE_CHANGED', 'Apply again with your new bank details');
      const last4 = body.bankAccount.slice(-4);
      await q.query(
        `UPDATE sellers SET bank_account_enc = $2, bank_account_last4 = $3, bank_account_name = $4, bank_ifsc = $5 WHERE user_id = $1`,
        [userId, bankEnc, last4, body.bankAccountName, body.bankIfsc],
      );
      // The audit row is the bank-change record the payout hold reads (services/moderation.ts).
      await ctx.audit(userId, BANK_CHANGE, 'seller', userId, {
        before: { last4: before.bank_account_last4, ifsc: before.bank_ifsc },
        after: { last4, ifsc: body.bankIfsc },
      }, q);
      const told = await createNotification(q, userId, {
        kind: 'bank_changed',
        title: `Payout account changed to ••••${last4}`,
        body: `Payouts are paused for ${BANK_CHANGE_HOLD_HOURS} hours as a safety check. If you didn't make this change, contact Boli support now.`,
        link: '/seller',
      });
      const { rows: hold } = await q.query<{ until: Date }>(`SELECT now() + interval '${BANK_CHANGE_HOLD_HOURS} hours' AS until`);
      return { told, last4, holdUntil: new Date(hold[0].until).toISOString() };
    });
    pushNotifications(ctx.emit, [out.told]);
    res.json({ ok: true, bankAccountLast4: out.last4, bankIfsc: body.bankIfsc, bankAccountName: body.bankAccountName, payoutHoldUntil: out.holdUntil });
  });

  /**
   * Monthly statement (round 3, contract 6; SELLER_ADMIN_UX-12): the seller's orders whose escrow was released
   * (order completed) in that India-time month, with commission, 18% GST on it, TDS (s.194-O) and the net payout;
   * a "tax invoice for platform services" is drawn from the totals and the platform block (GSTIN omitted when
   * COMPANY_GSTIN is unset). ?month=YYYY-MM (default: this IST month; a future month is a 400);
   * ?format=csv downloads the order lines as a spreadsheet.
   */
  fulfilment.get('/statements', async (req, res) => {
    const currentMonth = new Date(ctx.clock() + IST_OFFSET_MS).toISOString().slice(0, 7);
    const query = z
      .object({
        month: z
          .string()
          // 20YY only: year 0000 is not a date in Postgres (it was a 500), and nothing predates the platform anyway.
          .regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'month: YYYY-MM')
          .refine((m) => m <= currentMonth, 'Statements are available up to the current month')
          .optional(),
        format: z.enum(['json', 'csv']).optional().default('json'),
      })
      .parse(req.query);
    const month = query.month ?? currentMonth;
    // The queries take the month's first day and convert its IST midnight with AT TIME ZONE, so Postgres and PGlite
    // agree on the boundaries.
    const firstDay = `${month}-01`;
    const inMonth = (col: string) =>
      `${col} >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata') AND ${col} < (($2::date + interval '1 month') AT TIME ZONE 'Asia/Kolkata')`;
    const sellerId = req.user!.id;
    const { rows: me } = await ctx.db.query('SELECT store_name, legal_name, gstin, pan, seller_no FROM sellers WHERE user_id = $1', [sellerId]);
    if (!me[0]) throw notFound('Seller account');
    const { rows: orders } = await ctx.db.query(
      `SELECT o.id, o.completed_at, sh.title AS show_title, o.status, o.items_total_paise, o.shipping_paise, o.total_paise,
              o.refunded_paise, o.commission_bps, o.commission_paise, o.gst_paise, o.tds_paise, o.seller_net_paise
       FROM orders o JOIN shows sh ON sh.id = o.show_id
       WHERE o.seller_id = $1 AND o.status = 'completed' AND ${inMonth('o.completed_at')}
       ORDER BY o.completed_at, o.id`,
      [sellerId, firstDay],
    );
    const { rows: refunds } = await ctx.db.query<{ n: number; paise: number }>(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(total_paise), 0)::float8 AS paise FROM orders
       WHERE seller_id = $1 AND status = 'refunded' AND ${inMonth('refunded_at')}`,
      [sellerId, firstDay],
    );
    const { rows: payouts } = await ctx.db.query(
      `SELECT id, amount_paise, reference, created_at FROM payouts
       WHERE seller_id = $1 AND ${inMonth('created_at')} ORDER BY created_at`,
      [sellerId, firstDay],
    );
    const lines = orders.map((o) => {
      const f = orderFees(o, ctx.config.fees);
      return {
        orderId: o.id as string,
        completedAt: new Date(o.completed_at).toISOString(),
        showTitle: o.show_title as string,
        itemsTotalPaise: o.items_total_paise as number,
        shippingPaise: o.shipping_paise as number,
        refundedPaise: (o.refunded_paise ?? 0) as number,
        grossPaise: refundable(o),
        commissionPaise: f.commission,
        gstPaise: f.gst,
        tdsPaise: f.tds,
        sellerNetPaise: f.sellerNet,
      };
    });
    const sum = (k: keyof (typeof lines)[number]) => lines.reduce((a, l) => a + (l[k] as number), 0);
    const totals = {
      itemsTotalPaise: sum('itemsTotalPaise'),
      shippingPaise: sum('shippingPaise'),
      refundedPaise: sum('refundedPaise'),
      commissionPaise: sum('commissionPaise'),
      gstPaise: sum('gstPaise'),
      tdsPaise: sum('tdsPaise'),
      sellerNetPaise: sum('sellerNetPaise'),
      orderCount: lines.length,
    };
    if (query.format === 'csv') {
      const r2 = (p: number) => (p / 100).toFixed(2);
      const header = ['Order', 'Completed (IST)', 'Show', 'Items (INR)', 'Shipping (INR)', 'Refunded (INR)', 'Gross (INR)',
        'Commission (INR)', 'GST on commission (INR)', 'TDS (INR)', 'Net payout (INR)'];
      const rows = lines.map((l) => [l.orderId, istDateTime(l.completedAt), l.showTitle, r2(l.itemsTotalPaise), r2(l.shippingPaise),
        r2(l.refundedPaise), r2(l.grossPaise), r2(l.commissionPaise), r2(l.gstPaise), r2(l.tdsPaise), r2(l.sellerNetPaise)]);
      rows.push(['TOTAL', '', `${totals.orderCount} orders`, r2(totals.itemsTotalPaise), r2(totals.shippingPaise), r2(totals.refundedPaise),
        r2(sum('grossPaise')), r2(totals.commissionPaise), r2(totals.gstPaise), r2(totals.tdsPaise), r2(totals.sellerNetPaise)]);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="boli-statement-${month}.csv"`);
      return res.send([header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n');
    }
    const platform = ctx.config.platform;
    const pan = String(me[0].pan ?? '');
    res.json({
      month,
      statementNumber: statementNumber(month, me[0].seller_no),
      seller: {
        legalName: me[0].legal_name || me[0].store_name,
        storeName: me[0].store_name,
        gstin: me[0].gstin || null,
        // Enough for the seller to recognise it on paper, never the full PAN.
        panMasked: pan.length >= 6 ? `${pan.slice(0, 5)}${'*'.repeat(pan.length - 6)}${pan.slice(-1)}` : '*'.repeat(pan.length),
      },
      platform: { companyLegalName: platform.companyLegalName, companyAddress: platform.companyAddress, gstin: platform.gstin },
      rates: { gstOnCommissionBps: ctx.config.fees.gstOnCommissionBps, tdsBps: ctx.config.fees.tdsBps },
      orders: lines.map(({ orderId, completedAt, itemsTotalPaise, shippingPaise, refundedPaise, commissionPaise, gstPaise, tdsPaise, sellerNetPaise }) => ({
        orderId, completedAt, itemsTotalPaise, shippingPaise, refundedPaise, commissionPaise, gstPaise, tdsPaise, sellerNetPaise,
      })),
      totals: {
        ...totals,
        // The dashboard card reads these two: payouts made and orders refunded in the month.
        payoutsPaise: payouts.reduce((a, p) => a + p.amount_paise, 0),
        refundedOrders: refunds[0].n,
        refundedOrdersPaise: refunds[0].paise,
      },
      // The month's payouts (round 4 B3 dropped the round-2 keys totals.orders/itemsPaise/grossPaise/netPaise, lines,
      // from and to).
      payouts: camel(payouts),
    });
  });

  /**
   * Seller settings: the default shipping fee for new shows (null = platform default; approved sellers only), and
   * (round 4 B2) the legal name of a seller who applied before round 3: accepted once, while none is on file, with the
   * same rules as the application; after that 409 LEGAL_NAME_LOCKED (it is on receipts and statements already issued,
   * so support changes it). A suspended seller may add it too: their statements carry it. Audited.
   */
  fulfilment.patch('/me', async (req, res) => {
    const body = z.object({ shippingFeePaise: shippingFee.nullable(), legalName }).partial().strict().parse(req.body ?? {});
    const userId = req.user!.id;
    if (body.shippingFeePaise !== undefined && req.user!.sellerStatus !== 'approved') throw forbidden('Approved sellers only');
    if (body.legalName !== undefined) assertNoContactInfo(body.legalName, 'legal name');
    const row = await ctx.db.tx(async (q) => {
      if (body.legalName !== undefined) {
        // Guarded: two tabs racing both see "not on file", only one write wins.
        const { rows: set } = await q.query(
          `UPDATE sellers SET legal_name = $2 WHERE user_id = $1 AND (legal_name IS NULL OR btrim(legal_name) = '') RETURNING user_id`,
          [userId, body.legalName],
        );
        if (!set[0]) throw conflict('LEGAL_NAME_LOCKED', 'Your legal name is on file. Contact support to change it.');
        await ctx.audit(userId, 'seller.legal_name', 'seller', userId, { legalName: body.legalName }, q);
      }
      if (body.shippingFeePaise !== undefined) {
        await q.query('UPDATE sellers SET shipping_fee_paise = $2 WHERE user_id = $1', [userId, body.shippingFeePaise]);
      }
      const { rows } = await q.query('SELECT shipping_fee_paise, legal_name FROM sellers WHERE user_id = $1', [userId]);
      return rows[0];
    });
    res.json({
      shippingFeePaise: row.shipping_fee_paise,
      defaultShippingFeePaise: row.shipping_fee_paise ?? ctx.config.fees.shippingFeePaise,
      legalName: row.legal_name ?? null,
    });
  });

  // ---------------------------------------------------------------- shows
  fulfilment.get('/shows', async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT sh.*, (SELECT COUNT(*)::int FROM lots WHERE show_id = sh.id AND status <> 'cancelled') AS lot_count,
              (SELECT COALESCE(SUM(total_paise - refunded_paise),0)::float8 FROM orders WHERE show_id = sh.id AND status <> 'refunded') AS gmv
       FROM shows sh WHERE seller_id = $1
       ORDER BY (status = 'live') DESC, (status = 'scheduled') DESC,
                CASE WHEN status = 'scheduled' THEN scheduled_at END ASC, COALESCE(ended_at, scheduled_at) DESC`,
      [req.user!.id],
    );
    res.json(camel(rows));
  });

  selling.post('/shows', async (req, res) => {
    const body = z
      .object({
        title: showTitle,
        description: showDescription.optional().default(''),
        category: z.enum(CATEGORY_IDS),
        thumbnailUrl: uploadUrl.nullable().optional(),
        scheduledAt: startTime(ctx.clock()),
        shippingFeePaise: shippingFee.optional(),
      })
      .parse(req.body);
    assertShowText(body);
    const { rows: s } = await ctx.db.query('SELECT shipping_fee_paise FROM sellers WHERE user_id = $1', [req.user!.id]);
    const id = uid();
    await ctx.db.query(
      `INSERT INTO shows (id, seller_id, title, description, category, thumbnail_url, scheduled_at, shipping_fee_paise)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, req.user!.id, body.title, body.description, body.category, body.thumbnailUrl ?? null, body.scheduledAt,
        body.shippingFeePaise ?? s[0]?.shipping_fee_paise ?? ctx.config.fees.shippingFeePaise],
    );
    res.json({ id });
  });

  fulfilment.get('/shows/:id', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    const { rows: lots } = await ctx.db.query(
      `SELECT l.*, w.handle AS winner_handle FROM lots l LEFT JOIN users w ON w.id = l.winner_id
       WHERE l.show_id = $1 ORDER BY l.position`,
      [show.id],
    );
    const { rows: orders } = await ctx.db.query(
      `SELECT status, items_total_paise, total_paise, refunded_paise, commission_bps, commission_paise, gst_paise, tds_paise,
              seller_net_paise
       FROM orders WHERE show_id = $1`,
      [show.id],
    );
    // Per-show summary: GMV and the fees on it (stored for completed orders, estimated for open ones).
    const summary = { gmv: 0, refunded: 0, orders: 0, commission: 0, gst: 0, tds: 0, sellerNet: 0 };
    for (const o of orders) {
      summary.refunded += o.status === 'refunded' ? o.total_paise : o.refunded_paise ?? 0;
      if (o.status === 'refunded') continue;
      const f = orderFees(o, ctx.config.fees);
      summary.orders += 1;
      summary.gmv += refundable(o);
      summary.commission += f.commission;
      summary.gst += f.gst;
      summary.tds += f.tds;
      summary.sellerNet += f.sellerNet;
    }
    res.json({
      ...camel(show),
      lots: camel(lots),
      gmv: summary.gmv,
      buyers: summary.orders,
      summary,
      // Round 6: audience, sell-through, bidding and buyers, once the show has ended.
      recap: show.status === 'ended' ? await showRecap(ctx.db, show, lots) : null,
      viewers: ctx.viewerCount(show.id),
      activeLot: ctx.engine.activeLot(show.id),
    });
  });

  /** Locks a show of this seller for the rest of the transaction. */
  async function lockOwnedShow(q: Queryable, sellerId: string, showId: string) {
    const { rows } = await q.query('SELECT * FROM shows WHERE id = $1 FOR UPDATE', [showId]);
    const show = rows[0];
    if (!show) throw notFound('Show');
    if (show.seller_id !== sellerId) throw notFound('Show');
    return show;
  }

  const requireScheduled = (show: { status: string }, rule: string) => {
    if (show.status !== 'scheduled') {
      throw new HttpError(409, 'STATE_CHANGED', `${rule} (this one is ${show.status}).`, { status: show.status });
    }
  };

  /** Edit or reschedule an upcoming show; followers and "Remind me" holders hear about a new time. */
  selling.patch('/shows/:id', async (req, res) => {
    const body = z
      .object({
        title: showTitle,
        description: showDescription,
        thumbnailUrl: uploadUrl.nullable(),
        scheduledAt: startTime(ctx.clock()),
        shippingFeePaise: shippingFee,
      })
      .partial()
      .strict()
      .parse(req.body ?? {});
    assertShowText(body);
    const out = await ctx.db.tx(async (q) => {
      const show = await lockOwnedShow(q, req.user!.id, req.params.id);
      requireScheduled(show, 'Only upcoming shows can be edited');
      const { rows } = await q.query(
        `UPDATE shows SET title = COALESCE($2, title), description = COALESCE($3, description),
           thumbnail_url = CASE WHEN $4::boolean THEN $5 ELSE thumbnail_url END,
           scheduled_at = COALESCE($6::timestamptz, scheduled_at), shipping_fee_paise = COALESCE($7::int, shipping_fee_paise)
         WHERE id = $1 AND status = 'scheduled' RETURNING *`,
        [show.id, body.title ?? null, body.description ?? null, body.thumbnailUrl !== undefined, body.thumbnailUrl ?? null,
          body.scheduledAt ?? null, body.shippingFeePaise ?? null],
      );
      const updated = rows[0];
      let told: PendingNotification[] = [];
      const movedMs = Math.abs(new Date(updated.scheduled_at).getTime() - new Date(show.scheduled_at).getTime());
      if (movedMs >= SHOW_STARTING_PUSH_MINUTES * 60_000) {
        // The "starts in 15 minutes" push already sent was about the old time: send it again before the new one.
        // (A smaller nudge keeps it, so nobody gets the same reminder twice within minutes.)
        await q.query('DELETE FROM show_push_sent WHERE show_id = $1', [show.id]);
      }
      if (movedMs >= 60_000) {
        // Followers and everyone who tapped "Remind me" hear about the new time.
        const { rows: audience } = await q.query<{ user_id: string }>(
          `SELECT follower_id AS user_id FROM follows WHERE seller_id = $1
           UNION SELECT user_id FROM show_reminders WHERE show_id = $2`,
          [show.seller_id, show.id],
        );
        const { rows: seller } = await q.query('SELECT store_name FROM sellers WHERE user_id = $1', [show.seller_id]);
        told = await createNotifications(q, audience.map((a) => a.user_id).filter((id) => id !== show.seller_id), {
          kind: 'show_rescheduled',
          title: `${seller[0]?.store_name ?? 'A show'} moved "${updated.title}"`,
          body: `It now starts ${istTime(updated.scheduled_at)}.`,
          link: `/show/${updated.id}`,
        });
      }
      return { show: updated, told };
    });
    pushNotifications(ctx.emit, out.told);
    res.json(camel(out.show));
  });

  /** Cancels an upcoming show: reminder holders are told and open show pages hear show:status (FLOWS-9). */
  selling.post('/shows/:id/cancel', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    requireScheduled(show, 'Only upcoming shows can be cancelled');
    const { rows: s } = await ctx.db.query('SELECT store_name FROM sellers WHERE user_id = $1', [show.seller_id]);
    const why = `${s[0]?.store_name ?? 'The seller'} cancelled this show. Follow them to hear about the next one.`;
    if (!(await cancelScheduledShow(ctx, show.id, why))) {
      const { rows } = await ctx.db.query('SELECT status FROM shows WHERE id = $1', [show.id]);
      requireScheduled({ status: rows[0]?.status ?? 'gone' }, 'Only upcoming shows can be cancelled');
    }
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- lots
  /** Locks a lot of this seller for the rest of the transaction. */
  async function lockOwnedLot(q: Queryable, sellerId: string, lotId: string) {
    const { rows } = await q.query(
      `SELECT l.*, s.seller_id, s.status AS show_status FROM lots l JOIN shows s ON s.id = l.show_id WHERE l.id = $1 FOR UPDATE OF l`,
      [lotId],
    );
    const lot = rows[0];
    if (!lot) throw notFound('Lot');
    if (lot.seller_id !== sellerId) throw notFound('Lot');
    return lot;
  }

  /** Appends a lot to a show's run sheet, refusing if the show ended in the meantime. Returns the show status it saw. */
  async function insertLot(q: Queryable, showId: string, l: LotInput, relistedFrom: string | null = null) {
    const { rows: show } = await q.query('SELECT status FROM shows WHERE id = $1 FOR SHARE', [showId]);
    if (!show[0] || !['scheduled', 'live'].includes(show[0].status)) {
      throw new HttpError(409, 'STATE_CHANGED', 'This show has ended; items can no longer be added', { status: show[0]?.status });
    }
    const id = uid();
    const p = lotPrices(l);
    await q.query(
      `INSERT INTO lots (id, show_id, position, title, description, condition, image_url, type, start_price_paise,
                         buy_now_price_paise, quantity, timer_seconds, relisted_from)
       SELECT $1::text, $2::text, COALESCE(MAX(position), 0) + 1, $3::text, $4::text, $5::text, $6::text, $7::text, $8::int,
              $9::int, $10::int, $11::int, $12::text
       FROM lots WHERE show_id = $2`,
      [id, showId, l.title, l.description, l.condition, l.imageUrl ?? null, l.type, p.start, p.buyNow, p.quantity,
        l.timerSeconds, relistedFrom],
    );
    return { id, live: show[0].status === 'live' };
  }

  const lotsChanged = (showId: string) => ctx.emit.toShow(showId, 'lots:changed', { showId });

  /**
   * Adds a lot. With startNow during a live show ("Quick lot") it starts right away; the start is checked before
   * anything is inserted and a failed start removes the lot again, so a retry never leaves a duplicate (SELLER_ADMIN_UX-8).
   */
  selling.post('/shows/:id/lots', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    const input = lotCreateSchema.parse(req.body);
    assertLotText(input);
    validateLot(input);
    const startNow = req.body?.startNow === true && show.status === 'live' && input.type !== 'buy_now';
    if (startNow && ctx.engine.hasActiveLot(show.id)) {
      throw badRequest('LOT_ACTIVE', 'Another lot is still running. Queue this one, or start it when the current auction ends.');
    }
    const { id, live } = await ctx.db.tx((q) => insertLot(q, show.id, input));
    let activeLot = null;
    if (startNow) {
      try {
        activeLot = await ctx.engine.startLot(req.user!.id, id, { timerSeconds: input.timerSeconds });
      } catch (err) {
        await ctx.db.query(`UPDATE lots SET status = 'cancelled' WHERE id = $1 AND status = 'pending'`, [id]);
        throw err;
      }
    }
    if (live) lotsChanged(show.id);
    res.json(activeLot ? { id, activeLot } : { id });
  });

  /**
   * Partial edit of a lot that hasn't run yet, before or during the show. Once Buy Now units have sold,
   * only the price (for future sales) and the stock (not below what sold) can change.
   */
  selling.patch('/lots/:id', async (req, res) => {
    const patch = lotPatchSchema.parse(req.body ?? {});
    if (!Object.keys(patch).length) throw badRequest('NOTHING_TO_CHANGE', 'Nothing to change');
    assertLotText(patch);
    const out = await ctx.db.tx(async (q) => {
      const lot = await lockOwnedLot(q, req.user!.id, req.params.id);
      if (!['scheduled', 'live'].includes(lot.show_status)) {
        throw conflict('STATE_CHANGED', 'Items can be edited only before or during the show');
      }
      const editable = lot.status === 'pending' || (lot.type === 'buy_now' && lot.status === 'sold_out');
      if (!editable) {
        const msg = lot.status === 'live' ? 'This lot is running; edit it after the auction ends' : `This lot is ${lot.status} and can't be edited`;
        throw new HttpError(409, 'STATE_CHANGED', msg, { status: lot.status });
      }
      const sold: number = lot.quantity_sold;
      if (sold > 0 && Object.keys(patch).some((k) => k !== 'buyNowPricePaise' && k !== 'quantity')) {
        throw badRequest('LOT_HAS_SALES', 'Some units already sold: only the price and the stock can change now');
      }
      const merged = {
        title: patch.title ?? lot.title,
        description: patch.description ?? lot.description,
        condition: patch.condition ?? lot.condition,
        imageUrl: patch.imageUrl !== undefined ? patch.imageUrl : lot.image_url,
        type: patch.type ?? (lot.type as LotType),
        startPricePaise: patch.startPricePaise ?? lot.start_price_paise,
        buyNowPricePaise: patch.buyNowPricePaise ?? lot.buy_now_price_paise,
        quantity: patch.quantity ?? lot.quantity,
        timerSeconds: patch.timerSeconds ?? lot.timer_seconds,
      };
      validateLot(merged, sold);
      const p = lotPrices(merged);
      const nextStatus = merged.type === 'buy_now' && p.quantity <= sold ? 'sold_out' : 'pending';
      const { rows } = await q.query(
        `UPDATE lots SET title = $3, description = $4, condition = $5, image_url = $6, type = $7, start_price_paise = $8,
           buy_now_price_paise = $9, quantity = $10, timer_seconds = $11, status = $12
         WHERE id = $1 AND status = $2 RETURNING *`,
        [lot.id, lot.status, merged.title, merged.description, merged.condition, merged.imageUrl ?? null, merged.type, p.start,
          p.buyNow, p.quantity, merged.timerSeconds, nextStatus],
      );
      if (!rows[0]) throw conflict('STATE_CHANGED', 'This lot changed while you were editing. Refresh and try again.');
      return { lot: rows[0], showStatus: lot.show_status as string };
    });
    if (out.showStatus === 'live') {
      lotsChanged(out.lot.show_id);
      if (out.lot.type === 'buy_now') {
        ctx.emit.toShow(out.lot.show_id, 'buynow:update', {
          showId: out.lot.show_id, lotId: out.lot.id, remaining: out.lot.quantity - out.lot.quantity_sold,
        });
      }
    }
    res.json(camel(out.lot));
  });

  /** Removes a lot: one that hasn't sold is cancelled; a Buy Now listing with sales is withdrawn (stops selling). */
  selling.delete('/lots/:id', async (req, res) => {
    const out = await ctx.db.tx(async (q) => {
      const lot = await lockOwnedLot(q, req.user!.id, req.params.id);
      let next: string;
      if ((lot.status === 'pending' && lot.quantity_sold === 0) || lot.status === 'unsold') next = 'cancelled';
      else if (lot.type === 'buy_now' && lot.status === 'pending') next = 'withdrawn';
      else {
        const msg = lot.status === 'live' ? 'This lot is running; it can be removed after the auction ends' : `This lot is ${lot.status} and can't be removed`;
        throw new HttpError(409, 'STATE_CHANGED', msg, { status: lot.status });
      }
      const { rows } = await q.query('UPDATE lots SET status = $3 WHERE id = $1 AND status = $2 RETURNING id', [lot.id, lot.status, next]);
      if (!rows[0]) throw conflict('STATE_CHANGED', 'This lot changed in the meantime. Refresh and try again.');
      return { showId: lot.show_id as string, showStatus: lot.show_status as string, type: lot.type as string, status: next };
    });
    if (out.showStatus === 'live') {
      lotsChanged(out.showId);
      if (out.type === 'buy_now') ctx.emit.toShow(out.showId, 'buynow:update', { showId: out.showId, lotId: req.params.id, remaining: 0 });
    }
    res.json({ ok: true, status: out.status });
  });

  selling.post('/shows/:id/reorder', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    const ids = z.array(z.string().max(64)).max(500).parse(req.body?.lotIds);
    await ctx.db.tx(async (q) => {
      for (let i = 0; i < ids.length; i++) {
        await q.query('UPDATE lots SET position = $3 WHERE id = $1 AND show_id = $2', [ids[i], show.id, i + 1]);
      }
    });
    if (show.status === 'live') lotsChanged(show.id);
    res.json({ ok: true });
  });

  /**
   * Puts an item that didn't sell (unsold, removed, failed settlement, a withdrawn Buy Now listing, or one left
   * over from an ended show) back on a run sheet as a new pending lot: the same live/upcoming show, or `showId`.
   */
  selling.post('/lots/:id/relist', async (req, res) => {
    const body = z
      .object({ startPricePaise: lotFields.startPricePaise.optional(), showId: z.string().max(64).optional() })
      .strict()
      .parse(req.body ?? {});
    const out = await ctx.db.tx(async (q) => {
      const src = await lockOwnedLot(q, req.user!.id, req.params.id);
      const leftOver = src.status === 'pending' && ['ended', 'cancelled'].includes(src.show_status);
      if (!['unsold', 'cancelled', 'settlement_failed', 'withdrawn'].includes(src.status) && !leftOver) {
        throw new HttpError(409, 'STATE_CHANGED', `This lot is ${src.status}; only items that didn't sell can be relisted`, { status: src.status });
      }
      const { rows: copies } = await q.query(`SELECT 1 FROM lots WHERE relisted_from = $1 AND status <> 'cancelled' LIMIT 1`, [src.id]);
      if (copies[0]) throw conflict('ALREADY_RELISTED', 'This item is already relisted. Relist the newest copy instead.');
      const targetId = body.showId ?? src.show_id;
      const { rows: target } = await q.query('SELECT seller_id, status FROM shows WHERE id = $1', [targetId]);
      if (!target[0]) throw notFound('Show');
      if (target[0].seller_id !== req.user!.id) throw notFound('Show');
      if (!['scheduled', 'live'].includes(target[0].status)) {
        throw conflict('PICK_SHOW', body.showId ? 'That show is over. Pick an upcoming show.' : 'This show is over. Pick an upcoming show to relist the item into.');
      }
      const remaining = src.quantity - src.quantity_sold;
      if (src.type === 'buy_now') {
        if (body.startPricePaise !== undefined) throw badRequest('VALIDATION', 'A Buy Now item keeps its price; edit it after relisting');
        if (remaining < 1) throw conflict('NOTHING_LEFT', 'Every unit of this item has sold');
      }
      const input: LotInput = {
        title: src.title,
        description: src.description,
        condition: src.condition,
        imageUrl: src.image_url,
        type: src.type,
        startPricePaise: body.startPricePaise ?? src.start_price_paise,
        buyNowPricePaise: src.buy_now_price_paise ?? undefined,
        quantity: src.type === 'buy_now' ? remaining : 1,
        timerSeconds: src.timer_seconds,
      };
      validateLot(input);
      const { id, live } = await insertLot(q, targetId, input, src.id);
      // A left-over lot moves to the new run sheet instead of being duplicated.
      if (leftOver) await q.query(`UPDATE lots SET status = 'cancelled' WHERE id = $1 AND status = 'pending'`, [src.id]);
      return { id, showId: targetId, live };
    });
    if (out.live) lotsChanged(out.showId);
    res.json({ id: out.id, showId: out.showId });
  });

  // ---------------------------------------------------------------- live controls
  selling.post('/shows/:id/go-live', async (req, res) => {
    res.json(camel(await goLive(ctx, req.user!.id, req.params.id)));
  });

  // Allowed while suspended too: a seller must always be able to close their own show.
  fulfilment.post('/shows/:id/end', async (req, res) => {
    await endShow(ctx, req.user!.id, req.params.id);
    res.json({ ok: true });
  });

  /** Start overrides: timer, type, and (wave 2 E) a start price for this run, e.g. "start at ₹50" from the Studio. */
  const startOpts = z
    .object({
      timerSeconds: z.number().int().min(5).max(300).optional(),
      type: z.enum(['auction', 'sudden_death']).optional(),
      startPricePaise: lotFields.startPricePaise.optional(),
    })
    .strict();

  selling.post('/lots/:id/start', async (req, res) => {
    res.json(await ctx.engine.startLot(req.user!.id, req.params.id, startOpts.parse(req.body ?? {})));
  });

  /**
   * Undo start (wave 2 E): pulls a running lot that has no bids yet back onto the run sheet (pending, with its
   * listed start price). Viewers get lot:ended { result: 'withdrawn' }; HAS_BIDS once anyone has bid.
   */
  selling.post('/lots/:id/undo-start', async (req, res) => {
    const ended = await ctx.engine.cancelUnbidLot(req.user!.id, req.params.id);
    lotsChanged(ended.showId);
    res.json({ ok: true, lotId: ended.lotId, showId: ended.showId, status: 'pending' });
  });

  /** One tap: start the next auction lot of the run sheet (its own timer and type unless overridden). */
  selling.post('/shows/:id/start-next', async (req, res) => {
    const opts = startOpts.parse(req.body ?? {});
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    if (show.status !== 'live') throw badRequest('SHOW_NOT_LIVE', 'Go live before starting an auction');
    if (ctx.engine.hasActiveLot(show.id)) throw badRequest('LOT_ACTIVE', 'Another lot is still running');
    const { rows } = await ctx.db.query(
      `SELECT id FROM lots WHERE show_id = $1 AND status = 'pending' AND type <> 'buy_now' ORDER BY position, created_at LIMIT 1`,
      [show.id],
    );
    if (!rows[0]) throw badRequest('NO_MORE_LOTS', 'Nothing left to auction. Add a lot or end the show.');
    res.json(await ctx.engine.startLot(req.user!.id, rows[0].id, opts));
  });

  selling.post('/shows/:id/pin', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    // Same filter as chat: no phone numbers, UPI ids or links in the most visible text of the show.
    const text = moderateChat(z.string().max(200).parse(req.body?.text ?? '')).text;
    await ctx.db.query('UPDATE shows SET pinned_message = $2 WHERE id = $1', [show.id, text || null]);
    ctx.emit.toShow(show.id, 'show:pinned', { showId: show.id, text: text || null });
    res.json({ ok: true, text: text || null });
  });

  /**
   * Mutes a viewer in this show's chat. The confirmation is a system line only the host sees: muting is never
   * announced to the room, so a wrong mute isn't public (SELLER_ADMIN_UX-3).
   */
  selling.post('/shows/:id/mute', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    const userId = z.string().min(1).max(64).parse(req.body?.userId);
    if (userId === req.user!.id) throw badRequest('SELF', "You can't mute yourself");
    const { rows } = await ctx.db.query('SELECT handle FROM users WHERE id = $1', [userId]);
    if (!rows[0]) throw notFound('User');
    await ctx.db.query('INSERT INTO show_mutes (show_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [show.id, userId]);
    hostNote(ctx, req.user!.id, show.id, `@${rows[0].handle} is muted. Only you can see this.`);
    res.json({ ok: true, userId, handle: rows[0].handle });
  });

  /**
   * Viewers muted in this show, so the host can undo a mute. Handles only: a seller can mute any user id (ids are
   * public in chat and bid events), so the viewer's real name here would leak it for anyone (round 3 PII sweep).
   */
  selling.get('/shows/:id/mutes', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    const { rows } = await ctx.db.query(
      `SELECT u.id AS user_id, u.handle FROM show_mutes m JOIN users u ON u.id = m.user_id WHERE m.show_id = $1 ORDER BY u.handle`,
      [show.id],
    );
    res.json(camel(rows));
  });

  /** Unmutes a viewer: they can chat again straight away (chat re-reads mutes on every message). */
  selling.delete('/shows/:id/mute/:userId', async (req, res) => {
    const show = await getOwnedShow(ctx, req.user!.id, req.params.id);
    const userId = z.string().min(1).max(64).parse(req.params.userId);
    const { rows } = await ctx.db.query(
      `DELETE FROM show_mutes m USING users u WHERE m.show_id = $1 AND m.user_id = $2 AND u.id = m.user_id RETURNING u.handle`,
      [show.id, userId],
    );
    if (rows[0]) hostNote(ctx, req.user!.id, show.id, `@${rows[0].handle} can chat again.`);
    res.json({ ok: true, unmuted: Boolean(rows[0]) });
  });

  // ---------------------------------------------------------------- fulfilment
  /**
   * Orders with everything a packing slip needs (address, items with photos, totals) and the fee breakdown.
   * Filters: showId, status (comma-separated); paging with limit/offset.
   */
  fulfilment.get('/orders', async (req, res) => {
    const query = z
      .object({
        showId: z.string().max(64).optional(),
        status: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional().default(200),
        offset: z.coerce.number().int().min(0).max(100_000).optional().default(0),
      })
      .parse(req.query);
    const statuses = query.status ? query.status.split(',').map((s) => s.trim()).filter(Boolean) : null;
    if (statuses?.some((s) => !(ORDER_STATUSES as readonly string[]).includes(s))) throw badRequest('VALIDATION', 'Unknown order status');
    const params: unknown[] = [req.user!.id];
    const where = ['o.seller_id = $1'];
    if (query.showId) {
      params.push(query.showId);
      where.push(`o.show_id = $${params.length}`);
    }
    if (statuses) {
      params.push(statuses);
      where.push(`o.status = ANY($${params.length}::text[])`);
    }
    params.push(query.limit, query.offset);
    const { rows } = await ctx.db.query(
      `SELECT o.id, o.show_id, o.buyer_id, o.status, o.items_total_paise, o.shipping_paise, o.total_paise, o.refunded_paise,
              o.commission_bps, o.commission_paise, o.gst_paise, o.tds_paise, o.seller_net_paise, o.shipping_address, o.carrier,
              o.tracking_number, o.sla_flagged, o.paid_at, o.ship_by, o.packed_at, o.shipped_at, o.delivered_at, o.completed_at,
              o.refunded_at, o.created_at, o.cancel_reason, o.cancelled_by,
              u.handle AS buyer_handle, u.name AS buyer_name, sh.title AS show_title, sh.status AS show_status,
              d.id AS dispute_id, d.status AS dispute_status, d.reason AS dispute_reason, d.details AS dispute_details,
              d.evidence_urls AS dispute_evidence_urls, d.seller_response AS dispute_seller_response,
              d.resolution_note AS dispute_resolution_note, d.created_at AS dispute_created_at,
              ${sellerAddressMaskedSql('o')} AS address_masked
       FROM orders o JOIN users u ON u.id = o.buyer_id JOIN shows sh ON sh.id = o.show_id
       LEFT JOIN LATERAL (SELECT * FROM disputes WHERE order_id = o.id ORDER BY created_at DESC, id LIMIT 1) d ON TRUE
       WHERE ${where.join(' AND ')}
       ORDER BY (o.status IN ('paid','packed')) DESC, o.ship_by NULLS LAST, o.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const ids = rows.map((o) => o.id);
    const { rows: items } = ids.length
      ? await ctx.db.query(
          `SELECT id, order_id, lot_id, title, image_url, price_paise, kind, created_at FROM order_items
           WHERE order_id = ANY($1::text[]) ORDER BY created_at`,
          [ids],
        )
      : { rows: [] as any[] };
    const byOrder = new Map<string, any[]>();
    for (const i of items) byOrder.set(i.order_id, [...(byOrder.get(i.order_id) ?? []), i]);
    res.json(
      camel(
        rows.map(({ address_masked, ...o }) => ({
          ...o,
          // Round 4 B5: refunded before shipping, or completed 30+ days ago: name, city, state, pincode only.
          shipping_address: address_masked ? maskedAddress(o.shipping_address) : o.shipping_address,
          items: byOrder.get(o.id) ?? [],
          fees: orderFees(o, ctx.config.fees),
        })),
      ),
    );
  });

  fulfilment.post('/orders/:id/pack', async (req, res) => {
    await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, req.params.id);
      lockedSellerOrder(o, req.user!.id);
      requireStatus(o, ['paid'], 'Only paid orders can be packed');
      await transitionOrder(q, o.id, ['paid'], 'packed', { packed_at: 'now()' });
    });
    res.json({ ok: true, status: 'packed' });
  });

  /** An AWB already used on another of this seller's orders is almost always a copy-paste slip (SELLER_ADMIN_UX-4). */
  async function assertTrackingUnused(q: Queryable, sellerId: string, tracking: string, orderId: string) {
    const { rows } = await q.query(
      `SELECT id FROM orders WHERE seller_id = $1 AND upper(tracking_number) = $2 AND id <> $3 LIMIT 1`,
      [sellerId, tracking, orderId],
    );
    if (rows[0]) {
      throw new HttpError(409, 'DUPLICATE_TRACKING', `This tracking number is already on order #${rows[0].id.slice(0, 8)}. Check it, or confirm to use it again.`, {
        orderId: rows[0].id,
      });
    }
  }

  /** Ships a locked order and writes the buyer's notification (pushed after COMMIT). */
  async function shipLocked(q: Queryable, o: { id: string; buyer_id: string; status: string }, s: { carrier: string; trackingNumber: string }) {
    await transitionOrder(q, o.id, ['paid', 'packed'], 'shipped', {
      carrier: s.carrier,
      tracking_number: s.trackingNumber,
      shipped_at: 'now()',
      packed_at: rawSql('COALESCE(packed_at, now())'),
    });
    return createNotification(q, o.buyer_id, {
      kind: 'shipped',
      title: 'Your order has shipped',
      body: `${s.carrier} · ${s.trackingNumber}`,
      link: `/orders/${o.id}`,
    });
  }

  fulfilment.post('/orders/:id/ship', async (req, res) => {
    const body = shipmentSchema.extend({ confirmDuplicate: z.boolean().optional() }).parse(req.body);
    const told = await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, req.params.id);
      lockedSellerOrder(o, req.user!.id);
      requireStatus(o, ['paid', 'packed'], 'Only paid or packed orders can be shipped');
      if (!body.confirmDuplicate) await assertTrackingUnused(q, req.user!.id, body.trackingNumber, o.id);
      return shipLocked(q, o, body);
    });
    pushNotifications(ctx.emit, [told]);
    res.json({ ok: true, status: 'shipped' });
  });

  /** Corrects the carrier or AWB of a parcel that is on its way; the buyer is told. */
  fulfilment.patch('/orders/:id/tracking', async (req, res) => {
    const body = shipmentSchema.extend({ confirmDuplicate: z.boolean().optional() }).parse(req.body);
    const told = await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, req.params.id);
      lockedSellerOrder(o, req.user!.id);
      requireStatus(o, ['shipped', 'disputed'], 'Tracking can be changed only while the parcel is on its way');
      if (!body.confirmDuplicate) await assertTrackingUnused(q, req.user!.id, body.trackingNumber, o.id);
      const { rows } = await q.query(
        `UPDATE orders SET carrier = $2, tracking_number = $3 WHERE id = $1 AND status IN ('shipped','disputed') RETURNING id`,
        [o.id, body.carrier, body.trackingNumber],
      );
      if (!rows[0]) throw conflict('STATE_CHANGED', 'This order changed in the meantime. Refresh and try again.');
      return createNotification(q, o.buyer_id, {
        kind: 'tracking_updated',
        title: 'Tracking updated',
        body: `${body.carrier} · ${body.trackingNumber}`,
        link: `/orders/${o.id}`,
      });
    });
    pushNotifications(ctx.emit, [told]);
    res.json({ ok: true, carrier: body.carrier, trackingNumber: body.trackingNumber });
  });

  /**
   * Strikes the seller for cancelling, at most once per show (ref_id = show id): a seller who loses the stock
   * for a whole show and cancels every order responsibly gets one strike, not one per buyer. The seller's
   * user row lock makes two cancels from the same show at the same moment strike once.
   */
  async function strikeCancelOncePerShow(q: Queryable, sellerId: string, showId: string) {
    await q.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [sellerId]);
    const { rows } = await q.query(`SELECT 1 FROM strikes WHERE user_id = $1 AND reason = 'seller_cancelled' AND ref_id = $2 LIMIT 1`, [
      sellerId, showId,
    ]);
    if (rows[0]) return false;
    await addStrike(q, sellerId, 'seller_cancelled', showId);
    return true;
  }

  /**
   * The seller can't fulfil an order that hasn't shipped: full refund to the buyer (SELLER_ADMIN_UX-10).
   * No strike when cancelled before the ship-by deadline because the item is out of stock or was damaged
   * before shipping; otherwise one 'seller_cancelled' strike per show.
   */
  fulfilment.post('/orders/:id/cancel', async (req, res) => {
    const body = z
      .object({
        reason: z.string().trim().min(5, 'Tell the buyer why (5+ characters)').max(500),
        reasonCode: z.enum(CANCEL_REASONS).optional().default('other'),
      })
      .parse(req.body);
    assertNoContactInfo(body.reason, 'reason');
    const { refund, struck } = await ctx.db.tx(async (q) => {
      const o = await lockOrder(q, req.params.id);
      lockedSellerOrder(o, req.user!.id);
      requireStatus(o, ['paid', 'packed'], 'Only orders that have not shipped can be cancelled');
      // Database time, like the SLA job: a skewed app clock can't move the deadline.
      const { rows: t } = await q.query<{ on_time: boolean }>('SELECT ($1::timestamptz IS NULL OR $1::timestamptz > now()) AS on_time', [o.ship_by]);
      const excused = (EXCUSED_CANCEL_REASONS as readonly string[]).includes(body.reasonCode) && t[0].on_time;
      const refund = await refundOrder(q, ctx.emit, o.id, `Cancelled by the seller (${CANCEL_REASON_WORDS[body.reasonCode]}): ${body.reason}`, {
        from: ['paid', 'packed'],
        by: 'seller',
        actorId: req.user!.id,
        deferNotify: true,
      });
      return { refund, struck: excused ? false : await strikeCancelOncePerShow(q, req.user!.id, o.show_id) };
    });
    refund.publish();
    res.json({ ok: true, status: 'refunded', strike: struck });
  });

  const orderIds = z.array(z.string().min(1).max(64)).min(1).max(200).transform((ids) => [...new Set(ids)]);

  /** Locks a batch of orders in id order (so two batches can't deadlock) and sorts out the ones that can't be handled. */
  async function lockBatch(q: Queryable, sellerId: string, ids: string[]) {
    const { rows } = await q.query(
      `SELECT o.*, sh.status AS show_status FROM orders o JOIN shows sh ON sh.id = o.show_id
       WHERE o.id = ANY($1::text[]) AND o.seller_id = $2 ORDER BY o.id FOR UPDATE OF o`,
      [ids, sellerId],
    );
    return new Map<string, any>(rows.map((o) => [o.id, o]));
  }

  const skipReason = (o: { status: string; show_status: string } | undefined, allowed: string[]) =>
    !o ? 'Order not found' : o.show_status === 'live' ? 'The show is still live' : allowed.includes(o.status) ? null : `Already ${o.status}`;

  /** Marks many paid orders as packed in one go (after a big show). Orders that can't be packed are reported, not failed. */
  fulfilment.post('/orders/bulk-pack', async (req, res) => {
    const ids = orderIds.parse(req.body?.orderIds);
    const result = await ctx.db.tx(async (q) => {
      const locked = await lockBatch(q, req.user!.id, ids);
      const packed: string[] = [];
      const skipped: { id: string; reason: string }[] = [];
      for (const id of ids) {
        const reason = skipReason(locked.get(id), ['paid']);
        if (reason) {
          skipped.push({ id, reason });
          continue;
        }
        await transitionOrder(q, id, ['paid'], 'packed', { packed_at: 'now()' });
        packed.push(id);
      }
      return { packed, skipped };
    });
    res.json(result);
  });

  /** Ships many orders at once, each with its own AWB (e.g. pasted from a courier's bulk booking). */
  fulfilment.post('/orders/bulk-ship', async (req, res) => {
    const body = z
      .object({
        shipments: z.array(shipmentSchema.extend({ orderId: z.string().min(1).max(64) })).min(1).max(200),
        confirmDuplicate: z.boolean().optional(),
      })
      .parse(req.body);
    const result = await ctx.db.tx(async (q) => {
      const locked = await lockBatch(q, req.user!.id, body.shipments.map((s) => s.orderId));
      const done: { id: string; trackingNumber: string }[] = [];
      const told: PendingNotification[] = [];
      const skipped: { id: string; reason: string }[] = [];
      const seen = new Set<string>();
      for (const s of body.shipments) {
        const o = locked.get(s.orderId);
        let reason = seen.has(s.orderId) ? 'Listed twice' : skipReason(o, ['paid', 'packed']);
        seen.add(s.orderId);
        if (!reason && !body.confirmDuplicate) {
          if (done.some((d) => d.trackingNumber === s.trackingNumber)) reason = 'Tracking number used twice in this batch';
          else {
            try {
              await assertTrackingUnused(q, req.user!.id, s.trackingNumber, s.orderId);
            } catch (err) {
              if (!(err instanceof HttpError)) throw err;
              reason = err.message;
            }
          }
        }
        if (reason) {
          skipped.push({ id: s.orderId, reason });
          continue;
        }
        told.push(await shipLocked(q, o, s));
        done.push({ id: s.orderId, trackingNumber: s.trackingNumber });
      }
      return { done, told, skipped };
    });
    pushNotifications(ctx.emit, result.told);
    res.json({ shipped: result.done.map((d) => d.id), skipped: result.skipped });
  });

  /**
   * The seller's side of an open dispute, shown to Boli support next to the buyer's evidence.
   * Body: { response } (the app sends this; { text } is accepted from older clients).
   */
  fulfilment.post('/orders/:id/dispute-response', async (req, res) => {
    const body = z
      .object({ response: z.string({ message: 'Explain what happened (10+ characters)' }).trim().min(10, 'Explain what happened (10+ characters)').max(2000) })
      .parse({ response: req.body?.response ?? req.body?.text });
    await ctx.db.tx(async (q) => {
      // An order can have older, closed disputes: answer the open one (or report the newest as closed).
      const { rows } = await q.query(
        `SELECT d.id, d.status, o.seller_id FROM disputes d JOIN orders o ON o.id = d.order_id WHERE d.order_id = $1
         ORDER BY (d.status = 'open') DESC, d.created_at DESC LIMIT 1 FOR UPDATE OF d`,
        [req.params.id],
      );
      const d = rows[0];
      if (!d) throw notFound('Dispute');
      if (d.seller_id !== req.user!.id) throw notFound('Dispute');
      if (d.status !== 'open') {
        throw new HttpError(409, 'STATE_CHANGED', `This dispute is already closed (${d.status})`, { status: d.status });
      }
      await q.query(`UPDATE disputes SET seller_response = $2 WHERE id = $1 AND status = 'open'`, [d.id, body.response]);
    });
    res.json({ ok: true });
  });

  // Fulfilment first: a suspended seller passes its guard and only then meets the approved-only one.
  r.use(fulfilment, selling);
  return r;
}
