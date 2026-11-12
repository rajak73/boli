// Auction money rules. All values in paise.

/** Bid step for a given current price (design doc section 5). */
export function bidIncrement(pricePaise: number): number {
  if (pricePaise < 500_00) return 10_00;
  if (pricePaise < 2_000_00) return 50_00;
  if (pricePaise < 10_000_00) return 100_00;
  return 500_00;
}

/** Lowest acceptable next bid. The first bid may equal the start price. */
export function minNextBid(startPricePaise: number, currentPricePaise: number, hasBids: boolean): number {
  if (!hasBids) return startPricePaise;
  return currentPricePaise + bidIncrement(currentPricePaise);
}

/** One bid step above `pricePaise` (what a proxy bids to beat a competing max). */
export const stepAbove = (pricePaise: number) => pricePaise + bidIncrement(pricePaise);

/** basis points: 800 bps = 8%. Rounded to the nearest paisa. */
export function bps(amountPaise: number, basisPoints: number): number {
  return Math.round((amountPaise * basisPoints) / 10_000);
}

export interface Settlement {
  commission: number;
  gst: number;
  tds: number;
  sellerNet: number;
}

/**
 * How an order's money is split when escrow is released.
 * Commission is charged on item value only; shipping passes through to the seller (who pays the courier).
 * TDS (Sec 194-O / 393) is withheld on the gross amount.
 */
export function settle(
  itemsTotal: number,
  shipping: number,
  commissionBps: number,
  gstBps: number,
  tdsBps: number,
): Settlement {
  const total = itemsTotal + shipping;
  const commission = bps(itemsTotal, commissionBps);
  const gst = bps(commission, gstBps);
  const tds = bps(total, tdsBps);
  return { commission, gst, tds, sellerNet: total - commission - gst - tds };
}

/**
 * Settlement of an order after partial refunds: the seller is paid what is left in escrow
 * (total - refunded) and commission is charged on the item value that was not refunded,
 * max(0, itemsTotal - refunded). Refunds are taken from item value first.
 */
export function settleOrder(
  o: { itemsTotal: number; shipping: number; refunded: number },
  commissionBps: number,
  gstBps: number,
  tdsBps: number,
): Settlement & { gross: number } {
  const gross = o.itemsTotal + o.shipping - o.refunded;
  if (!Number.isSafeInteger(gross) || gross < 0) throw new Error(`Invalid order amounts for settlement: ${JSON.stringify(o)}`);
  const itemsLeft = Math.max(0, o.itemsTotal - o.refunded);
  return { ...settle(itemsLeft, gross - itemsLeft, commissionBps, gstBps, tdsBps), gross };
}
