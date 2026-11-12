// Tap protection for the one-tap Bid button (F8, BUYER_UX-5). Bids are binding, and the amount on
// the button can change under the buyer's thumb:
//  - a tap within 400 ms of the tappable amount changing straight to another amount is ignored
//    ("price changed, tap again");
//  - a tap that would bid more than 2x the last amount that was on screen for a while (1.5 s), and
//    more than ₹1,000, asks for confirmation first.

export const IGNORE_AFTER_CHANGE_MS = 400;
export const STABLE_MS = 1500;
export const JUMP_FACTOR = 2;
export const JUMP_MIN_PAISE = 1_000_00;

export interface BidGuard {
  lotId: string | null;
  /** `${lotId}:${amount}` while the button shows that amount and can be tapped, else null. */
  key: string | null;
  /** When the tappable amount last changed directly to a different one. */
  changedAt: number;
  /** Next-bid amounts seen for the current lot, oldest first (whether or not tappable). */
  amounts: { amount: number; at: number }[];
}

export type TapVerdict = { kind: 'send' } | { kind: 'ignore' } | { kind: 'confirm'; from: number };

export const emptyGuard = (): BidGuard => ({ lotId: null, key: null, changedAt: -Infinity, amounts: [] });

/** Records what the Bid button shows now. */
export function observe(g: BidGuard, lot: { lotId: string; amount: number } | null, tappable: boolean, now: number): BidGuard {
  const key = lot && tappable ? `${lot.lotId}:${lot.amount}` : null;
  const changedAt = key !== null && g.key !== null && key !== g.key ? now : g.changedAt;
  let { lotId, amounts } = g;
  if (lot) {
    if (lot.lotId !== lotId) {
      lotId = lot.lotId;
      amounts = [{ amount: lot.amount, at: now }];
    } else if (amounts[amounts.length - 1]?.amount !== lot.amount) {
      amounts = [...amounts.slice(-9), { amount: lot.amount, at: now }];
    }
  }
  if (key === g.key && changedAt === g.changedAt && lotId === g.lotId && amounts === g.amounts) return g;
  return { lotId, key, changedAt, amounts };
}

/** The newest amount that stayed on screen for STABLE_MS, else the first one seen for this lot. */
export function stableAmount(g: BidGuard, now: number): number | null {
  const a = g.amounts;
  for (let i = a.length - 1; i >= 0; i--) {
    const until = i === a.length - 1 ? now : a[i + 1].at;
    if (until - a[i].at >= STABLE_MS) return a[i].amount;
  }
  return a[0]?.amount ?? null;
}

/** `pressedAt` is when the finger went down (or the click time for keyboard/mouse). */
export function checkTap(g: BidGuard, amount: number, pressedAt: number): TapVerdict {
  if (pressedAt >= g.changedAt && pressedAt - g.changedAt < IGNORE_AFTER_CHANGE_MS) return { kind: 'ignore' };
  const from = stableAmount(g, pressedAt);
  if (from !== null && from > 0 && amount > JUMP_FACTOR * from && amount > JUMP_MIN_PAISE) return { kind: 'confirm', from };
  return { kind: 'send' };
}
