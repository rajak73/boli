// Wallet withdrawals to UPI (until refunds can go back to the original payment method automatically).
// Requesting moves the money out of the wallet at once (wallet:<user> -> withdrawal:<id>), so it can't be
// bid or spent while ops handle it. An admin then sends the UPI transfer and records the UTR
// (withdrawal:<id> -> external:payouts), or rejects the request and the money goes back to the wallet.
import { Router } from 'express';
import { z } from 'zod';
import { MAX_WITHDRAWAL_PAISE } from '../config.ts';
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/index.ts';
import { authMiddleware } from '../lib/auth.ts';
import { badRequest, camel, conflict, HttpError, notFound, rupees, uid } from '../lib/util.ts';
import { acct, postTxn } from '../services/ledger.ts';
import { createNotification, pushNotifications } from '../services/notifications.ts';
import { lockUser, TOPUP_COOLING_DAYS, withdrawableBalance } from '../services/wallet.ts';
import { isUniqueViolation } from './route-utils.ts';

const UPI_ID = /^[\w.-]{2,}@[a-zA-Z]{2,}$/;
// MAX_WITHDRAWAL_PAISE (config.ts): the usual per-transaction UPI limit, also quoted by GET /api/platform rules.
/** Open requests per user, so one account can't flood the ops queue. */
const MAX_PENDING = 3;

const withdrawalAccount = (id: string) => `withdrawal:${id}`;
const upiId = z.string().trim().toLowerCase().max(100).regex(UPI_ID, 'Enter a valid UPI ID, like name@okhdfcbank');
const amountPaise = z
  .number()
  .int()
  .min(1)
  .max(MAX_WITHDRAWAL_PAISE, `You can withdraw up to ${rupees(MAX_WITHDRAWAL_PAISE)} at a time`);
const reference = z.string().trim().min(3, 'Enter the UPI / bank reference (UTR)').max(100);
const note = z.string().trim().min(3, 'Add a short note (3+ characters)').max(500);

const PUBLIC_COLUMNS = 'id, amount_paise, upi_id, status, reference, note, created_at, resolved_at';

const istDate = (iso: string) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/**
 * Creates a pending withdrawal and moves the money out of the wallet in the same transaction.
 * The user row lock serialises this with bids, Buy Now and other withdrawals of the same user,
 * so the available balance can't be spent twice.
 *
 * Only withdrawable money can leave: top-ups credited in the last TOPUP_COOLING_DAYS that haven't been spent
 * are held back, so a stolen card can't be topped up and cashed out to a UPI ID before the chargeback lands.
 * An admin returning a user's balance may include cooling money explicitly (`includeCooling`, audited).
 */
async function createWithdrawal(
  ctx: Ctx,
  q: Queryable,
  input: { userId: string; amountPaise: number; upiId: string; note?: string },
  opts: { includeCooling?: boolean } = {},
) {
  await lockUser(q, input.userId);
  const { rows: open } = await q.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM withdrawals WHERE user_id = $1 AND status = 'pending'`,
    [input.userId],
  );
  if (open[0].n >= MAX_PENDING) {
    throw conflict('TOO_MANY_PENDING', `${MAX_PENDING} withdrawals are already in progress. Wait for one to be paid first.`);
  }
  const w = await withdrawableBalance(q, input.userId);
  const limit = opts.includeCooling ? Math.max(0, w.available) : w.withdrawable;
  if (input.amountPaise > limit) {
    const cooling = !opts.includeCooling && w.coolingPaise > 0 && input.amountPaise <= w.available;
    if (cooling) {
      const when = w.nextReleaseAt ? ` More becomes available on ${istDate(w.nextReleaseAt)}.` : '';
      throw badRequest(
        'TOPUP_COOLING',
        `${rupees(w.coolingPaise)} of your balance was added in the last ${TOPUP_COOLING_DAYS} days and can be withdrawn after that. ` +
          (limit > 0 ? `You can withdraw up to ${rupees(limit)} now.` : 'Nothing can be withdrawn yet.') + when,
        { available: w.available, withdrawable: limit, coolingPaise: w.coolingPaise, nextReleaseAt: w.nextReleaseAt },
      );
    }
    throw badRequest(
      'INSUFFICIENT_FUNDS',
      limit > 0 ? `You can withdraw up to ${rupees(limit)} right now` : 'There is no money available to withdraw',
      { available: w.available, withdrawable: limit, coolingPaise: w.coolingPaise, nextReleaseAt: w.nextReleaseAt },
    );
  }
  // A balance below the minimum can still be withdrawn in full.
  const min = Math.min(ctx.config.rules.minWithdrawalPaise, limit);
  if (input.amountPaise < min) throw badRequest('TOO_SMALL', `The minimum withdrawal is ${rupees(min)}`, { minPaise: min });

  const id = uid();
  const { rows } = await q.query(
    `INSERT INTO withdrawals (id, user_id, amount_paise, upi_id, note) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [id, input.userId, input.amountPaise, input.upiId, input.note ?? null],
  );
  await postTxn(q, 'withdrawal', { type: 'withdrawal', id }, [
    { account: acct.wallet(input.userId), amount: -input.amountPaise },
    { account: withdrawalAccount(id), amount: input.amountPaise },
  ], `Withdrawal to ${input.upiId}`);
  return rows[0];
}

