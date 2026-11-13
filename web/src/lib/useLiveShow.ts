// Live state of one show over the shared socket: the running lot, results, chat, viewers.
//
// Viewers don't re-fetch the whole show on every lot event (FLOWS-15 / REALTIME-16). Each event
// becomes a small patch (status, price, winner, stock) that applyLots() lays over the last fetched
// lot list. A full re-fetch is only asked for (debounced, with jitter so a room doesn't stampede)
// when patches can't express the change: lots:changed, show:status, a cancelled lot, a re-join.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api';
import { emitAck, emitMoney, getSocket, noteServerTime, startClockSync, subscribe, syncFromAck } from './socket';

export interface RecentBid {
  handle: string;
  amount: number;
  at: number | string;
  auto?: boolean;
}

export interface LotState {
  lotId: string;
  showId: string;
  title: string;
  imageUrl: string | null;
  condition: string;
  type: 'auction' | 'sudden_death';
  startPrice: number;
  price: number;
  highBidder: { id: string; handle: string } | null;
  bidCount: number;
  minNextBid: number;
  endsAt: number;
  timerSeconds: number;
  serverNow: number;
  /** Last bids, newest first (servers before v2 don't send it). */
  recentBids?: RecentBid[];
  /** Only in acks to the owner of the auto-bid. */
  myAutoBidMax?: number | null;
}

/** The viewer's open order in this show (GET /api/shows/:id and the show:join ack, wave 2 C). */
export interface MyBundle {
  orderId: string | null;
  itemCount: number;
  itemsTotalPaise: number;
  /** Shipping for this show is already charged: further wins and Buy Nows ship free. */
  shippingPaid: boolean;
}

/** Live reactions (wave 2 H): the emoji a viewer can send, in display order. */
export const REACTION_EMOJI = ['🔥', '😍', '👏', '😮', '💸'] as const;
export type ReactionEmoji = (typeof REACTION_EMOJI)[number];

/** One aggregated `reactions` broadcast (every ~500 ms); `seq` counts batches client-side. */
export interface ReactionBatch {
  seq: number;
  counts: Partial<Record<ReactionEmoji, number>>;
}

/** Keeps only known emoji with sane whole counts (the payload is untrusted). */
export function cleanReactionCounts(raw: unknown): Partial<Record<ReactionEmoji, number>> {
  const out: Partial<Record<ReactionEmoji, number>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const e of REACTION_EMOJI) {
    const n = (raw as Record<string, unknown>)[e];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 1) out[e] = Math.min(Math.floor(n), 999);
  }
  return out;
}

/** A bundle from the server, or null when it is missing or malformed. */
export function cleanBundle(raw: unknown): MyBundle | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  return {
    orderId: typeof b.orderId === 'string' ? b.orderId : null,
    itemCount: n(b.itemCount),
    itemsTotalPaise: n(b.itemsTotalPaise),
    shippingPaid: b.shippingPaid === true,
  };
}

export interface ChatMsg {
  id: string;
  text: string;
  system: boolean;
  createdAt: string;
  user: { id: string; handle: string } | null;
}

export interface LotResult {
  lotId: string;
  showId: string;
  /** 'withdrawn': the seller pulled a lot that had no bids (undo start); it is back on the run sheet. */
  result: 'sold' | 'unsold' | 'cancelled' | 'withdrawn' | (string & {});
  winner?: { id: string; handle: string };
  price?: number;
  title?: string;
  /** Client-side counter: every lot:ended gets a new one, even with identical content. */
  seq: number;
}

/** Fields of a show lot that live events can change. */
export interface PatchableLot {
  id: string;
  status: string;
  quantity: number;
  quantitySold: number;
  finalPricePaise: number | null;
  winnerHandle: string | null;
}

interface LotPatch {
  status?: string;
  finalPricePaise?: number | null;
  winnerHandle?: string | null;
  remaining?: number;
}

interface JoinSnapshot {
  status: string;
  pinned: string | null;
  activeLot: LotState | null;
  viewers: number;
  serverNow: number;
  chat: ChatMsg[];
  /** Wave 2 C: the viewer's open order in this show (null/absent for guests or no order). */
  myBundle?: MyBundle | null;
}

