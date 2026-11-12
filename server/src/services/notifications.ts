// In-app notifications: a row in `notifications` plus a 'notify' socket event to the user's room.
//
// Inside a transaction, write rows with createNotification(s) and push them with pushNotifications()
// only after COMMIT, so a rolled-back transaction never tells anyone anything. Fan-outs to many users
// (followers, watchers, admins) are one set-based INSERT, never a loop of round trips.
import type { Queryable } from '../db/index.ts';
import { uid } from '../lib/util.ts';
import type { Emitter } from './emitter.ts';

export interface NotificationInput {
  kind: string;
  title: string;
  body?: string;
  link?: string;
  /** Socket payload only (not stored): lets the client skip a toast when the user is already in that show. */
  showId?: string;
  lotId?: string;
}

/** A notification row already written (usually inside a transaction), waiting to be pushed after COMMIT. */
export interface PendingNotification {
  userId: string;
  payload: Record<string, unknown>;
}

const payloadOf = (id: string, n: NotificationInput) => ({
  id,
  kind: n.kind,
  title: n.title,
  body: n.body ?? '',
  link: n.link ?? null,
  ...(n.showId ? { showId: n.showId } : {}),
  ...(n.lotId ? { lotId: n.lotId } : {}),
  createdAt: new Date().toISOString(),
});

export async function createNotification(q: Queryable, userId: string, n: NotificationInput): Promise<PendingNotification> {
  const id = uid();
  await q.query('INSERT INTO notifications (id, user_id, kind, title, body, link) VALUES ($1,$2,$3,$4,$5,$6)', [
    id, userId, n.kind, n.title, n.body ?? '', n.link ?? null,
  ]);
  return { userId, payload: payloadOf(id, n) };
}

/** The same notification for many users in one INSERT. */
export async function createNotifications(q: Queryable, userIds: string[], n: NotificationInput): Promise<PendingNotification[]> {
  const ids = [...new Set(userIds)];
  if (!ids.length) return [];
  const { rows } = await q.query<{ id: string; user_id: string }>(
    `INSERT INTO notifications (id, user_id, kind, title, body, link)
     SELECT gen_random_uuid()::text, u, $2, $3, $4, $5 FROM unnest($1::text[]) AS u
     RETURNING id, user_id`,
    [ids, n.kind, n.title, n.body ?? '', n.link ?? null],
  );
  return rows.map((r) => ({ userId: r.user_id, payload: payloadOf(r.id, n) }));
}

/**
 * The latest notification of this kind and link already written for the user, as a PendingNotification
 * (e.g. one written by a transaction that committed after its caller gave up on it, so it was never pushed).
 * `extra` adds the socket-only fields (showId, lotId).
 */
export async function findNotification(
  q: Queryable,
  userId: string,
  kind: string,
  link: string,
  extra: Pick<NotificationInput, 'showId' | 'lotId'> = {},
): Promise<PendingNotification | null> {
  const { rows } = await q.query<{ id: string; title: string; body: string; created_at: Date | string }>(
    `SELECT id, title, body, created_at FROM notifications WHERE user_id = $1 AND kind = $2 AND link = $3
     ORDER BY created_at DESC LIMIT 1`,
    [userId, kind, link],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    userId,
    payload: { ...payloadOf(r.id, { kind, title: r.title, body: r.body, link, ...extra }), createdAt: new Date(r.created_at).toISOString() },
  };
}

export function pushNotifications(emit: Emitter, list: PendingNotification[]) {
  for (const p of list) emit.toUser(p.userId, 'notify', p.payload);
}

/** Writes and pushes at once. Inside a transaction prefer createNotification + pushNotifications after COMMIT. */
export async function notify(q: Queryable, emit: Emitter, userId: string, n: NotificationInput) {
  pushNotifications(emit, [await createNotification(q, userId, n)]);
}

