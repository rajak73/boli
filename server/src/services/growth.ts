// Founder metrics for the admin console (round 7, docs/round-7.md): week by week, Monday to Sunday in IST, how many
// people signed up and bought, what sold, how shows did, and who is selling. Read-only.
import type { Queryable } from '../db/index.ts';
import { classifyLots, type RecapLotRow } from './recap.ts';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const IST_OFFSET_MS = 330 * 60_000;
/** The top-sellers list covers this many days back from now. */
export const TOP_SELLER_DAYS = 30;

/** Monday 00:00 IST of the week that contains `now`, as a UTC instant in ms. */
export function istWeekStart(now: number): number {
  const ist = now + IST_OFFSET_MS;
  const istMidnight = Math.floor(ist / DAY_MS) * DAY_MS;
  const sinceMonday = (new Date(istMidnight).getUTCDay() + 6) % 7;
  return istMidnight - sinceMonday * DAY_MS - IST_OFFSET_MS;
}

export interface GrowthWeek {
  /** Monday 00:00 IST (as an ISO instant). */
  start: string;
  /** The current week, still running. */
  partial: boolean;
  signups: number;
  /** Different people with an order (refunded orders left out). */
  buyers: number;
  /** Buyers whose first order on Boli was this week. */
  firstTimeBuyers: number;
  /** Buyers who had ordered before this week. */
  repeatBuyers: number;
  orders: number;
  /** Order totals net of refunds, in paise. */
  gmv: number;
  /** Shows that went live this week and have ended. */
  shows: number;
  /** Average of those shows' peak viewers; null without shows. */
  avgPeakViewers: number | null;
  /** Lots of those shows put up for sale, and those that sold (the show recap's rules). */
  offered: number;
  sold: number;
  sellThrough: number | null;
  /** Sellers approved this week. */
  newSellers: number;
}

export interface TopSeller {
  sellerId: string;
  storeName: string;
  orders: number;
  gmv: number;
  shows: number;
  avgPeakViewers: number | null;
}

export interface Growth {
  weeks: GrowthWeek[];
  /** All time: buyers with at least two orders, of all buyers. */
  repeatRate: { buyers: number; repeatBuyers: number; rate: number | null };
  /** By GMV over the last TOP_SELLER_DAYS days, at most 10. */
  topSellers: TopSeller[];
}

/** Week index of a timestamp column, counted from $1 (the first Monday) in 7-day steps. */
const weekOf = (col: string) => `floor(extract(epoch from (${col} - $1::timestamptz)) / 604800)::int`;

