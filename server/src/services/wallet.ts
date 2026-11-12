// Buyer wallet: balance comes from the ledger; "held" is money reserved by active top bids.
import type { Queryable } from '../db/index.ts';
import { acct, balance, postTxn } from './ledger.ts';

export interface WalletSummary {
  balance: number;
  held: number;
  available: number;
}

export async function walletSummary(q: Queryable, userId: string): Promise<WalletSummary> {
  const bal = await balance(q, acct.wallet(userId));
  const { rows } = await q.query<{ h: number }>(
    `SELECT COALESCE(SUM(amount_paise),0)::float8 AS h FROM wallet_holds WHERE user_id = $1 AND status = 'active'`,
    [userId],
  );
  const held = rows[0].h;
  return { balance: bal, held, available: bal - held };
}

/** Top-up money can't be withdrawn until this many days after it was credited (stolen-card cash-out). */
export const TOPUP_COOLING_DAYS = 7;

export interface WithdrawableSummary extends WalletSummary {
  /** Top-up money credited in the cooling window that is still in the wallet (money is spent oldest-first). */
  coolingPaise: number;
  /** What may leave the wallet now: max(0, balance - held - coolingPaise). */
  withdrawable: number;
  /** When the oldest cooling top-up becomes withdrawable (ISO time), or null when nothing is cooling. */
  nextReleaseAt: string | null;
}

/**
 * How much of the wallet can be withdrawn: balance minus active holds minus top-ups credited in the last
 * `coolingDays` that haven't been spent yet. Spending is counted oldest money first, so what is left in the
 * wallet is the newest money; the part of it that came from recent top-ups is cooling.
 *
 * Money that comes back doesn't count as new money: a refunded order nets against its purchase and a
 * returned withdrawal against its request (a top-up spent on an order that was later refunded is still the
 * same top-up), and top-up reversals (bank refunds, chargebacks) reduce the top-up they belong to.
 *
 * Call it after lockUser(q, userId) in the same transaction, then move the money in that transaction.
 */
export async function withdrawableBalance(q: Queryable, userId: string, opts: { coolingDays?: number } = {}): Promise<WithdrawableSummary> {
  const days = opts.coolingDays ?? TOPUP_COOLING_DAYS;
  // One row per source of money: a top-up with its reversals, an order (purchases minus refunds), a
  // withdrawal (request minus its return), or any other transaction on its own.
  const { rows } = await q.query<{ kind: string; net: number; recent: boolean; release_at: Date | string }>(
    `SELECT g.kind, SUM(g.amount)::float8 AS net, MIN(g.at) > now() - make_interval(days => $2::int) AS recent,
            MIN(g.at) + make_interval(days => $2::int) AS release_at, MIN(g.seq) AS first_seq, MIN(g.at) AS first_at
     FROM (
       SELECT CASE WHEN x.ref_type IN ('topup', 'topup_reversal') THEN 'topup' ELSE x.ref_type END AS kind,
              CASE WHEN x.ref_type = 'topup_reversal' THEN split_part(x.ref_id, ':', 1) ELSE x.ref_id END AS ref,
              e.amount_paise AS amount, x.created_at AS at, e.id AS seq
       FROM ledger_entries e JOIN ledger_txns x ON x.id = e.txn_id
       WHERE e.account = $1
     ) g
     GROUP BY g.kind, g.ref
     ORDER BY first_at DESC, first_seq DESC`,
    [`wallet:${userId}`, days],
  );
  const bal = rows.reduce((s, r) => s + r.net, 0);
  const { rows: h } = await q.query<{ h: number }>(
    `SELECT COALESCE(SUM(amount_paise),0)::float8 AS h FROM wallet_holds WHERE user_id = $1 AND status = 'active'`,
    [userId],
  );
  const held = h[0].h;
  // What is left in the wallet is the newest money: walk the credits newest first until the balance is covered.
  let left = Math.max(0, bal);
  let cooling = 0;
  let nextReleaseAt: string | null = null;
  for (const r of rows) {
    if (left <= 0) break;
    if (r.net <= 0) continue;
    const take = Math.min(r.net, left);
    left -= take;
    if (r.kind === 'topup' && r.recent) {
      cooling += take;
      nextReleaseAt = new Date(r.release_at).toISOString(); // rows are newest first: the last one is the oldest
    }
  }
  return {
    balance: bal,
    held,
    available: bal - held,
    coolingPaise: cooling,
    withdrawable: Math.max(0, bal - held - cooling),
    nextReleaseAt,
  };
}

/** Row-locks the user so concurrent money operations for the same user run one at a time (Postgres). */
export async function lockUser(q: Queryable, userId: string) {
  const { rows } = await q.query(
    'SELECT id, handle, banned, is_adult, address FROM users WHERE id = $1 FOR UPDATE',
    [userId],
  );
  if (!rows[0]) throw new Error('User not found');
  return rows[0] as { id: string; handle: string; banned: boolean; is_adult: boolean; address: unknown };
}

/** Credits a paid top-up exactly once (safe to call again from the webhook and the client callback). */
export async function creditTopup(q: Queryable, topupId: string, providerPaymentId: string | null): Promise<boolean> {
  const { rows } = await q.query('SELECT * FROM topups WHERE id = $1 FOR UPDATE', [topupId]);
  const t = rows[0];
  if (!t) throw new Error('Top-up not found');
  if (t.status === 'paid') return false;
  await q.query(`UPDATE topups SET status='paid', provider_payment_id=$2, paid_at=now() WHERE id=$1`, [
    topupId, providerPaymentId,
  ]);
  await postTxn(q, 'topup', { type: 'topup', id: topupId }, [
    { account: acct.gateway, amount: -t.amount_paise },
    { account: acct.wallet(t.user_id), amount: t.amount_paise },
  ]);
  return true;
}
