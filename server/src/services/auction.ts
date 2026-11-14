// The auction engine. The server is the single source of truth for every live lot:
// it decides bid order, the countdown, anti-sniping extensions, proxy (auto) bids and the winner.
//
// Concurrency model (one engine per database, enforced with an advisory lock at boot):
//  - each lot has an async lock, so its bids, auto-bids, settlement and cancellation run strictly one at a
//    time; starting a lot, ending a show and the kill switch share a per-show lock (withShowLock). Locks are
//    re-entrant within one async flow, so withShowLock(() => startLot(...)) can't deadlock;
//  - money checks run in a DB transaction that row-locks the bidder, so holds across different lots/shows
//    can never over-commit a wallet. The lock is its own statement and the money is read by the NEXT
//    statement: under READ COMMITTED that statement's snapshot includes whatever the transaction we waited
//    for committed. Every lot status write is guarded by the expected current status;
//  - every transaction run under a lot lock has a deadline: a hung query is abandoned (rolled back) and the
//    lot moves on instead of freezing.
// To scale horizontally later, move LiveLot state + locks to Redis (one owner per lot).
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AppConfig } from '../config.ts';
import type { Db, Queryable } from '../db/index.ts';
import { minNextBid, stepAbove } from '../lib/money.ts';
import { HttpError, pgCode, rupees, uid } from '../lib/util.ts';
import type { Emitter } from './emitter.ts';
import {
  createAdminAlert,
  createNotification,
  createNotifications,
  findNotification,
  notifyWatchers,
  pushNotifications,
  type PendingNotification,
} from './notifications.ts';
import { addToOrder } from './orders.ts';
import { systemMessage } from './shows.ts';
import { lockUser, walletSummary } from './wallet.ts';

export class BidError extends Error {
  code: string;
  extra?: Record<string, unknown>;
  constructor(code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

export type AuctionType = 'auction' | 'sudden_death';

export interface RecentBid {
  handle: string;
  amount: number;
  at: number;
  auto: boolean;
}

export interface LotState {
  lotId: string;
  showId: string;
  title: string;
  imageUrl: string | null;
  condition: string;
  type: AuctionType;
  startPrice: number;
  price: number;
  highBidder: { id: string; handle: string } | null;
  bidCount: number;
  minNextBid: number;
  endsAt: number;
  timerSeconds: number;
  serverNow: number;
  /** Last bids, newest first (handles only). */
  recentBids: RecentBid[];
}

/** LotState as sent to one user (acks): includes their own private max bid, never anyone else's. */
export type OwnerLotState = LotState & { myAutoBidMax: number | null };

export interface BidMeta {
  ip?: string | null;
  /** The client's device id (localStorage UUID), stored on the bid for shill-bidding review. */
  deviceId?: string | null;
  /** Client-generated id per tap, reused on retry: the same (user, requestId) never creates a second bid. */
  requestId?: string | null;
}

/** 'withdrawn': the seller pulled a lot that had no bids (undo start); it is back on the run sheet. */
export type LotResult = 'sold' | 'unsold' | 'cancelled' | 'withdrawn';

/** Payload of 'lot:ended' (the finalize/cancel return value adds orderId for a sale). */
export interface LotEnded {
  lotId: string;
  showId: string;
  result: LotResult;
  title: string;
  winner?: { id: string; handle: string };
  price?: number;
  reason?: 'admin' | 'restart' | 'settlement_failed' | 'winner_banned' | 'seller';
  orderId?: string;
}

export interface EngineDeps {
  db: Db;
  config: AppConfig;
  emit: Emitter;
  clock?: () => number;
  /** When false, timers are not scheduled (tests call finalizeNow manually). */
  autoTimers?: boolean;
  /** Called after every lot:ended broadcast (round 6: the audience at the close). Must not throw. */
  onEnded?: (e: LotEnded) => void;
  /** Called after a lot is sold (e.g. to post "@x won ..." in chat). */
  onSold?: (r: { showId: string; lotId: string; title: string; winner: { id: string; handle: string }; price: number }) => void;
  /** Waits between settlement attempts. Default 0.5s, 1s, 2s, 4s, 8s (one attempt plus five retries). */
  settleRetryDelaysMs?: number[];
  /** Deadline for every transaction run under a lot or show lock. Default 10s. */
  dbTimeoutMs?: number;
}

type Phase = 'open' | 'settling' | 'closed';

interface AutoBid {
  userId: string;
  maxPaise: number;
  /** Creation order: ties between equal maxes go to the earliest. */
  seq: number;
}

interface LiveLot {
  lotId: string;
  showId: string;
  sellerId: string;
  commissionBps: number;
  shippingFeePaise: number;
  title: string;
  imageUrl: string | null;
  condition: string;
  type: AuctionType;
  startPrice: number;
  /** The run sheet's start price, type and timer before start-time overrides (an undo puts them back). */
  listedStartPrice: number;
  listedType: string;
  listedTimerSeconds: number;
  price: number;
  highBidder: { id: string; handle: string } | null;
  bidCount: number;
  startedAt: number;
  endsAt: number;
  timerSeconds: number;
  timer?: ReturnType<typeof setTimeout>;
  /** open: taking bids; settling: the sale is being booked; closed: cancelled or finished. */
  phase: Phase;
  /** Throttle: when each user's last bid passed the in-memory checks. Freed with the lot. */
  bidAt: Map<string, number>;
  recentBids: RecentBid[];
  autoBids: Map<string, AutoBid>;
  /** Users already known to qualify for the trusted limit (saves a query per bid; qualifying never expires mid-lot). */
  qualified: Set<string>;
  /** `${userId}:${requestId}` of accepted bids, so a retried tap returns the result instead of an error. */
  acceptedRequests: Set<string>;
  /** The seller's phone numbers (account + pickup address), for the linked-account check. */
  sellerPhones: Set<string>;
  /** Bidders who lost the lead during the current bid + max-bid resolution ('outbid' is sent once it settles). */
  outbid: Set<string>;
}

/** The settlement outcome is decided: retrying can't change it. */
class SettleAbort extends Error {
  constructor(
    readonly code: 'BANNED' | 'STATE_CHANGED' | 'NO_FUNDS' | 'ORDER_CLOSED' | 'BID_LIMIT',
    message: string,
  ) {
    super(message);
  }
}

class Abandoned extends Error {
  constructor() {
    super('transaction abandoned after its deadline');
  }
}

const MAX_RECENT_BIDS = 6;
const MAX_ACCEPTED_REQUESTS = 5_000;
const MAX_AUTOBID_ROUNDS = 25;
const MAX_AUTOBID_PAISE = 1_00_00_000_00; // ₹1 crore
const ORPHAN_MIN_AGE_MS = 120_000;
const DEFAULT_SETTLE_DELAYS = [500, 1_000, 2_000, 4_000, 8_000];
const CLEANUP_DELAYS = [250, 1_000];
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** The LINKED_ACCOUNT refusal: deliberately says nothing about phone numbers (round 4 B4). */
export const LINKED_ACCOUNT_MESSAGE = "You can't bid in this show. Contact support if you think this is a mistake.";
export const LINKED_ACCOUNT_BUY_MESSAGE = "You can't buy in this show. Contact support if you think this is a mistake.";
/** An auto-bid that fails with one of these is switched off and its owner told why. */
const AUTO_STOP_CODES = new Set(['INSUFFICIENT_FUNDS', 'BID_LIMIT', 'BANNED', 'NOT_ADULT', 'NO_ADDRESS', 'LINKED_ACCOUNT', 'ORDER_CLOSED']);
/** "Qualified" (the trusted limit) needs real orders: at least this value each, from this many sellers (FLOWS-14). */
export const TRUSTED_ORDER_MIN_PAISE = 200_00;
const CAP_MIN_SELLERS = 2;

/**
 * Exposure limits (wave 2, replacing the per-item and 24 h caps): what one account may have committed at
 * once, in standing top bids (holds) plus orders that aren't delivered yet. Every bid is already prefunded,
 * so this targets the real risks (top-up chargebacks, laundering through a colluding seller) without
 * capping the price of any single item. config.rules.defaultBidLimitPaise / trustedBidLimitPaise override
 * these; users.bid_limit_paise (set by an admin) overrides both for one account.
 */
export const DEFAULT_BID_LIMIT_PAISE = 25_000_00;
export const TRUSTED_BID_LIMIT_PAISE = 1_00_000_00;

const paiseOr = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : fallback);

/** The platform limits: a new account's, and a qualified (trusted) account's (never below the new one). */
export function bidLimitRules(rules: AppConfig['rules']): { defaultPaise: number; trustedPaise: number } {
  const defaultPaise = paiseOr(rules.defaultBidLimitPaise, DEFAULT_BID_LIMIT_PAISE);
  return { defaultPaise, trustedPaise: Math.max(defaultPaise, paiseOr(rules.trustedBidLimitPaise, TRUSTED_BID_LIMIT_PAISE)) };
}

const lotKey = (lotId: string) => `lot:${lotId}`;
const showKey = (showId: string) => `show:${showId}`;

/** Last 10 digits of a phone number, or null. */
const phoneKey = (p: unknown): string | null => {
  const d = typeof p === 'string' ? p.replace(/\D/g, '') : '';
  return d.length >= 10 ? d.slice(-10) : null;
};

const byStrength = (a: AutoBid, b: AutoBid) => b.maxPaise - a.maxPaise || a.seq - b.seq;
const beats = (a: AutoBid, b: AutoBid) => a.maxPaise > b.maxPaise || (a.maxPaise === b.maxPaise && a.seq < b.seq);

function withDeadline<T>(p: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms);
      timer.unref?.();
    }),
  ]);
}

const busy = () => new BidError('BUSY', 'The server is busy. Please try again.');

/** A device id as the client sent it, if it looks like one (stored as a review signal, never trusted for auth). */
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const deviceIdOf = (meta: BidMeta): string | null =>
  typeof meta.deviceId === 'string' && DEVICE_ID_RE.test(meta.deviceId) ? meta.deviceId : null;

/** True when the user qualifies for the trusted limit: enough real orders delivered (FLOWS-14: no ₹1 farming). */
const QUALIFIED_SQL = `(SELECT COUNT(*) >= $CAP_N AND COUNT(DISTINCT o.seller_id) >= ${CAP_MIN_SELLERS}
   FROM orders o
   WHERE o.buyer_id = u.id AND o.status IN ('delivered','completed')
     AND o.items_total_paise - o.refunded_paise >= ${TRUSTED_ORDER_MIN_PAISE}
     AND o.delivered_at >= o.shipped_at + interval '24 hours')`;

/** Orders that count toward exposure: bought but not delivered yet (net of partial refunds). */
const OPEN_ORDERS_SQL = `(SELECT COALESCE(SUM(o.total_paise - o.refunded_paise), 0)::float8 FROM orders o
   WHERE o.buyer_id = u.id AND o.status IN ('paid','packed','shipped','disputed'))`;

/** The limit columns, read with every money check: override, qualification (only when needed), open orders. */
const limitColumns = (qualifiedParam: string, thresholdParam: string) =>
  `u.bid_limit_paise, ${OPEN_ORDERS_SQL} AS open_orders,
   CASE WHEN ${qualifiedParam}::boolean AND u.bid_limit_paise IS NULL THEN ${QUALIFIED_SQL.replace('$CAP_N', `${thresholdParam}::int`)} END AS qualified`;

interface LimitRow {
  bid_limit_paise: number | null;
  /** Total of the user's orders in paid | packed | shipped | disputed, minus refunds. */
  open_orders: number;
  /** Null when it wasn't computed (an admin override applies, or the caller already knew). */
  qualified: boolean | null;
}

