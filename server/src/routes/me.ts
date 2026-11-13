import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { bidLimit } from '../services/auction.ts';
import { authMiddleware } from '../lib/auth.ts';
import { handleLooksLikePhone } from '../lib/moderation.ts';
import { tooMany } from '../lib/ratelimit.ts';
import { camel, CATEGORY_IDS, conflict, HttpError, pgCode, uid } from '../lib/util.ts';
import { buildExport, deleteAccount, EXPORTS_PER_DAY, startExport } from '../services/account.ts';
import { isPushEndpoint, saveSubscription } from '../services/push.ts';
import { recordAddressPhoneChange } from '../services/risk.ts';

export const addressSchema = z.object({
  name: z.string().min(2).max(80),
  phone: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number for the courier'),
  line1: z.string().min(3).max(200),
  line2: z.string().max(200).optional().default(''),
  city: z.string().min(2).max(80),
  state: z.string().min(2).max(80),
  pincode: z.string().regex(/^\d{6}$/, 'Pincode must be 6 digits'),
});

/** A browser PushSubscription as PushSubscription.toJSON() gives it (also accepted wrapped as {subscription}). */
const b64url = (max: number) => z.string().trim().min(8).max(max).regex(/^[A-Za-z0-9_-]+={0,2}$/, 'Invalid subscription key');
export const pushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .refine((e) => isPushEndpoint(e), 'This browser’s push service isn’t supported'),
  expirationTime: z.number().nullish(),
  keys: z.object({ p256dh: b64url(200), auth: b64url(100) }),
});
const unwrapSubscription = (body: unknown) =>
  body && typeof body === 'object' && 'subscription' in body ? (body as { subscription: unknown }).subscription : body;

export async function loadMe(ctx: Ctx, userId: string) {
  const { rows } = await ctx.db.query(
    `SELECT u.id, u.phone, u.handle, u.name, u.interests, u.is_adult, u.onboarded, u.address, u.is_admin, u.strikes, u.banned,
            u.terms_accepted_at, u.terms_version, s.status AS seller_status, s.store_name
     FROM users u LEFT JOIN sellers s ON s.user_id = u.id WHERE u.id = $1`,
    [userId],
  );
  if (!rows[0]) return null;
  // The engine's own rule (the same function it enforces with), so the two can never disagree. The client
  // shows how much room is left before a bid would fail with BID_LIMIT: bidLimitPaise - exposurePaise.
  const limit = await bidLimit(ctx.db, userId, ctx.config.rules);
  return {
    ...camel<Record<string, unknown>>(rows[0]),
    /** The exposure limit that applies (admin override, else the trusted or the new-account limit). */
    bidLimitPaise: limit?.bidLimitPaise ?? ctx.config.rules.defaultBidLimitPaise,
    /** Active bid holds plus orders not yet delivered (net of refunds). */
    exposurePaise: limit?.exposurePaise ?? 0,
  };
}

