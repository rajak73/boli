// Show lifecycle: go live, end, kill switch (and the go-live block after it), cancel, automatic end, and
// chat/system messages. Relisting lives in the seller routes (POST /seller/lots/:id/relist).
// Ending a show and the kill switch run under the engine's per-show lock (the same lock startLot takes),
// so a lot can never start in a show that is being closed.
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/index.ts';
import { moderateChat } from '../lib/moderation.ts';
import { badRequest, conflict, forbidden, HttpError, notFound, uid } from '../lib/util.ts';
import type { Emitter } from './emitter.ts';
import {
  createNotification,
  createReminderNotifications,
  notify,
  notifyShowLive,
  pushNotifications,
  type PendingNotification,
} from './notifications.ts';
import { closeVideoRoom } from './video.ts';

const logError = (what: string) => (err: unknown) => console.error(`[shows] ${what} failed`, err);

export async function getOwnedShow(ctx: Ctx, sellerId: string, showId: string) {
  const { rows } = await ctx.db.query('SELECT * FROM shows WHERE id = $1', [showId]);
  const show = rows[0];
  if (!show) throw notFound('Show');
  if (show.seller_id !== sellerId) throw notFound('Show'); // same answer as an unknown id (round 4 B7)
  return show;
}

/** Writes a system line into a show's chat and broadcasts it. */
export async function systemMessage(q: Queryable, emit: Emitter, showId: string, text: string) {
  const msg = { id: uid(), showId, user: null, text, system: true, createdAt: new Date().toISOString() };
  await q.query('INSERT INTO chat_messages (id, show_id, user_id, text, system) VALUES ($1,$2,NULL,$3,TRUE)', [msg.id, showId, text]);
  emit.toShow(showId, 'chat:message', msg);
}

export async function postSystemMessage(ctx: Ctx, showId: string, text: string) {
  await systemMessage(ctx.db, ctx.emit, showId, text);
}

/** A system line only the host sees (e.g. "@x was muted"): sent to their own sockets, never stored in the show's chat. */
export function hostNote(ctx: Ctx, hostId: string, showId: string, text: string) {
  ctx.emit.toUser(hostId, 'chat:message', { id: uid(), showId, user: null, text, system: true, private: true, createdAt: new Date().toISOString() });
}

/** How long a Trust & Safety kill switch keeps the seller from going live again, unless an admin clears it (FLOWS-13). */
export const LIVE_BLOCK_HOURS = 24;
/** The audit action that lifts a seller's go-live block (written by the admin route and by reinstatement). */
export const CLEAR_LIVE_BLOCK = 'seller.clear_live_block';

/**
 * SQL for the end of a seller's go-live block, or NULL: the latest kill switch on one of their shows in the
 * last LIVE_BLOCK_HOURS that no admin has cleared since. `seller` is the SQL expression for the seller id.
 */
export const liveBlockedUntilSql = (seller: string) => `(
  SELECT MAX(bs.ended_at) + interval '${LIVE_BLOCK_HOURS} hours' FROM shows bs
  WHERE bs.seller_id = ${seller} AND bs.stopped_by_admin AND bs.ended_at > now() - interval '${LIVE_BLOCK_HOURS} hours'
    AND NOT EXISTS (SELECT 1 FROM admin_actions ba WHERE ba.action = '${CLEAR_LIVE_BLOCK}' AND ba.target_type = 'seller'
                    AND ba.target_id = bs.seller_id AND ba.created_at >= bs.ended_at))`;

/** When the seller's go-live block ends, or null when they may go live. */
export async function liveBlockedUntil(q: Queryable, sellerId: string): Promise<Date | null> {
  const { rows } = await q.query<{ until: Date | string | null }>(`SELECT ${liveBlockedUntilSql('$1')} AS until`, [sellerId]);
  return rows[0]?.until ? new Date(rows[0].until) : null;
}

const istTime = (t: Date) =>
  t.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