/** Locks a withdrawal (optionally one owned by `ownerId`) and checks it is still waiting for ops. */
async function lockPending(q: Queryable, id: string, ownerId?: string) {
  const { rows } = await q.query('SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE', [id]);
  const w = rows[0];
  if (!w || (ownerId && w.user_id !== ownerId)) throw notFound('Withdrawal');
  if (w.status !== 'pending') {
    throw new HttpError(409, 'STATE_CHANGED', `This withdrawal is already ${w.status}`, { currentStatus: w.status });
  }
  return w;
}

/** Returns a pending withdrawal's money to the wallet and closes it with the given status. */
async function returnToWallet(q: Queryable, w: { id: string; user_id: string; amount_paise: number }, status: string, by: string, note: string | null) {
  const { rows } = await q.query(
    `UPDATE withdrawals SET status = $2, note = COALESCE($4, note), resolved_at = now(), resolved_by = $3
     WHERE id = $1 AND status = 'pending' RETURNING *`,
    [w.id, status, by, note],
  );
  if (!rows[0]) throw new HttpError(409, 'STATE_CHANGED', 'This withdrawal was just handled by someone else');
  await postTxn(q, `withdrawal_${status}`, { type: 'withdrawal', id: w.id }, [
    { account: withdrawalAccount(w.id), amount: -w.amount_paise },
    { account: acct.wallet(w.user_id), amount: w.amount_paise },
  ], note ?? undefined);
  return rows[0];
}

/**
 * Buyer side, mounted at /api/wallet/withdrawals. On the MONEY-11 allow-list: a banned user can still get their
 * own balance out (ops review every request before paying it).
 */
export function withdrawalRoutes(ctx: Ctx) {
  const r = Router();
  r.use(authMiddleware(ctx).requiredAllowBanned);

  r.get('/', async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT ${PUBLIC_COLUMNS} FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [req.user!.id],
    );
    res.json(camel(rows));
  });

  r.post('/', async (req, res) => {
    const body = z.object({ amountPaise, upiId }).parse(req.body);
    const w = await ctx.db.tx((q) => createWithdrawal(ctx, q, { userId: req.user!.id, ...body }));
    ctx.emit.toUser(req.user!.id, 'wallet:changed', {});
    res.json(camel({ id: w.id, amount_paise: w.amount_paise, upi_id: w.upi_id, status: w.status, created_at: w.created_at }));
  });

  /** The buyer can take back a request that ops haven't handled yet. */
  r.post('/:id/cancel', async (req, res) => {
    const w = await ctx.db.tx(async (q) => returnToWallet(q, await lockPending(q, req.params.id, req.user!.id), 'cancelled', req.user!.id, null));
    ctx.emit.toUser(req.user!.id, 'wallet:changed', {});
    res.json(camel({ id: w.id, amount_paise: w.amount_paise, upi_id: w.upi_id, status: w.status, resolved_at: w.resolved_at }));
  });

  return r;
}

