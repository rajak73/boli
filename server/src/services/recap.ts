// The seller's recap of an ended show (round 6, docs/round-6.md): audience, what ran and sold, bidding activity
// and who bought. Money stays in the show summary (routes/seller.ts), which already handles fees and refunds.
import type { Queryable } from '../db/index.ts';

export interface RecapItem {
  lotId: string;
  title: string;
  pricePaise: number;
  bids: number;
  /** People watching when it closed; null for Buy Now sales and lots closed before round 6. */
  viewersAtClose: number | null;
}

export interface ShowRecap {
  /** From going live to ending; null if the show never went live. */
  durationMinutes: number | null;
  audience: {
    /** Most people watching at once (the live counter's number), while scheduled or live. */
    peak: number;
    peakAt: string | null;
    /** Different people who joined (a signed-in person once; a guest once per connection). */
    unique: number;
    /** People who tapped "Remind me" (kept for ended shows). */
    reminders: number;
    /** Follows of this store that started while the show was live and still stand. */
    newFollowers: number;
  };
  lots: {
    /** On the run sheet: cancelled ones left out, unless they ran first (stopped by an admin, or removed after passing). */
    listed: number;
    /**
     * Put up for sale: auctions that opened, and Buy Now listings once the show went live. A lot that passed without a
     * sale and was relisted in this show counts once, through its copy.
     */
    offered: number;
    /** Offered lots with at least one sale whose order wasn't refunded. */
    sold: number;
    /** Listed but never opened. */
    notRun: number;
    /** Items in this show's orders (a Buy Now listing can sell several). Refunded orders left out. */
    itemsSold: number;
    /** sold / offered, 0–1; null when nothing was offered. */
    sellThrough: number | null;
  };
  activity: { bids: number; bidders: number; chatMessages: number };
  buyers: {
    total: number;
    /** Whose first order on Boli this was. */
    firstOrderOnBoli: number;
    /** Who had bought from this store before. */
    returning: number;
  };
  sales: { averageItemPaise: number | null; topItem: RecapItem | null };
}

/** The lot columns the recap reads (routes pass `SELECT l.*` rows). */
export interface RecapLotRow {
  id: string;
  title: string;
  type: string;
  status: string;
  /** Set when an auction opens; cleared again by "undo start" (a lot pulled before any bid never ran). */
  started_at?: Date | string | null;
  quantity_sold: number;
  bid_count: number;
  relisted_from: string | null;
  viewers_at_close: number | null;
}

/** The show columns the recap reads. */
export interface RecapShowRow {
  id: string;
  seller_id: string;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  peak_viewers?: number | null;
  peak_viewers_at?: Date | string | null;
  unique_viewers?: number | null;
}

const RAN = new Set(['sold', 'unsold', 'sold_out', 'settlement_failed']);

const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);

/**
 * Splits the run sheet into offered, sold and never run. `soldLotIds`: lots with an item in an order of this show
 * that wasn't refunded (a refund leaves the lot's own status as it was). Pure, so it is easy to test.
 */
export function classifyLots(lots: RecapLotRow[], showStarted: boolean, soldLotIds: ReadonlySet<string>) {
  const ran = (l: RecapLotRow) =>
    !!l.started_at || l.quantity_sold > 0 || RAN.has(l.status) || (l.type === 'buy_now' && showStarted && l.status !== 'cancelled');
  const listed = lots.filter((l) => l.status !== 'cancelled' || ran(l));
  const sale = (l: RecapLotRow) => soldLotIds.has(l.id);
  // A lot that passed without a sale and was relisted in this show is one item: its copy carries the outcome, if the
  // copy ran. An original that did sell (a Buy Now listing withdrawn after some sales, relisted for the rest) stays.
  const superseded = new Set(listed.filter((l) => l.relisted_from && ran(l)).map((l) => l.relisted_from as string));
  const offered = listed.filter((l) => ran(l) && !(superseded.has(l.id) && !sale(l) && l.quantity_sold === 0));
  return {
    listed: listed.length,
    offered: offered.length,
    sold: offered.filter(sale).length,
    notRun: listed.filter((l) => !ran(l)).length,
  };
}