interface BidderRow extends LimitRow {
  handle: string;
  banned: boolean;
  is_adult: boolean;
  has_address: boolean;
  phone: string;
  address_phone: string | null;
  balance: number;
  held: number;
  own_hold: number | null;
  order_status: string | null;
  ship_hold: boolean;
}

/** One account's exposure limit right now. */
export interface BidLimit {
  /** The limit that applies: the admin override, else the trusted or the new-account limit. */
  bidLimitPaise: number;
  /** Active holds plus orders not delivered yet (net of refunds). */
  exposurePaise: number;
  /** How much more can be committed: max(0, limit - exposure). */
  availablePaise: number;
  /** Past the new-account stage (NEW_USER_ORDER_THRESHOLD qualifying orders delivered). */
  qualified: boolean;
  /** users.bid_limit_paise set by an admin (null = the default rule applies). */
  overridePaise: number | null;
}

/** The limit from a LimitRow (`qualified` may be known already, from a per-lot cache). */
function limitFrom(r: { bid_limit_paise: number | null; qualified: boolean | null }, rules: AppConfig['rules'], knownQualified = false) {
  const { defaultPaise, trustedPaise } = bidLimitRules(rules);
  const qualified = knownQualified || r.qualified === true;
  const limit = r.bid_limit_paise !== null && r.bid_limit_paise !== undefined ? Number(r.bid_limit_paise) : qualified ? trustedPaise : defaultPaise;
  return { limit, qualified };
}

/**
 * A user's exposure limit and what counts against it (for /api/me, the admin and settlement). Inside a
 * transaction that locked the user, call it after the lock so it reads committed state.
 */
export async function bidLimit(q: Queryable, userId: string, rules: AppConfig['rules']): Promise<BidLimit | null> {
  return (await bidLimits(q, [userId], rules)).get(userId) ?? null;
}

