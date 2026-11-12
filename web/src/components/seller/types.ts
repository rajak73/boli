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
  shippingAddress: Address | null;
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