const JOIN_RETRY_MS = [1_000, 2_000, 5_000, 10_000];
const MAX_CHAT = 100;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Keeps the newest state of a lot when events arrive out of order.
 *
 * Within one run of a lot the bid count only grows, and every state is stamped with the server clock
 * (serverNow) when it is made. So for the same lot:
 *  - more bids wins, unless it was stamped earlier: then it belongs to an older run (a replayed ack);
 *  - fewer bids loses, unless it was stamped later: then the lot was started again (e.g. put back to
 *    pending by a server restart and re-run), and the old run's count must not hide the new one;
 *  - the same count: the later stamp (a re-run with no bids yet has a later endsAt as well).
 */
export function newer(cur: LotState | null, next: LotState): LotState {
  if (!cur || cur.lotId !== next.lotId) return next;
  const stamped = Number.isFinite(cur.serverNow) && Number.isFinite(next.serverNow);
  if (next.bidCount > cur.bidCount) return !stamped || next.serverNow >= cur.serverNow ? next : cur;
  if (next.bidCount < cur.bidCount) return stamped && next.serverNow > cur.serverNow ? next : cur;
  if (stamped && next.serverNow !== cur.serverNow) return next.serverNow > cur.serverNow ? next : cur;
  return next.endsAt >= cur.endsAt ? next : cur;
}

/**
 * How many mounted useLiveShow instances watch each show. A show:leave (on unmount, or after a join
 * whose ack came back too late) is only sent when nobody watches that show any more: otherwise it
 * would pull the socket out of a room that a newer instance (StrictMode remount, back-then-reopen)
 * has just joined.
 */
const watching = new Map<string, number>();
function watch(showId: string) {
  watching.set(showId, (watching.get(showId) ?? 0) + 1);
}
function unwatch(showId: string) {
  const n = (watching.get(showId) ?? 1) - 1;
  if (n > 0) watching.set(showId, n);
  else watching.delete(showId);
}
const watched = (showId: string) => (watching.get(showId) ?? 0) > 0;

function lotStateOf(data: unknown): LotState | null {
  const d = data as { lotState?: LotState | null } | LotState | null | undefined;
  const st = d && 'lotState' in d ? d.lotState : (d as LotState | null | undefined);
  return st && typeof st === 'object' && typeof st.lotId === 'string' ? st : null;
}