/** bidLimit for many users in one query (admin lists). Unknown ids are left out of the map. */
export async function bidLimits(q: Queryable, userIds: string[], rules: AppConfig['rules']): Promise<Map<string, BidLimit>> {
  const out = new Map<string, BidLimit>();
  if (!userIds.length) return out;
  const { rows } = await q.query<LimitRow & { id: string; held: number; qualified_any: boolean }>(
    `SELECT u.id, ${limitColumns('FALSE', '$2')},
            ${QUALIFIED_SQL.replace('$CAP_N', '$2::int')} AS qualified_any,
            (SELECT COALESCE(SUM(h.amount_paise), 0)::float8 FROM wallet_holds h WHERE h.user_id = u.id AND h.status = 'active') AS held
     FROM users u WHERE u.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
    [JSON.stringify(userIds), rules.newUserOrderThreshold],
  );
  for (const r of rows) {
    const { limit } = limitFrom(r, rules, r.qualified_any);
    const exposurePaise = r.held + r.open_orders;
    out.set(r.id, {
      bidLimitPaise: limit,
      exposurePaise,
      availablePaise: Math.max(0, limit - exposurePaise),
      qualified: !!r.qualified_any,
      overridePaise: r.bid_limit_paise === null ? null : Number(r.bid_limit_paise),
    });
  }
  return out;
}

interface PurchaseResult {
  showId: string;
  title: string;
  left: number;
  handle: string;
  orderId: string;
  pricePaise: number;
  qty: number;
  /** True when this answers a retry of a purchase that was already made (same requestId). */
  replay?: boolean;
}

export class AuctionEngine {
  private db: Db;
  private config: AppConfig;
  private emit: Emitter;
  private clock: () => number;
  private autoTimers: boolean;
  private onSold?: EngineDeps['onSold'];
  private onEnded?: EngineDeps['onEnded'];
  private settleDelays: number[];
  private dbTimeoutMs: number;
  private live = new Map<string, LiveLot>();
  private activeByShow = new Map<string, string>();
  private locks = new Map<string, Promise<unknown>>();
  /** Lock keys held by the current async flow (re-entrancy). */
  private held = new AsyncLocalStorage<ReadonlySet<string>>();
  private autoSeq = 0;
  private closing = false;
  private stopping: Promise<{ settled: number; cancelled: number }> | null = null;

  constructor(deps: EngineDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.emit = deps.emit;
    this.clock = deps.clock ?? Date.now;
    this.autoTimers = deps.autoTimers ?? true;
    this.onSold = deps.onSold;
    this.onEnded = deps.onEnded;
    this.settleDelays = deps.settleRetryDelaysMs ?? DEFAULT_SETTLE_DELAYS;
    this.dbTimeoutMs = deps.dbTimeoutMs ?? 10_000;
  }

  // ---------------------------------------------------------------- locks & plumbing
  /** Serialises work per key. Re-entrant: a flow that already holds the key runs straight through. */
  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const held = this.held.getStore();
    if (held?.has(key)) return fn();
    const next = new Set(held ?? []);
    next.add(key);
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(
      () => this.held.run(next, fn),
      () => this.held.run(next, fn),
    );
    const tail = run.catch(() => undefined);
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }

  /** Runs fn while holding the show's lock: the same lock startLot takes. Use it for end show / kill switch. */
  withShowLock<T>(showId: string, fn: () => Promise<T>): Promise<T> {
    return this.withLock(showKey(showId), fn);
  }

  /** Background work (timers, late cleanups) must not inherit the caller's held locks. */
  private detached<T>(fn: () => T): T {
    return this.held.exit(fn);
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => this.detached(() => setTimeout(resolve, ms)));
  }

  private background(label: string, fn: () => Promise<unknown>) {
    this.detached(() => {
      fn().catch((err) => console.error(`[auction] ${label} failed`, err));
    });
  }

  private query<T = any>(text: string, params?: unknown[]) {
    return withDeadline(this.db.query<T>(text, params), this.dbTimeoutMs, busy);
  }

  /**
   * A transaction with a deadline. Past the deadline the transaction is abandoned: its next statement fails
   * and it rolls back instead of committing, so the caller's error is the truth. `onLateCommit` runs if it
   * still committed (its COMMIT was already in flight), to repair whatever the caller assumed didn't happen.
   */
  private async tx<T>(fn: (q: Queryable) => Promise<T>, onLateCommit?: (result: T) => Promise<void> | void): Promise<T> {
    let abandoned = false;
    const run = this.db.tx(async (q) => {
      const guarded: Queryable = {
        query: (text, params) => (abandoned ? Promise.reject(new Abandoned()) : q.query(text, params)),
      };
      const result = await fn(guarded);
      if (abandoned) throw new Abandoned();
      return result;
    });
    try {
      return await withDeadline(run, this.dbTimeoutMs, () => {
        abandoned = true;
        return busy();
      });
    } catch (err) {
      if (abandoned && onLateCommit) {
        run.then(
          (r) => this.detached(() => Promise.resolve(onLateCommit(r)).catch((e) => console.error('[auction] late-commit repair failed', e))),
          () => undefined,
        );
      }
      throw err;
    }
  }

  /** Retries a cleanup write (idempotent, status-guarded). Resolves null if it never got through. */
  private async retryWrite<T>(label: string, fn: () => Promise<T>, delays = CLEANUP_DELAYS): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= delays.length) {
          console.error(`[auction] ${label} failed for good; the jobs reconciler will repair it`, err);
          return null;
        }
        await this.sleep(delays[attempt]);
      }
    }
  }

  private assertOpen() {
    if (this.closing) throw new BidError('UPDATING', 'Boli is updating. Try again in a minute.');
  }

  private minBid(l: LiveLot) {
    return minNextBid(l.startPrice, l.price, l.bidCount > 0);
  }

  private state(l: LiveLot): LotState {
    return {
      lotId: l.lotId,
      showId: l.showId,
      title: l.title,
      imageUrl: l.imageUrl,
      condition: l.condition,
      type: l.type,
      startPrice: l.startPrice,
      price: l.price,
      highBidder: l.highBidder,
      bidCount: l.bidCount,
      minNextBid: this.minBid(l),
      endsAt: l.endsAt,
      timerSeconds: l.timerSeconds,
      serverNow: this.clock(),
      recentBids: l.recentBids.slice(),
    };
  }

  private ownerState(l: LiveLot, userId: string): OwnerLotState {
    return { ...this.state(l), myAutoBidMax: l.autoBids.get(userId)?.maxPaise ?? null };
  }

  /** The running lot of a show. With viewerId, also that viewer's own max bid (for acks only). */
  activeLot(showId: string, viewerId?: string): LotState | OwnerLotState | null {
    const lotId = this.activeByShow.get(showId);
    const l = lotId ? this.live.get(lotId) : undefined;
    if (!l) return null;
    return viewerId ? this.ownerState(l, viewerId) : this.state(l);
  }

  /** True while a lot runs or its sale is still being booked (End show must wait). */
  hasActiveLot(showId: string) {
    return this.activeByShow.has(showId);
  }

  private schedule(l: LiveLot) {
    if (l.timer) clearTimeout(l.timer);
    l.timer = undefined;
    if (!this.autoTimers || l.phase !== 'open') return;
    const delay = Math.max(0, l.endsAt - this.clock());
    l.timer = this.detached(() =>
      setTimeout(() => {
        this.finalize(l.lotId).catch((err) => console.error('[auction] finalize failed', l.lotId, err));
      }, delay),
    );
  }

  /** Drops a lot from memory (finished, cancelled or failed). */
  private forget(l: LiveLot) {
    l.phase = 'closed';
    if (l.timer) clearTimeout(l.timer);
    l.timer = undefined;
    if (this.live.get(l.lotId) === l) this.live.delete(l.lotId);
    if (this.activeByShow.get(l.showId) === l.lotId) this.activeByShow.delete(l.showId);
  }

  private emitEnded(e: LotEnded) {
    const { orderId: _orderId, ...payload } = e;
    this.emit.toShow(e.showId, 'lot:ended', payload);
    try {
      this.onEnded?.(e);
    } catch (err) {
      console.error('[auction] onEnded failed', e.lotId, err);
    }
  }

  // ---------------------------------------------------------------- start
  async startLot(
    sellerUserId: string,
    lotId: string,
    opts: { timerSeconds?: number; type?: AuctionType; startPricePaise?: number } = {},
  ): Promise<LotState> {
    this.assertOpen();
    const override = opts.startPricePaise;
    if (override !== undefined && (!Number.isSafeInteger(override) || override < 100 || override > MAX_AUTOBID_PAISE)) {
      throw new BidError('BAD_PRICE', `Enter a starting price between ₹1 and ${rupees(MAX_AUTOBID_PAISE)}`);
    }
    const { rows: found } = await this.query<{ show_id: string }>('SELECT show_id FROM lots WHERE id = $1', [lotId]);
    if (!found[0]) throw new BidError('NOT_FOUND', 'Lot not found');
    const showId = found[0].show_id;

    const l = await this.withShowLock(showId, async () => {
      this.assertOpen();
      // Re-read everything inside the show lock: End show and the kill switch take the same lock.
      const { rows } = await this.query(
        `SELECT l.*, s.seller_id, s.status AS show_status, s.shipping_fee_paise, se.commission_bps,
                se.status AS seller_status, su.banned AS seller_banned, su.phone AS seller_phone,
                se.pickup_address->>'phone' AS seller_pickup_phone
         FROM lots l JOIN shows s ON s.id = l.show_id JOIN sellers se ON se.user_id = s.seller_id JOIN users su ON su.id = s.seller_id
         WHERE l.id = $1`,
        [lotId],
      );
      const lot = rows[0];
      if (!lot) throw new BidError('NOT_FOUND', 'Lot not found');
      if (lot.seller_id !== sellerUserId) throw new BidError('NOT_FOUND', 'Lot not found'); // round 4 B7: no existence oracle
      if (lot.show_status !== 'live') throw new BidError('SHOW_NOT_LIVE', 'Go live before starting an auction');
      if (lot.seller_status !== 'approved' || lot.seller_banned) {
        throw new BidError('SELLER_UNAVAILABLE', 'This seller account cannot run auctions right now');
      }
      if (this.activeByShow.has(showId)) throw new BidError('LOT_ACTIVE', 'Another lot is still running');
      if (lot.type === 'buy_now') throw new BidError('BAD_TYPE', 'Buy Now items are sold from the Buy Now tab');
      if (lot.status !== 'pending') throw new BidError('BAD_STATE', `Lot is already ${lot.status}`);
      const startPrice: number = override ?? lot.start_price_paise;
      if (!(startPrice >= 100)) {
        throw new BidError('BAD_PRICE', 'Set a starting price of at least ₹1 before starting this lot');
      }
      const type: AuctionType = opts.type ?? (lot.type === 'sudden_death' ? 'sudden_death' : 'auction');
      const { minTimerSeconds, maxTimerSeconds } = this.config.rules;
      const timer = Math.min(maxTimerSeconds, Math.max(minTimerSeconds, Math.round(opts.timerSeconds ?? lot.timer_seconds)));

      // Max bids set while the lot was pending activate now. Loaded before the lot goes live: setAutoBid on a
      // pending lot holds this show lock, so none can slip in between.
      const { rows: autos } = await this.query<{ user_id: string; max_paise: number }>(
        'SELECT user_id, max_paise FROM auto_bids WHERE lot_id = $1 ORDER BY created_at, user_id',
        [lotId],
      );
      const { rows: upd } = await this.query(
        `UPDATE lots SET status = 'live', type = $2, timer_seconds = $3, start_price_paise = $4, started_at = now(), ended_at = NULL,
                bid_count = 0
         WHERE id = $1 AND status = 'pending'
           AND EXISTS (SELECT 1 FROM shows s WHERE s.id = lots.show_id AND s.status = 'live')
         RETURNING id`,
        [lotId, type, timer, startPrice],
      );
      if (!upd[0]) throw new BidError('BAD_STATE', 'This lot can no longer be started (it changed or the show ended)');

      const now = this.clock();
      const sellerPhones = new Set([phoneKey(lot.seller_phone), phoneKey(lot.seller_pickup_phone)].filter((p): p is string => !!p));
      const created: LiveLot = {
        lotId,
        showId,
        sellerId: lot.seller_id,
        commissionBps: lot.commission_bps,
        shippingFeePaise: lot.shipping_fee_paise,
        title: lot.title,
        imageUrl: lot.image_url,
        condition: lot.condition,
        type,
        startPrice,
        price: startPrice,
        listedStartPrice: lot.start_price_paise,
        listedType: lot.type,
        listedTimerSeconds: lot.timer_seconds,
        highBidder: null,
        bidCount: 0,
        startedAt: now,
        endsAt: now + timer * 1000,
        timerSeconds: timer,
        phase: 'open',
        bidAt: new Map(),
        recentBids: [],
        autoBids: new Map(autos.map((a) => [a.user_id, { userId: a.user_id, maxPaise: a.max_paise, seq: ++this.autoSeq }])),
        qualified: new Set(),
        acceptedRequests: new Set(),
        sellerPhones,
        outbid: new Set(),
      };
      this.live.set(lotId, created);
      this.activeByShow.set(showId, lotId);
      this.schedule(created);
      this.emit.toShow(showId, 'lot:started', this.state(created));
      this.background('watchlist notifications', () =>
        notifyWatchers(this.db, this.emit, { id: lotId, title: created.title, showId, sellerId: created.sellerId }),
      );
      return created;
    });

    if (l.autoBids.size) {
      await this.withLock(lotKey(lotId), () => this.resolveAutoBids(l, this.clock())).catch((err) =>
        console.error('[auction] auto-bids at lot start failed', lotId, err),
      );
    }
    return this.state(l);
  }

  // ---------------------------------------------------------------- bid
  placeBid(userId: string, lotId: string, amount: number, meta?: BidMeta): Promise<OwnerLotState>;
  placeBid(userId: string, lotId: string, amount: number, requestId?: string, meta?: BidMeta): Promise<OwnerLotState>;
  async placeBid(userId: string, lotId: string, amount: number, a?: BidMeta | string, b?: BidMeta): Promise<OwnerLotState> {
    const receivedAt = this.clock();
    const meta: BidMeta = typeof a === 'string' ? { ...b, requestId: a } : { ...a };
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new BidError('BAD_AMOUNT', 'Invalid bid amount');
    const requestId = meta.requestId ?? null;
    if (requestId !== null && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) {
      throw new BidError('BAD_INPUT', 'Invalid request id');
    }
    this.assertOpen();
    // Nothing is stored for lots that aren't live, so junk lot ids can't grow any map (ENGINE-1).
    const l = this.live.get(lotId);
    if (!l || l.phase === 'closed') throw new BidError('NOT_LIVE', 'This lot is not open for bidding');
    if (this.throttled(l, userId, receivedAt)) throw new BidError('TOO_FAST', 'Slow down');

    return this.withLock(lotKey(lotId), async () => {
      const reqKey = requestId ? `${userId}:${requestId}` : null;
      if (reqKey && l.acceptedRequests.has(reqKey)) return this.ownerState(l, userId);
      if (this.live.get(lotId) !== l || l.phase === 'closed') throw new BidError('NOT_LIVE', 'This lot is not open for bidding');
      // Fairness: a bid counts if the server received it before the deadline,
      // even if it waited briefly in the queue behind other bids.
      if (l.phase === 'settling' || receivedAt >= l.endsAt) throw new BidError('ENDED', 'Auction has ended');
      if (this.throttled(l, userId, receivedAt)) throw new BidError('TOO_FAST', 'Slow down');
      if (l.sellerId === userId) throw new BidError('OWN_LOT', "You can't bid on your own lot");
      if (l.highBidder?.id === userId) throw new BidError('ALREADY_TOP', "You're already the highest bidder");
      const min = this.minBid(l);
      if (amount < min) throw new BidError('TOO_LOW', `Minimum bid is ${rupees(min)}`, { minNextBid: min });
      // Only bids that are actually placed count for the throttle: a TOO_LOW retry, or a retry right after
      // topping up the wallet (INSUFFICIENT_FUNDS) or adding an address, must not be refused as "too fast".
      const prevBidAt = l.bidAt.get(userId);
      l.bidAt.set(userId, receivedAt);
      let accepted: boolean;
      try {
        accepted = await this.acceptBid(l, userId, amount, { receivedAt, auto: false, ip: meta.ip ?? null, deviceId: deviceIdOf(meta), requestId });
      } catch (err) {
        if (l.bidAt.get(userId) === receivedAt) {
          if (prevBidAt === undefined) l.bidAt.delete(userId);
          else l.bidAt.set(userId, prevBidAt);
        }
        throw err;
      }
      if (reqKey && l.acceptedRequests.size < MAX_ACCEPTED_REQUESTS) l.acceptedRequests.add(reqKey);
      if (accepted) await this.resolveAutoBids(l, receivedAt);
      return this.ownerState(l, userId);
    });
  }

  private throttled(l: LiveLot, userId: string, at: number) {
    const last = l.bidAt.get(userId);
    return last !== undefined && at - last < this.config.rules.bidThrottleMs;
  }

  /**
   * Locks the bidder, then reads everything the money checks need. Two statements on purpose: a single
   * `SELECT ... FOR UPDATE` that also sums the balance and holds in subqueries evaluates them on the
   * snapshot taken BEFORE it waited for the row lock, so two concurrent buys/bids of one user on
   * different lots would both see the old balance and over-commit the wallet. The second statement takes
   * a fresh READ COMMITTED snapshot after the lock is ours.
   * `needQualified`: also work out whether the user qualifies for the trusted limit (skipped when the caller
   * already knows, or an admin override applies).
   */
  private async readBidder(q: Queryable, userId: string, lotId: string, showId: string, needQualified: boolean): Promise<BidderRow> {
    const { rows: locked } = await q.query<Pick<BidderRow, 'handle' | 'banned' | 'is_adult' | 'has_address' | 'phone' | 'address_phone'>>(
      `SELECT u.handle, u.banned, u.is_adult, (u.address IS NOT NULL) AS has_address, u.phone, u.address->>'phone' AS address_phone
       FROM users u WHERE u.id = $1 FOR UPDATE`,
      [userId],
    );
    if (!locked[0]) throw new BidError('NOT_FOUND', 'Account not found');
    const { rows } = await q.query<Omit<BidderRow, keyof (typeof locked)[0]>>(
      `SELECT
         (SELECT COALESCE(SUM(e.amount_paise), 0)::float8 FROM ledger_entries e WHERE e.account = $2) AS balance,
         (SELECT COALESCE(SUM(h.amount_paise), 0)::float8 FROM wallet_holds h WHERE h.user_id = u.id AND h.status = 'active') AS held,
         (SELECT h.amount_paise FROM wallet_holds h WHERE h.user_id = u.id AND h.lot_id = $3 AND h.status = 'active') AS own_hold,
         (SELECT o.status FROM orders o WHERE o.show_id = $4 AND o.buyer_id = u.id AND o.status <> 'refunded' LIMIT 1) AS order_status,
         EXISTS (SELECT 1 FROM wallet_holds h JOIN lots hl ON hl.id = h.lot_id
                 WHERE h.user_id = u.id AND h.status = 'active' AND h.shipping_paise > 0 AND hl.show_id = $4 AND h.lot_id <> $3) AS ship_hold,
         ${limitColumns('$5', '$6')}
       FROM users u WHERE u.id = $1`,
      [userId, `wallet:${userId}`, lotId, showId, needQualified, this.config.rules.newUserOrderThreshold],
    );
    return { ...locked[0], ...rows[0] };
  }

  /** Eligibility rules shared by bids, max bids and Buy Now (the money checks come after these). */
  private checkBuyer(
    u: { banned: boolean; is_adult: boolean; has_address: boolean; phone: string; address_phone: string | null },
    sellerPhones: Set<string>,
    verb: 'bid' | 'buy',
  ) {
    if (u.banned) throw new BidError('BANNED', 'Your account is suspended');
    if (!u.is_adult) throw new BidError('NOT_ADULT', verb === 'bid' ? 'Bidding is for users 18+ only' : 'Buying is for users 18+ only');
    if (!u.has_address) throw new BidError('NO_ADDRESS', verb === 'bid' ? 'Add a delivery address before bidding' : 'Add a delivery address first');
    // Shill-bidding guard: an account that shares a phone number with the seller can't bid on or buy their items.
    // The address phone isn't verified, so the refusal must not say a phone matched, let alone which one (round 4
    // B4: otherwise editing it and bidding tells anyone whether a number is a seller's). services/risk.ts counts
    // these refusals (admins are alerted) and limits address-phone changes.
    for (const p of [u.phone, u.address_phone]) {
      const k = phoneKey(p);
      if (k && sellerPhones.has(k)) throw new BidError('LINKED_ACCOUNT', verb === 'bid' ? LINKED_ACCOUNT_MESSAGE : LINKED_ACCOUNT_BUY_MESSAGE);
    }
  }

  /**
   * The exposure limit (wave 2 A): what the user has committed elsewhere (`exposure`: holds on other lots plus
   * orders not delivered yet) plus what this bid or purchase needs (`bid` + `shipping`) must fit in their limit.
   * Returns whether they qualify for the trusted limit, so callers can cache it.
   */
  private checkLimit(
    u: LimitRow,
    c: { exposure: number; bid: number; shipping: number; knownQualified?: boolean; verb: 'bid' | 'buy' | 'max' },
  ): boolean {
    const { limit, qualified } = limitFrom(u, this.config.rules, c.knownQualified);
    const required = c.bid + c.shipping;
    if (c.exposure + required <= limit) return qualified;
    const remaining = Math.max(0, limit - c.exposure);
    const room = remaining - c.shipping;
    const what = c.verb === 'max' ? 'set a max bid of' : c.verb === 'bid' ? 'bid' : 'spend';
    let message = `Your limit is ${rupees(limit)} across top bids and orders that haven't been delivered yet. `;
    message +=
      room >= 100
        ? `You can ${what} up to ${rupees(room)}${c.shipping ? ` (+ ${rupees(c.shipping)} shipping)` : ''} right now.`
        : 'It frees up as your orders are delivered or you are outbid.';
    if (u.bid_limit_paise === null && !qualified) {
      const { trustedPaise } = bidLimitRules(this.config.rules);
      if (trustedPaise > limit) message += ` It goes up to ${rupees(trustedPaise)} after ${this.config.rules.newUserOrderThreshold} delivered orders.`;
    }
    throw new BidError('BID_LIMIT', message, {
      limitPaise: limit,
      exposurePaise: c.exposure,
      requiredPaise: required,
      remainingPaise: remaining,
      bidPaise: c.bid,
      shippingPaise: c.shipping,
    });
  }

  /**
   * Money checks + one bid, in one transaction (BEGIN, lock the bidder, read the money, write, COMMIT).
   * Caller holds the lot lock and did the in-memory checks. Returns false for a duplicate requestId.
   */
  private async acceptBid(
    l: LiveLot,
    userId: string,
    amount: number,
    o: { receivedAt: number; auto: boolean; ip?: string | null; deviceId?: string | null; requestId?: string | null },
  ): Promise<boolean> {
    const prev = l.highBidder;
    const before = { price: l.price, bidCount: l.bidCount };
    const knownQualified = l.qualified.has(userId);
    const holdId = uid();
    let handle: string;
    let qualified: boolean;
    try {
      ({ handle, qualified } = await this.tx(
        async (q) => {
          const u = await this.readBidder(q, userId, l.lotId, l.showId, !knownQualified);
          this.checkBuyer(u, l.sellerPhones, 'bid');
          if (u.order_status && !['paid', 'packed'].includes(u.order_status)) {
            throw new BidError('ORDER_CLOSED', 'Your order from this show has already shipped. Contact support to buy more.');
          }
          const shipping = u.order_status || u.ship_hold ? 0 : l.shippingFeePaise;
          const required = amount + shipping;
          // Raising your own hold (or replacing a stray one) frees it first.
          const ownHold = u.own_hold ?? 0;
          const qualifiedNow = this.checkLimit(u, {
            exposure: u.held - ownHold + u.open_orders,
            bid: amount,
            shipping,
            knownQualified,
            verb: 'bid',
          });
          const available = u.balance - u.held + ownHold;
          if (available < required) {
            throw new BidError('INSUFFICIENT_FUNDS', `Add ${rupees(required - available)} to your wallet to bid`, {
              required,
              available,
              bidPaise: amount,
              shippingPaise: shipping,
            });
          }
          const hold =
            u.own_hold === null
              ? `INSERT INTO wallet_holds (id, user_id, lot_id, amount_paise, shipping_paise) VALUES ($1, $2, $3, $4, $5) RETURNING 1`
              : `UPDATE wallet_holds SET amount_paise = $4, shipping_paise = $5, updated_at = now()
                 WHERE lot_id = $3 AND user_id = $2 AND status = 'active' AND $1::text IS NOT NULL RETURNING 1`;
          const { rows } = await q.query<{ lot_ok: number; hold_ok: number }>(
            `WITH h AS (${hold}),
                  r AS (UPDATE wallet_holds SET status = 'released', updated_at = now()
                        WHERE lot_id = $3 AND user_id = $6 AND status = 'active' RETURNING 1),
                  b AS (INSERT INTO bids (id, lot_id, user_id, amount_paise, ip, request_id, auto, device_id)
                        VALUES ($7, $3, $2, $8, $9, $10, $11, $12) RETURNING 1),
                  l AS (UPDATE lots SET bid_count = bid_count + 1 WHERE id = $3 AND status = 'live' RETURNING 1)
             SELECT (SELECT COUNT(*) FROM l)::int AS lot_ok, (SELECT COUNT(*) FROM h)::int AS hold_ok`,
            [holdId, userId, l.lotId, required, shipping, prev && prev.id !== userId ? prev.id : null, uid(), amount,
              o.ip ?? null, o.requestId ?? null, o.auto, o.deviceId ?? null],
          );
          if (!rows[0]?.lot_ok || !rows[0]?.hold_ok) throw new BidError('NOT_LIVE', 'This lot is not open for bidding');
          return { handle: u.handle, qualified: qualifiedNow };
        },
        // Committed after we gave up on it (the bidder was told BUSY): repair memory or the money.
        (late) => this.repairLateBid(l, { userId, amount, holdId, handle: late.handle, auto: o.auto, requestId: o.requestId ?? null, prev, ...before }),
      ));
    } catch (err) {
      if (pgCode(err) === '23505' && (err as { constraint?: string }).constraint === 'bids_user_request_uniq') return false;
      throw err;
    }

    if (qualified) l.qualified.add(userId);
    this.applyBid(l, userId, handle, amount, o.auto, prev);
    return true;
  }

  /** Puts a committed bid into the lot's memory and tells everyone (caller holds the lot lock). */
  private applyBid(l: LiveLot, userId: string, handle: string, amount: number, auto: boolean, prev: { id: string; handle: string } | null) {
    const now = this.clock();
    l.price = amount;
    l.highBidder = { id: userId, handle };
    l.bidCount += 1;
    l.recentBids.unshift({ handle, amount, at: now, auto });
    if (l.recentBids.length > MAX_RECENT_BIDS) l.recentBids.length = MAX_RECENT_BIDS;
    if (l.type === 'auction' && l.endsAt - now < this.config.rules.antiSnipeMs) {
      l.endsAt = now + this.config.rules.antiSnipeMs;
      this.schedule(l);
    }
    this.emit.toShow(l.showId, 'lot:bid', this.state(l));
    this.emit.toUser(userId, 'wallet:changed', {});
    if (prev && prev.id !== userId) {
      this.emit.toUser(prev.id, 'wallet:changed', {});
      // Not yet: their max bid may answer in the same resolution (resolveAutoBids sends it when that settles).
      l.outbid.add(prev.id);
    }
  }

  /**
   * Tells the bidders who lost the lead during this bid and its max-bid answers that they are outbid, unless
   * their own max bid took the lead straight back. Otherwise a proxy that answered within milliseconds still
   * produced "You've been outbid, bid again" (an in-app toast, and a web push when the app is closed) to
   * someone who was winning. Called when the resolution ends (end of resolveAutoBids); caller holds the lot lock.
   */
  private flushOutbid(l: LiveLot) {
    if (!l.outbid.size) return;
    const users = [...l.outbid];
    l.outbid.clear();
    for (const u of users) {
      if (l.highBidder?.id === u) continue;
      this.emit.toUser(u, 'outbid', { lotId: l.lotId, title: l.title, price: l.price, showId: l.showId });
    }
  }

  /**
   * A bid transaction committed after its deadline: the bidder was told BUSY, but in the database the new
   * hold exists, the previous top bidder's hold was released and the bid row was written. Under the lot lock:
   *  - if the lot is still running exactly as the bid saw it, the bid really happened: apply it to memory
   *    (a retry with the same requestId then gets the result instead of a duplicate);
   *  - otherwise the bid is stale: release its hold, and give the current top bidder back the hold the
   *    late transaction released (if their wallet still covers it), so settlement doesn't find it missing.
   */
  private repairLateBid(
    l: LiveLot,
    b: {
      userId: string;
      amount: number;
      holdId: string;
      handle: string;
      auto: boolean;
      requestId: string | null;
      prev: { id: string; handle: string } | null;
      price: number;
      bidCount: number;
    },
  ) {
    return this.withLock(lotKey(l.lotId), async () => {
      // (Received before the deadline like any queued bid, so it counts even if the clock has run out since.)
      const unchanged =
        this.live.get(l.lotId) === l &&
        l.phase === 'open' &&
        l.highBidder?.id === b.prev?.id &&
        l.price === b.price &&
        l.bidCount === b.bidCount;
      if (unchanged) {
        console.warn('[auction] a bid committed after its deadline; applying it', JSON.stringify({ lotId: l.lotId, userId: b.userId, amount: b.amount }));
        if (b.requestId && l.acceptedRequests.size < MAX_ACCEPTED_REQUESTS) l.acceptedRequests.add(`${b.userId}:${b.requestId}`);
        this.applyBid(l, b.userId, b.handle, b.amount, b.auto, b.prev);
        await this.resolveAutoBids(l, this.clock());
        return;
      }
      console.warn('[auction] a stale bid committed after its deadline; undoing its hold', JSON.stringify({ lotId: l.lotId, userId: b.userId }));
      const { rows } = await this.db.query(
        `UPDATE wallet_holds SET status = 'released', updated_at = now() WHERE id = $1 AND status = 'active' RETURNING user_id`,
        [b.holdId],
      );
      if (rows[0]) this.emit.toUser(b.userId, 'wallet:changed', {});
      const top = this.live.get(l.lotId) === l && l.phase === 'open' ? l.highBidder : null;
      if (top && top.id !== b.userId) await this.restoreTopHold(l, top.id);
    });
  }

  /** Re-activates the top bidder's latest released hold on this lot when they have none and can cover it. */
  private async restoreTopHold(l: LiveLot, userId: string) {
    const restored = await this.tx(async (q) => {
      await lockUser(q, userId);
      const { rows: active } = await q.query(
        `SELECT 1 FROM wallet_holds WHERE lot_id = $1 AND user_id = $2 AND status = 'active'`,
        [l.lotId, userId],
      );
      if (active[0]) return false;
      const { rows: last } = await q.query<{ id: string; amount_paise: number }>(
        `SELECT id, amount_paise FROM wallet_holds WHERE lot_id = $1 AND user_id = $2 AND status = 'released'
         ORDER BY updated_at DESC LIMIT 1`,
        [l.lotId, userId],
      );
      if (!last[0]) return false;
      const w = await walletSummary(q, userId);
      if (w.available < last[0].amount_paise) {
        console.warn('[auction] top bidder can no longer cover their bid; settlement will check the wallet', l.lotId, userId);
        return false;
      }
      await q.query(`UPDATE wallet_holds SET status = 'active', updated_at = now() WHERE id = $1 AND status = 'released'`, [last[0].id]);
      return true;
    });
    if (restored) this.emit.toUser(userId, 'wallet:changed', {});
  }

  // ---------------------------------------------------------------- auto-bid (F1)
  /**
   * eBay-style proxy bidding, after any accepted bid, inside the lot lock: the auto-bidder with the highest
   * max (ties: earliest) leads at one step above the strongest competing max (capped at their own max), or
   * at the minimum next bid. Nobody's proxy bids against themselves; if the leader's own max beats the best
   * challenger, the leader's proxy answers by raising its bid instead. Each auto bid is a real bid with the
   * usual money checks; an auto-bid that can't be placed is switched off and its owner told why.
   */
  private async resolveAutoBids(l: LiveLot, receivedAt: number) {
    const stopped: { userId: string; err: BidError }[] = [];
    try {
      for (let round = 0; round < MAX_AUTOBID_ROUNDS; round++) {
        if (l.phase !== 'open' || this.live.get(l.lotId) !== l || receivedAt >= l.endsAt) break;
        const top = l.highBidder;
        const min = this.minBid(l);
        const challengers = [...l.autoBids.values()].filter((x) => x.userId !== top?.id && x.maxPaise >= min).sort(byStrength);
        const best = challengers[0];
        if (!best) break;
        const topAuto = top ? l.autoBids.get(top.id) : undefined;
        let bidder: string;
        let amount: number;
        if (top && topAuto && beats(topAuto, best)) {
          bidder = top.id;
          amount = Math.min(topAuto.maxPaise, stepAbove(best.maxPaise));
        } else {
          bidder = best.userId;
          const rival = Math.max(top ? Math.max(l.price, topAuto?.maxPaise ?? 0) : 0, challengers[1]?.maxPaise ?? 0);
          amount = rival > 0 ? Math.max(min, Math.min(best.maxPaise, stepAbove(rival))) : min;
        }
        try {
          await this.acceptBid(l, bidder, amount, { receivedAt, auto: true });
        } catch (err) {
          if (err instanceof BidError && AUTO_STOP_CODES.has(err.code)) {
            l.autoBids.delete(bidder);
            stopped.push({ userId: bidder, err });
            await this.query('DELETE FROM auto_bids WHERE lot_id = $1 AND user_id = $2', [l.lotId, bidder]).catch((e) =>
              console.error('[auction] could not delete a stopped auto-bid', e),
            );
            continue;
          }
          console.error('[auction] auto-bid failed', l.lotId, err);
          break;
        }
      }
    } finally {
      this.flushOutbid(l);
      if (stopped.length) {
        this.background('auto-bid stop notifications', async () => {
          for (const s of stopped) {
            const pending = await createNotification(this.db, s.userId, {
              kind: 'autobid_stopped',
              title: `Your max bid on ${l.title} stopped`,
              body: s.err.code === 'INSUFFICIENT_FUNDS' ? 'Not enough money in your wallet for the next bid. Add money and set it again.' : s.err.message,
              link: `/show/${l.showId}`,
              showId: l.showId,
              lotId: l.lotId,
            });
            pushNotifications(this.emit, [pending]);
          }
        });
      }
    }
  }

  /**
   * Sets (or changes) the user's private max bid on a lot. Live lot: if they aren't the top bidder, a bid
   * at the minimum next bid is placed at once, then competing max bids are resolved; returns the owner's
   * LotState. Pending lot of a scheduled or live show: saved, activates when the lot starts; returns null.
   */
  async setAutoBid(userId: string, lotId: string, maxPaise: number, meta: BidMeta = {}): Promise<OwnerLotState | null> {
    const receivedAt = this.clock();
    if (!Number.isSafeInteger(maxPaise) || maxPaise < 100 || maxPaise > MAX_AUTOBID_PAISE) {
      throw new BidError('BAD_AMOUNT', `Enter a max bid between ₹1 and ${rupees(MAX_AUTOBID_PAISE)}`);
    }
    this.assertOpen();
    const l = this.live.get(lotId);
    if (l) return this.withLock(lotKey(lotId), () => this.setAutoBidLive(l, userId, maxPaise, receivedAt, meta));
    const { rows } = await this.query<{ show_id: string }>('SELECT show_id FROM lots WHERE id = $1', [lotId]);
    if (!rows[0]) throw new BidError('NOT_FOUND', 'Lot not found');
    return this.withShowLock(rows[0].show_id, async () => {
      const started = this.live.get(lotId);
      if (started) return this.withLock(lotKey(lotId), () => this.setAutoBidLive(started, userId, maxPaise, receivedAt, meta));
      await this.setAutoBidPending(userId, lotId, maxPaise);
      return null;
    });
  }

  /**
   * The checks for a max bid: eligibility, and the max itself (plus shipping, if this show's shipping isn't
   * covered yet) must fit in the exposure limit next to what the user has committed elsewhere. Each bid the
   * max places is checked again, under the lot lock, like any bid.
   */
  private async checkAutoBidder(
    userId: string,
    maxPaise: number,
    lot: { lotId: string; showId: string; shippingFeePaise: number; sellerPhones: Set<string>; qualified?: Set<string> },
  ) {
    const knownQualified = !!lot.qualified?.has(userId);
    const { rows } = await this.query<LimitRow & { banned: boolean; is_adult: boolean; has_address: boolean; phone: string;
      address_phone: string | null; held_elsewhere: number; shipping_covered: boolean }>(
      `SELECT u.banned, u.is_adult, (u.address IS NOT NULL) AS has_address, u.phone, u.address->>'phone' AS address_phone,
              (SELECT COALESCE(SUM(h.amount_paise), 0)::float8 FROM wallet_holds h
               WHERE h.user_id = u.id AND h.status = 'active' AND h.lot_id <> $2) AS held_elsewhere,
              (EXISTS (SELECT 1 FROM orders o WHERE o.show_id = $3 AND o.buyer_id = u.id AND o.status <> 'refunded')
               OR EXISTS (SELECT 1 FROM wallet_holds h JOIN lots hl ON hl.id = h.lot_id
                          WHERE h.user_id = u.id AND h.status = 'active' AND h.shipping_paise > 0 AND hl.show_id = $3 AND h.lot_id <> $2)
              ) AS shipping_covered,
              ${limitColumns('$4', '$5')}
       FROM users u WHERE u.id = $1`,
      [userId, lot.lotId, lot.showId, !knownQualified, this.config.rules.newUserOrderThreshold],
    );
    const u = rows[0];
    if (!u) throw new BidError('NOT_FOUND', 'Account not found');
    this.checkBuyer(u, lot.sellerPhones, 'bid');
    const qualified = this.checkLimit(u, {
      exposure: u.held_elsewhere + u.open_orders,
      bid: maxPaise,
      shipping: u.shipping_covered ? 0 : lot.shippingFeePaise,
      knownQualified,
      verb: 'max',
    });
    if (qualified) lot.qualified?.add(userId);
  }

  private async setAutoBidLive(l: LiveLot, userId: string, maxPaise: number, receivedAt: number, meta: BidMeta) {
    if (this.live.get(l.lotId) !== l || l.phase === 'closed') throw new BidError('NOT_LIVE', 'This lot is not open for bidding');
    if (l.phase === 'settling' || receivedAt >= l.endsAt) throw new BidError('ENDED', 'Auction has ended');
    if (l.sellerId === userId) throw new BidError('OWN_LOT', "You can't bid on your own lot");
    const isTop = l.highBidder?.id === userId;
    const min = this.minBid(l);
    const floor = isTop ? l.price : min;
    if (maxPaise < floor) {
      throw new BidError('TOO_LOW', `Your max bid must be at least ${rupees(floor)}`, { minNextBid: min });
    }
    const existing = l.autoBids.get(userId);
    if (existing?.maxPaise === maxPaise) return this.ownerState(l, userId);
    await this.checkAutoBidder(userId, maxPaise, {
      lotId: l.lotId,
      showId: l.showId,
      shippingFeePaise: l.shippingFeePaise,
      sellerPhones: l.sellerPhones,
      qualified: l.qualified,
    });

    await this.upsertAutoBid(l.lotId, userId, maxPaise);
    l.autoBids.set(userId, { userId, maxPaise, seq: ++this.autoSeq });
    if (!isTop) {
      try {
        await this.acceptBid(l, userId, min, { receivedAt, auto: true, ip: meta.ip ?? null, deviceId: deviceIdOf(meta) });
      } catch (err) {
        // The max couldn't even place its first bid (e.g. not enough money): don't keep it.
        if (existing) l.autoBids.set(userId, existing);
        else l.autoBids.delete(userId);
        const restore = existing
          ? this.upsertAutoBid(l.lotId, userId, existing.maxPaise)
          : this.query('DELETE FROM auto_bids WHERE lot_id = $1 AND user_id = $2', [l.lotId, userId]);
        await restore.catch((e) => console.error('[auction] could not restore an auto-bid', e));
        throw err;
      }
    }
    await this.resolveAutoBids(l, receivedAt);
    return this.ownerState(l, userId);
  }

  private upsertAutoBid(lotId: string, userId: string, maxPaise: number) {
    return this.query(
      `INSERT INTO auto_bids (lot_id, user_id, max_paise) VALUES ($1, $2, $3)
       ON CONFLICT (lot_id, user_id) DO UPDATE SET max_paise = EXCLUDED.max_paise, created_at = now(), updated_at = now()`,
      [lotId, userId, maxPaise],
    );
  }

  private async setAutoBidPending(userId: string, lotId: string, maxPaise: number) {
    const { rows } = await this.query(
      `SELECT l.status, l.type, l.start_price_paise, l.show_id, s.shipping_fee_paise, s.status AS show_status, s.seller_id, se.status AS seller_status,
              su.banned AS seller_banned, su.phone AS seller_phone, se.pickup_address->>'phone' AS seller_pickup_phone
       FROM lots l JOIN shows s ON s.id = l.show_id JOIN sellers se ON se.user_id = s.seller_id JOIN users su ON su.id = s.seller_id
       WHERE l.id = $1`,
      [lotId],
    );
    const lot = rows[0];
    if (!lot) throw new BidError('NOT_FOUND', 'Lot not found');
    if (lot.type === 'buy_now') throw new BidError('BAD_TYPE', 'Max bids are for auctions, not Buy Now items');
    if (lot.status !== 'pending' || !['scheduled', 'live'].includes(lot.show_status)) {
      throw new BidError('NOT_AVAILABLE', 'This lot is not open for max bids');
    }
    if (lot.seller_status !== 'approved' || lot.seller_banned) throw new BidError('SELLER_UNAVAILABLE', 'This seller is not selling right now');
    if (lot.seller_id === userId) throw new BidError('OWN_LOT', "You can't bid on your own lot");
    if (maxPaise < lot.start_price_paise) {
      throw new BidError('TOO_LOW', `Your max bid must be at least ${rupees(lot.start_price_paise)}`, { minNextBid: lot.start_price_paise });
    }
    const sellerPhones = new Set([phoneKey(lot.seller_phone), phoneKey(lot.seller_pickup_phone)].filter((p): p is string => !!p));
    await this.checkAutoBidder(userId, maxPaise, { lotId, showId: lot.show_id, shippingFeePaise: lot.shipping_fee_paise, sellerPhones });
    await this.upsertAutoBid(lotId, userId, maxPaise);
  }

  /** Removes the user's max bid (their standing bid, if any, stays). Owner LotState for a live lot, else null. */
  async clearAutoBid(userId: string, lotId: string): Promise<OwnerLotState | null> {
    const clearLive = (l: LiveLot) =>
      this.withLock(lotKey(lotId), async () => {
        await this.query('DELETE FROM auto_bids WHERE lot_id = $1 AND user_id = $2', [lotId, userId]);
        l.autoBids.delete(userId);
        return this.live.get(lotId) === l ? this.ownerState(l, userId) : null;
      });
    const l = this.live.get(lotId);
    if (l) return clearLive(l);
    const { rows } = await this.query<{ show_id: string }>('SELECT show_id FROM lots WHERE id = $1', [lotId]);
    if (!rows[0]) throw new BidError('NOT_FOUND', 'Lot not found');
    return this.withShowLock(rows[0].show_id, async () => {
      const started = this.live.get(lotId);
      if (started) return clearLive(started);
      await this.query('DELETE FROM auto_bids WHERE lot_id = $1 AND user_id = $2', [lotId, userId]);
      return null;
    });
  }

  // ---------------------------------------------------------------- end
  /** Ends a lot now regardless of the clock (tests, shutdown). */
  async finalizeNow(lotId: string) {
    const l = this.live.get(lotId);
    if (l) l.endsAt = Math.min(l.endsAt, this.clock());
    return this.finalize(lotId);
  }

  private finalize(lotId: string): Promise<LotEnded | null> {
    return this.withLock(lotKey(lotId), async () => {
      const l = this.live.get(lotId);
      if (!l || l.phase !== 'open') return null;
      if (this.clock() < l.endsAt) {
        this.schedule(l); // extended by a late bid
        return null;
      }
      // Stays registered (activeLot / hasActiveLot) until the outcome is written, so End show and the kill
      // switch wait for it; 'settling' rejects bids.
      l.phase = 'settling';
      if (l.timer) clearTimeout(l.timer);
      l.timer = undefined;
      try {
        return l.highBidder ? await this.settleSale(l, l.highBidder) : await this.settleUnsold(l);
      } finally {
        this.forget(l);
      }
    });
  }

  private async settleUnsold(l: LiveLot, winnerBanned?: { id: string; handle: string }): Promise<LotEnded> {
    const out = await this.retryWrite(
      `unsold ${l.lotId}`,
      () =>
        this.tx(async (q) => {
          await q.query(`UPDATE lots SET status = 'unsold', ended_at = now() WHERE id = $1 AND status = 'live'`, [l.lotId]);
          const { rows } = await q.query<{ user_id: string }>(
            `UPDATE wallet_holds SET status = 'released', updated_at = now() WHERE lot_id = $1 AND status = 'active' RETURNING user_id`,
            [l.lotId],
          );
          await q.query('DELETE FROM auto_bids WHERE lot_id = $1', [l.lotId]);
          const pending = winnerBanned
            ? [
                await createNotification(q, l.sellerId, {
                  kind: 'lot_unsold',
                  title: `${l.title} was not sold`,
                  body: "The winning bidder's account was suspended, so nothing was charged. You can relist the item.",
                  link: '/seller',
                }),
              ]
            : [];
          return { released: rows.map((r) => r.user_id), pending };
        }),
      this.settleDelays,
    );
    const ended: LotEnded = {
      lotId: l.lotId,
      showId: l.showId,
      result: 'unsold',
      title: l.title,
      ...(winnerBanned ? { reason: 'winner_banned' as const } : {}),
    };
    this.emitEnded(ended);
    if (out) {
      pushNotifications(this.emit, out.pending);
      for (const u of new Set(out.released)) this.emit.toUser(u, 'wallet:changed', {});
    }
    return ended;
  }

  /** Books the sale, retrying transient failures; on permanent failure the sale is voided and ops alerted. */
  private async settleSale(l: LiveLot, winner: { id: string; handle: string }): Promise<LotEnded> {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.tx((q) => this.settleOnce(q, l, winner));
        return this.soldEnded(l, winner, r);
      } catch (err) {
        if (err instanceof SettleAbort) {
          if (err.code === 'BANNED') return this.settleUnsold(l, winner);
          if (err.code === 'STATE_CHANGED') return this.settleLost(l, err);
          return this.settleFailed(l, winner, err);
        }
        if (attempt >= this.settleDelays.length) return this.settleFailed(l, winner, err);
        console.warn(`[auction] settlement attempt ${attempt + 1} failed for lot ${l.lotId}; retrying`, err);
        await this.sleep(this.settleDelays[attempt]);
      }
    }
  }

  /** The sale is booked: announce it (after COMMIT) and return the outcome. */
  private soldEnded(
    l: LiveLot,
    winner: { id: string; handle: string },
    r: { orderId: string | undefined; pending: PendingNotification[]; strays: string[] },
  ): LotEnded {
    const ended: LotEnded = { lotId: l.lotId, showId: l.showId, result: 'sold', title: l.title, winner, price: l.price, orderId: r.orderId };
    this.emitEnded(ended);
    pushNotifications(this.emit, r.pending);
    this.emit.toUser(winner.id, 'wallet:changed', {});
    for (const u of new Set(r.strays)) if (u !== winner.id) this.emit.toUser(u, 'wallet:changed', {});
    try {
      this.onSold?.({ showId: l.showId, lotId: l.lotId, title: l.title, winner, price: l.price });
    } catch (err) {
      console.error('[auction] onSold hook failed', err);
    }
    return ended;
  }

  /**
   * An earlier settlement attempt committed after its deadline, so the sale is already booked: find its
   * order and the 'won' notification it wrote (never pushed), and who had money released on the lot.
   */
  private async bookedOutcome(q: Queryable, l: LiveLot, winner: { id: string; handle: string }) {
    const { rows: item } = await q.query<{ order_id: string }>(
      `SELECT order_id FROM order_items WHERE lot_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [l.lotId],
    );
    const orderId = item[0]?.order_id;
    const won = orderId ? await findNotification(q, winner.id, 'won', `/orders/${orderId}`, { showId: l.showId, lotId: l.lotId }) : null;
    const { rows: released } = await q.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM wallet_holds WHERE lot_id = $1 AND status = 'released'`,
      [l.lotId],
    );
    return { orderId, pending: won ? [won] : [], strays: released.map((r) => r.user_id) };
  }

  private async settleOnce(q: Queryable, l: LiveLot, winner: { id: string; handle: string }) {
    // The lot row lock serialises attempts; FOR SHARE on the show makes a concurrent close wait for us.
    const { rows } = await q.query<{ status: string; winner_id: string | null }>(
      `SELECT l.status, l.winner_id FROM lots l JOIN shows s ON s.id = l.show_id WHERE l.id = $1 FOR UPDATE OF l FOR SHARE OF s`,
      [l.lotId],
    );
    const row = rows[0];
    if (!row) throw new SettleAbort('STATE_CHANGED', 'the lot no longer exists');
    if (row.status === 'sold' && row.winner_id === winner.id) return this.bookedOutcome(q, l, winner);
    if (row.status !== 'live') throw new SettleAbort('STATE_CHANGED', `the lot is ${row.status} in the database`);

    const u = await lockUser(q, winner.id);
    if (u.banned) throw new SettleAbort('BANNED', 'the winner is banned');
    const { rows: cap } = await q.query<{ amount_paise: number }>(
      `UPDATE wallet_holds SET status = 'captured', updated_at = now()
       WHERE lot_id = $1 AND user_id = $2 AND status = 'active' RETURNING amount_paise`,
      [l.lotId, winner.id],
    );
    const reserved = cap[0]?.amount_paise ?? 0;
    let order: { orderId: string; charged: number; created: boolean };
    try {
      order = await addToOrder(q, {
        showId: l.showId,
        sellerId: l.sellerId,
        buyerId: winner.id,
        lotId: l.lotId,
        title: l.title,
        imageUrl: l.imageUrl,
        pricePaise: l.price,
        kind: 'auction',
        shippingFeePaise: l.shippingFeePaise,
        commissionBps: l.commissionBps,
        shipWithinHours: this.config.rules.shipWithinHours,
      });
    } catch (err) {
      if (err instanceof HttpError && err.code === 'ORDER_CLOSED') throw new SettleAbort('ORDER_CLOSED', err.message);
      throw err;
    }
    // Never charge money the wallet doesn't have. A full hold normally guarantees it, but a top-up refunded or
    // charged back through the gateway while the user was top bidder (adjustTopup) takes the money out from
    // under the hold: the wallet is then overdrawn and booking the win would pay the seller with platform money.
    // (Checked after the charge: a hold bigger than the charge, e.g. its shipping part, frees money first.)
    const w = await walletSummary(q, winner.id);
    if (w.available < 0) {
      throw new SettleAbort(
        'NO_FUNDS',
        reserved < order.charged
          ? `reserved ${reserved} for a charge of ${order.charged} and the wallet can't cover the rest`
          : `the wallet is overdrawn by ${-w.available} (a top-up behind the hold was reversed)`,
      );
    }
    if (reserved < order.charged) {
      // The part that wasn't held was never checked against the exposure limit: it must fit now (wave 2 A).
      // (A fully held win only turns a hold into an order: exposure doesn't change.)
      const lim = await bidLimit(q, winner.id, this.config.rules);
      if (lim && lim.exposurePaise > lim.bidLimitPaise) {
        throw new SettleAbort(
          'BID_LIMIT',
          `reserved ${reserved} for a charge of ${order.charged}; the rest takes exposure to ${lim.exposurePaise} past the limit ${lim.bidLimitPaise}`,
        );
      }
      console.warn('[auction] hold short at settlement; the wallet covered it', JSON.stringify({ lotId: l.lotId, reserved, charged: order.charged }));
    }
    // Nobody else may keep money reserved on a finished lot.
    const { rows: strays } = await q.query<{ user_id: string }>(
      `UPDATE wallet_holds SET status = 'released', updated_at = now() WHERE lot_id = $1 AND status = 'active' RETURNING user_id`,
      [l.lotId],
    );
    const { rows: sold } = await q.query(
      `UPDATE lots SET status = 'sold', winner_id = $2, final_price_paise = $3, ended_at = now()
       WHERE id = $1 AND status = 'live' RETURNING id`,
      [l.lotId, winner.id, l.price],
    );
    if (!sold[0]) throw new SettleAbort('STATE_CHANGED', 'the lot changed during settlement');
    await q.query('DELETE FROM auto_bids WHERE lot_id = $1', [l.lotId]);
    const pending = [
      await createNotification(q, winner.id, {
        kind: 'won',
        title: `You won ${l.title}!`,
        body: order.created
          ? `Paid ${rupees(l.price)} + ${rupees(l.shippingFeePaise)} shipping from your wallet. It ships after the show.`
          : `Paid ${rupees(l.price)} from your wallet. It ships with your other items from this show.`,
        link: `/orders/${order.orderId}`,
        showId: l.showId,
        lotId: l.lotId,
      }),
    ];
    return { orderId: order.orderId as string | undefined, pending, strays: strays.map((s) => s.user_id) };
  }

  /**
   * Permanent settlement failure: void the sale, release the money, tell the winner, the seller and ops.
   * The last attempt may have been abandoned at its deadline while its COMMIT was already in flight, so the
   * lot row is checked first (locked): if the sale is in fact booked, this is a success, not a failure.
   */
  private async settleFailed(l: LiveLot, winner: { id: string; handle: string }, cause: unknown): Promise<LotEnded> {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const out = await this.retryWrite(
      `settlement_failed ${l.lotId}`,
      () =>
        this.tx(async (q) => {
          const { rows: cur } = await q.query<{ status: string; winner_id: string | null }>(
            'SELECT status, winner_id FROM lots WHERE id = $1 FOR UPDATE',
            [l.lotId],
          );
          if (cur[0]?.status === 'sold' && cur[0].winner_id === winner.id) {
            return { booked: await this.bookedOutcome(q, l, winner) } as const;
          }
          console.error(
            '[auction] SETTLEMENT FAILED',
            JSON.stringify({ lotId: l.lotId, showId: l.showId, winner: winner.id, price: l.price, reason }),
            cause,
          );
          await q.query(`UPDATE lots SET status = 'settlement_failed', ended_at = now() WHERE id = $1 AND status = 'live'`, [l.lotId]);
          const { rows } = await q.query<{ user_id: string }>(
            `UPDATE wallet_holds SET status = 'released', updated_at = now() WHERE lot_id = $1 AND status = 'active' RETURNING user_id`,
            [l.lotId],
          );
          await q.query('DELETE FROM auto_bids WHERE lot_id = $1', [l.lotId]);
          const pending = [
            await createNotification(q, winner.id, {
              kind: 'sale_failed',
              title: `We couldn't complete your win on ${l.title}`,
              body: 'You were not charged, and the money held for this bid is back in your wallet. Sorry about that.',
              link: `/show/${l.showId}`,
              showId: l.showId,
              lotId: l.lotId,
            }),
            await createNotification(q, l.sellerId, {
              kind: 'sale_failed',
              title: `The sale of ${l.title} couldn't be completed`,
              body: 'The buyer was not charged. You can relist the item.',
              link: '/seller',
            }),
            ...(await createAdminAlert(q, {
              title: `Settlement failed: ${l.title}`,
              body: `Lot ${l.lotId} in show ${l.showId}, winner @${winner.handle} at ${rupees(l.price)}. ${reason}`,
              link: '/admin',
            })),
          ];
          return { booked: null, released: rows.map((r) => r.user_id), pending };
        }),
      this.settleDelays,
    );
    if (out?.booked) {
      console.warn('[auction] settlement had committed after its deadline; the sale stands', l.lotId);
      return this.soldEnded(l, winner, out.booked);
    }
    if (!out) {
      console.error('[auction] SETTLEMENT FAILED and could not be recorded', JSON.stringify({ lotId: l.lotId, winner: winner.id, reason }), cause);
    }
    const ended: LotEnded = { lotId: l.lotId, showId: l.showId, result: 'cancelled', title: l.title, reason: 'settlement_failed' };
    this.emitEnded(ended);
    if (out) {
      pushNotifications(this.emit, out.pending);
      for (const u of new Set([...out.released, winner.id])) this.emit.toUser(u, 'wallet:changed', {});
    }
    return ended;
  }

  /** The database no longer has this lot live (changed outside the engine): stop running it, alert ops. */
  private async settleLost(l: LiveLot, cause: SettleAbort): Promise<LotEnded> {
    console.error('[auction] lot changed outside the engine during settlement', l.lotId, cause.message);
    const ended: LotEnded = { lotId: l.lotId, showId: l.showId, result: 'cancelled', title: l.title, reason: 'settlement_failed' };
    this.emitEnded(ended);
    await createAdminAlert(this.db, {
      title: `Lot changed during settlement: ${l.title}`,
      body: `Lot ${l.lotId} in show ${l.showId}: ${cause.message}. Nothing was charged; check the lot.`,
    })
      .then((p) => pushNotifications(this.emit, p))
      .catch((err) => console.error('[auction] ops alert failed', err));
    return ended;
  }

  /**
   * Cancels the running lot of a show (kill switch: 'cancelled'; shutdown/restart: back to 'pending').
   * Holds are released and every affected bidder is told. A sale already being booked is left to finish.
   */
  async cancelActive(
    showId: string,
    nextStatus: 'cancelled' | 'pending' = 'cancelled',
    reason: 'admin' | 'restart' = nextStatus === 'pending' ? 'restart' : 'admin',
  ): Promise<LotEnded | null> {
    const lotId = this.activeByShow.get(showId);
    const l = lotId ? this.live.get(lotId) : undefined;
    if (!l) return null;
    // Bids queued behind the current holder fail fast instead of waiting their turn.
    if (l.phase === 'open') {
      l.phase = 'closed';
      if (l.timer) clearTimeout(l.timer);
      l.timer = undefined;
    }
    return this.withLock(lotKey(l.lotId), async () => {
      if (this.live.get(l.lotId) !== l) return null; // sold or cancelled meanwhile
      try {
        return await this.cancelLot(l, nextStatus, reason);
      } finally {
        this.forget(l);
      }
    });
  }

  private async cancelLot(l: LiveLot, nextStatus: 'cancelled' | 'pending', reason: 'admin' | 'restart'): Promise<LotEnded> {
    const restart = reason === 'restart';
    const title = restart ? `${l.title} was paused for a quick server update` : `The auction for ${l.title} was cancelled`;
    const out = await this.retryWrite(`cancel ${l.lotId}`, () =>
      this.tx(async (q) => {
        await q.query(
          `UPDATE lots SET status = $2,
             started_at = CASE WHEN $2 = 'pending' THEN NULL ELSE started_at END,
             ended_at = CASE WHEN $2 = 'pending' THEN NULL ELSE now() END,
             bid_count = CASE WHEN $2 = 'pending' THEN 0 ELSE bid_count END
           WHERE id = $1 AND status = 'live'`,
          [l.lotId, nextStatus],
        );
        const { rows: released } = await q.query<{ user_id: string; amount_paise: number }>(
          `UPDATE wallet_holds SET status = 'released', updated_at = now() WHERE lot_id = $1 AND status = 'active'
           RETURNING user_id, amount_paise`,
          [l.lotId],
        );
        // A lot that will run again keeps its max bids; a cancelled one drops them.
        const { rows: autos } =
          nextStatus === 'cancelled'
            ? await q.query<{ user_id: string }>('DELETE FROM auto_bids WHERE lot_id = $1 RETURNING user_id', [l.lotId])
            : { rows: [] as { user_id: string }[] };
        const pending: PendingNotification[] = [];
        for (const h of released) {
          pending.push(
            await createNotification(q, h.user_id, {
              kind: 'auction_cancelled',
              title,
              body: `${restart ? 'It will run again shortly. ' : ''}${rupees(h.amount_paise)} held for your bid is back in your wallet.`,
              link: `/show/${l.showId}`,
              showId: l.showId,
              lotId: l.lotId,
            }),
          );
        }
        const others = autos.map((a) => a.user_id).filter((u) => !released.some((h) => h.user_id === u));
        pending.push(
          ...(await createNotifications(q, others, {
            kind: 'auction_cancelled',
            title,
            body: 'Your max bid on it was removed.',
            link: `/show/${l.showId}`,
            showId: l.showId,
            lotId: l.lotId,
          })),
        );
        return { released: released.map((r) => r.user_id), pending };
      }),
    );
    const ended: LotEnded = { lotId: l.lotId, showId: l.showId, result: 'cancelled', title: l.title, reason };
    this.emitEnded(ended);
    if (out) {
      pushNotifications(this.emit, out.pending);
      for (const u of new Set(out.released)) this.emit.toUser(u, 'wallet:changed', {});
    }
    return ended;
  }

  /**
   * Undo start (wave 2 E): the seller pulls their running lot while it has no bids. It goes back to 'pending'
   * on the run sheet exactly as listed (start-time price, type and timer overrides are dropped) and keeps its max bids,
   * and viewers get lot:ended { result: 'withdrawn', reason: 'seller' }. Once anyone has bid it can't be
   * pulled (HAS_BIDS): it runs to the end, or an admin stops it.
   */
  async cancelUnbidLot(sellerUserId: string, lotId: string): Promise<LotEnded> {
    this.assertOpen();
    const found = this.live.get(lotId);
    if (!found) {
      const { rows } = await this.query<{ seller_id: string }>(
        'SELECT s.seller_id FROM lots l JOIN shows s ON s.id = l.show_id WHERE l.id = $1',
        [lotId],
      );
      if (!rows[0]) throw new BidError('NOT_FOUND', 'Lot not found');
      if (rows[0].seller_id !== sellerUserId) throw new BidError('NOT_FOUND', 'Lot not found');
      throw new BidError('NOT_LIVE', 'This lot is not running, so there is nothing to undo');
    }
    if (found.sellerId !== sellerUserId) throw new BidError('NOT_FOUND', 'Lot not found');
    const l = found;
    // Same order as End show (show lock, then lot lock): no lot can start meanwhile, no bid is mid-flight.
    return this.withShowLock(l.showId, () =>
      this.withLock(lotKey(lotId), async () => {
        if (this.live.get(lotId) !== l || l.phase !== 'open') throw new BidError('NOT_LIVE', 'This lot has already ended');
        if (l.bidCount > 0 || l.highBidder) {
          throw new BidError('HAS_BIDS', "Someone has already bid, so this lot can't be pulled. Let it run to the end.", { bidCount: l.bidCount });
        }
        const withdraw = async (q: Queryable) => {
          // bid_count = 0 in the database too: a bid can't have slipped in (bids need the lot 'live').
          // Every start-time override (price, type, timer) is dropped: the run sheet shows the lot as listed.
          const { rows } = await q.query(
            `UPDATE lots SET status = 'pending', start_price_paise = $2, type = $3, timer_seconds = $4,
                    started_at = NULL, ended_at = NULL, bid_count = 0
             WHERE id = $1 AND status = 'live' AND bid_count = 0 RETURNING id`,
            [lotId, l.listedStartPrice, l.listedType, l.listedTimerSeconds],
          );
          if (!rows[0]) throw new BidError('STATE_CHANGED', 'This lot changed in the meantime. Refresh and try again.');
          const { rows: released } = await q.query<{ user_id: string }>(
            `UPDATE wallet_holds SET status = 'released', updated_at = now() WHERE lot_id = $1 AND status = 'active' RETURNING user_id`,
            [lotId],
          );
          return released.map((r) => r.user_id);
        };
        const ended: LotEnded = { lotId, showId: l.showId, result: 'withdrawn', title: l.title, reason: 'seller' };
        const done = (released: string[]) => {
          this.forget(l);
          this.emitEnded(ended);
          for (const u of new Set(released)) this.emit.toUser(u, 'wallet:changed', {});
        };
        const released = await this.tx(withdraw, (late) =>
          // Committed after we reported BUSY: the lot is pending in the database, so stop running it.
          this.withLock(lotKey(lotId), async () => {
            if (this.live.get(lotId) === l && l.phase === 'open') done(late);
          }),
        );
        done(released);
        return ended;
      }),
    );
  }

  /**
   * At boot: makes sure this is the only engine on the database, then resets lots left 'live' by a previous
   * process to 'pending' (holds released, bidders and seller told). Returns how many lots were reset.
   */
  async recoverOnBoot(): Promise<number> {
    if (!(await this.db.tryLock(424242))) {
      throw new Error(
        'Another Boli server is already running live auctions against this database. Run exactly one instance ' +
          '(stop the old one before starting a new one).',
      );
    }
    return this.reconcileOrphans(0);
  }

  /**
   * Repairs leftovers (boot recovery and the jobs reconciler): lots 'live' in the database that this engine
   * is not running (started more than minAgeMs ago) go back to 'pending', and holds still active on lots
   * that aren't live are released.
   */
  async reconcileOrphans(minAgeMs = ORPHAN_MIN_AGE_MS): Promise<number> {
    const { rows } = await this.db.query<{ id: string; title: string; show_id: string; seller_id: string }>(
      `SELECT l.id, l.title, l.show_id, s.seller_id FROM lots l JOIN shows s ON s.id = l.show_id
       WHERE l.status = 'live' AND (l.started_at IS NULL OR l.started_at < now() - make_interval(secs => $1::float8))`,
      [minAgeMs / 1000],
    );
    let reset = 0;
    for (const r of rows) {
      if (this.live.has(r.id)) continue;
      try {
        if (await this.resetOrphan(r)) reset++;
      } catch (err) {
        console.error('[auction] could not reset orphaned lot', r.id, err);
      }
    }
    const { rows: stray } = await this.db.query<{ user_id: string }>(
      `UPDATE wallet_holds h SET status = 'released', updated_at = now()
       FROM lots l WHERE l.id = h.lot_id AND h.status = 'active' AND l.status <> 'live'
       RETURNING h.user_id`,
    );
    for (const u of new Set(stray.map((s) => s.user_id))) this.emit.toUser(u, 'wallet:changed', {});
    if (stray.length) console.warn(`[auction] released ${stray.length} hold(s) left on lots that are not live`);
    return reset;
  }

  private resetOrphan(r: { id: string; title: string; show_id: string; seller_id: string }) {
    return this.withLock(lotKey(r.id), async () => {
      if (this.live.has(r.id)) return false;
      const out = await this.tx(async (q) => {
        const { rows } = await q.query(
          `UPDATE lots SET status = 'pending', started_at = NULL, ended_at = NULL, bid_count = 0
           WHERE id = $1 AND status = 'live' RETURNING id`,
          [r.id],
        );
        if (!rows[0]) return null;
        const { rows: released } = await q.query<{ user_id: string; amount_paise: number }>(
          `UPDATE wallet_holds SET status = 'released', updated_at = now() WHERE lot_id = $1 AND status = 'active'
           RETURNING user_id, amount_paise`,
          [r.id],
        );
        const pending: PendingNotification[] = [];
        for (const h of released) {
          pending.push(
            await createNotification(q, h.user_id, {
              kind: 'auction_reset',
              title: `Bidding on ${r.title} was interrupted`,
              body: `The seller can run it again. ${rupees(h.amount_paise)} held for your bid is back in your wallet.`,
              link: `/show/${r.show_id}`,
              showId: r.show_id,
              lotId: r.id,
            }),
          );
        }
        pending.push(
          await createNotification(q, r.seller_id, {
            kind: 'lot_reset',
            title: `${r.title} was interrupted`,
            body: 'It is back in your run sheet. Start it again when you are ready.',
            link: `/seller/shows/${r.show_id}`,
          }),
        );
        return { released: released.map((h) => h.user_id), pending };
      });
      if (!out) return false;
      pushNotifications(this.emit, out.pending);
      for (const u of new Set(out.released)) this.emit.toUser(u, 'wallet:changed', {});
      return true;
    });
  }

  /**
   * Graceful shutdown: refuse new work; a lot about to end (within graceMs) is settled, every other running
   * lot goes back to 'pending' with its holds released, so nothing is left 'live' for the next process.
   * Idempotent.
   */
  shutdown(opts: { graceMs?: number } = {}): Promise<{ settled: number; cancelled: number }> {
    if (this.stopping) return this.stopping;
    this.closing = true;
    const graceMs = opts.graceMs ?? 5_000;
    this.stopping = (async () => {
      let settled = 0;
      let cancelled = 0;
      await Promise.all(
        [...this.live.values()].map(async (l) => {
          try {
            if (l.phase !== 'open') {
              await this.withLock(lotKey(l.lotId), async () => undefined); // a sale or cancel in progress
              return;
            }
            const left = l.endsAt - this.clock();
            if (left <= graceMs) {
              if (left > 0) await this.sleep(left);
              if (await this.finalizeNow(l.lotId)) settled++;
              return;
            }
            if (await this.cancelActive(l.showId, 'pending', 'restart')) {
              cancelled++;
              await systemMessage(
                this.db,
                this.emit,
                l.showId,
                `Quick server update: ${l.title} will run again in a minute. Any money held for it is back in your wallet.`,
              ).catch((err) => console.error('[shutdown] system message failed', err));
            }
          } catch (err) {
            console.error('[shutdown] could not wind down lot', l.lotId, err);
          }
        }),
      );
      for (const l of this.live.values()) if (l.timer) clearTimeout(l.timer);
      return { settled, cancelled };
    })();
    return this.stopping;
  }

  // ---------------------------------------------------------------- buy now
  /**
   * Buys `qty` units of a Buy Now lot. The lot must be 'pending' (not withdrawn, cancelled or sold out) in a
   * live show of an approved seller; if the price differs from what the buyer saw (expectedPricePaise)
   * nothing is charged (PRICE_CHANGED, extra.pricePaise). The purchase must fit in the buyer's exposure limit.
   *
   * requestId (one per tap, reused on retry) makes the purchase idempotent in the database: a retry after a
   * lost answer (BUSY, timeout, a restart) returns the original result with replay: true instead of buying
   * again, even when the first attempt committed after we reported BUSY.
   */
  async buyNow(
    userId: string,
    lotId: string,
    qty: number,
    expectedPricePaise?: number | null,
    meta?: BidMeta | string | null,
  ): Promise<PurchaseResult> {
    if (!Number.isInteger(qty) || qty < 1 || qty > this.config.rules.maxBuyNowQty) {
      throw new BidError('BAD_QTY', `Quantity must be 1-${this.config.rules.maxBuyNowQty}`);
    }
    if (expectedPricePaise !== undefined && expectedPricePaise !== null && (!Number.isSafeInteger(expectedPricePaise) || expectedPricePaise < 0)) {
      throw new BidError('BAD_INPUT', 'Invalid price');
    }
    const requestId = (typeof meta === 'string' ? meta : meta?.requestId) ?? null;
    if (requestId !== null && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) {
      throw new BidError('BAD_INPUT', 'Invalid request id');
    }
    this.assertOpen();
    return this.withLock(lotKey(lotId), async () => {
      const announce = (out: { showId: string; left: number }) => {
        this.emit.toShow(out.showId, 'buynow:update', { lotId, remaining: out.left, showId: out.showId });
        this.emit.toUser(userId, 'wallet:changed', {});
      };
      try {
        const out = await this.tx(
          (q) => this.buyOnce(q, userId, lotId, qty, expectedPricePaise ?? undefined, requestId),
          // Committed after we reported BUSY: the purchase did happen, so say so.
          async (late) => {
            announce(late);
            const p = await createNotification(this.db, userId, {
              kind: 'buy_now',
              title: `You bought ${late.title}`,
              body: 'The connection was slow, but your purchase went through.',
              link: `/orders/${late.orderId}`,
              showId: late.showId,
            });
            pushNotifications(this.emit, [p]);
          },
        );
        announce(out);
        return out;
      } catch (err) {
        if (err instanceof HttpError && err.code === 'ORDER_CLOSED') throw new BidError('ORDER_CLOSED', err.message);
        if (requestId && pgCode(err) === '23505' && (err as { constraint?: string }).constraint === 'purchase_requests_pkey') {
          // The same request committed in another transaction meanwhile (e.g. a late commit): answer with it.
          const prior = await this.priorPurchase(this.db, userId, requestId, lotId, qty);
          if (prior) return prior;
        }
        throw err;
      }
    });
  }

  /** The stored result of an earlier purchase with this requestId (BAD_INPUT if it was for something else). */
  private async priorPurchase(q: Queryable, userId: string, requestId: string, lotId: string, qty: number): Promise<PurchaseResult | null> {
    const { rows } = await q.query<{ lot_id: string; qty: number; result: PurchaseResult | string; left: number | null }>(
      `SELECT p.lot_id, p.qty, p.result, (l.quantity - l.quantity_sold)::int AS left
       FROM purchase_requests p LEFT JOIN lots l ON l.id = p.lot_id
       WHERE p.user_id = $1 AND p.request_id = $2`,
      [userId, requestId],
    );
    const p = rows[0];
    if (!p) return null;
    if (p.lot_id !== lotId || p.qty !== qty) {
      throw new BidError('BAD_INPUT', 'This request was already used for a different purchase. Refresh and try again.');
    }
    const result = (typeof p.result === 'string' ? JSON.parse(p.result) : p.result) as PurchaseResult;
    return { ...result, left: p.left ?? result.left, replay: true };
  }

  private async buyOnce(
    q: Queryable,
    userId: string,
    lotId: string,
    qty: number,
    expected: number | undefined,
    requestId: string | null,
  ): Promise<PurchaseResult> {
    const { rows } = await q.query(
      `SELECT l.*, s.seller_id, s.status AS show_status, s.shipping_fee_paise, se.commission_bps, se.status AS seller_status,
              su.banned AS seller_banned, su.phone AS seller_phone, se.pickup_address->>'phone' AS seller_pickup_phone
       FROM lots l JOIN shows s ON s.id = l.show_id JOIN sellers se ON se.user_id = s.seller_id JOIN users su ON su.id = s.seller_id
       WHERE l.id = $1 FOR UPDATE OF l FOR SHARE OF s`,
      [lotId],
    );
    const lot = rows[0];
    if (!lot || lot.type !== 'buy_now') throw new BidError('NOT_FOUND', 'Item not found');
    // A retry of a purchase that already went through (checked after the lot lock, so a concurrent
    // first attempt has committed or rolled back by now): answer with it, even if the item sold out since.
    if (requestId) {
      const prior = await this.priorPurchase(q, userId, requestId, lotId, qty);
      if (prior) return prior;
    }
    if (lot.status === 'sold_out') throw new BidError('SOLD_OUT', 'Sold out');
    if (lot.status !== 'pending') throw new BidError('NOT_AVAILABLE', 'This item is no longer available');
    if (lot.show_status !== 'live') throw new BidError('SHOW_NOT_LIVE', 'Buy Now opens when the show is live');
    if (lot.seller_status !== 'approved' || lot.seller_banned) throw new BidError('SELLER_UNAVAILABLE', 'This seller is not selling right now');
    if (lot.seller_id === userId) throw new BidError('OWN_LOT', "You can't buy your own item");
    const price = lot.buy_now_price_paise as number | null;
    if (price === null || !(price > 0)) throw new BidError('NOT_AVAILABLE', 'This item is no longer available');
    if (expected !== undefined && expected !== null && expected !== price) {
      throw new BidError('PRICE_CHANGED', `The price is now ${rupees(price)}. Check it and try again.`, { pricePaise: price });
    }
    const remaining = lot.quantity - lot.quantity_sold;
    if (remaining < qty) throw new BidError('SOLD_OUT', remaining <= 0 ? 'Sold out' : `Only ${remaining} left`);

    const u = await this.readBidder(q, userId, lotId, lot.show_id, true);
    const sellerPhones = new Set([phoneKey(lot.seller_phone), phoneKey(lot.seller_pickup_phone)].filter((p): p is string => !!p));
    this.checkBuyer(u, sellerPhones, 'buy');
    if (u.order_status && !['paid', 'packed'].includes(u.order_status)) {
      throw new BidError('ORDER_CLOSED', 'Your order from this show has already shipped. Contact support to buy more.');
    }
    // Shipping is charged once per show. If a hold in this show already includes it, that hold drops its
    // shipping part when this purchase creates the order, so only the price itself must be available.
    const shipping = u.order_status || u.ship_hold ? 0 : lot.shipping_fee_paise;
    const required = price * qty + shipping;
    // (A Buy Now lot never has holds, so every active hold counts as exposure.)
    this.checkLimit(u, { exposure: u.held + u.open_orders, bid: price * qty, shipping, verb: 'buy' });
    const available = u.balance - u.held;
    if (available < required) {
      throw new BidError('INSUFFICIENT_FUNDS', `Add ${rupees(required - available)} to your wallet`, {
        required,
        available,
        bidPaise: price * qty,
        shippingPaise: shipping,
      });
    }
    const { rows: upd } = await q.query<{ left: number }>(
      `UPDATE lots SET quantity_sold = quantity_sold + $2,
              status = CASE WHEN quantity_sold + $2 >= quantity THEN 'sold_out' ELSE status END
       WHERE id = $1 AND status = 'pending' AND quantity - quantity_sold >= $2
       RETURNING (quantity - quantity_sold)::int AS left`,
      [lotId, qty],
    );
    if (!upd[0]) throw new BidError('NOT_AVAILABLE', 'This item is no longer available');
    let orderId = '';
    for (let i = 0; i < qty; i++) {
      const r = await addToOrder(q, {
        showId: lot.show_id,
        sellerId: lot.seller_id,
        buyerId: userId,
        lotId,
        title: lot.title,
        imageUrl: lot.image_url,
        pricePaise: price,
        kind: 'buy_now',
        shippingFeePaise: lot.shipping_fee_paise,
        commissionBps: lot.commission_bps,
        shipWithinHours: this.config.rules.shipWithinHours,
      });
      orderId = r.orderId;
    }
    const result: PurchaseResult = {
      showId: lot.show_id as string,
      title: lot.title as string,
      left: upd[0].left,
      handle: u.handle,
      orderId,
      pricePaise: price,
      qty,
    };
    if (requestId) {
      // Primary key (user_id, request_id): a concurrent duplicate fails here and rolls this purchase back.
      await q.query(
        `INSERT INTO purchase_requests (user_id, request_id, lot_id, qty, result) VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [userId, requestId, lotId, qty, JSON.stringify(result)],
      );
    }
    return result;
  }
}