/** Ops side, mounted at /api/admin/withdrawals. Every action is written to the audit log in its own transaction. */
export function adminWithdrawalRoutes(ctx: Ctx) {
  const r = Router();
  r.use(authMiddleware(ctx).admin);

  r.get('/', async (req, res) => {
    const status = z.enum(['pending', 'paid', 'rejected', 'cancelled', 'all']).optional().default('pending').parse(req.query.status);
    const { rows } = await ctx.db.query(
      // Funding signals for the fraud check: account age and the user's latest card/UPI top-up.
      `SELECT w.*, u.handle, u.name, u.phone, u.banned, u.created_at AS user_created_at,
              (SELECT MAX(t.paid_at) FROM topups t WHERE t.user_id = w.user_id AND t.status = 'paid') AS last_topup_at
       FROM withdrawals w JOIN users u ON u.id = w.user_id
       WHERE ($1 = 'all' OR w.status = $1)
       ORDER BY CASE WHEN w.status = 'pending' THEN w.created_at END ASC, w.created_at DESC
       LIMIT 200`,
      [status],
    );
    res.json(camel(rows));
  });

  /** Creates a withdrawal on a user's behalf, e.g. to return a banned user's balance to their UPI ID. */
  r.post('/', async (req, res) => {
    const body = z
      .object({ userId: z.string().min(1).max(64), amountPaise, upiId, note, includeCooling: z.boolean().optional().default(false) })
      .parse(req.body);
    const { rows: u } = await ctx.db.query('SELECT id FROM users WHERE id = $1', [body.userId]);
    if (!u[0]) throw notFound('User');
    const w = await ctx.db.tx(async (q) => {
      const { includeCooling, ...input } = body;
      const w = await createWithdrawal(ctx, q, input, { includeCooling });
      await ctx.audit(req.user!.id, 'withdrawal.create', 'withdrawal', w.id, {
        userId: body.userId, amountPaise: body.amountPaise, upiId: body.upiId, note: body.note, ...(includeCooling ? { includeCooling } : {}),
      }, q);
      return w;
    });
    ctx.emit.toUser(body.userId, 'wallet:changed', {});
    res.json(camel(w));
  });

  /** Ops sent the UPI transfer: record the UTR and move the money out of the platform. */
  r.post('/:id/paid', async (req, res) => {
    const body = z.object({ reference }).parse(req.body);
    const out = await ctx.db.tx(async (q) => {
      const w = await lockPending(q, req.params.id);
      const { rows: dup } = await q.query(
        `SELECT 1 FROM withdrawals WHERE reference = $1 UNION ALL SELECT 1 FROM payouts WHERE reference = $1 LIMIT 1`,
        [body.reference],
      );
      if (dup[0]) throw conflict('DUPLICATE_REFERENCE', 'This UTR / reference is already recorded');
      const { rows } = await q.query(
        `UPDATE withdrawals SET status = 'paid', reference = $2, resolved_at = now(), resolved_by = $3
         WHERE id = $1 AND status = 'pending' RETURNING *`,
        [w.id, body.reference, req.user!.id],
      );
      await postTxn(q, 'withdrawal_paid', { type: 'withdrawal', id: w.id }, [
        { account: withdrawalAccount(w.id), amount: -w.amount_paise },
        { account: acct.payouts, amount: w.amount_paise },
      ], `UTR ${body.reference}`);
      await ctx.audit(req.user!.id, 'withdrawal.paid', 'withdrawal', w.id, {
        userId: w.user_id, amountPaise: w.amount_paise, upiId: w.upi_id, reference: body.reference,
      }, q);
      const told = await createNotification(q, w.user_id, {
        kind: 'withdrawal_paid',
        title: `${rupees(w.amount_paise)} sent to ${w.upi_id}`,
        body: `UPI reference ${body.reference}`,
        link: '/wallet',
      });
      return { w: rows[0], told };
    }).catch((err) => {
      if (isUniqueViolation(err)) throw conflict('DUPLICATE_REFERENCE', 'This UTR / reference is already recorded');
      throw err;
    });
    pushNotifications(ctx.emit, [out.told]);
    res.json(camel(out.w));
  });

  /** Ops won't pay this one (wrong UPI ID, suspected fraud): the money goes back to the wallet. */
  r.post('/:id/reject', async (req, res) => {
    const body = z.object({ note }).parse(req.body);
    const { w, told } = await ctx.db.tx(async (q) => {
      const w = await returnToWallet(q, await lockPending(q, req.params.id), 'rejected', req.user!.id, body.note);
      await ctx.audit(req.user!.id, 'withdrawal.reject', 'withdrawal', w.id, {
        userId: w.user_id, amountPaise: w.amount_paise, upiId: w.upi_id, note: body.note,
      }, q);
      const told = await createNotification(q, w.user_id, {
        kind: 'withdrawal_rejected',
        title: `Withdrawal of ${rupees(w.amount_paise)} not sent`,
        body: `The money is back in your wallet. ${body.note}`,
        link: '/wallet',
      });
      return { w, told };
    });
    ctx.emit.toUser(w.user_id, 'wallet:changed', {});
    pushNotifications(ctx.emit, [told]);
    res.json(camel(w));
  });

  return r;
}
