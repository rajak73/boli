// Risk signals around the linked-account (shill-bidding) check (round 4, B4).
//
// The engine refuses a bid, max bid or Buy Now when one of the bidder's phone numbers matches the seller's
// (LINKED_ACCOUNT). The delivery-address phone is not verified, so without limits that refusal is an oracle: edit
// the address phone, try a bid, learn whether the number belongs to a seller. Three defences:
// - the refusal never says a phone number matched (services/auction.ts LINKED_ACCOUNT_MESSAGE);
// - address-phone changes are limited to ADDRESS_PHONE_CHANGES_PER_DAY (PATCH /api/me);
// - LINKED_ACCOUNT_ALERT_AFTER refusals of one user within 24 hours alert the admins, once a day per user.
// Both counters live in risk_events (migration 006), so restarts don't reset them.
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/index.ts';
import { tooMany } from '../lib/ratelimit.ts';
import { uid } from '../lib/util.ts';
import { createAdminAlert, pushNotifications } from './notifications.ts';

/** Delivery-address phone changes a user may make per 24 hours. */
export const ADDRESS_PHONE_CHANGES_PER_DAY = 5;
/** LINKED_ACCOUNT refusals of one user within 24 hours that alert the admins. */
export const LINKED_ACCOUNT_ALERT_AFTER = 3;

/** Last 10 digits (the engine's comparison key), or null. */
const phoneKey = (p: unknown): string | null => {
  const d = typeof p === 'string' ? p.replace(/\D/g, '') : '';
  return d.length >= 10 ? d.slice(-10) : null;
};

/**
 * Call inside the transaction that saves the user's address, after locking the user row (so parallel requests
 * count one after the other). Records a change of the address phone, or throws 429 RATE_LIMITED once the user has
 * made ADDRESS_PHONE_CHANGES_PER_DAY of them in the last 24 hours. Saving the same number again is free.
 */
export async function recordAddressPhoneChange(q: Queryable, userId: string, oldPhone: unknown, newPhone: unknown) {
  if (phoneKey(oldPhone) === phoneKey(newPhone)) return;
  const { rows } = await q.query<{ n: number; oldest: Date | string | null }>(
    `SELECT COUNT(*)::int AS n, MIN(created_at) AS oldest FROM risk_events
     WHERE user_id = $1 AND kind = 'address_phone' AND created_at > now() - interval '24 hours'`,
    [userId],
  );
  if (rows[0].n >= ADDRESS_PHONE_CHANGES_PER_DAY) {
    const oldest = rows[0].oldest ? new Date(rows[0].oldest).getTime() : Date.now();
    throw tooMany(
      Math.max(60_000, oldest + 86_400_000 - Date.now()),
      `You can change the delivery phone number ${ADDRESS_PHONE_CHANGES_PER_DAY} times a day. Try again tomorrow, or contact support.`,
    );
  }
  await q.query(`INSERT INTO risk_events (id, user_id, kind) VALUES ($1, $2, 'address_phone')`, [uid(), userId]);
}

/**
 * Records one LINKED_ACCOUNT refusal (lotId: the lot that was bid on, to name the seller) and, when it is the user's
 * LINKED_ACCOUNT_ALERT_AFTER-th within 24 hours and no alert went out for them in that time, alerts every admin.
 * Runs after the refused bid's transaction; the alert is pushed after this one commits.
 */
export async function recordLinkedAccountRefusal(ctx: Pick<Ctx, 'db' | 'emit'>, userId: string, lotId: string | null): Promise<boolean> {
  const alerts = await ctx.db.tx(async (q) => {
    // One user's refusals are counted one at a time, so parallel refusals can't both send (or both skip) the alert.
    const { rows: user } = await q.query<{ handle: string }>('SELECT handle FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!user[0]) return [];
    const { rows: lot } = lotId
      ? await q.query<{ seller_id: string }>('SELECT sh.seller_id FROM lots l JOIN shows sh ON sh.id = l.show_id WHERE l.id = $1', [lotId])
      : { rows: [] as { seller_id: string }[] };
    await q.query(`INSERT INTO risk_events (id, user_id, kind, ref_id) VALUES ($1, $2, 'linked_account', $3)`, [
      uid(), userId, lot[0]?.seller_id ?? null,
    ]);
    const { rows: recent } = await q.query<{ n: number; stores: string[] | null }>(
      `SELECT COUNT(*)::int AS n, array_agg(DISTINCT se.store_name) FILTER (WHERE se.store_name IS NOT NULL) AS stores
       FROM risk_events r LEFT JOIN sellers se ON se.user_id = r.ref_id
       WHERE r.user_id = $1 AND r.kind = 'linked_account' AND r.created_at > now() - interval '24 hours'`,
      [userId],
    );
    if (recent[0].n < LINKED_ACCOUNT_ALERT_AFTER) return [];
    const { rows: alerted } = await q.query(
      `SELECT 1 FROM risk_events WHERE user_id = $1 AND kind = 'linked_account_alert' AND created_at > now() - interval '24 hours' LIMIT 1`,
      [userId],
    );
    if (alerted[0]) return [];
    await q.query(`INSERT INTO risk_events (id, user_id, kind) VALUES ($1, $2, 'linked_account_alert')`, [uid(), userId]);
    const stores = (recent[0].stores ?? []).slice(0, 5);
    return createAdminAlert(q, {
      title: `@${user[0].handle}: ${recent[0].n} linked-account refusals in 24 hours`,
      body:
        `Bids by @${user[0].handle} were refused ${recent[0].n} times for sharing a phone number with ` +
        `${stores.length ? stores.join(', ') : 'a seller'}. They may be shill bidding, or testing whose number is whose ` +
        'by editing their delivery phone. Review the account in Admin › Users.',
      link: '/admin',
    });
  });
  pushNotifications(ctx.emit, alerts);
  return alerts.length > 0;
}
