// Discovery: home feed, show pages, seller profiles, follow / remind / save, bid history, video tokens.
import { Router } from 'express';
import { z } from 'zod';
import { POLICIES_UPDATED_AT, TERMS_VERSION } from '../config.ts';
import type { Ctx } from '../context.ts';
import { authMiddleware } from '../lib/auth.ts';
import { loadMyBundle } from '../lib/bundle.ts';
import { limitRequests, rateKey, type RateLimiter } from '../lib/ratelimit.ts';
import { badRequest, camel, CATEGORIES, conflict, forbidden, isUuid, notFound } from '../lib/util.ts';
import { platformRules } from '../services/policy.ts';
import { videoToken } from '../services/video.ts';

/** Lots buyers can still bid on or buy (sold, unsold, removed and withdrawn ones don't count). */
const AVAILABLE_LOT = `l.status IN ('pending','live')`;
/** Shows from sellers who may sell: approved and not banned. */
const VISIBLE_SELLER = `s.status = 'approved' AND NOT su.banned`;
/** Scheduled shows more than 2 hours past their start time are stale (the jobs cancel them after 24 h). */
const NOT_STALE = `(sh.status = 'live' OR sh.scheduled_at > now() - interval '2 hours')`;
const MAX_WATCHLIST = 200;

const SHOW_CARD_SQL = `
  SELECT sh.id, sh.title, sh.category, sh.thumbnail_url, sh.scheduled_at, sh.status, sh.started_at, sh.shipping_fee_paise,
         s.user_id AS seller_id, s.store_name, s.rating_sum, s.rating_count, s.level,
         (SELECT COUNT(*)::int FROM lots l WHERE l.show_id = sh.id AND ${AVAILABLE_LOT}) AS lot_count,
         (SELECT MIN(CASE WHEN l.type = 'buy_now' THEN l.buy_now_price_paise ELSE l.start_price_paise END)::int
            FROM lots l WHERE l.show_id = sh.id AND ${AVAILABLE_LOT}) AS min_price_paise
  FROM shows sh JOIN sellers s ON s.user_id = sh.seller_id JOIN users su ON su.id = s.user_id`;

