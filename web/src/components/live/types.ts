import type { LotState, MyBundle } from '../../lib/useLiveShow';

export type { MyBundle };

/** A lot as GET /api/shows/:id returns it. */
export interface ShowLot {
  id: string;
  position: number;
  title: string;
  description: string | null;
  condition: string;
  imageUrl: string | null;
  type: 'auction' | 'sudden_death' | 'buy_now';
  startPricePaise: number;
  buyNowPricePaise: number | null;
  quantity: number;
  quantitySold: number;
  timerSeconds: number;
  status: string;
  finalPricePaise: number | null;
  bidCount: number;
  winnerHandle: string | null;
  /** Present for a logged-in viewer (watchlist). */
  isWatching?: boolean;
}

/** GET /api/shows/:id */
export interface ShowDetail {
  id: string;
  title: string;
  category: string;
  thumbnailUrl: string | null;
  scheduledAt: string;
  status: string;
  startedAt: string | null;
  shippingFeePaise: number;
  sellerId: string;
  storeName: string;
  ratingSum: number;
  ratingCount: number;
  level: string;
  viewers: number;
  description: string | null;
  pinnedMessage: string | null;
  endedAt: string | null;
  lots: ShowLot[];
  isFollowing: boolean;
  reminded: boolean;
  activeLot: LotState | null;
  /** Wave 2 C: the logged-in viewer's open order in this show (null: none; absent: older server). */
  myBundle?: MyBundle | null;
}

export const isUpcomingAuction = (l: ShowLot) => l.status === 'pending' && l.type !== 'buy_now';
export const isBuyNowListed = (l: ShowLot) => l.type === 'buy_now' && !['cancelled', 'withdrawn'].includes(l.status);
export const isFinished = (l: ShowLot) => l.status === 'sold' || l.status === 'unsold';
export const buyNowLeft = (l: ShowLot) => (l.status === 'pending' ? Math.max(0, l.quantity - l.quantitySold) : 0);
