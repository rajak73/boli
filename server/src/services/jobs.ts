// Background jobs: release escrow after the dispute window, simulate courier delivery, give every order a
// ship-by date, end abandoned live shows, cancel shows that never started, flag and strike late shipping,
// refund orders that never ship, suspend sellers with too many strikes, repair engine leftovers, and send the
// "starts in 15 minutes" reminders (in-app, plus web push where it is on).
//
// Every step is safe to run twice at the same time: each write is a guarded UPDATE (or goes through a
// service that locks the row and checks its status), and a step that fails doesn't stop the others.
import type { Ctx } from '../context.ts';
import { reportJobFailure } from '../lib/observability.ts';
import { HttpError } from '../lib/util.ts';
import { suspendSeller } from './moderation.ts';
import { createNotification, createNotifications, notify, pushNotifications, type PendingNotification } from './notifications.ts';
import { addStrike, completeOrder, markDelivered, refundOrder } from './orders.ts';
import { sendPush } from './push.ts';
import { autoEndShow, cancelScheduledShow } from './shows.ts';

export interface JobStats {
  completed: number;
  autoDelivered: number;
  shipBySet: number;
  liveShowsEnded: number;
  scheduledCancelled: number;
  slaFlagged: number;
  strikes: number;
  autoRefunded: number;
  sellersSuspended: number;
  lotsRecovered: number;
  purchaseRequestsPruned: number;
  /** "Starts in 15 minutes" pushes sent this run (people with push on; one per show and user, ever). */
  showStartingPushes: number;
  /** "Starts in 15 minutes" in-app notifications written this run (everyone, push or not; once per show and user). */
  showStartingNotified: number;
}

const BATCH = 500;
/** A show live for longer than this many times STALE_LIVE_SHOW_HOURS is ended even if it looks busy. */
const HARD_LIVE_LIMIT_FACTOR = 3;
/** A show past STALE_LIVE_SHOW_HOURS is ended once nothing happened in it for this many minutes. */
const TOO_LONG_IDLE_MINUTES = 10;
/** Buy Now request ids are kept this long for replays (a retry comes within minutes). */
const PURCHASE_REQUEST_TTL_DAYS = 7;
/** Followers and reminder holders get a push this many minutes before a scheduled show. */
export const SHOW_STARTING_PUSH_MINUTES = 15;

/** Another run (or a person) got there first: not an error. */
const isRace = (err: unknown) => err instanceof HttpError && ['STATE_CHANGED', 'BAD_STATE'].includes(err.code);