export async function growth(db: Queryable, now: number, weekCount = 8): Promise<Growth> {
  const thisWeek = istWeekStart(now);
  const first = thisWeek - (weekCount - 1) * WEEK_MS;
  const from = new Date(first).toISOString();
  const topFrom = new Date(now - TOP_SELLER_DAYS * DAY_MS).toISOString();

  const [signups, orders, shows, sellers, repeat, top] = await Promise.all([
    db.query<{ w: number; n: number }>(`SELECT ${weekOf('created_at')} AS w, COUNT(*)::int AS n FROM users WHERE created_at >= $1::timestamptz GROUP BY 1`, [from]),
    db.query<{ w: number; orders: number; gmv: number; buyers: number; first_time: number }>(
      `SELECT w, COUNT(*)::int AS orders, COALESCE(SUM(net), 0)::float8 AS gmv, COUNT(DISTINCT buyer_id)::int AS buyers,
              COUNT(DISTINCT buyer_id) FILTER (WHERE first_at >= $1::timestamptz + w * interval '7 days')::int AS first_time
       FROM (
         SELECT o.buyer_id, o.total_paise - o.refunded_paise AS net, ${weekOf('o.created_at')} AS w,
                (SELECT MIN(p.created_at) FROM orders p WHERE p.buyer_id = o.buyer_id AND p.status <> 'refunded') AS first_at
         FROM orders o WHERE o.created_at >= $1::timestamptz AND o.status <> 'refunded'
       ) x
       GROUP BY w`,
      [from],
    ),
    db.query<{ id: string; w: number; peak_viewers: number }>(
      `SELECT id, ${weekOf('started_at')} AS w, peak_viewers FROM shows WHERE status = 'ended' AND started_at >= $1::timestamptz`,
      [from],
    ),
    db.query<{ w: number; n: number }>(
      `SELECT ${weekOf('approved_at')} AS w, COUNT(*)::int AS n FROM sellers WHERE approved_at >= $1::timestamptz GROUP BY 1`,
      [from],
    ),
    db.query<{ buyers: number; repeat: number }>(
      `SELECT COUNT(*)::int AS buyers, COUNT(*) FILTER (WHERE n >= 2)::int AS repeat
       FROM (SELECT buyer_id, COUNT(*) AS n FROM orders WHERE status <> 'refunded' GROUP BY buyer_id) t`,
    ),
    db.query<{ seller_id: string; store_name: string; orders: number; gmv: number; shows: number; avg_peak: number | null }>(
      `SELECT s.user_id AS seller_id, s.store_name, COUNT(o.id)::int AS orders, COALESCE(SUM(o.total_paise - o.refunded_paise), 0)::float8 AS gmv,
              (SELECT COUNT(*)::int FROM shows sh WHERE sh.seller_id = s.user_id AND sh.status = 'ended' AND sh.started_at >= $1::timestamptz) AS shows,
              (SELECT AVG(sh.peak_viewers)::float8 FROM shows sh WHERE sh.seller_id = s.user_id AND sh.status = 'ended' AND sh.started_at >= $1::timestamptz) AS avg_peak
       FROM orders o JOIN sellers s ON s.user_id = o.seller_id
       WHERE o.created_at >= $1::timestamptz AND o.status <> 'refunded'
       GROUP BY s.user_id, s.store_name
       ORDER BY gmv DESC, s.store_name ASC
       LIMIT 10`,
      [topFrom],
    ),
  ]);

  // Sell-through of the week's shows, with the recap's rules (one query each for the lots and what sold).
  const showIds = shows.rows.map((s) => s.id);
  const [lots, soldLots] = showIds.length
    ? await Promise.all([
        db.query<RecapLotRow & { show_id: string }>('SELECT * FROM lots WHERE show_id = ANY($1::text[])', [showIds]),
        db.query<{ lot_id: string }>(
          `SELECT DISTINCT i.lot_id FROM order_items i JOIN orders o ON o.id = i.order_id
           WHERE o.show_id = ANY($1::text[]) AND o.status <> 'refunded'`,
          [showIds],
        ),
      ])
    : [{ rows: [] as (RecapLotRow & { show_id: string })[] }, { rows: [] as { lot_id: string }[] }];
  const sold = new Set(soldLots.rows.map((r) => r.lot_id));
  const lotsByShow = new Map<string, RecapLotRow[]>();
  for (const l of lots.rows) lotsByShow.set(l.show_id, [...(lotsByShow.get(l.show_id) ?? []), l]);

  const weeks: GrowthWeek[] = Array.from({ length: weekCount }, (_, w) => ({
    start: new Date(first + w * WEEK_MS).toISOString(),
    partial: w === weekCount - 1,
    signups: 0,
    buyers: 0,
    firstTimeBuyers: 0,
    repeatBuyers: 0,
    orders: 0,
    gmv: 0,
    shows: 0,
    avgPeakViewers: null,
    offered: 0,
    sold: 0,
    sellThrough: null,
    newSellers: 0,
  }));
  const at = (w: number) => (w >= 0 && w < weekCount ? weeks[w] : null);
  for (const r of signups.rows) {
    const wk = at(r.w);
    if (wk) wk.signups = r.n;
  }
  for (const r of orders.rows) {
    const wk = at(r.w);
    if (!wk) continue;
    wk.orders = r.orders;
    wk.gmv = Math.round(r.gmv);
    wk.buyers = r.buyers;
    wk.firstTimeBuyers = r.first_time;
    wk.repeatBuyers = r.buyers - r.first_time;
  }
  const peaks = new Map<number, number[]>();
  for (const s of shows.rows) {
    const wk = at(s.w);
    if (!wk) continue;
    wk.shows += 1;
    peaks.set(s.w, [...(peaks.get(s.w) ?? []), s.peak_viewers ?? 0]);
    const c = classifyLots(lotsByShow.get(s.id) ?? [], true, sold);
    wk.offered += c.offered;
    wk.sold += c.sold;
  }
  for (const [w, list] of peaks) weeks[w].avgPeakViewers = Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10;
  for (const wk of weeks) wk.sellThrough = wk.offered ? wk.sold / wk.offered : null;
  for (const r of sellers.rows) {
    const wk = at(r.w);
    if (wk) wk.newSellers = r.n;
  }

  const rr = repeat.rows[0] ?? { buyers: 0, repeat: 0 };
  return {
    weeks: weeks.reverse(), // newest first
    repeatRate: { buyers: rr.buyers, repeatBuyers: rr.repeat, rate: rr.buyers ? rr.repeat / rr.buyers : null },
    topSellers: top.rows.map((t) => ({
      sellerId: t.seller_id,
      storeName: t.store_name,
      orders: t.orders,
      gmv: Math.round(t.gmv),
      shows: t.shows,
      avgPeakViewers: t.avg_peak === null ? null : Math.round(t.avg_peak * 10) / 10,
    })),
  };
}
