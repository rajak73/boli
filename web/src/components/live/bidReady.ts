// "Bid without leaving the live room" (wave 2 D): the step machine behind BidReadySheet.
//
// A buyer who can't bid yet is walked through whatever is missing, in order:
//   login (phone + OTP) -> profile (handle + 18+) -> address -> funds
// and then the action they wanted is retried. The machine knows nothing about how money gets in:
// 'funds' is just "the wallet is short by N", so when UPI Reserve Pay replaces the wallet the step can
// become "Set tonight's budget" without touching the rest.
import { ApiError } from '../../lib/api';
import type { LotState } from '../../lib/useLiveShow';
import { fundsShortfall } from './bidCost';

export type ReadyStep = 'login' | 'profile' | 'address' | 'funds';
export const READY_ORDER: ReadyStep[] = ['login', 'profile', 'address', 'funds'];

export interface FundsNeed {
  shortfallPaise: number;
  /** Ready-to-show reason ("Add ₹80 to bid ₹1 (includes ₹79 shipping…)"). */
  reason: string | null;
}

/**
 * What the buyer was doing when they were stopped.
 *  - bid: retried automatically once ready (if the lot is still live and the amount still enough).
 *  - action: anything else; `needs` says how far the buyer has to get ('login' for chat, follow, save,
 *    report; 'buyer' for Buy Now and max bids), and `resume` runs once they are there.
 */
export type ReadyIntent =
  | { kind: 'bid'; lotId: string; amount: number }
  | { kind: 'action'; label: string; needs: 'login' | 'buyer'; resume?: () => void };

/** The parts of /me the machine reads. */
export interface ReadyMe {
  isAdult: boolean;
  address: unknown;
}

export interface ReadyState {
  funds: FundsNeed | null;
  /** Steps the server asked for even if /me looks fine (a stale /me, an expired token). */
  forced: ReadyStep[];
}

const needsBuyer = (intent: ReadyIntent) => intent.kind === 'bid' || intent.needs === 'buyer';

/** Every step still missing, in order. A guest only knows about 'login' until they are logged in. */
export function missingSteps(me: ReadyMe | null, st: ReadyState, intent: ReadyIntent): ReadyStep[] {
  if (!me || st.forced.includes('login')) return ['login'];
  if (!needsBuyer(intent)) return [];
  return READY_ORDER.filter((s) => {
    if (s === 'login') return false;
    if (st.forced.includes(s)) return true;
    if (s === 'profile') return !me.isAdult;
    if (s === 'address') return !me.address;
    return !!st.funds && st.funds.shortfallPaise > 0;
  });
}

export const nextReadyStep = (me: ReadyMe | null, st: ReadyState, intent: ReadyIntent): ReadyStep | null => missingSteps(me, st, intent)[0] ?? null;

/** The step a refusal asks for, with the money detail for 'funds'; null for any other error. */
export function blockerOf(err: unknown, ctx: { kind: 'bid' | 'buy' | 'autobid'; amount?: number }): { step: ReadyStep; funds?: FundsNeed } | null {
  if (!(err instanceof ApiError)) return null;
  switch (err.code) {
    case 'UNAUTHENTICATED':
      return { step: 'login' };
    case 'NOT_ADULT':
      return { step: 'profile' };
    case 'NO_ADDRESS':
      return { step: 'address' };
    case 'INSUFFICIENT_FUNDS': {
      const f = fundsShortfall(err.data, ctx.kind, ctx.amount);
      // No numbers: still ask for money, with the server's own words.
      return { step: 'funds', funds: { shortfallPaise: Math.max(f.shortfallPaise, 1), reason: f.text ?? err.message } };
    }
    default:
      return null;
  }
}

/** Applies a refusal to the machine's state. */
export function withBlocker(st: ReadyState, b: { step: ReadyStep; funds?: FundsNeed }): ReadyState {
  if (b.step === 'funds') return { ...st, funds: b.funds ?? { shortfallPaise: 1, reason: null } };
  return { ...st, forced: st.forced.includes(b.step) ? st.forced : [...st.forced, b.step] };
}

/** Marks a step as done. */
export function completeStep(st: ReadyState, step: ReadyStep): ReadyState {
  return { funds: step === 'funds' ? null : st.funds, forced: st.forced.filter((s) => s !== step) };
}

export type RetryVerdict =
  | { kind: 'send'; amount: number }
  | { kind: 'closed' }
  | { kind: 'moved'; minPaise: number }
  | { kind: 'winning' };

/**
 * Whether the bid the buyer tapped may be sent now, without asking again: only on the same lot, while it
 * runs, and only if that amount is still enough. A higher amount always needs a new tap.
 */
export function retryVerdict(intent: { lotId: string; amount: number }, cur: LotState | null, meId?: string): RetryVerdict {
  if (!cur || cur.lotId !== intent.lotId) return { kind: 'closed' };
  if (meId && cur.highBidder?.id === meId) return { kind: 'winning' };
  if (intent.amount < cur.minNextBid) return { kind: 'moved', minPaise: cur.minNextBid };
  return { kind: 'send', amount: intent.amount };
}

export const STEP_TITLE: Record<ReadyStep, string> = {
  login: 'Log in to bid',
  profile: 'Your bidder profile',
  address: 'Delivery address',
  funds: 'Add money',
};

export const STEP_SHORT: Record<ReadyStep, string> = {
  login: 'Log in',
  profile: 'Profile',
  address: 'Address',
  funds: 'Money',
};