export async function runJobsOnce(ctx: Ctx): Promise<JobStats> {
  const { db, emit, config } = ctx;
  const r = config.rules;
  const stats: JobStats = {
    completed: 0,
    autoDelivered: 0,
    shipBySet: 0,
    liveShowsEnded: 0,
    scheduledCancelled: 0,
    slaFlagged: 0,
    strikes: 0,
    autoRefunded: 0,
    sellersSuspended: 0,
    lotsRecovered: 0,
    purchaseRequestsPruned: 0,
    showStartingPushes: 0,
    showStartingNotified: 0,
  };
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      void reportJobFailure(ctx, name, err);
    }
  };
  const each = async (name: string, ids: string[], fn: (id: string) => Promise<boolean | void>) => {
    let n = 0;
    for (const id of ids) {
      try {
        if ((await fn(id)) !== false) n++;
      } catch (err) {
        if (!isRace(err)) void reportJobFailure(ctx, name, err, { id });
      }
    }
    return n;
  };

  // 1) Delivered + dispute window passed + no open dispute -> release escrow to the seller.
  await step('escrow release', async () => {
    const { rows } = await db.query<{ id: string }>(
      `SELECT o.id FROM orders o
       WHERE o.status = 'delivered' AND o.delivered_at < now() - ($1::int * interval '1 hour')
         AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.order_id = o.id AND d.status = 'open')
       LIMIT ${BATCH}`,
      [r.disputeWindowHours],
    );
    stats.completed = await each('complete', rows.map((x) => x.id), async (id) => {
      const out = await db.tx((q) => completeOrder(q, emit, config, id));
      pushNotifications(emit, out.pending); // after COMMIT
    });
  });

  // 2) Shipped long ago without confirmation -> treat as delivered. Production: Shiprocket delivery webhooks.
  await step('auto-deliver', async () => {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM orders WHERE status = 'shipped' AND shipped_at < now() - ($1::int * interval '1 day') LIMIT ${BATCH}`,
      [r.autoDeliverDays],
    );
    stats.autoDelivered = await each('auto-deliver', rows.map((x) => x.id), async (id) => {
      const out = await db.tx((q) => markDelivered(q, emit, id, 'courier', r.disputeWindowHours));
      pushNotifications(emit, out.pending); // after COMMIT
    });
  });

  // 3) Abandoned live shows: nothing happened (no lot, bid, purchase or chat) for a while. Ending them gives
  //    their orders a ship-by date, so buyer protection starts. A busy show is never cut off mid-stream:
  //    - not yet too long: idle for IDLE_LIVE_SHOW_MINUTES, or twice that while anyone (the host's Studio
  //      included) is connected to the room (a new seller talking to a quiet audience before the first lot);
  //    - live for more than STALE_LIVE_SHOW_HOURS: idle for TOO_LONG_IDLE_MINUTES (between lots is fine);
  //    - live for more than HARD_LIVE_LIMIT_FACTOR x STALE_LIVE_SHOW_HOURS: ended (forgotten stream).
  await step('stale live shows', async () => {
    const minIdle = Math.min(r.idleLiveShowMinutes, TOO_LONG_IDLE_MINUTES);
    const { rows } = await db.query<{ id: string; too_long: boolean; hard_limit: boolean; idle_minutes: number }>(
      `SELECT t.id, t.too_long, t.hard_limit, t.idle_minutes FROM (
         SELECT sh.id,
                sh.started_at < now() - ($1::int * interval '1 hour') AS too_long,
                sh.started_at < now() - ($1::int * $3::int * interval '1 hour') AS hard_limit,
                EXTRACT(EPOCH FROM (now() - GREATEST(
                  sh.started_at,
                  (SELECT MAX(GREATEST(l.started_at, l.ended_at)) FROM lots l WHERE l.show_id = sh.id),
                  (SELECT MAX(b.created_at) FROM bids b JOIN lots l ON l.id = b.lot_id WHERE l.show_id = sh.id),
                  (SELECT MAX(oi.created_at) FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.show_id = sh.id),
                  (SELECT MAX(c.created_at) FROM chat_messages c WHERE c.show_id = sh.id)
                ))) / 60.0 AS idle_minutes
         FROM shows sh WHERE sh.status = 'live'
       ) t
       WHERE t.hard_limit OR t.idle_minutes >= $2::float8`,
      [r.staleLiveShowHours, minIdle, HARD_LIVE_LIMIT_FACTOR],
    );
    for (const s of rows) {
      // Anyone in the room, the host's Studio included: viewerCount leaves the host out, so a host talking to a quiet
      // room before the first lot used to get the short limit (pre-launch audit firstlaunch-3).
      let present = false;
      try {
        present = ctx.viewerCount(s.id) > 0 || (ctx.roomOccupied?.(s.id) ?? false);
      } catch {
        present = false;
      }
      const idleNeeded = s.too_long ? TOO_LONG_IDLE_MINUTES : present ? 2 * r.idleLiveShowMinutes : r.idleLiveShowMinutes;
      if (!s.hard_limit && s.idle_minutes < idleNeeded) continue;
      const why = s.hard_limit
        ? `it was live for more than ${r.staleLiveShowHours * HARD_LIVE_LIMIT_FACTOR} hours`
        : s.too_long
          ? `it was live for more than ${r.staleLiveShowHours} hours and nothing happened in it for ${TOO_LONG_IDLE_MINUTES} minutes`
          : `nothing happened in it for ${idleNeeded} minutes`;
      try {
        if (await autoEndShow(ctx, s.id, why)) stats.liveShowsEnded++;
      } catch (err) {
        if (!isRace(err)) console.error('[jobs] auto-end show failed', s.id, err);
      }
    }
  });

  // 4) Safety net: every unshipped order of a show that isn't live has a ship-by date.
  await step('ship-by sweeper', async () => {
    const { rows } = await db.query(
      `UPDATE orders o SET ship_by = now() + ($1::int * interval '1 hour')
       FROM shows sh
       WHERE sh.id = o.show_id AND sh.status <> 'live' AND o.ship_by IS NULL AND o.status IN ('paid','packed')
       RETURNING o.id`,
      [r.shipWithinHours],
    );
    stats.shipBySet = rows.length;
  });

  // 5) Scheduled shows that never started: cancel, tell the seller and everyone who asked for a reminder.
  await step('overdue scheduled shows', async () => {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM shows WHERE status = 'scheduled' AND scheduled_at < now() - ($1::int * interval '1 hour') LIMIT ${BATCH}`,
      [r.scheduledShowGraceHours],
    );
    stats.scheduledCancelled = await each('cancel overdue show', rows.map((x) => x.id), (id) =>
      cancelScheduledShow(ctx, id, `It did not start within ${r.scheduledShowGraceHours} hours of its scheduled time.`, {
        notifySeller: true,
      }),
    );
  });

  // 6) Missed ship-by -> flag the order (buyer may cancel), strike the seller at most once a day, tell both.
  await step('late shipping', async () => {
    const { rows } = await db.query<{ id: string; seller_id: string; buyer_id: string; show_id: string }>(
      `SELECT id, seller_id, buyer_id, show_id FROM orders
       WHERE status IN ('paid','packed') AND ship_by < now() AND sla_flagged = FALSE
       ORDER BY ship_by LIMIT ${BATCH}`,
    );
    const late = new Map<string, { orders: number; struck: boolean }>();
    for (const o of rows) {
      try {
        const out = await db.tx(async (q) => {
          const { rows: flagged } = await q.query(
            `UPDATE orders SET sla_flagged = TRUE
             WHERE id = $1 AND sla_flagged = FALSE AND status IN ('paid','packed') AND ship_by < now() RETURNING id`,
            [o.id],
          );
          if (!flagged[0]) return null; // shipped, refunded or flagged by another run meanwhile
          // Lock the seller's user row: strikes for one seller are decided one at a time.
          const { rows: s } = await q.query<{ status: string | null }>(
            `SELECT se.status FROM users u LEFT JOIN sellers se ON se.user_id = u.id WHERE u.id = $1 FOR UPDATE OF u`,
            [o.seller_id],
          );
          let struck = false;
          // Suspended sellers aren't struck again (they may still ship; the buyer is protected either way).
          if (s[0]?.status === 'approved') {
            const { rows: recent } = await q.query(
              `SELECT 1 FROM strikes WHERE user_id = $1 AND reason = 'late_shipping' AND created_at > now() - interval '24 hours' LIMIT 1`,
              [o.seller_id],
            );
            if (!recent[0]) {
              await addStrike(q, o.seller_id, 'late_shipping', o.show_id);
              struck = true;
            }
          }
          const pending: PendingNotification = await createNotification(q, o.buyer_id, {
            kind: 'sla',
            title: 'Your order is running late',
            body:
              'The seller missed the shipping deadline. You can cancel for a full refund from the order page; ' +
              `if it doesn't ship within ${r.autoRefundAfterShipByHours} hours, we refund you automatically.`,
            link: `/orders/${o.id}`,
          });
          return { struck, pending };
        });
        if (!out) continue;
        pushNotifications(emit, [out.pending]);
        stats.slaFlagged++;
        if (out.struck) stats.strikes++;
        const agg = late.get(o.seller_id) ?? { orders: 0, struck: false };
        agg.orders++;
        agg.struck ||= out.struck;
        late.set(o.seller_id, agg);
      } catch (err) {
        console.error('[jobs] late-shipping flag failed', o.id, err);
      }
    }
    // One message per seller per run, however many orders are late.
    for (const [sellerId, agg] of late) {
      await notify(db, emit, sellerId, {
        kind: 'sla',
        title: agg.orders === 1 ? 'An order missed its shipping deadline' : `${agg.orders} orders missed their shipping deadline`,
        body:
          `Ship today. Orders still unshipped ${r.autoRefundAfterShipByHours} hours after the deadline are refunded to the buyer automatically.` +
          (agg.struck ? ' A late-shipping strike was added to your account (at most one a day).' : ''),
        link: '/seller/orders',
      }).catch((err) => console.error('[jobs] late-shipping seller notice failed', sellerId, err));
    }
  });

  // 7) Still unshipped long after the deadline -> refund the buyer (both sides are told by refundOrder).
  await step('auto-refund', async () => {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM orders WHERE status IN ('paid','packed') AND ship_by < now() - ($1::int * interval '1 hour')
       ORDER BY ship_by LIMIT ${BATCH}`,
      [r.autoRefundAfterShipByHours],
    );
    stats.autoRefunded = await each('auto-refund', rows.map((x) => x.id), async (id) => {
      const out = await db.tx((q) =>
        refundOrder(q, emit, id, `The seller did not ship within ${r.autoRefundAfterShipByHours} hours of the deadline`, {
          from: ['paid', 'packed'],
          by: 'system',
          deferNotify: true,
        }),
      );
      out.publish(); // after COMMIT
    });
  });

  // 8) Too many strikes in the window -> suspend (strikes before a reinstatement don't count).
  await step('auto-suspend', async () => {
    const { rows } = await db.query<{ user_id: string; n: number }>(
      `SELECT st.user_id, COUNT(*)::int AS n
       FROM strikes st JOIN sellers se ON se.user_id = st.user_id AND se.status = 'approved'
       WHERE st.created_at > now() - ($1::int * interval '1 day')
         AND (se.reinstated_at IS NULL OR st.created_at > se.reinstated_at)
       GROUP BY st.user_id HAVING COUNT(*) >= $2`,
      [r.strikeWindowDays, r.strikesToSuspend],
    );
    for (const s of rows) {
      try {
        await suspendSeller(ctx, s.user_id, `Automatic suspension: ${s.n} strikes in ${r.strikeWindowDays} days`, null);
        stats.sellersSuspended++;
      } catch (err) {
        if (!isRace(err)) console.error('[jobs] auto-suspend failed', s.user_id, err);
      }
    }
  });

  // 9) Engine leftovers: lots 'live' in the DB that no engine runs, and holds on lots that aren't live.
  await step('engine reconciler', async () => {
    stats.lotsRecovered = await ctx.engine.reconcileOrphans();
  });

  // 10) Old Buy Now request ids (kept only so a retry of a lost answer replays instead of buying again).
  await step('purchase request cleanup', async () => {
    const { rows } = await db.query(
      `DELETE FROM purchase_requests WHERE created_at < now() - ($1::int * interval '1 day') RETURNING request_id`,
      [PURCHASE_REQUEST_TTL_DAYS],
    );
    stats.purchaseRequestsPruned = rows.length;
  });

  // 11) "Starts in 15 minutes" (wave 2 G, round 3 contract 10) for followers of the seller and reminder holders:
  // an in-app notification (kind show_starting) for everyone, even without push, and a web push for those who
  // have push on. show_push_sent records (show, user) in the same transaction as the notification rows, so each
  // person hears about a show once (overlapping runs, restarts); the socket event and the push go out after
  // COMMIT. Moving a show by 15+ minutes clears its rows (routes/seller.ts), so the new time is announced again.
  await step('show starting reminders', async () => {
    const { rows: shows } = await db.query<{ id: string; seller_id: string; title: string; store_name: string | null; minutes: number }>(
      `SELECT sh.id, sh.seller_id, sh.title, se.store_name,
              GREATEST(1, CEIL(EXTRACT(EPOCH FROM (sh.scheduled_at - now())) / 60))::int AS minutes
       FROM shows sh LEFT JOIN sellers se ON se.user_id = sh.seller_id
       WHERE sh.status = 'scheduled' AND sh.scheduled_at > now()
         AND sh.scheduled_at <= now() + ($1::int * interval '1 minute')
       ORDER BY sh.scheduled_at LIMIT ${BATCH}`,
      [SHOW_STARTING_PUSH_MINUTES],
    );
    for (const sh of shows) {
      try {
        const who = sh.store_name?.trim() || 'A seller you follow';
        let title = `${who} goes live in ${sh.minutes} min`;
        const link = `/show/${sh.id}`;
        const out = await db.tx(async (q) => {
          // Round 4 review: the show may have been cancelled, gone live or moved since the SELECT above. Re-read it
          // under a share lock (cancel, go-live, reschedule and account deletion update or lock this row, so they
          // wait for us or we for them): otherwise "goes live in 5 min" could land after "was cancelled" or "is LIVE".
          const { rows: still } = await q.query<{ minutes: number }>(
            `SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (scheduled_at - now())) / 60))::int AS minutes FROM shows
             WHERE id = $1 AND status = 'scheduled' AND scheduled_at > now() AND scheduled_at <= now() + ($2::int * interval '1 minute')
             FOR SHARE`,
            [sh.id, SHOW_STARTING_PUSH_MINUTES],
          );
          if (!still[0]) return null;
          sh.minutes = still[0].minutes;
          title = `${who} goes live in ${sh.minutes} min`;
          const { rows } = await q.query<{ user_id: string }>(
            `INSERT INTO show_push_sent (show_id, user_id)
             SELECT $1, t.user_id FROM (
               SELECT r.user_id FROM show_reminders r WHERE r.show_id = $1
               UNION SELECT f.follower_id FROM follows f WHERE f.seller_id = $2
             ) t
             JOIN users u ON u.id = t.user_id AND NOT u.banned
             WHERE t.user_id <> $2
             ON CONFLICT (show_id, user_id) DO NOTHING
             RETURNING user_id`,
            [sh.id, sh.seller_id],
          );
          if (!rows.length) return null;
          const userIds = rows.map((x) => x.user_id);
          const pending = await createNotifications(q, userIds, { kind: 'show_starting', title, body: sh.title, link, showId: sh.id });
          return { userIds, pending };
        });
        if (!out) continue;
        stats.showStartingNotified += out.userIds.length;
        pushNotifications(emit, out.pending); // after COMMIT (pushHook does not push this kind: the push is below)
        if (!ctx.push?.enabled) continue;
        const { rows: withPush } = await db.query<{ user_id: string }>(
          'SELECT DISTINCT user_id FROM push_subscriptions WHERE user_id = ANY($1::text[])',
          [out.userIds],
        );
        if (!withPush.length) continue;
        stats.showStartingPushes += withPush.length;
        await sendPush(ctx, withPush.map((x) => x.user_id), {
          kind: 'show_starting',
          title,
          body: sh.title,
          link,
          // Same tag as the "live now" push: when the show goes live, that one replaces this one on the phone.
          tag: `show:${sh.id}`,
          urgency: 'high',
          ttlSeconds: (sh.minutes + SHOW_STARTING_PUSH_MINUTES) * 60,
        });
      } catch (err) {
        void reportJobFailure(ctx, 'show starting reminder', err, { id: sh.id });
      }
    }
  });

  return stats;
}

/**
 * Runs the jobs every config.jobsIntervalMs; a run never overlaps the previous one. Returns a stop function
 * that resolves once the run in progress (if any) has finished: graceful shutdown awaits it before closing
 * the database, so a refund or escrow release loop is never cut off by a closed connection pool.
 */
export function startJobs(ctx: Ctx): () => Promise<void> {
  let current: Promise<void> | null = null;
  let stopped = false;
  const timer = setInterval(() => {
    if (current || stopped) return;
    current = runJobsOnce(ctx)
      .then(
        () => undefined,
        (err) => reportJobFailure(ctx, 'run', err),
      )
      .finally(() => {
        current = null;
      });
  }, ctx.config.jobsIntervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (current) await current;
  };
}