export async function showRecap(db: Queryable, show: RecapShowRow, lots: RecapLotRow[]): Promise<ShowRecap> {
  const started = show.started_at ? new Date(show.started_at) : null;
  const ended = show.ended_at ? new Date(show.ended_at) : null;
  const [bids, chat, reminders, followers, buyers, items, top, soldLots] = await Promise.all([
    db.query<{ bids: number; bidders: number }>(
      `SELECT COUNT(*)::int AS bids, COUNT(DISTINCT b.user_id)::int AS bidders
       FROM bids b JOIN lots l ON l.id = b.lot_id WHERE l.show_id = $1`,
      [show.id],
    ),
    db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM chat_messages WHERE show_id = $1 AND NOT system', [show.id]),
    db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM show_reminders WHERE show_id = $1', [show.id]),
    started
      ? db.query<{ n: number }>(
          'SELECT COUNT(*)::int AS n FROM follows WHERE seller_id = $1 AND created_at >= $2 AND created_at <= $3',
          [show.seller_id, started.toISOString(), (ended ?? new Date()).toISOString()],
        )
      : Promise.resolve({ rows: [{ n: 0 }] }),
    db.query<{ total: number; first_on_boli: number; returning: number }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM orders p WHERE p.buyer_id = o.buyer_id AND p.status <> 'refunded'
                  AND (p.created_at, p.id) < (o.created_at, o.id)))::int AS first_on_boli,
              COUNT(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM orders p WHERE p.buyer_id = o.buyer_id AND p.seller_id = o.seller_id AND p.status <> 'refunded'
                  AND (p.created_at, p.id) < (o.created_at, o.id)))::int AS returning
       FROM orders o WHERE o.show_id = $1 AND o.status <> 'refunded'`,
      [show.id],
    ),
    db.query<{ n: number; avg: number | null }>(
      `SELECT COUNT(*)::int AS n, AVG(i.price_paise)::float8 AS avg
       FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.show_id = $1 AND o.status <> 'refunded'`,
      [show.id],
    ),
    db.query<{ lot_id: string; title: string; price_paise: number }>(
      `SELECT i.lot_id, i.title, i.price_paise
       FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.show_id = $1 AND o.status <> 'refunded'
       ORDER BY i.price_paise DESC, i.created_at ASC, i.id ASC LIMIT 1`,
      [show.id],
    ),
    db.query<{ lot_id: string }>(
      `SELECT DISTINCT i.lot_id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.show_id = $1 AND o.status <> 'refunded'`,
      [show.id],
    ),
  ]);

  const counts = classifyLots(lots, !!started, new Set(soldLots.rows.map((r) => r.lot_id)));
  const itemsSold = items.rows[0]?.n ?? 0;
  const t = top.rows[0];
  const topLot = t ? lots.find((l) => l.id === t.lot_id) : undefined;
  const b = buyers.rows[0];
  return {
    durationMinutes: started && ended ? Math.max(0, Math.round((ended.getTime() - started.getTime()) / 60_000)) : null,
    audience: {
      peak: show.peak_viewers ?? 0,
      peakAt: iso(show.peak_viewers_at),
      unique: show.unique_viewers ?? 0,
      reminders: reminders.rows[0]?.n ?? 0,
      newFollowers: followers.rows[0]?.n ?? 0,
    },
    lots: {
      ...counts,
      itemsSold,
      sellThrough: counts.offered ? counts.sold / counts.offered : null,
    },
    activity: {
      bids: bids.rows[0]?.bids ?? 0,
      bidders: bids.rows[0]?.bidders ?? 0,
      chatMessages: chat.rows[0]?.n ?? 0,
    },
    buyers: {
      total: b?.total ?? 0,
      firstOrderOnBoli: b?.first_on_boli ?? 0,
      returning: b?.returning ?? 0,
    },
    sales: {
      averageItemPaise: itemsSold ? Math.round(items.rows[0]!.avg ?? 0) : null,
      topItem: t
        ? {
            lotId: t.lot_id,
            title: t.title,
            pricePaise: t.price_paise,
            bids: topLot?.bid_count ?? 0,
            viewersAtClose: topLot?.type === 'buy_now' ? null : topLot?.viewers_at_close ?? null,
          }
        : null,
    },
  };
}
