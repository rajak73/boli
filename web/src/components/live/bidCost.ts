// What a bid really costs in the live room (wave 2 A + C), as pure functions.
//
//  - Shipping is charged once per show, on the first win or Buy Now. The server says whether it is paid
//    (myBundle in GET /shows/:id and the join ack). Wins and Buy Nows seen after that snapshot are laid
//    on top locally, so the room never waits for a re-fetch to say "Shipping paid ✓".
//  - The exposure limit: limit - exposure (top bids elsewhere + undelivered orders) is what a bid plus its
//    shipping may use. /me states it; a BID_LIMIT refusal states it more freshly.
import { rupees } from '../../lib/format';
import type { MyBundle, ShowLot } from './types';

type WinLot = Pick<ShowLot, 'id' | 'status' | 'winnerHandle'>;

export interface BundleView {
  /** Items in my order from this show (wins and Buy Now units). */
  itemCount: number;
  /** Shipping for this show is already paid: every next win ships free. */
  shippingPaid: boolean;
}

const wonBy = (handle: string | undefined) => (l: WinLot) => !!handle && l.status === 'sold' && l.winnerHandle === handle;

/**
 * My bundle in this show.
 * `bundle` and `baseLots` come from the same GET /shows/:id (bundle undefined: a server without myBundle);
 * `lots` is that list with live patches, so wins in it that `baseLots` doesn't have are newer than the
 * snapshot. `boughtSince` counts Buy Now units bought after that request started.
 * `excludeLotId` leaves one win out (to ask "was shipping paid before this win?").
 */
export function bundleView(o: {
  bundle: MyBundle | null | undefined;
  baseLots: WinLot[];
  lots: WinLot[];
  meHandle?: string;
  boughtSince?: number;
  excludeLotId?: string;
}): BundleView {
  const mine = wonBy(o.meHandle);
  const known = new Set(o.baseLots.filter(mine).map((l) => l.id));
  const newWins = o.lots.filter((l) => mine(l) && !known.has(l.id) && l.id !== o.excludeLotId).length;
  const bought = Math.max(0, o.boughtSince ?? 0);
  const base = o.bundle ? o.bundle.itemCount : o.bundle === null ? 0 : [...known].filter((id) => id !== o.excludeLotId).length;
  const itemCount = base + newWins + bought;
  const snapshotPaid = o.bundle ? o.bundle.shippingPaid : o.bundle === undefined && base > 0;
  return { itemCount, shippingPaid: snapshotPaid || newWins > 0 || bought > 0 };
}

export interface BidLimit {
  limitPaise: number;
  exposurePaise: number;
}

const paise = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** The exposure limit as /me states it ({bidLimitPaise, exposurePaise}), or null when it doesn't. */
export function limitOfMe(me: object | null | undefined): BidLimit | null {
  if (!me) return null;
  const m = me as { bidLimitPaise?: unknown; exposurePaise?: unknown };
  const limitPaise = paise(m.bidLimitPaise);
  if (limitPaise === null) return null;
  return { limitPaise, exposurePaise: paise(m.exposurePaise) ?? 0 };
}

/** The limit carried by a BID_LIMIT refusal's extras. */
export function limitOfError(data: unknown): BidLimit | null {
  const d = (data ?? {}) as { limitPaise?: unknown; exposurePaise?: unknown };
  const limitPaise = paise(d.limitPaise);
  const exposurePaise = paise(d.exposurePaise);
  return limitPaise === null || exposurePaise === null ? null : { limitPaise, exposurePaise };
}

/** The largest bid that fits in the limit right now, after `shippingDue`; null when the limit is unknown. */
export function maxBidWithin(l: BidLimit | null, shippingDue: number): number | null {
  if (!l) return null;
  return Math.max(0, l.limitPaise - l.exposurePaise - Math.max(0, shippingDue));
}

/** A soft warning for an amount over the limit (the server has the final say), else null. */
export function overLimitHint(l: BidLimit | null, amountPaise: number | null, shippingDue: number, verb: 'bid' | 'max' = 'bid'): string | null {
  const room = maxBidWithin(l, shippingDue);
  if (room === null || amountPaise === null || amountPaise <= room || !l) return null;
  const what = verb === 'max' ? 'set a max of' : 'bid';
  return room >= 100
    ? `Over your ${rupees(l.limitPaise)} bid limit: you can ${what} up to ${rupees(room)} right now.`
    : `Your ${rupees(l.limitPaise)} bid limit is in use by your top bids and undelivered orders.`;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * What to tell a buyer whose wallet is short, from INSUFFICIENT_FUNDS extras
 * {required, available, bidPaise, shippingPaise}. `amount` is the bid they tapped.
 */
export function fundsShortfall(data: unknown, kind: 'bid' | 'buy' | 'autobid', amount?: number): { shortfallPaise: number; text: string | null } {
  const d = (data ?? {}) as Record<string, unknown>;
  const required = num(d.required);
  const available = num(d.available);
  const shortfallPaise = required !== null && available !== null ? Math.max(0, required - Math.max(0, available)) : 0;
  if (shortfallPaise <= 0) return { shortfallPaise: 0, text: null };
  const bid = num(d.bidPaise) ?? amount ?? null;
  const shipping = num(d.shippingPaise) ?? (kind === 'bid' && amount && required ? required - amount : 0);
  const what = kind === 'buy' ? 'for this purchase' : kind === 'autobid' ? 'to cover that max bid' : bid ? `to bid ${rupees(bid)}` : 'to bid';
  const ship = shipping > 0 ? ` (includes ${rupees(shipping)} shipping, charged once per show)` : '';
  return { shortfallPaise, text: `Add ${rupees(shortfallPaise)} ${what}${ship}.` };
}