/** 'ops_alert' for every active admin (settlement failures, automatic suspensions...). */
export async function createAdminAlert(q: Queryable, n: Omit<NotificationInput, 'kind'>): Promise<PendingNotification[]> {
  const alert: NotificationInput = { ...n, kind: 'ops_alert' };
  const { rows } = await q.query<{ id: string; user_id: string }>(
    `INSERT INTO notifications (id, user_id, kind, title, body, link)
     SELECT gen_random_uuid()::text, id, 'ops_alert', $1, $2, $3 FROM users WHERE is_admin AND NOT banned
     RETURNING id, user_id`,
    [n.title, n.body ?? '', n.link ?? '/admin'],
  );
  return rows.map((r) => ({ userId: r.user_id, payload: payloadOf(r.id, alert) }));
}

/** Everyone who tapped "Remind me" on a show (e.g. the show was cancelled or moved). */
export async function createReminderNotifications(q: Queryable, showId: string, n: NotificationInput): Promise<PendingNotification[]> {
  const { rows } = await q.query<{ id: string; user_id: string }>(
    `INSERT INTO notifications (id, user_id, kind, title, body, link)
     SELECT gen_random_uuid()::text, r.user_id, $2, $3, $4, $5 FROM show_reminders r WHERE r.show_id = $1
     RETURNING id, user_id`,
    [showId, n.kind, n.title, n.body ?? '', n.link ?? null],
  );
  return rows.map((r) => ({ userId: r.user_id, payload: payloadOf(r.id, n) }));
}

/**
 * Tells followers of the seller and everyone who tapped "Remind me" that the show is live.
 * One INSERT ... SELECT. A user is told once per show (a double go-live can't notify twice), and
 * followers are skipped when the seller already went live with another show in the last 2 hours
 * (no "X is LIVE" spam from restarting shows); reminder holders always hear about it.
 * Production: also push via FCM and WhatsApp (Gupshup/Interakt) from here.
 */
export async function notifyShowLive(
  q: Queryable,
  emit: Emitter,
  show: { id: string; seller_id: string; title: string },
  storeName: string,
): Promise<number> {
  const link = `/show/${show.id}`;
  const n: NotificationInput = { kind: 'show_live', title: `${storeName} is LIVE now`, body: show.title, link, showId: show.id };
  const { rows } = await q.query<{ id: string; user_id: string }>(
    `INSERT INTO notifications (id, user_id, kind, title, body, link)
     SELECT gen_random_uuid()::text, t.user_id, 'show_live', $3, $4, $5
     FROM (
       SELECT f.follower_id AS user_id FROM follows f
       WHERE f.seller_id = $1
         AND NOT EXISTS (SELECT 1 FROM shows o WHERE o.seller_id = $1 AND o.id <> $2 AND o.started_at > now() - interval '2 hours')
       UNION
       SELECT r.user_id FROM show_reminders r WHERE r.show_id = $2
     ) t
     JOIN users u ON u.id = t.user_id AND NOT u.banned
     WHERE t.user_id <> $1
       AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.user_id = t.user_id AND x.kind = 'show_live' AND x.link = $5)
     RETURNING id, user_id`,
    [show.seller_id, show.id, n.title, n.body, link],
  );
  pushNotifications(emit, rows.map((r) => ({ userId: r.user_id, payload: payloadOf(r.id, n) })));
  return rows.length;
}

/** F5: a lot someone saved has just started ('saved_lot_live'). */
export async function notifyWatchers(
  q: Queryable,
  emit: Emitter,
  lot: { id: string; title: string; showId: string; sellerId: string },
): Promise<number> {
  const n: NotificationInput = {
    kind: 'saved_lot_live',
    title: `${lot.title} is up for auction now`,
    body: 'An item you saved just went live. Jump in before the timer runs out.',
    link: `/show/${lot.showId}`,
    showId: lot.showId,
    lotId: lot.id,
  };
  const { rows } = await q.query<{ id: string; user_id: string }>(
    `INSERT INTO notifications (id, user_id, kind, title, body, link)
     SELECT gen_random_uuid()::text, w.user_id, 'saved_lot_live', $2, $3, $4
     FROM watchlist w JOIN users u ON u.id = w.user_id AND NOT u.banned
     WHERE w.lot_id = $1 AND w.user_id <> $5
     RETURNING id, user_id`,
    [lot.id, n.title, n.body, n.link, lot.sellerId],
  );
  pushNotifications(emit, rows.map((r) => ({ userId: r.user_id, payload: payloadOf(r.id, n) })));
  return rows.length;
}
