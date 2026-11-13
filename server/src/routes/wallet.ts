import express, { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { authMiddleware } from '../lib/auth.ts';
import { limitRequests, type RateLimiter } from '../lib/ratelimit.ts';
import { badRequest, camel, conflict, HttpError, notFound, rupees, uid } from '../lib/util.ts';
import { acct, postTxn } from '../services/ledger.ts';
import { notify } from '../services/notifications.ts';
import {
  confirmTopupPayment,
  createRazorpayOrder,
  PAYMENT_ID_RE,
  razorpayEnabled,
  razorpayKeyMode,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from '../services/payments.ts';
import { creditTopup, walletSummary, withdrawableBalance } from '../services/wallet.ts';

const provider = (ctx: Ctx) => (razorpayEnabled(ctx.config) ? 'razorpay' : ctx.config.devTopups ? 'dev' : 'none');

export function walletRoutes(ctx: Ctx, deps: { limiter: RateLimiter }) {
  const r = Router();
  const auth = authMiddleware(ctx);

  // A banned user can still see their balance (restricted session, MONEY-11) so they can withdraw it.
  r.get('/', auth.requiredAllowBanned, async (req, res) => {
    // The same computation a withdrawal request is checked against (withdrawals.ts), so the Withdraw sheet can
    // show the right maximum before the first refusal: top-ups from the last 7 days are cooling.
    const w = await withdrawableBalance(ctx.db, req.user!.id);
    const summary = {
      balance: w.balance,
      held: w.held,
      available: w.available,
      withdrawablePaise: w.withdrawable,
      coolingPaise: w.coolingPaise,
      nextReleaseAt: w.nextReleaseAt,
    };
    // Order rows say which show (and store) they were for (BUYER_UX-15).
    const { rows } = await ctx.db.query(
      `SELECT e.amount_paise, e.created_at, t.kind, t.ref_type, t.ref_id, t.memo,
              o.show_id, sh.title AS show_title, se.store_name
       FROM ledger_entries e JOIN ledger_txns t ON t.id = e.txn_id
       LEFT JOIN orders o ON t.ref_type = 'order' AND o.id = t.ref_id
       LEFT JOIN shows sh ON sh.id = o.show_id
       LEFT JOIN sellers se ON se.user_id = o.seller_id
       WHERE e.account = $1 ORDER BY e.id DESC LIMIT 50`,
      [acct.wallet(req.user!.id)],
    );
    // A hold is the user's standing bid plus, for their first item in that show, the shipping fee.
    const { rows: holds } = await ctx.db.query<{ amount_paise: number; bid_paise: number | null }>(
      `SELECT h.amount_paise, h.lot_id, l.title, l.show_id, sh.title AS show_title,
              (SELECT MAX(b.amount_paise) FROM bids b WHERE b.lot_id = h.lot_id AND b.user_id = h.user_id) AS bid_paise
       FROM wallet_holds h JOIN lots l ON l.id = h.lot_id JOIN shows sh ON sh.id = l.show_id
       WHERE h.user_id = $1 AND h.status = 'active'`,
      [req.user!.id],
    );
    const withParts = holds.map((h) => {
      if (h.bid_paise === null || h.bid_paise === undefined) return { ...h, shipping_paise: null };
      const bid = Math.min(h.bid_paise, h.amount_paise);
      return { ...h, bid_paise: bid, shipping_paise: h.amount_paise - bid };
    });
    res.json({ ...summary, history: camel(rows), holds: camel(withParts), provider: provider(ctx) });
  });

  r.post(
    '/topups',
    auth.required,
    limitRequests(
      deps.limiter,
      [{ name: 'topup-user', max: 10, windowMs: 3_600_000, key: (req) => req.user?.id, message: 'Too many top-ups in a short time. Try again in a while.' }],
      { enabled: () => ctx.config.rateLimit },
    ),
    async (req, res) => {
      const amountPaise = z
        .number({ message: 'Enter the amount to add' })
        .int('Enter a whole rupee amount')
        .min(100_00, `You can add at least ${rupees(100_00)}`)
        .max(100_000_00, `You can add up to ${rupees(100_000_00)} at a time`)
        .parse(req.body?.amountPaise);
      const id = uid();
      if (razorpayEnabled(ctx.config)) {
        const order = await createRazorpayOrder(ctx.config, amountPaise, id);
        // key_mode: TEST-key money must never become real balance once live keys are in (firstlaunch-1).
        await ctx.db.query(
          `INSERT INTO topups (id, user_id, amount_paise, provider, provider_order_id, key_mode) VALUES ($1,$2,$3,'razorpay',$4,$5)`,
          [id, req.user!.id, amountPaise, order.id, razorpayKeyMode(ctx.config.razorpay.keyId)],
        );
        return res.json({ provider: 'razorpay', topupId: id, keyId: ctx.config.razorpay.keyId, orderId: order.id, amountPaise });
      }
      // The instant provider exists only in dev mode: outside it, money must come through a gateway.
      if (!ctx.config.devTopups) throw new HttpError(503, 'PAYMENTS_NOT_CONFIGURED', 'Top-ups are not available right now');
      await ctx.db.query(`INSERT INTO topups (id, user_id, amount_paise, provider) VALUES ($1,$2,$3,'dev')`, [id, req.user!.id, amountPaise]);
      await ctx.db.tx((q) => creditTopup(q, id, `dev_${id.slice(0, 8)}`));
      ctx.emit.toUser(req.user!.id, 'wallet:changed', {});
      res.json({ provider: 'dev', topupId: id, credited: true, ...(await walletSummary(ctx.db, req.user!.id)) });
    },
  );

  /**
   * Razorpay Checkout callback. The signature alone only proves the payment was authorized, so the
   * payment is fetched from Razorpay and must match this order, amount and currency and be captured
   * (we capture it if the account isn't on auto-capture) before the wallet is credited.
   * 200 {credited:true} | 409 PAYMENT_PENDING (the webhook will credit it) | 400 on a bad or failed payment.
   */
  r.post('/topups/:id/verify', auth.required, async (req, res) => {
    if (!razorpayEnabled(ctx.config)) throw badRequest('PAYMENTS_NOT_CONFIGURED', 'Payments are not configured');
    const body = z
      .object({
        razorpay_order_id: z.string().min(1).max(64),
        razorpay_payment_id: z.string().regex(PAYMENT_ID_RE, 'Invalid payment id'),
        razorpay_signature: z.string().regex(/^[0-9a-f]{64}$/i, 'Invalid signature'),
      })
      .parse(req.body);
    const { rows } = await ctx.db.query(`SELECT * FROM topups WHERE id = $1 AND user_id = $2 AND provider = 'razorpay'`, [
      req.params.id, req.user!.id,
    ]);
    const t = rows[0];
    if (!t) throw notFound('Top-up');
    if (t.provider_order_id !== body.razorpay_order_id) throw badRequest('MISMATCH', 'Order mismatch');
    if (!verifyCheckoutSignature(ctx.config, body.razorpay_order_id, body.razorpay_payment_id, body.razorpay_signature)) {
      throw badRequest('BAD_SIGNATURE', 'Payment verification failed');
    }
    if (t.status !== 'paid') {
      const check = await confirmTopupPayment(ctx.config, t, body.razorpay_payment_id);
      if (!check.ok) {
        if (check.reason === 'MISMATCH') console.error('[wallet] payment does not match top-up', t.id, body.razorpay_payment_id);
        throw badRequest(
          check.reason === 'MISMATCH' ? 'PAYMENT_MISMATCH' : 'PAYMENT_FAILED',
          check.reason === 'MISMATCH' ? 'This payment does not match the top-up' : 'The payment did not go through. No money was added.',
        );
      }
      if (check.status === 'pending') throw conflict('PAYMENT_PENDING', 'Payment received. Confirming with the bank, this can take a minute.');
      if (await ctx.db.tx((q) => creditTopup(q, t.id, body.razorpay_payment_id))) ctx.emit.toUser(req.user!.id, 'wallet:changed', {});
    }
    res.json({ credited: true, ...(await walletSummary(ctx.db, req.user!.id)) });
  });

  return r;
}

// ---------------------------------------------------------------- webhook
interface RzpEvent {
  event?: string;
  payload?: {
    payment?: { entity?: { id?: string; order_id?: string; amount?: number; currency?: string } };
    order?: { entity?: { id?: string; amount_paid?: number } };
    refund?: { entity?: { id?: string; payment_id?: string; amount?: number } };
    dispute?: { entity?: { id?: string; payment_id?: string; amount?: number } };
  };
}

async function alertAdmins(ctx: Ctx, title: string, body: string) {
  const { rows } = await ctx.db.query<{ id: string }>('SELECT id FROM users WHERE is_admin = TRUE');
  for (const a of rows) await notify(ctx.db, ctx.emit, a.id, { kind: 'ops_alert', title, body, link: '/admin' });
}

/**
 * A gateway payment that lands after its owner deleted the account (the checkout was opened more than an hour
 * before the deletion, so DELETE /api/me didn't wait for it): the money is booked to the anonymised wallet, which
 * nobody can sign in to any more. Ops must refund it to the payer from the Razorpay dashboard (the refund webhook
 * then takes it back out of the wallet).
 */
async function alertIfDeleted(ctx: Ctx, t: { id: string; user_id: string; amount_paise: number }) {
  const { rows } = await ctx.db.query('SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NOT NULL', [t.user_id]);
  if (!rows[0]) return;
  await alertAdmins(
    ctx,
    'Top-up paid for a deleted account',
    `Top-up ${t.id.slice(0, 8)} (${rupees(t.amount_paise)}) was paid after its owner deleted their account. Refund it to the payer from the Razorpay dashboard.`,
  );
}

async function findTopup(ctx: Ctx, orderId?: string, paymentId?: string) {
  if (!orderId && !paymentId) return null;
  const { rows } = await ctx.db.query(
    `SELECT * FROM topups WHERE provider = 'razorpay' AND (provider_order_id = $1 OR provider_payment_id = $2) LIMIT 1`,
    [orderId ?? null, paymentId ?? null],
  );
  return rows[0] ?? null;
}

/**
 * Moves money back out of a wallet when Razorpay refunds or charges back a top-up (direction -1), or
 * returns it when a chargeback is won (+1). Idempotent per refund/dispute id, never reverses more than
 * was credited. A wallet may go negative; a negative balance blocks bids and Buy Now.
 */
async function adjustTopup(
  ctx: Ctx,
  topupId: string,
  ref: string,
  amountPaise: number,
  direction: -1 | 1,
  memo: string,
  /** For direction +1: the reversal being undone; nothing is returned unless it really happened. */
  reverses?: string,
) {
  return ctx.db.tx(async (q) => {
    const { rows } = await q.query('SELECT * FROM topups WHERE id = $1 FOR UPDATE', [topupId]);
    const t = rows[0];
    if (!t || t.status !== 'paid') return null; // never credited: nothing to reverse
    const refId = `${t.id}:${ref}`;
    const { rows: done } = await q.query(`SELECT 1 FROM ledger_txns WHERE ref_type = 'topup_reversal' AND ref_id = $1`, [refId]);
    if (done[0]) return null;
    // Net amount already moved back to the gateway: for the whole top-up, or for the one reversal being undone.
    const { rows: prev } = await q.query<{ s: number }>(
      `SELECT COALESCE(SUM(e.amount_paise), 0)::float8 AS s FROM ledger_entries e JOIN ledger_txns x ON x.id = e.txn_id
       WHERE x.ref_type = 'topup_reversal' AND e.account = $2
         AND ${direction === -1 ? `x.ref_id LIKE $1 || ':%'` : 'x.ref_id = $1'}`,
      [direction === -1 ? t.id : `${t.id}:${reverses ?? '-'}`, acct.gateway],
    );
    const reversed = prev[0].s;
    const amount = direction === -1 ? Math.min(amountPaise, t.amount_paise - reversed) : Math.min(amountPaise, reversed);
    if (!Number.isSafeInteger(amount) || amount <= 0) return null;
    await postTxn(q, direction === -1 ? 'topup_reversal' : 'topup_reinstated', { type: 'topup_reversal', id: refId }, [
      { account: acct.wallet(t.user_id), amount: direction * amount },
      { account: acct.gateway, amount: -direction * amount },
    ], memo);
    return { userId: t.user_id as string, amount };
  });
}

export async function handleRazorpayEvent(ctx: Ctx, event: RzpEvent) {
  const p = event.payload ?? {};
  const payment = p.payment?.entity;
  switch (event.event) {
    case 'payment.captured':
    case 'order.paid': {
      const orderId = payment?.order_id ?? p.order?.entity?.id;
      const t = await findTopup(ctx, orderId);
      if (!t || t.status === 'paid') return;
      const amount = payment?.amount ?? p.order?.entity?.amount_paid;
      if (amount !== t.amount_paise || (payment?.currency && payment.currency !== 'INR')) {
        console.error('[wallet] webhook amount mismatch', t.id, amount, payment?.currency);
        await alertAdmins(ctx, 'Top-up amount mismatch', `Top-up ${t.id.slice(0, 8)}: paid ${amount} paise, expected ${t.amount_paise}. Not credited.`);
        return;
      }
      if (await ctx.db.tx((q) => creditTopup(q, t.id, payment?.id ?? null))) {
        ctx.emit.toUser(t.user_id, 'wallet:changed', {});
        await alertIfDeleted(ctx, t);
      }
      return;
    }
    // The reversal is taken when the refund is created (so the money can't be spent while it is on its way
    // back to the bank) and put back if Razorpay reports the refund failed.
    case 'refund.created':
    case 'refund.processed': {
      const refund = p.refund?.entity;
      if (!refund?.id || !refund.amount) return;
      const t = await findTopup(ctx, payment?.order_id, refund.payment_id);
      if (!t) return;
      const done = await adjustTopup(ctx, t.id, `refund:${refund.id}`, refund.amount, -1, `Razorpay refund ${refund.id}`);
      if (done) {
        ctx.emit.toUser(done.userId, 'wallet:changed', {});
        await notify(ctx.db, ctx.emit, done.userId, {
          kind: 'wallet_reversal',
          title: `${rupees(done.amount)} refunded to your bank`,
          body: 'A wallet top-up was refunded to your original payment method, so it was taken out of your Boli wallet.',
          link: '/wallet',
        });
      }
      return;
    }
    case 'refund.failed': {
      const refund = p.refund?.entity;
      if (!refund?.id || !refund.amount) return;
      const t = await findTopup(ctx, payment?.order_id, refund.payment_id);
      if (!t) return;
      const done = await adjustTopup(ctx, t.id, `refund:${refund.id}:failed`, refund.amount, 1, `Razorpay refund ${refund.id} failed`, `refund:${refund.id}`);
      if (done) {
        ctx.emit.toUser(done.userId, 'wallet:changed', {});
        await notify(ctx.db, ctx.emit, done.userId, {
          kind: 'wallet_reversal',
          title: `${rupees(done.amount)} is back in your wallet`,
          body: 'A refund of your wallet top-up to your bank did not go through, so the money stays in your Boli wallet.',
          link: '/wallet',
        });
      }
      return;
    }
    case 'payment.dispute.created': {
      const dispute = p.dispute?.entity;
      if (!dispute?.id || !dispute.amount) return;
      const t = await findTopup(ctx, payment?.order_id, dispute.payment_id);
      if (!t) return;
      const done = await adjustTopup(ctx, t.id, `dispute:${dispute.id}`, dispute.amount, -1, `Chargeback ${dispute.id}`);
      if (done) {
        ctx.emit.toUser(done.userId, 'wallet:changed', {});
        await alertAdmins(ctx, 'Chargeback on a top-up', `User ${done.userId.slice(0, 8)}: ${rupees(done.amount)} reversed from the wallet (dispute ${dispute.id}).`);
      }
      return;
    }
    case 'payment.dispute.won': {
      const dispute = p.dispute?.entity;
      if (!dispute?.id || !dispute.amount) return;
      const t = await findTopup(ctx, payment?.order_id, dispute.payment_id);
      if (!t) return;
      const done = await adjustTopup(ctx, t.id, `dispute:${dispute.id}:won`, dispute.amount, 1, `Chargeback ${dispute.id} won`, `dispute:${dispute.id}`);
      if (done) ctx.emit.toUser(done.userId, 'wallet:changed', {});
      return;
    }
    default:
      return;
  }
}

/** Razorpay webhook (needs the raw body for signature verification). Mounted before express.json(). */
export function razorpayWebhook(ctx: Ctx) {
  const r = Router();
  r.post('/', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    const sig = String(req.headers['x-razorpay-signature'] ?? '');
    if (!verifyWebhookSignature(ctx.config, req.body as Buffer, sig)) return res.status(400).json({ ok: false });
    let event: RzpEvent;
    try {
      event = JSON.parse((req.body as Buffer).toString('utf8'));
    } catch {
      return res.status(400).json({ ok: false });
    }
    await handleRazorpayEvent(ctx, event);
    res.json({ ok: true });
  });
  return r;
}