export function meRoutes(ctx: Ctx) {
  const r = Router();
  const auth = authMiddleware(ctx);

  // Read-only views a banned user keeps (restricted session, MONEY-11): who they are and their notifications
  // (e.g. the suspension notice). Everything registered after the guard below needs an active account.
  r.get('/', auth.requiredAllowBanned, async (req, res) => {
    res.json(await loadMe(ctx, req.user!.id));
  });
  r.get('/notifications', auth.requiredAllowBanned, async (req, res) => {
    const { rows } = await ctx.db.query(
      'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.user!.id],
    );
    const { rows: c } = await ctx.db.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND read = FALSE',
      [req.user!.id],
    );
    res.json({ items: camel(rows), unread: c[0].n });
  });
  r.post('/notifications/read', auth.requiredAllowBanned, async (req, res) => {
    await ctx.db.query('UPDATE notifications SET read = TRUE WHERE user_id = $1 AND read = FALSE', [req.user!.id]);
    res.json({ ok: true });
  });

  /**
   * "Download my data" (DPDP access right, round 3 contract 8): one JSON file with everything Boli holds about
   * the user (services/account.ts buildExport). On the MONEY-11 allow-list: a suspended user may still see what
   * we hold. At most EXPORTS_PER_DAY per 24 hours, counted from the audit log so restarts don't reset it.
   */
  r.get('/export', auth.requiredAllowBanned, async (req, res) => {
    const user = req.user!;
    // Checked and recorded in one locked transaction (parallel requests can't all pass the count).
    const wait = await startExport(ctx, user.id, ctx.config.rateLimit);
    if (wait > 0) throw tooMany(wait * 1000, `You can download your data ${EXPORTS_PER_DAY} times a day. Try again later.`);
    const data = await buildExport(ctx.db, user.id);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="boli-data-${data.profile.handle.replace(/[^a-z0-9_]/gi, '')}.json"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(JSON.stringify(data, null, 2));
  });

  r.use(auth.required);

  /**
   * "Delete account" (DPDP erasure, round 3 contract 9). Body {confirm: "DELETE"}. 200 {deleted: true}, or 409
   * ACCOUNT_BUSY with every reason while orders, bids, money or a live show are open (services/account.ts).
   * Active accounts only: a suspended account can't erase itself (and free its phone number for a fresh signup);
   * that goes through the grievance officer.
   */
  r.delete('/', async (req, res) => {
    z.object({ confirm: z.literal('DELETE', { error: 'Type DELETE to confirm.' }) }).parse(req.body ?? {});
    res.json(await deleteAccount(ctx, req.user!.id));
  });

  r.patch('/', async (req, res) => {
    const body = z
      .object({
        name: z.string().min(2).max(60).optional(),
        handle: z
          .string()
          .regex(/^[a-z0-9_]{3,20}$/, 'Handle: 3-20 lowercase letters, numbers or _')
          .refine((h) => !handleLooksLikePhone(h), 'Handles can’t contain phone numbers')
          .refine((h) => !h.startsWith('deleted'), 'Handles can’t start with “deleted”')
          .optional(),
        interests: z.array(z.enum(CATEGORY_IDS)).max(10).optional(),
        isAdult: z.boolean().optional(),
        address: addressSchema.optional(),
        onboarded: z.boolean().optional(),
      })
      .parse(req.body);
    if (body.handle) {
      const { rows } = await ctx.db.query('SELECT id FROM users WHERE handle=$1 AND id<>$2', [body.handle, req.user!.id]);
      if (rows[0]) throw conflict('HANDLE_TAKEN', 'That handle is taken');
    }
    const sets: string[] = [];
    const vals: unknown[] = [req.user!.id];
    const add = (col: string, v: unknown, cast = '') => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}${cast}`);
    };
    if (body.name !== undefined) add('name', body.name);
    if (body.handle !== undefined) add('handle', body.handle);
    if (body.interests !== undefined) add('interests', JSON.stringify(body.interests), '::jsonb');
    if (body.isAdult !== undefined) add('is_adult', body.isAdult);
    if (body.address !== undefined) add('address', JSON.stringify(body.address), '::jsonb');
    if (body.onboarded !== undefined) add('onboarded', body.onboarded);
    if (sets.length) {
      try {
        await ctx.db.tx(async (q) => {
          if (body.address !== undefined) {
            // Round 4 B4: the delivery phone isn't verified and the linked-account check compares it with sellers'
            // numbers, so changing it is limited (services/risk.ts). The row lock makes parallel saves count in turn.
            const { rows } = await q.query<{ phone: string | null }>(`SELECT address->>'phone' AS phone FROM users WHERE id = $1 FOR UPDATE`, [
              req.user!.id,
            ]);
            await recordAddressPhoneChange(q, req.user!.id, rows[0]?.phone ?? null, body.address.phone);
          }
          await q.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, vals);
        });
      } catch (err) {
        // Two people grabbing the same handle at once: the unique index decides.
        if (pgCode(err) === '23505') throw conflict('HANDLE_TAKEN', 'That handle is taken');
        throw err;
      }
    }
    res.json(await loadMe(ctx, req.user!.id));
  });

  /** Everything the user has won or bought - the "My Collection" showcase. */
  r.get('/collection', async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT oi.id, oi.title, oi.image_url, oi.price_paise, oi.kind, oi.created_at, o.id AS order_id, o.status, s.store_name
       FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sellers s ON s.user_id = o.seller_id
       WHERE o.buyer_id = $1 AND o.status <> 'refunded' ORDER BY oi.created_at DESC`,
      [req.user!.id],
    );
    res.json(camel(rows));
  });

  /** Saved lots that can still be bid on or bought, soonest first. */
  r.get('/watchlist', async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT l.id AS lot_id, l.title, l.image_url, l.type, l.status,
              CASE WHEN l.type = 'buy_now' THEN l.buy_now_price_paise ELSE l.start_price_paise END AS price_paise,
              sh.id AS show_id, sh.title AS show_title, sh.status AS show_status, sh.scheduled_at,
              s.user_id AS seller_id, s.store_name, w.created_at AS saved_at
       FROM watchlist w
       JOIN lots l ON l.id = w.lot_id
       JOIN shows sh ON sh.id = l.show_id
       JOIN sellers s ON s.user_id = sh.seller_id
       WHERE w.user_id = $1 AND l.status IN ('pending','live') AND sh.status IN ('scheduled','live')
       ORDER BY (sh.status = 'live') DESC, sh.scheduled_at ASC, l.position ASC
       LIMIT 100`,
      [req.user!.id],
    );
    res.json(camel(rows));
  });

  // ---------------------------------------------------------------- web push (G)
  /** This user's push status: whether the server can push at all, and how many browsers have it on. */
  r.get('/push-subscriptions', async (req, res) => {
    const { rows } = await ctx.db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE user_id = $1', [req.user!.id]);
    res.json({ enabled: !!ctx.push?.enabled, count: rows[0].n });
  });
  /** Turns notifications on for this browser (idempotent: the endpoint is unique). */
  r.post('/push-subscriptions', async (req, res) => {
    if (!ctx.push?.enabled) throw new HttpError(503, 'PUSH_DISABLED', 'Notifications aren’t available right now');
    const sub = pushSubscriptionSchema.parse(unwrapSubscription(req.body));
    await saveSubscription(ctx.db, req.user!.id, sub, uid());
    res.json({ ok: true });
  });
  /** Turns them off for one browser ({endpoint}), or for every browser of this account (no endpoint). */
  r.delete('/push-subscriptions', async (req, res) => {
    const raw = unwrapSubscription(req.body);
    const endpoint = z
      .object({ endpoint: z.string().trim().max(1024).optional() })
      .parse(raw && typeof raw === 'object' ? raw : { endpoint: typeof req.query.endpoint === 'string' ? req.query.endpoint : undefined })
      .endpoint;
    const { rows } = endpoint
      ? await ctx.db.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2 RETURNING id', [req.user!.id, endpoint])
      : await ctx.db.query('DELETE FROM push_subscriptions WHERE user_id = $1 RETURNING id', [req.user!.id]);
    res.json({ ok: true, removed: rows.length });
  });

  r.get('/following', async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT s.user_id AS id, s.store_name, s.category, s.rating_sum, s.rating_count,
              EXISTS (SELECT 1 FROM shows sh WHERE sh.seller_id = s.user_id AND sh.status='live') AS is_live
       FROM follows f JOIN sellers s ON s.user_id = f.seller_id WHERE f.follower_id = $1 ORDER BY f.created_at DESC`,
      [req.user!.id],
    );
    res.json(camel(rows));
  });

  return r;
}