export async function postChatMessage(ctx: Ctx, showId: string, user: { id: string; handle: string }, raw: string) {
  const { text, flagged } = moderateChat(raw);
  if (!text) return null;
  const msg = { id: uid(), showId, user: { id: user.id, handle: user.handle }, text, system: false, flagged, createdAt: new Date().toISOString() };
  await ctx.db.query('INSERT INTO chat_messages (id, show_id, user_id, text) VALUES ($1,$2,$3,$4)', [msg.id, showId, user.id, text]);
  ctx.emit.toShow(showId, 'chat:message', msg);
  return msg;
}

/**
 * Takes a scheduled show live. Guarded (AND status = 'scheduled') and serialised per seller, so a double
 * tap or two devices go live once and notify once. Viewers hear 'show:status' straight away; follower
 * notifications and the chat line are sent after, without holding up the response.
 */
export async function goLive(ctx: Ctx, sellerId: string, showId: string) {
  const show = await getOwnedShow(ctx, sellerId, showId);
  if (show.status === 'live') return show;
  if (show.status !== 'scheduled') throw badRequest('BAD_STATE', `Show is ${show.status}`);
  const out = await ctx.db.tx(async (q) => {
    // Row lock on the seller: two of their shows can't both pass the "already live" check.
    const { rows: s } = await q.query<{ store_name: string; status: string; banned: boolean }>(
      `SELECT se.store_name, se.status, u.banned FROM sellers se JOIN users u ON u.id = se.user_id
       WHERE se.user_id = $1 FOR UPDATE OF se`,
      [sellerId],
    );
    if (!s[0] || s[0].status !== 'approved' || s[0].banned) throw forbidden('Approved sellers only');
    // Checked under the seller lock, which the admin's "clear live block" takes too.
    const blockedUntil = await liveBlockedUntil(q, sellerId);
    if (blockedUntil) {
      throw new HttpError(
        403,
        'LIVE_BLOCKED',
        `Boli Trust & Safety stopped one of your shows. You can go live again after ${istTime(blockedUntil)}, or contact support.`,
        { until: blockedUntil.toISOString() },
      );
    }
    const { rows: other } = await q.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'live' AND id <> $2`, [sellerId, showId]);
    if (other[0]) throw badRequest('ALREADY_LIVE', 'You already have another live show');
    const { rows } = await q.query(`UPDATE shows SET status = 'live', started_at = now() WHERE id = $1 AND status = 'scheduled' RETURNING *`, [
      showId,
    ]);
    return { show: rows[0] ?? null, storeName: s[0].store_name };
  });
  if (!out.show) {
    // A concurrent go-live won: report the show as it is now, without notifying anyone a second time.
    const { rows } = await ctx.db.query('SELECT * FROM shows WHERE id = $1', [showId]);
    if (rows[0]?.status === 'live') return rows[0];
    throw conflict('STATE_CHANGED', `Show is ${rows[0]?.status ?? 'gone'}`);
  }
  ctx.emit.toShow(showId, 'show:status', { showId, status: 'live' });
  postSystemMessage(ctx, showId, `${out.storeName} is live! Bids are binding. Shipping is charged once per show.`).catch(
    logError('go-live chat line'),
  );
  notifyShowLive(ctx.db, ctx.emit, out.show, out.storeName).catch(logError('go-live notifications'));
  return out.show;
}

/** Seller ends their show. Waits for nothing: refuses while a lot is running or its sale is being booked. */
export async function endShow(ctx: Ctx, sellerId: string, showId: string) {
  await getOwnedShow(ctx, sellerId, showId);
  await ctx.engine.withShowLock(showId, async () => {
    const { rows } = await ctx.db.query('SELECT status FROM shows WHERE id = $1', [showId]);
    if (rows[0]?.status !== 'live') throw badRequest('BAD_STATE', 'Show is not live');
    if (ctx.engine.hasActiveLot(showId)) throw badRequest('LOT_ACTIVE', 'Wait for the running auction to finish');
    await closeShow(ctx, showId, false);
  });
}

/** Trust & Safety kill switch: cancels the running lot (holds released, bidders told) and ends the show. */
export async function adminStopShow(ctx: Ctx, showId: string) {
  await ctx.engine.withShowLock(showId, async () => {
    const { rows } = await ctx.db.query('SELECT status FROM shows WHERE id = $1', [showId]);
    if (!rows[0]) throw notFound('Show');
    if (rows[0].status !== 'live') throw badRequest('BAD_STATE', 'Show is not live');
    await ctx.engine.cancelActive(showId, 'cancelled', 'admin');
    postSystemMessage(ctx, showId, 'This show was stopped by Boli Trust & Safety.').catch(logError('kill switch chat line'));
    await closeShow(ctx, showId, true);
  });
}

/**
 * Ends a live show (guarded) and gives its unshipped orders a ship-by deadline, in one transaction.
 * Buy Now and settlement lock the show row FOR SHARE, so an order created at the same moment either
 * lands before (and gets its ship_by here) or sees the show ended. Call under engine.withShowLock.
 */
async function closeShow(ctx: Ctx, showId: string, byAdmin: boolean) {
  const closed = await ctx.db.tx(async (q) => {
    const { rows } = await q.query(
      `UPDATE shows SET status = 'ended', ended_at = now(), stopped_by_admin = $2 WHERE id = $1 AND status = 'live' RETURNING id`,
      [showId, byAdmin],
    );
    if (!rows[0]) return false;
    await q.query(
      `UPDATE orders SET ship_by = now() + ($2::int * interval '1 hour')
       WHERE show_id = $1 AND ship_by IS NULL AND status IN ('paid','packed')`,
      [showId, ctx.config.rules.shipWithinHours],
    );
    return true;
  });
  if (!closed) throw conflict('STATE_CHANGED', 'This show is no longer live');
  ctx.emit.toShow(showId, 'show:status', { showId, status: 'ended' });
  void closeVideoRoom(ctx.config, showId);
}

/**
 * Cancels a scheduled show (seller, suspension, or the 24h-overdue job): guarded, tells everyone who
 * tapped "Remind me" (and optionally the seller), and clears the reminders. Returns false if it was not
 * scheduled any more.
 */
export async function cancelScheduledShow(ctx: Ctx, showId: string, reason: string, opts: { notifySeller?: boolean } = {}) {
  const pending = await ctx.db.tx(async (q) => {
    const { rows } = await q.query<{ seller_id: string; title: string }>(
      `UPDATE shows SET status = 'cancelled' WHERE id = $1 AND status = 'scheduled' RETURNING seller_id, title`,
      [showId],
    );
    const show = rows[0];
    if (!show) return null;
    const out: PendingNotification[] = await createReminderNotifications(q, showId, {
      kind: 'show_cancelled',
      title: `${show.title} was cancelled`,
      body: reason,
      link: `/show/${showId}`,
      showId,
    });
    await q.query('DELETE FROM show_reminders WHERE show_id = $1', [showId]);
    if (opts.notifySeller) {
      out.push(
        await createNotification(q, show.seller_id, {
          kind: 'show_cancelled',
          title: `Your show ${show.title} was cancelled`,
          body: reason,
          link: '/seller',
        }),
      );
    }
    return out;
  });
  if (!pending) return false;
  pushNotifications(ctx.emit, pending);
  ctx.emit.toShow(showId, 'show:status', { showId, status: 'cancelled' });
  return true;
}

/** Jobs: ends an abandoned live show (never while a lot runs) so its orders get a ship-by date. */
export async function autoEndShow(ctx: Ctx, showId: string, why: string): Promise<boolean> {
  return ctx.engine.withShowLock(showId, async () => {
    const { rows } = await ctx.db.query<{ status: string; seller_id: string; title: string }>(
      'SELECT status, seller_id, title FROM shows WHERE id = $1',
      [showId],
    );
    const show = rows[0];
    if (!show || show.status !== 'live' || ctx.engine.hasActiveLot(showId)) return false;
    await systemMessage(ctx.db, ctx.emit, showId, `This show was ended automatically: ${why}.`).catch(logError('auto-end chat line'));
    await closeShow(ctx, showId, false);
    await notify(ctx.db, ctx.emit, show.seller_id, {
      kind: 'show_auto_ended',
      title: `${show.title} was ended automatically`,
      body: `${why}. Your orders from it now have a ship-by date.`,
      link: '/seller/orders',
    }).catch(logError('auto-end seller notification'));
    return true;
  });
}
