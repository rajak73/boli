// Double-entry ledger. Every movement of money is a transaction whose entries sum to zero,
// so balances can always be reconciled.
import type { Queryable } from '../db/index.ts';
import { uid } from '../lib/util.ts';

export const acct = {
  wallet: (userId: string) => `wallet:${userId}`,
  escrow: (orderId: string) => `escrow:${orderId}`,
  seller: (sellerId: string) => `seller:${sellerId}`,
  commission: 'platform:commission',
  gst: 'platform:gst_output',
  tds: 'platform:tds_payable',
  gateway: 'external:gateway', // money coming in from Razorpay
  payouts: 'external:payouts', // money sent out to seller bank accounts and UPI withdrawals
} as const;

export interface Entry {
  account: string;
  amount: number; // paise, positive = credit to that account's balance
}

/** Writes one balanced transaction (header + entries) in a single statement. Returns the txn id. */
export async function postTxn(
  q: Queryable,
  kind: string,
  ref: { type: string; id: string },
  entries: Entry[],
  memo?: string,
): Promise<string> {
  const nonZero = entries.filter((e) => e.amount !== 0);
  for (const e of nonZero) {
    if (!Number.isSafeInteger(e.amount)) throw new Error(`Ledger amount must be integer paise: ${e.amount}`);
  }
  const sum = nonZero.reduce((s, e) => s + e.amount, 0);
  if (sum !== 0) throw new Error(`Unbalanced ledger txn (${kind}): sum=${sum}`);
  const id = uid();
  const params: unknown[] = [id, kind, ref.type, ref.id, memo ?? null];
  if (!nonZero.length) {
    await q.query('INSERT INTO ledger_txns (id, kind, ref_type, ref_id, memo) VALUES ($1, $2, $3, $4, $5)', params);
    return id;
  }
  const values = nonZero.map((e) => {
    params.push(e.account, e.amount);
    return `($1, $${params.length - 1}, $${params.length})`;
  });
  await q.query(
    `WITH t AS (INSERT INTO ledger_txns (id, kind, ref_type, ref_id, memo) VALUES ($1, $2, $3, $4, $5))
     INSERT INTO ledger_entries (txn_id, account, amount_paise) VALUES ${values.join(', ')}`,
    params,
  );
  return id;
}

export async function balance(q: Queryable, account: string): Promise<number> {
  const { rows } = await q.query<{ b: number }>(
    'SELECT COALESCE(SUM(amount_paise),0)::float8 AS b FROM ledger_entries WHERE account = $1',
    [account],
  );
  return rows[0].b;
}

export async function balancesByPrefix(q: Queryable, prefix: string): Promise<Record<string, number>> {
  const { rows } = await q.query<{ account: string; b: number }>(
    `SELECT account, SUM(amount_paise)::float8 AS b FROM ledger_entries WHERE account LIKE $1 GROUP BY account`,
    [prefix + '%'],
  );
  return Object.fromEntries(rows.map((r) => [r.account, r.b]));
}
