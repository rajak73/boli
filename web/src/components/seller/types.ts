// Shapes of the seller/admin API payloads the web app reads (camelCase JSON from the server).
// Fields marked optional arrive from newer server versions; the UI degrades gracefully without them.

export type LotType = 'auction' | 'sudden_death' | 'buy_now';
export type LotStatus = 'pending' | 'live' | 'sold' | 'unsold' | 'sold_out' | 'cancelled' | 'withdrawn' | 'settlement_failed';

export interface Lot {
  id: string;
  showId: string;
  position: number;
  title: string;
  description: string;
  condition: string;
  imageUrl: string | null;
  type: LotType;
  startPricePaise: number;
  buyNowPricePaise: number | null;
  quantity: number;
  quantitySold: number;
  timerSeconds: number;
  status: LotStatus;
  finalPricePaise: number | null;
  winnerHandle?: string | null;
  bidCount?: number;
  relistedFrom?: string | null;
  /** Round 6: people watching when it sold or passed (null before round 6 and for lots that never closed). */
  viewersAtClose?: number | null;
}

export interface SellerShow {
  id: string;
  sellerId: string;
  title: string;
  description: string;
  category: string;
  thumbnailUrl: string | null;
  scheduledAt: string;
  status: 'scheduled' | 'live' | 'ended' | 'cancelled';
  shippingFeePaise: number;
  pinnedMessage: string | null;
  startedAt: string | null;
  endedAt?: string | null;
  stoppedByAdmin?: boolean;
  lots: Lot[];
  gmv: number;
  buyers: number;
  viewers?: number;
  activeLot?: unknown;
}

export interface Address {
  name: string;
  phone: string;
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  pincode: string;
}

/**
 * A shipping address the server minimised for the seller (round 4, B5): an order refunded before it shipped, one
 * refunded after shipping more than 30 days ago, or one completed more than 30 days ago, keeps only the name and the
 * city, state and PIN code. No street, no phone.
 */
export interface MaskedAddress {
  name?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  masked: true;
  line1?: undefined;
  line2?: undefined;
  phone?: undefined;
}

/**
 * True when the street address isn't there to show: the server's `masked: true`, or (defensively) an address without
 * line 1. Seller screens then say "Full address hidden for privacy" instead of printing half an address.
 */
export function isMaskedAddress<T extends { line1?: string | null }>(a: T | null | undefined): a is T & MaskedAddress {
  return !!a && ((a as { masked?: unknown }).masked === true || !(typeof a.line1 === 'string' && a.line1.trim()));
}

/** "Pune, Maharashtra 411001" from whatever parts are there. */
export function placeLine(a: { city?: string | null; state?: string | null; pincode?: string | null }): string {
  const place = [a.city, a.state].filter((x) => x && String(x).trim()).join(', ');
  return [place, a.pincode].filter((x) => x && String(x).trim()).join(' ');
}

export const MASKED_ADDRESS_NOTE = 'Full address hidden for privacy';

export interface OrderItem {
  id: string;
  lotId: string;
  title: string;
  imageUrl: string | null;
  pricePaise: number;
  kind: 'auction' | 'buy_now';
}

export type OrderStatus = 'paid' | 'packed' | 'shipped' | 'delivered' | 'disputed' | 'completed' | 'refunded';

export interface SellerOrder {
  id: string;
  showId: string;
  status: OrderStatus;
  itemsTotalPaise: number;
  shippingPaise: number;
  totalPaise: number;
  refundedPaise?: number;
  commissionBps: number;
  commissionPaise: number | null;
  gstPaise: number | null;
  tdsPaise: number | null;
  sellerNetPaise: number | null;
  /** The full address, or the minimised one (refunded before shipping, or completed 30+ days ago). */
  shippingAddress: Address | MaskedAddress | null;
  carrier: string | null;
  trackingNumber: string | null;
  slaFlagged: boolean;
  shipBy: string | null;
  createdAt: string;
  shippedAt?: string | null;
  buyerHandle: string;
  showTitle: string;
  showStatus: string;
  disputeReason?: string | null;
  disputeDetails?: string | null;
  disputeEvidenceUrls?: string[] | null;
  disputeSellerResponse?: string | null;
  cancelReason?: string | null;
  /** Server's fee split: stored once completed, else what completion would pay today. */
  fees?: { commission: number; gst: number; tds: number; sellerNet: number; estimated: boolean } | null;
  items: OrderItem[];
}

/** Bid line in LotState.recentBids (newest first). */
export interface RecentBid {
  handle: string;
  amount: number;
  at?: number | string;
  auto?: boolean;
}

/** Reads LotState.recentBids defensively (older servers don't send it). */
export function recentBidsOf(lot: unknown): RecentBid[] {
  const v = (lot as { recentBids?: unknown } | null | undefined)?.recentBids;
  return Array.isArray(v) ? (v as RecentBid[]) : [];
}

export const shortId = (id: string) => id.slice(0, 8);