export function publicRoutes(ctx: Ctx, deps: { limiter: RateLimiter }) {
  const r = Router();
  const auth = authMiddleware(ctx);
  const enabled = () => ctx.config.rateLimit;
  /**
   * Per user when logged in, plus a much higher per-IP ceiling. Many Indian mobile users share one carrier
   * NAT address (and hostels/offices one Wi-Fi), so a per-IP limit alone throttles everyone behind it the
   * moment a "LIVE now" push goes out. Runs after auth.optional so req.user is known.
   */
  const byUserAndIp = (name: string, perUser: number, perIp: number, windowMs: number) =>
    limitRequests(
      deps.limiter,
      [
        { name: `${name}-user`, max: perUser, windowMs, key: (req) => req.user?.id },
        { name: `${name}-ip`, max: perIp, windowMs, key: (req) => rateKey(req.ip) },
      ],
      { enabled },
    );

  const withViewers = (rows: any[]) =>
    camel<any[]>(rows).map((s) => ({ ...s, viewers: s.status === 'live' ? ctx.viewerCount(s.id) : 0 }));

  r.get('/categories', (_req, res) => {
    res.json(CATEGORIES);
  });

  /**
   * Who runs the marketplace (round 3, contract 1): legal name, address, customer care and the grievance officer
   * the Consumer Protection (E-Commerce) Rules 2020 require on the site, plus the current policy version. From the
   * environment (config.platform); the web app's legal pages and Contact page interpolate it.
   */
  r.get('/platform', (_req, res) => {
    const p = ctx.config.platform;
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({
      companyLegalName: p.companyLegalName,
      companyAddress: p.companyAddress,
      cin: p.cin,
      gstin: p.gstin,
      supportEmail: p.supportEmail,
      supportPhone: p.supportPhone,
      grievanceOfficer: { name: p.grievanceOfficer.name, email: p.grievanceOfficer.email, phone: p.grievanceOfficer.phone },
      termsVersion: TERMS_VERSION,
      policiesUpdatedAt: POLICIES_UPDATED_AT,
      // Round 4 B1: the policy numbers as enforced right now (env overrides applied), for the legal pages.
      rules: platformRules(ctx.config),
    });
  });

  /** The VAPID public key browsers subscribe with (wave 2 G). enabled: false = the server can't push; hide the toggle. */
  r.get('/push/key', (_req, res) => {
    res.json({ enabled: !!ctx.push?.enabled, publicKey: ctx.push?.publicKey ?? null });
  });

  r.get('/home', auth.optional, async (req, res) => {
    const category = typeof req.query.category === 'string' && req.query.category ? req.query.category : null;
    const catFilter = category ? 'AND sh.category = $1' : '';
    const params = category ? [category] : [];
    const { rows: live } = await ctx.db.query(
      `${SHOW_CARD_SQL} WHERE sh.status = 'live' AND ${VISIBLE_SELLER} ${catFilter} ORDER BY sh.started_at DESC LIMIT 30`, params);
    const { rows: upcoming } = await ctx.db.query(
      `${SHOW_CARD_SQL} WHERE sh.status = 'scheduled' AND ${NOT_STALE} AND ${VISIBLE_SELLER} ${catFilter}
       ORDER BY sh.scheduled_at ASC LIMIT 30`, params);
    const { rows: cheap } = await ctx.db.query(
      `SELECT l.id, l.title, l.image_url, l.start_price_paise, l.type, sh.id AS show_id, sh.status AS show_status,
              sh.scheduled_at, s.store_name
       FROM lots l JOIN shows sh ON sh.id = l.show_id JOIN sellers s ON s.user_id = sh.seller_id JOIN users su ON su.id = s.user_id
       WHERE l.status = 'pending' AND l.type <> 'buy_now' AND l.start_price_paise = 100
         AND sh.status IN ('live','scheduled') AND ${NOT_STALE} AND ${VISIBLE_SELLER} ${catFilter}
       ORDER BY sh.status = 'live' DESC, sh.scheduled_at ASC LIMIT 20`, params);
    const following = req.user
      ? (await ctx.db.query(
          `${SHOW_CARD_SQL} WHERE sh.status IN ('live','scheduled') AND ${NOT_STALE} AND ${VISIBLE_SELLER} ${catFilter}
             AND sh.seller_id IN (SELECT seller_id FROM follows WHERE follower_id = $${params.length + 1})
           ORDER BY sh.status = 'live' DESC, sh.scheduled_at ASC LIMIT 20`, [...params, req.user.id])).rows
      : [];
    const reminded = req.user
      ? (await ctx.db.query('SELECT show_id FROM show_reminders WHERE user_id = $1', [req.user.id])).rows.map((x) => x.show_id)
      : [];
    res.json({ live: withViewers(live), upcoming: withViewers(upcoming), following: withViewers(following), startingAtOne: camel(cheap), reminded });
  });

  r.get('/search', auth.optional, byUserAndIp('search', 60, 600, 60_000), async (req, res) => {
    const q = z.string().trim().min(1).max(60).parse(req.query.q);
    // Strip LIKE wildcards and the escape character (a trailing backslash would be a SQL error).
    const like = `%${q.replace(/[\\%_]/g, '')}%`;
    const { rows: shows } = await ctx.db.query(
      `${SHOW_CARD_SQL} WHERE sh.status IN ('live','scheduled') AND ${NOT_STALE} AND ${VISIBLE_SELLER}
         AND (sh.title ILIKE $1 OR s.store_name ILIKE $1)
       ORDER BY sh.status = 'live' DESC, sh.scheduled_at LIMIT 20`, [like]);
    const { rows: lots } = await ctx.db.query(
      `SELECT l.id, l.title, l.image_url, l.start_price_paise, l.buy_now_price_paise, l.type, l.show_id, sh.status AS show_status, s.store_name
       FROM lots l JOIN shows sh ON sh.id = l.show_id JOIN sellers s ON s.user_id = sh.seller_id JOIN users su ON su.id = s.user_id
       WHERE l.status = 'pending' AND sh.status IN ('live','scheduled') AND ${NOT_STALE} AND ${VISIBLE_SELLER}
         AND l.title ILIKE $1 LIMIT 30`, [like]);
    const { rows: sellers } = await ctx.db.query(
      `SELECT s.user_id AS id, s.store_name, s.category, s.rating_sum, s.rating_count
       FROM sellers s JOIN users su ON su.id = s.user_id WHERE ${VISIBLE_SELLER} AND s.store_name ILIKE $1 LIMIT 10`, [like]);
    res.json({ shows: withViewers(shows), lots: camel(lots), sellers: camel(sellers) });
  });

  r.get('/shows/:id', auth.optional, async (req, res) => {
    const { rows } = await ctx.db.query(`${SHOW_CARD_SQL} WHERE sh.id = $1`, [req.params.id]);
    if (!rows[0]) throw notFound('Show');
    const { rows: extra } = await ctx.db.query('SELECT description, pinned_message, ended_at FROM shows WHERE id=$1', [req.params.id]);
    // Removed (cancelled) and withdrawn lots are not part of the public show.
    const { rows: lots } = await ctx.db.query(
      `SELECT l.id, l.position, l.title, l.description, l.condition, l.image_url, l.type, l.start_price_paise,
              l.buy_now_price_paise, l.quantity, l.quantity_sold, l.timer_seconds, l.status, l.final_price_paise, l.bid_count,
              w.handle AS winner_handle
       FROM lots l LEFT JOIN users w ON w.id = l.winner_id
       WHERE l.show_id = $1 AND l.status NOT IN ('cancelled','withdrawn') ORDER BY l.position`,
      [req.params.id],
    );
    let isFollowing = false;
    let reminded = false;
    let watching = new Set<string>();
    let myBundle: Awaited<ReturnType<typeof loadMyBundle>> = null;
    if (req.user) {
      // C: what the viewer already has in this show's parcel (shipping is charged once, with the first item).
      myBundle = await loadMyBundle(ctx.db, String(req.params.id), req.user.id);
      const f = await ctx.db.query('SELECT 1 FROM follows WHERE follower_id=$1 AND seller_id=$2', [req.user.id, rows[0].seller_id]);
      const rm = await ctx.db.query('SELECT 1 FROM show_reminders WHERE user_id=$1 AND show_id=$2', [req.user.id, req.params.id]);
      isFollowing = f.rows.length > 0;
      reminded = rm.rows.length > 0;
      if (lots.length) {
        const w = await ctx.db.query<{ lot_id: string }>('SELECT lot_id FROM watchlist WHERE user_id = $1 AND lot_id = ANY($2::text[])', [
          req.user.id, lots.map((l) => l.id),
        ]);
        watching = new Set(w.rows.map((x) => x.lot_id));
      }
    }
    res.json({
      ...withViewers(rows)[0],
      ...camel(extra[0]),
      lots: camel<any[]>(lots).map((l) => ({ ...l, isWatching: watching.has(l.id) })),
      isFollowing,
      reminded,
      myBundle,
      activeLot: ctx.engine.activeLot(String(req.params.id)),
    });
  });

  /**
   * LiveKit room tokens. Viewers get one only while the show is live (so nobody can watch the seller's
   * camera before Go live). Publishing needs ?publish=1, the host, an approved seller account and a live show.
   */
  r.get('/shows/:id/video-token', auth.optional, byUserAndIp('video-token', 30, 600, 60_000), async (req, res) => {
    const { rows } = await ctx.db.query('SELECT seller_id, status FROM shows WHERE id=$1', [req.params.id]);
    if (!rows[0]) throw notFound('Show');
    if (req.user?.banned) throw forbidden('Your account is suspended');
    const wantPublish = req.query.publish === '1';
    const isHost = !!req.user && req.user.id === rows[0].seller_id;
    if (wantPublish) {
      if (!isHost) throw forbidden('Only the host can broadcast this show');
      if (req.user!.sellerStatus !== 'approved') throw forbidden('Your seller account is not active');
      if (rows[0].status !== 'live') throw conflict('NOT_LIVE', 'Go live to start broadcasting');
    } else if (rows[0].status !== 'live') {
      return res.json({ enabled: false, reason: 'NOT_LIVE' });
    }
    res.json(
      await videoToken(ctx.config, {
        showId: String(req.params.id),
        role: wantPublish ? 'host' : 'viewer',
        canPublish: wantPublish,
        name: req.user?.handle,
      }),
    );
  });

  r.post('/shows/:id/remind', auth.required, async (req, res) => {
    const { rows } = await ctx.db.query('SELECT status FROM shows WHERE id=$1', [req.params.id]);
    if (!rows[0]) throw notFound('Show');
    if (rows[0].status !== 'scheduled') throw badRequest('NOT_SCHEDULED', 'This show is not upcoming any more');
    await ctx.db.query('INSERT INTO show_reminders (user_id, show_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user!.id, req.params.id]);
    res.json({ reminded: true });
  });
  r.delete('/shows/:id/remind', auth.required, async (req, res) => {
    await ctx.db.query('DELETE FROM show_reminders WHERE user_id=$1 AND show_id=$2', [req.user!.id, req.params.id]);
    res.json({ reminded: false });
  });

  // ---------------------------------------------------------------- lots
  /** Last 20 bids on a lot, newest first: handles and amounts only (no user ids or IPs). */
  r.get('/lots/:id/bids', async (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('Lot');
    const { rows: lot } = await ctx.db.query('SELECT status FROM lots WHERE id = $1', [req.params.id]);
    if (!lot[0] || lot[0].status === 'cancelled') throw notFound('Lot');
    const { rows } = await ctx.db.query<{ handle: string; amount: number; auto: boolean; created_at: Date | string }>(
      `SELECT u.handle, b.amount_paise AS amount, b.auto, b.created_at
       FROM bids b JOIN users u ON u.id = b.user_id
       WHERE b.lot_id = $1 ORDER BY b.created_at DESC, b.amount_paise DESC LIMIT 20`,
      [req.params.id],
    );
    // Same shape as LotState.recentBids: {handle, amount, at (epoch ms), auto}.
    res.json(rows.map((b) => ({ handle: b.handle, amount: b.amount, at: new Date(b.created_at).getTime(), auto: b.auto })));
  });

  /** "Save": get a notification when this lot goes live. */
  r.post('/lots/:id/watch', auth.required, async (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('Lot');
    const { rows } = await ctx.db.query(
      'SELECT l.status, sh.status AS show_status FROM lots l JOIN shows sh ON sh.id = l.show_id WHERE l.id = $1',
      [req.params.id],
    );
    if (!rows[0] || rows[0].status === 'cancelled') throw notFound('Lot');
    if (!['pending', 'live'].includes(rows[0].status) || !['scheduled', 'live'].includes(rows[0].show_status)) {
      throw badRequest('NOT_AVAILABLE', 'This item is no longer available');
    }
    const { rows: count } = await ctx.db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM watchlist WHERE user_id = $1', [req.user!.id]);
    if (count[0].n >= MAX_WATCHLIST) throw badRequest('WATCHLIST_FULL', `You can save up to ${MAX_WATCHLIST} items. Remove a few first.`);
    await ctx.db.query('INSERT INTO watchlist (user_id, lot_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user!.id, req.params.id]);
    res.json({ watching: true });
  });
  r.delete('/lots/:id/watch', auth.required, async (req, res) => {
    await ctx.db.query('DELETE FROM watchlist WHERE user_id=$1 AND lot_id=$2', [req.user!.id, req.params.id]);
    res.json({ watching: false });
  });

  // ---------------------------------------------------------------- sellers
  r.get('/sellers/:id', auth.optional, async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT s.user_id AS id, s.store_name, s.bio, s.category, s.level, s.founding, s.rating_sum, s.rating_count, s.created_at,
              s.legal_name, s.gstin, s.pickup_address->>'city' AS pickup_city, s.pickup_address->>'state' AS pickup_state,
              s.pickup_address->>'pincode' AS pickup_pincode,
              (SELECT COUNT(*)::int FROM follows WHERE seller_id = s.user_id) AS followers,
              (SELECT COUNT(*)::int FROM order_items oi JOIN orders o ON o.id = oi.order_id
                 WHERE o.seller_id = s.user_id AND o.status <> 'refunded') AS items_sold
       FROM sellers s JOIN users su ON su.id = s.user_id WHERE s.user_id = $1 AND ${VISIBLE_SELLER}`,
      [req.params.id],
    );
    if (!rows[0]) throw notFound('Seller');
    const { rows: shows } = await ctx.db.query(
      `${SHOW_CARD_SQL} WHERE sh.seller_id = $1 AND sh.status IN ('live','scheduled') AND ${NOT_STALE} ORDER BY sh.scheduled_at`,
      [req.params.id],
    );
    const { rows: reviews } = await ctx.db.query(
      `SELECT r.rating, r.comment, r.created_at, u.handle FROM reviews r JOIN users u ON u.id = r.buyer_id
       WHERE r.seller_id = $1 ORDER BY r.created_at DESC LIMIT 20`, [req.params.id]);
    let isFollowing = false;
    if (req.user) {
      const f = await ctx.db.query('SELECT 1 FROM follows WHERE follower_id=$1 AND seller_id=$2', [req.user.id, req.params.id]);
      isFollowing = f.rows.length > 0;
    }
    // Seller details the E-Commerce Rules require buyers to see (contract 2): legal name (the store name for sellers
    // who applied before round 3), GSTIN and where the parcel ships from. Never the street address or a phone number.
    const { legal_name, gstin, pickup_city, pickup_state, pickup_pincode, ...profile } = rows[0];
    const business = {
      legalName: legal_name || profile.store_name,
      gstin: gstin || null,
      city: pickup_city ?? '',
      state: pickup_state ?? '',
      pincode: pickup_pincode ?? '',
    };
    res.json({ ...camel(profile), business, shows: withViewers(shows), reviews: camel(reviews), isFollowing });
  });

  r.post('/sellers/:id/follow', auth.required, async (req, res) => {
    if (req.params.id === req.user!.id) return res.json({ following: false });
    const { rows } = await ctx.db.query(
      `SELECT 1 FROM sellers s JOIN users su ON su.id = s.user_id WHERE s.user_id = $1 AND ${VISIBLE_SELLER}`,
      [req.params.id],
    );
    if (!rows[0]) throw notFound('Seller');
    await ctx.db.query('INSERT INTO follows (follower_id, seller_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user!.id, req.params.id]);
    res.json({ following: true });
  });
  r.delete('/sellers/:id/follow', auth.required, async (req, res) => {
    await ctx.db.query('DELETE FROM follows WHERE follower_id=$1 AND seller_id=$2', [req.user!.id, req.params.id]);
    res.json({ following: false });
  });

  return r;
}