export function useLiveShow(showId: string | undefined) {
  const [status, setStatus] = useState<string | null>(null);
  const [activeLot, setActiveLot] = useState<LotState | null>(null);
  const [lastResult, setLastResult] = useState<LotResult | null>(null);
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [viewers, setViewers] = useState(0);
  const [pinned, setPinned] = useState<string | null>(null);
  const [socketUp, setSocketUp] = useState(() => getSocket().connected);
  const [joined, setJoined] = useState(false);
  const [everJoined, setEverJoined] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  /** Bumps on every change to the lot list (the seller Studio, a single client, re-fetches on it). */
  const [lotsVersion, setLotsVersion] = useState(0);
  /** Bumps (debounced, jittered) only when patches can't keep the list right: viewers re-fetch on it. */
  const [refetchKey, setRefetchKey] = useState(0);
  const [patches, setPatches] = useState<Record<string, { seq: number; patch: LotPatch }>>({});
  /** lotId -> Buy Now units left, from buynow:update (cleared when the list is re-fetched). */
  const [buyNowStock, setBuyNowStock] = useState<Record<string, number>>({});
  /** lotId -> my private max bid (paise), as confirmed by the server this session. */
  const [autoBids, setAutoBids] = useState<Record<string, number>>({});
  /** My open order in this show as the last join ack stated it; `at` = when that join was sent. */
  const [joinBundle, setJoinBundle] = useState<{ bundle: MyBundle | null; at: number } | null>(null);
  /**
   * Reactions go straight to their listeners (the floating-emoji layer), not into state: a batch every 500 ms
   * must not re-render the whole live room (lot card, chat, every sheet).
   */
  const reactionListeners = useRef(new Set<(b: ReactionBatch) => void>());
  const reactionSeq = useRef(0);
  const joinedRef = useRef(false);
  const seqRef = useRef(0);
  const resultSeq = useRef(0);
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const requestRefetch = useCallback(() => {
    if (refetchTimer.current) return;
    refetchTimer.current = setTimeout(() => {
      refetchTimer.current = null;
      setRefetchKey((k) => k + 1);
    }, 300 + Math.random() * 1200);
  }, []);

  const patchLot = useCallback((lotId: string, patch: LotPatch) => {
    const seq = ++seqRef.current;
    setPatches((p) => ({ ...p, [lotId]: { seq, patch: { ...p[lotId]?.patch, ...patch } } }));
  }, []);

  /** Applies a LotState from an event or a REST reply, never stepping back to an older one. */
  const applyLotState = useCallback((st: LotState | null | undefined) => {
    if (!st?.lotId) return;
    setActiveLot((cur) => newer(cur, st));
  }, []);

  /**
   * Applies the LotState carried by an ack (bid, max bid). An ack only updates the lot that is still
   * running: one that lands after lot:ended (or a replayed one) must not bring a finished lot back.
   */
  const applyAckState = useCallback((st: LotState | null | undefined) => {
    if (!st?.lotId) return;
    setActiveLot((cur) => (cur && cur.lotId === st.lotId ? newer(cur, st) : cur));
  }, []);

  const rememberAutoBid = useCallback((lotId: string, st: LotState | null, fallback?: number | null) => {
    const max = st && st.lotId === lotId && st.myAutoBidMax !== undefined ? st.myAutoBidMax : fallback;
    if (max === undefined) return;
    setAutoBids((a) => {
      if (max === null || max <= 0) {
        if (!(lotId in a)) return a;
        const { [lotId]: _drop, ...rest } = a;
        return rest;
      }
      return a[lotId] === max ? a : { ...a, [lotId]: max };
    });
  }, []);

  useEffect(() => {
    if (!showId) return;
    const s = getSocket();
    let cancelled = false;
    let gen = 0;
    let joinedOnce = false;
    watch(showId);
    /** Leaves the room unless another mounted instance still watches this show. */
    const leaveIfUnwatched = () => {
      if (s.connected && !watched(showId)) s.emit('show:leave', { showId });
    };
    // Every room event carries its showId: one without it (or for another show) is from a room this
    // socket hasn't left yet, and must not touch this one (REALTIME-12).
    const mine = (p: { showId?: string } | null | undefined) => !!p && p.showId === showId;
    const listChanged = () => {
      setLotsVersion((v) => v + 1);
      setBuyNowStock({});
      requestRefetch();
    };

    // show:join, retried with backoff until it works or the socket drops (REALTIME-11).
    const join = async () => {
      const my = ++gen;
      for (let attempt = 0; !cancelled && my === gen && s.connected; attempt++) {
        const t0 = Date.now();
        try {
          const snap = await emitAck<JoinSnapshot>('show:join', { showId }, 8000);
          if (cancelled) {
            // We left while the join was in flight: make sure the server drops us from the room.
            leaveIfUnwatched();
            return;
          }
          if (my !== gen) return;
          syncFromAck(snap.serverNow, t0, Date.now());
          setStatus(snap.status);
          setActiveLot((cur) => (snap.activeLot ? newer(cur, snap.activeLot) : null));
          if (snap.activeLot) rememberAutoBid(snap.activeLot.lotId, snap.activeLot);
          setViewers(snap.viewers ?? 0);
          setPinned(snap.pinned ?? null);
          setChat((snap.chat ?? []).slice(-MAX_CHAT));
          if (snap.myBundle !== undefined) setJoinBundle({ bundle: cleanBundle(snap.myBundle), at: t0 });
          joinedRef.current = true;
          setJoined(true);
          setEverJoined(true);
          setJoinError(null);
          // Back after a drop: anything may have happened meanwhile.
          if (joinedOnce) listChanged();
          joinedOnce = true;
          return;
        } catch (err) {
          const code = err instanceof ApiError ? err.code : 'ERROR';
          if (cancelled) {
            // A join that timed out may still complete on the server after we left: leave again.
            if (code !== 'NOT_FOUND' && code !== 'BAD_INPUT' && code !== 'OFFLINE') leaveIfUnwatched();
            return;
          }
          if (my !== gen) return;
          if (code === 'NOT_FOUND' || code === 'BAD_INPUT') {
            setJoinError(code);
            return;
          }
          joinedRef.current = false;
          setJoined(false);
          await sleep(JOIN_RETRY_MS[Math.min(attempt, JOIN_RETRY_MS.length - 1)]);
        }
      }
    };

    const offs = [
      subscribe('connect', () => {
        setSocketUp(true);
        void join();
      }),
      subscribe('disconnect', () => {
        gen++; // stop a retry loop; the next connect starts a fresh one
        joinedRef.current = false;
        setSocketUp(false);
        setJoined(false);
      }),
      subscribe('lot:started', (st: LotState) => {
        if (!mine(st)) return;
        noteServerTime(st.serverNow);
        setActiveLot(st);
        patchLot(st.lotId, { status: 'live' });
        setLotsVersion((v) => v + 1);
      }),
      subscribe('lot:bid', (st: LotState) => {
        if (!mine(st)) return;
        noteServerTime(st.serverNow);
        applyLotState(st);
      }),
      subscribe('lot:ended', (r: Omit<LotResult, 'seq'>) => {
        if (!mine(r)) return;
        setActiveLot((cur) => (cur?.lotId === r.lotId ? null : cur));
        setLastResult({ ...r, seq: ++resultSeq.current });
        setAutoBids((a) => {
          if (!(r.lotId in a)) return a;
          const { [r.lotId]: _drop, ...rest } = a;
          return rest;
        });
        if (r.result === 'sold' && r.winner) {
          patchLot(r.lotId, { status: 'sold', finalPricePaise: r.price ?? null, winnerHandle: r.winner.handle });
        } else if (r.result === 'unsold') {
          patchLot(r.lotId, { status: 'unsold' });
        } else if (r.result === 'withdrawn') {
          // Undo start: the lot had no bids and is back on the run sheet, unchanged.
          patchLot(r.lotId, { status: 'pending' });
        } else {
          // cancelled lots go back to 'pending' or to 'cancelled' depending on why: ask the server.
          requestRefetch();
        }
        setLotsVersion((v) => v + 1);
      }),
      subscribe('chat:message', (m: ChatMsg & { showId?: string }) => {
        if (!mine(m)) return;
        setChat((c) => (c.some((x) => x.id === m.id) ? c : [...c.slice(-(MAX_CHAT - 1)), m]));
      }),
      subscribe('viewers', (v: { showId: string; count: number }) => {
        if (mine(v)) setViewers(v.count);
      }),
      subscribe('show:pinned', (p: { text: string | null; showId?: string }) => {
        if (mine(p)) setPinned(p.text);
      }),
      subscribe('show:status', (p: { showId: string; status: string }) => {
        if (!mine(p)) return;
        setStatus(p.status);
        listChanged();
      }),
      subscribe('buynow:update', (p: { lotId: string; remaining: number; showId?: string }) => {
        if (!mine(p)) return;
        patchLot(p.lotId, { remaining: p.remaining });
        setBuyNowStock((x) => ({ ...x, [p.lotId]: p.remaining }));
        setLotsVersion((v) => v + 1);
      }),
      subscribe('lots:changed', (p: { showId: string }) => {
        if (mine(p)) listChanged();
      }),
      subscribe('reactions', (p: { showId: string; counts?: unknown }) => {
        if (!mine(p)) return;
        const counts = cleanReactionCounts(p.counts);
        if (!Object.keys(counts).length) return;
        const batch: ReactionBatch = { seq: ++reactionSeq.current, counts };
        for (const fn of [...reactionListeners.current]) fn(batch);
      }),
    ];
    const stopClock = startClockSync();
    if (s.connected) void join();

    return () => {
      cancelled = true;
      gen++;
      joinedRef.current = false;
      offs.forEach((off) => off());
      stopClock();
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
      refetchTimer.current = null;
      unwatch(showId);
      leaveIfUnwatched();
    };
  }, [showId, applyLotState, patchLot, rememberAutoBid, requestRefetch]);

  /** Current patch sequence: capture it right before fetching the show, pass it to applyLots. */
  const patchSeq = useCallback(() => seqRef.current, []);

  /** Lays the live patches newer than `baseSeq` over a fetched lot list. */
  const applyLots = useCallback(
    <L extends PatchableLot>(lots: L[], baseSeq: number): L[] => {
      let changed = false;
      const out = lots.map((l) => {
        const p = patches[l.id];
        if (!p || p.seq <= baseSeq) return l;
        changed = true;
        const next = { ...l };
        const { status: st, finalPricePaise, winnerHandle, remaining } = p.patch;
        if (st !== undefined) next.status = st;
        if (finalPricePaise !== undefined) next.finalPricePaise = finalPricePaise;
        if (winnerHandle !== undefined) next.winnerHandle = winnerHandle;
        if (remaining !== undefined) {
          next.quantitySold = Math.max(0, l.quantity - remaining);
          if (remaining <= 0 && next.status === 'pending') next.status = 'sold_out';
        }
        return next;
      });
      return changed ? out : lots;
    },
    [patches],
  );

  const bid = useCallback(
    async (lotId: string, amount: number) => {
      const st = await emitMoney<LotState>('bid:place', `bid:${lotId}:${amount}`, { lotId, amount });
      const state = lotStateOf(st);
      if (state) {
        applyAckState(state);
        rememberAutoBid(lotId, state);
      }
      return st;
    },
    [applyAckState, rememberAutoBid],
  );

  /**
   * Buys from a Buy Now listing. `attempt` names one purchase decision (one confirm sheet): retries of
   * an unknown outcome from that sheet reuse its requestId, while a later, deliberate purchase of the
   * same item at the same price gets a new one instead of replaying the first.
   */
  const buyNow = useCallback(
    async (lotId: string, qty: number, expectedPricePaise: number, attempt?: string) => {
      const out = await emitMoney<{ left?: number; orderId?: string; title?: string }>(
        'buynow:purchase',
        `buy:${lotId}:${qty}:${expectedPricePaise}${attempt ? `:${attempt}` : ''}`,
        { lotId, qty, expectedPricePaise },
        12_000,
      );
      if (typeof out?.left === 'number') {
        patchLot(lotId, { remaining: out.left });
        setBuyNowStock((x) => ({ ...x, [lotId]: out.left! }));
      }
      return out;
    },
    [patchLot],
  );

  const sendChat = useCallback((text: string) => emitAck('chat:send', { showId, text }), [showId]);

  /**
   * Sends one reaction, fire-and-forget (the server aggregates and rate limits them). Returns false when
   * it wasn't sent: offline or not in the room. Never queued: a reaction from a minute ago means nothing.
   */
  const sendReaction = useCallback(
    (emoji: ReactionEmoji) => {
      const s = getSocket();
      if (!showId || !s.connected || !joinedRef.current || !REACTION_EMOJI.includes(emoji)) return false;
      s.emit('reaction', { showId, emoji });
      return true;
    },
    [showId],
  );

  /** Sets my private max bid for a lot (live, or pending in a live/scheduled show). */
  const setAutoBid = useCallback(
    async (lotId: string, maxPaise: number) => {
      const data = await emitAck('autobid:set', { lotId, maxPaise }, 10_000);
      const st = lotStateOf(data);
      rememberAutoBid(lotId, st, maxPaise);
      if (st && st.lotId === lotId && typeof st.endsAt === 'number') applyAckState(st);
      return st;
    },
    [applyAckState, rememberAutoBid],
  );

  const clearAutoBid = useCallback(
    async (lotId: string) => {
      const data = await emitAck('autobid:clear', { lotId }, 10_000);
      const st = lotStateOf(data);
      rememberAutoBid(lotId, null, null);
      if (st && st.lotId === lotId && typeof st.endsAt === 'number') applyAckState(st);
      return st;
    },
    [applyAckState, rememberAutoBid],
  );

  /** Listens for this show's reaction batches; returns the unsubscribe function. Stable across renders. */
  const onReactions = useCallback((fn: (b: ReactionBatch) => void) => {
    const set = reactionListeners.current;
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }, []);

  /** Drops a max bid the server stopped on its own (e.g. 'autobid_stopped': wallet ran short). */
  const forgetAutoBid = useCallback((lotId: string) => rememberAutoBid(lotId, null, null), [rememberAutoBid]);

  return {
    status,
    activeLot,
    lastResult,
    chat,
    viewers,
    pinned,
    /** Socket up AND joined to this show's room: only then can money actions be sent. */
    connected: socketUp && joined,
    socketConnected: socketUp,
    everJoined,
    joinError,
    lotsVersion,
    refetchKey,
    buyNowStock,
    autoBids,
    /** My open order in this show from the last join ack (null until a join answered with one). */
    joinBundle,
    /** Subscribes to this show's reaction batches (outside React state, see reactionListeners). */
    onReactions,
    patchSeq,
    applyLots,
    applyLotState,
    bid,
    buyNow,
    sendChat,
    sendReaction,
    setAutoBid,
    clearAutoBid,
    forgetAutoBid,
  };
}

export type LiveShow = ReturnType<typeof useLiveShow>;
