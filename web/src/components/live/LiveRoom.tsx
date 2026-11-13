// The buyer's live room: video, the running lot, bidding, chat, Buy Now and the sheets around them.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { ApiError, del, friendlyError, post, tokenStore } from '../../lib/api';
import { useAuth, type Me } from '../../lib/auth';
import { plural, rating, rupees } from '../../lib/format';
import { isUnknownOutcome, subscribe } from '../../lib/socket';
import { usePageTitle } from '../../lib/title';
import type { LiveShow, LotState } from '../../lib/useLiveShow';
import { useSocketPenalty } from '../../lib/useSocketPenalty';
import { Countdown, timeLeft } from '../Countdown';
import { LazyVideoStage as VideoStage } from '../LazyVideoStage';
import { usePushPrompt } from '../PushPrompt';
import { useToast } from '../toast';
import { Avatar, Badge, Button, ConfirmSheet, ShareButton, Thumb } from '../ui';
import { AutoBidSheet, type AutoBidTarget } from './AutoBidSheet';
import { bundleView, fundsShortfall, limitOfError, limitOfMe, maxBidWithin, type BidLimit } from './bidCost';
import { BidReadySheet, type ReadyBidResult } from './BidReadySheet';
import { blockerOf, withBlocker, type ReadyIntent, type ReadyState } from './bidReady';
import { BidTicker } from './BidTicker';
import { checkTap, emptyGuard, observe } from './bidGuard';
import { ChatFeed } from './ChatFeed';
import { CustomBidSheet } from './CustomBidSheet';
import { ItemsSheet, type BuyOutcome, type BuyRequest } from './ItemsSheet';
import { LotDetailsSheet } from './LotDetailsSheet';
import { LiveReactions } from './Reactions';
import { ReportSheet, RoomMenu } from './ReportSheet';
import { TopUpSheet } from './TopUpSheet';
import { isUpcomingAuction, type ShowDetail, type ShowLot } from './types';
import { UpNextCard } from './UpNextCard';

/** Bid and Custom switch off this long before the server's deadline (on top of the network delay). */
const CLOSING_MARGIN_MS = 150;
const WON_MS = 3200;
const BANNER_MS = 3000;
const OUTBID_MS = 2500;

type ActionKind = 'bid' | 'buy' | 'autobid';
interface ActionCtx {
  kind: ActionKind;
  amount?: number;
  lotId?: string;
}

const NO_BLOCKERS: ReadyState = { funds: null, forced: [] };

/** The outbid flash on the price (wave 2 H): a red pulse, three times. */
const OUTBID_STYLE = `
@keyframes boli-outbid {
  0%, 100% { transform: scale(1); text-shadow: none; }
  50% { transform: scale(1.18); text-shadow: 0 0 14px rgb(239 68 68 / 0.9); }
}
.boli-outbid { color: var(--color-bad); animation: boli-outbid 0.45s ease-in-out 3; display: inline-block; }
`;

/** true once `flag` has stayed true for `delayMs` (0 = immediately). */
function useDelayedFlag(flag: boolean, delayMs: number) {
  const [on, setOn] = useState(flag && delayMs === 0);
  useEffect(() => {
    if (!flag) return setOn(false);
    if (delayMs === 0) return setOn(true);
    const t = setTimeout(() => setOn(true), delayMs);
    return () => clearTimeout(t);
  }, [flag, delayMs]);
  return on;
}

export function LiveRoom({
  show,
  live,
  reload,
  saved,
  onSaved,
  baseLots,
  loadSeq = 0,
  loadCounter,
}: {
  show: ShowDetail;
  live: LiveShow;
  reload: () => void;
  saved: (l: ShowLot) => boolean;
  onSaved: (lotId: string, saved: boolean) => void;
  /** The lots exactly as the fetch that `show.myBundle` came from returned them (before live patches). */
  baseLots?: ShowLot[];
  /** Request number of that fetch, and the number of the latest one started (see bundleView). */
  loadSeq?: number;
  loadCounter?: () => number;
}) {
  const { me, loading: authLoading, authError, wallet, refreshWallet } = useAuth();
  const offerPush = usePushPrompt();
  const shipNoteId = useId();
  const nav = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const lot = live.activeLot;
  const lots = show.lots;
  const isHost = !!me && me.id === show.sellerId;
  usePageTitle(`🔴 Live: ${show.title}`);

  const [bidding, setBidding] = useState(false);
  const [customFor, setCustomFor] = useState<string | null>(null);
  const [itemsOpen, setItemsOpen] = useState(false);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [autoTarget, setAutoTarget] = useState<AutoBidTarget | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [topUp, setTopUp] = useState<{ shortfall: number; reason?: string } | null>(null);
  const [jump, setJump] = useState<{ lotId: string; amount: number; from: number } | null>(null);
  const [won, setWon] = useState<{ title: string; price: number; shipping: number } | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [outbid, setOutbid] = useState<string | null>(null); // lotId
  const [flash, setFlash] = useState<string | null>(null);
  const [extended, setExtended] = useState<number | null>(null); // seconds added
  const [closing, setClosing] = useState(false);
  const [said, setSaid] = useState('');
  const [following, setFollowing] = useState(show.isFollowing);
  const [followBusy, setFollowBusy] = useState(false);
  /** Buy Now units bought here; `after` = the latest show request started at the time (see bundleView). */
  const [bought, setBought] = useState<{ qty: number; after: number }[]>([]);
  /** The exposure limit as a BID_LIMIT refusal stated it (fresher than /me until /me changes). */
  const [limitSeen, setLimitSeen] = useState<{ lotId: string; limit: BidLimit; me: Me | null } | null>(null);
  /** BidReadySheet: what the buyer wanted, and what stopped them. */
  const [ready, setReady] = useState<{ intent: ReadyIntent; initial: ReadyState; key: number } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [chatText, setChatText] = useState('');

  // ---- what a bid costs (wave 2 C): shipping once per show, then a "Shipping paid ✓" bundle
  const boughtSince = bought.reduce((n, b) => (b.after >= loadSeq ? n + b.qty : n), 0);
  const bundleInput = { bundle: show.myBundle, baseLots: baseLots ?? lots, lots, meHandle: me?.handle, boughtSince };
  const bundle = me ? bundleView(bundleInput) : { itemCount: 0, shippingPaid: false };
  const shippingCovered = bundle.shippingPaid;
  const shippingDue = shippingCovered ? 0 : show.shippingFeePaise;
  const topIsMe = !!me && !!lot?.highBidder && lot.highBidder.id === me.id;
  const myMax = lot ? live.autoBids[lot.lotId] : undefined;
  // ---- the exposure limit (wave 2 A): a hint only, the server decides
  const freshLimit = limitSeen && limitSeen.me === me ? limitSeen : null;
  const limit = freshLimit?.limit ?? limitOfMe(me);
  const lotRoom = lot && freshLimit?.lotId === lot.lotId ? maxBidWithin(freshLimit.limit, shippingDue) : null;
  // Shown on the lot after a BID_LIMIT on it, so the buyer knows how far they can still go.
  const limitNote = lotRoom === null ? null : lotRoom >= 100 ? `Your bid limit allows up to ${rupees(lotRoom)} right now` : 'Your bid limit is in use right now';
  /** Logged in, but /me can't be reached right now: don't invite a needless re-login. */
  const sessionUnreachable = !me && !authLoading && authError && !!tokenStore.get();
  const canBid = !!lot && !!me && !isHost && !topIsMe && live.connected && !closing;
  const showOffline = useDelayedFlag(!live.connected, live.everJoined ? 0 : 1500);
  /** The server refuses this user / IP for a while after a flood of events (round 5): say so and how long. */
  const penalty = useSocketPenalty();
  const rateLimited = !!penalty && !live.connected;

  // Refs read by timers and socket handlers.
  const activeRef = useRef<LotState | null>(lot);
  activeRef.current = lot;
  const meRef = useRef(me);
  meRef.current = me;
  const titles = useRef<Record<string, string>>({});
  if (lot) titles.current[lot.lotId] = lot.title;

  const sayCount = useRef(0);
  /** Screen readers hear auction moments through a polite live region (BUYER_UX-16). */
  const announce = useCallback((text: string) => {
    sayCount.current += 1;
    setSaid(sayCount.current % 2 ? text : `${text}​`);
  }, []);

  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showFlash = useCallback(
    (text: string) => {
      setFlash(text);
      announce(text);
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), 1400);
    },
    [announce],
  );

  const openTopUp = useCallback((shortfall: number, reason?: string) => setTopUp({ shortfall: Math.max(0, shortfall), reason }), []);

  /** Opens BidReadySheet (wave 2 D) instead of sending the buyer away from the room. */
  const readyKey = useRef(0);
  const openReady = useCallback((intent: ReadyIntent, initial: ReadyState = NO_BLOCKERS) => {
    readyKey.current += 1;
    setReady({ intent, initial, key: readyKey.current });
  }, []);

  const handleError = useCallback(
    (e: unknown, ctx: ActionCtx) => {
      const err = e instanceof ApiError ? e : null;
      const data = (err?.data ?? {}) as Record<string, unknown>;
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
      const blocker = blockerOf(e, ctx);
      if (blocker && err) {
        if (blocker.step === 'funds') void refreshWallet();
        if (blocker.step === 'funds' && ctx.kind !== 'bid') {
          // Buy Now and max bids keep their own sheet open: top up in place, then tap again.
          const f = fundsShortfall(data, ctx.kind, ctx.amount);
          openTopUp(f.shortfallPaise, f.text ?? err.message);
          return;
        }
        // Log in, profile, address or money: fixed right here, then the bid goes in (wave 2 D).
        const intent: ReadyIntent =
          ctx.kind === 'bid' && ctx.lotId && ctx.amount
            ? { kind: 'bid', lotId: ctx.lotId, amount: ctx.amount }
            : { kind: 'action', label: ctx.kind === 'buy' ? 'buy' : 'set a max bid', needs: 'buyer' };
        openReady(intent, withBlocker(NO_BLOCKERS, blocker));
        return;
      }
      switch (err?.code) {
        case 'LINKED_ACCOUNT':
          // The server's sentence as is (it deliberately says nothing about why), with the way to appeal.
          toast({
            text: err.message || 'You can’t bid in this show. Contact support if you think this is a mistake.',
            tone: 'bad',
            action: { label: 'Contact support', to: '/contact' },
          });
          return;
        case 'BID_LIMIT': {
          const l = limitOfError(data);
          if (l && ctx.lotId) setLimitSeen({ lotId: ctx.lotId, limit: l, me: meRef.current });
          toast({ text: err.message || 'That’s over your bid limit right now.', tone: 'info' });
          return;
        }
        case 'TOO_LOW': {
          const min = num(data.minNextBid);
          toast({ text: min !== null ? `The price moved. Next bid is ${rupees(min)}.` : err.message, tone: 'info' });
          return;
        }
        case 'ALREADY_TOP':
          toast({ text: 'You’re already the highest bidder', tone: 'info' });
          return;
        case 'ENDED':
        case 'NOT_LIVE':
          toast({ text: 'Bidding has closed for this item', tone: 'info' });
          return;
        case 'PRICE_CHANGED': {
          const p = num(data.pricePaise);
          toast({ text: p !== null ? `The price changed to ${rupees(p)}. Check it and try again.` : 'The price changed. Check it and try again.', tone: 'bad' });
          reload();
          return;
        }
        case 'SOLD_OUT':
          toast({ text: err.message || 'Sold out', tone: 'info' });
          reload();
          return;
        case 'STATE_CHANGED':
          // The server says "Refresh and try again": refresh for them.
          toast({ text: 'This item just changed. Check it and try again.', tone: 'info' });
          reload();
          return;
        case 'NOT_JOINED':
        case 'LEFT':
          // "Join the show first" means nothing to a viewer: the room re-joins by itself on reconnect.
          toast({ text: 'Reconnecting to the show… try again in a moment.', tone: 'info' });
          return;
        case 'TOO_FAST':
        case 'RATE_LIMITED':
          toast({ text: 'Slow down a little and try again', tone: 'info' });
          return;
        case 'OFFLINE':
          toast({ text: 'You’re offline. We’ll reconnect by ourselves; try again in a moment.', tone: 'bad' });
          return;
        case 'TIMEOUT':
        case 'BUSY':
          if (ctx.kind === 'buy') {
            // Never invite a blind retry: the purchase may have gone through.
            toast({ text: 'The connection is slow. Checking whether your purchase went through…', tone: 'info', action: { label: 'My orders', to: '/orders' } });
            void refreshWallet();
          } else {
            toast({ text: 'The connection is slow and we couldn’t confirm that. Check the price before trying again.', tone: 'bad' });
          }
          return;
        default:
          toast({ text: friendlyError(e), tone: 'bad' });
      }
    },
    [openReady, openTopUp, refreshWallet, reload, toast],
  );

  /** Sends nothing until the session is known; a guest logs in right here, then `intent` carries on. */
  const ensureBuyer = (intent: ReadyIntent) => {
    if (authLoading) return false;
    if (!me) {
      if (authError && tokenStore.get()) toast({ text: 'Can’t reach Boli right now. Check your connection.', tone: 'bad' });
      else openReady(intent);
      return false;
    }
    return true;
  };

  const placeBid = async (lotId: string, amount: number) => {
    if (!ensureBuyer({ kind: 'bid', lotId, amount })) return;
    const cur = activeRef.current;
    if (!cur || cur.lotId !== lotId || cur.showId !== show.id) {
      toast({ text: 'That item has closed', tone: 'info' });
      return;
    }
    setBidding(true);
    navigator.vibrate?.(15);
    try {
      await live.bid(lotId, amount);
    } catch (e) {
      handleError(e, { kind: 'bid', amount, lotId });
    } finally {
      setBidding(false);
    }
  };

  /** The bid BidReadySheet places once the buyer is ready (it already checked the lot and amount). */
  const readyBid = async (lotId: string, amount: number): Promise<ReadyBidResult> => {
    const cur = activeRef.current;
    if (!cur || cur.lotId !== lotId) return 'failed';
    setBidding(true);
    navigator.vibrate?.(15);
    try {
      await live.bid(lotId, amount);
      return 'ok';
    } catch (e) {
      const b = blockerOf(e, { kind: 'bid', amount });
      if (b) {
        if (b.step === 'funds') void refreshWallet();
        return b;
      }
      handleError(e, { kind: 'bid', amount, lotId });
      return 'failed';
    } finally {
      setBidding(false);
    }
  };

  // ---- one-tap Bid with tap protection (F8 / BUYER_UX-5)
  const guard = useRef(emptyGuard());
  const tappable = canBid && !bidding;
  useLayoutEffect(() => {
    guard.current = observe(guard.current, lot ? { lotId: lot.lotId, amount: lot.minNextBid } : null, tappable, performance.now());
  });
  const press = useRef<{ lotId: string; amount: number; at: number } | null>(null);
  const onBidPointerDown = () => {
    if (lot) press.current = { lotId: lot.lotId, amount: lot.minNextBid, at: performance.now() };
  };
  const onBidTap = () => {
    if (!lot) return;
    if (!me) return void placeBid(lot.lotId, lot.minNextBid); // guest: off to login
    const now = performance.now();
    const p = press.current && press.current.lotId === lot.lotId && now - press.current.at < 2000 ? press.current : null;
    press.current = null;
    // The amount on screen when the finger went down: if it moved since, the server says TOO_LOW.
    const amount = p?.amount ?? lot.minNextBid;
    const verdict = checkTap(guard.current, amount, p?.at ?? now);
    if (verdict.kind === 'ignore') return showFlash(`Price changed to ${rupees(lot.minNextBid)}. Tap again to bid.`);
    if (verdict.kind === 'confirm') return setJump({ lotId: lot.lotId, amount, from: verdict.from });
    void placeBid(lot.lotId, amount);
  };

  // ---- results: overlays never outlive their lot (BUYER_UX-1 / REALTIME-3)
  const celebrated = useRef(new Set<string>());
  // Declared before the result effect: when lot:ended and lot:started land in one render, the
  // result effect runs last and shows the win as a banner instead of covering the new lot.
  useEffect(() => {
    if (!lot?.lotId) return;
    setWon(null);
    setBanner(null);
    setOutbid(null);
  }, [lot?.lotId]);
  useEffect(() => {
    const r = live.lastResult;
    if (!r) return;
    const title = r.title ?? titles.current[r.lotId] ?? lots.find((l) => l.id === r.lotId)?.title ?? 'Item';
    if (r.result === 'sold' && me && r.winner?.id === me.id) {
      celebrated.current.add(r.lotId);
      navigator.vibrate?.([30, 60, 30]);
      const otherOrders = bundleView({ ...bundleInput, excludeLotId: r.lotId }).shippingPaid;
      const price = r.price ?? 0;
      const next = activeRef.current;
      if (next && next.lotId !== r.lotId) setBanner(`🏆 You won ${title} for ${rupees(price)}`);
      else setWon({ title, price, shipping: otherOrders ? 0 : show.shippingFeePaise });
      announce(`You won ${title} for ${rupees(price)}`);
      return;
    }
    const text =
      r.result === 'sold'
        ? `SOLD to @${r.winner?.handle ?? 'someone'} for ${rupees(r.price)}`
        : r.result === 'unsold'
          ? 'No bids: item passed'
          : r.result === 'withdrawn'
            ? 'Seller pulled this item'
            : 'Auction cancelled';
    setBanner(text);
    announce(text);
  }, [live.lastResult?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!won) return;
    const t = setTimeout(() => setWon(null), WON_MS);
    return () => clearTimeout(t);
  }, [won]);
  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), BANNER_MS);
    return () => clearTimeout(t);
  }, [banner]);

  // Wins we never saw happen (e.g. while offline) show up after the list is re-fetched.
  const knownWins = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!me) return;
    const mine = lots.filter((l) => l.status === 'sold' && l.winnerHandle === me.handle);
    if (!knownWins.current) {
      knownWins.current = new Set(mine.map((l) => l.id));
      return;
    }
    for (const l of mine) {
      if (knownWins.current.has(l.id)) continue;
      knownWins.current.add(l.id);
      if (!celebrated.current.has(l.id)) {
        toast({ text: `🏆 You won ${l.title} for ${rupees(l.finalPricePaise)}`, tone: 'good', action: { label: 'My orders', to: '/orders' } });
      }
    }
  }, [lots, me, toast]);

  // Logged in (or out) inside the room, e.g. from BidReadySheet: the show was fetched for the previous
  // session, so its myBundle (shipping paid, items) is someone else's. Not on the first /me load.
  const prevSession = useRef({ id: me?.id, settled: !authLoading });
  useEffect(() => {
    const p = prevSession.current;
    prevSession.current = { id: me?.id, settled: !authLoading };
    if (p.settled && !authLoading && p.id !== me?.id) reload();
  }, [me?.id, authLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- outbid alert inside the room (BUYER_UX-11 / REALTIME-18)
  const lastOutbid = useRef<{ lotId: string; at: number } | null>(null);
  const alertOutbid = useCallback(
    (cur: LotState) => {
      const l = lastOutbid.current;
      if (l && l.lotId === cur.lotId && Date.now() - l.at < 1500) return;
      lastOutbid.current = { lotId: cur.lotId, at: Date.now() };
      navigator.vibrate?.([60, 40, 60]);
      setOutbid(cur.lotId);
      announce(`You’ve been outbid. The price is now ${rupees(cur.price)}.`);
    },
    [announce],
  );
  const prevTop = useRef<{ lotId: string; mine: boolean } | null>(null);
  const outbidTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!lot || !me) {
      prevTop.current = null;
      return;
    }
    const mineNow = lot.highBidder?.id === me.id;
    const p = prevTop.current;
    prevTop.current = { lotId: lot.lotId, mine: mineNow };
    if (mineNow) {
      setOutbid(null);
      announce(`You’re the highest bidder at ${rupees(lot.price)}`);
      return;
    }
    if (!p || p.lotId !== lot.lotId || !p.mine) return;
    // An auto-bid may put me back on top a moment later: only alert if it doesn't.
    const lotId = lot.lotId;
    if (outbidTimer.current) clearTimeout(outbidTimer.current);
    outbidTimer.current = setTimeout(() => {
      const cur = activeRef.current;
      if (cur && cur.lotId === lotId && cur.highBidder?.id !== meRef.current?.id) alertOutbid(cur);
    }, 350);
  }, [lot?.lotId, lot?.highBidder?.id, me?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () =>
      subscribe('outbid', (o: { lotId: string; showId: string }) => {
        const cur = activeRef.current;
        if (o.showId !== show.id || !cur || cur.lotId !== o.lotId || cur.highBidder?.id === meRef.current?.id) return;
        alertOutbid(cur);
      }),
    [show.id, alertOutbid],
  );
  useEffect(() => {
    if (!outbid) return;
    const t = setTimeout(() => setOutbid(null), OUTBID_MS);
    return () => clearTimeout(t);
  }, [outbid]);

  // The server stopped my auto-bid (wallet ran short).
  const { forgetAutoBid } = live;
  useEffect(
    () =>
      subscribe('notify', (n: { kind: string; lotId?: string; showId?: string }) => {
        if (n.kind !== 'autobid_stopped' || (n.showId && n.showId !== show.id)) return;
        const id = n.lotId ?? activeRef.current?.lotId;
        if (id) forgetAutoBid(id);
      }),
    [show.id, forgetAutoBid],
  );

  // ---- timer: closing state, spoken warnings, "+Ns" when a late bid adds time
  useEffect(() => {
    if (!lot) return setClosing(false);
    const ms = timeLeft(lot.endsAt) - CLOSING_MARGIN_MS;
    if (ms <= 0) return setClosing(true);
    setClosing(false);
    const timers = [setTimeout(() => setClosing(true), ms)];
    for (const s of [10, 5]) {
      const at = timeLeft(lot.endsAt) - s * 1000;
      if (at > 0) timers.push(setTimeout(() => announce(`${s} seconds left`), at));
    }
    return () => timers.forEach(clearTimeout);
  }, [lot?.lotId, lot?.endsAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const prevEnds = useRef<{ lotId: string; endsAt: number } | null>(null);
  useEffect(() => {
    if (!lot) {
      prevEnds.current = null;
      return;
    }
    const p = prevEnds.current;
    prevEnds.current = { lotId: lot.lotId, endsAt: lot.endsAt };
    if (p && p.lotId === lot.lotId && lot.endsAt - p.endsAt >= 1000) {
      const secs = Math.round((lot.endsAt - p.endsAt) / 1000);
      setExtended(secs);
      announce(`Late bid: ${secs} seconds added`);
    }
  }, [lot?.lotId, lot?.endsAt]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (extended === null) return;
    const t = setTimeout(() => setExtended(null), 1600);
    return () => clearTimeout(t);
  }, [extended]);

  // ---- sheets belong to the lot they were opened for
  useEffect(() => {
    if (customFor && lot?.lotId !== customFor) {
      setCustomFor(null);
      toast({ text: 'That item has closed', tone: 'info' });
    }
    if (jump && lot?.lotId !== jump.lotId) setJump(null);
    if (autoTarget && live.lastResult?.lotId === autoTarget.lotId) setAutoTarget(null);
  }, [lot?.lotId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(
    () => () => {
      if (outbidTimer.current) clearTimeout(outbidTimer.current);
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );

  // ---- actions
  const openCustom = () => {
    if (!lot) return;
    const resume = () => {
      const cur = activeRef.current;
      if (cur) setCustomFor(cur.lotId);
    };
    if (!ensureBuyer({ kind: 'action', label: 'bid', needs: 'login', resume })) return;
    setCustomFor(lot.lotId);
  };

  const openAutoBid = (l: { lotId: string; title: string; imageUrl: string | null; startPricePaise: number }) => {
    if (!ensureBuyer({ kind: 'action', label: 'set a max bid', needs: 'login', resume: () => setAutoTarget(l) })) return;
    setAutoTarget(l);
  };
  const autoTargetForLive = (st: LotState): AutoBidTarget => ({ lotId: st.lotId, title: st.title, imageUrl: st.imageUrl, startPricePaise: st.startPrice });

  const saveAutoBid = async (lotId: string, maxPaise: number) => {
    setAutoBusy(true);
    try {
      await live.setAutoBid(lotId, maxPaise);
      setAutoTarget(null);
      toast({ text: `Auto-bid on: up to ${rupees(maxPaise)}`, tone: 'good' });
    } catch (e) {
      handleError(e, { kind: 'autobid', amount: maxPaise, lotId });
    } finally {
      setAutoBusy(false);
    }
  };
  const clearAutoBid = async (lotId: string) => {
    setAutoBusy(true);
    try {
      await live.clearAutoBid(lotId);
      setAutoTarget(null);
      toast({ text: 'Auto-bid turned off', tone: 'info' });
    } catch (e) {
      handleError(e, { kind: 'autobid', lotId });
    } finally {
      setAutoBusy(false);
    }
  };

  const buy = async ({ lot: l, qty, attempt }: BuyRequest): Promise<BuyOutcome> => {
    if (!ensureBuyer({ kind: 'action', label: 'buy', needs: 'login' }) || l.buyNowPricePaise === null) return 'done';
    try {
      const after = loadCounter?.() ?? loadSeq;
      await live.buyNow(l.id, qty, l.buyNowPricePaise, attempt);
      setBought((b) => [...b, { qty, after }]);
      toast({ text: `Bought ${l.title}${qty > 1 ? ` × ${qty}` : ''}! It ships with your other items from this show.`, tone: 'good' });
      return 'done';
    } catch (e) {
      handleError(e, { kind: 'buy', lotId: l.id });
      // No definitive answer: the confirm sheet stays open so a retry reuses the same requestId.
      return isUnknownOutcome(e) ? 'unknown' : 'done';
    }
  };

  const setFollow = async (want: boolean) => {
    setFollowBusy(true);
    try {
      const r = want
        ? await post<{ following: boolean }>(`/sellers/${show.sellerId}/follow`)
        : await del<{ following: boolean }>(`/sellers/${show.sellerId}/follow`);
      setFollowing(r.following);
      // Interest just shown: the moment to offer push (never on first load).
      if (want && r.following) offerPush({ kind: 'follow', storeName: show.storeName });
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setFollowBusy(false);
    }
  };
  const toggleFollow = () => {
    if (followBusy) return;
    if (!ensureBuyer({ kind: 'action', label: `follow ${show.storeName}`, needs: 'login', resume: () => void setFollow(true) })) return;
    void setFollow(!following);
  };

  const saveLot = async (l: ShowLot) => {
    try {
      await post(`/lots/${l.id}/watch`);
      onSaved(l.id, true);
      toast({ text: 'Saved. We’ll tell you when it’s up for bidding.', tone: 'good' });
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    }
  };

  const openReport = () => {
    setMenuOpen(false);
    if (!ensureBuyer({ kind: 'action', label: 'report this show', needs: 'login', resume: () => setReportOpen(true) })) return;
    setReportOpen(true);
  };

  const sendChat = async (e: FormEvent) => {
    e.preventDefault();
    if (!ensureBuyer({ kind: 'action', label: 'chat', needs: 'login' })) return;
    const text = chatText.trim();
    if (!text) return;
    setChatText('');
    try {
      await live.sendChat(text);
    } catch (err) {
      setChatText((cur) => cur || text); // don't lose what they typed
      toast({ text: friendlyError(err), tone: 'bad' });
    }
  };

  // A fresh tab (opened from a shared link or a notification) has nowhere to go "back" to.
  const goBack = () => (location.key !== 'default' ? nav(-1) : nav('/', { replace: true }));

  // ---- derived view state
  const detailsLot = detailsId ? (lots.find((l) => l.id === detailsId) ?? null) : null;
  const upcoming = lots.filter(isUpcomingAuction).sort((a, b) => a.position - b.position);
  const nextUp = upcoming[0] ?? null;
  const customLot = customFor && lot?.lotId === customFor ? lot : null;

  let bidLabel: string;
  if (!lot) bidLabel = 'Bid';
  else if (sessionUnreachable) bidLabel = 'Reconnecting…';
  else if (!me) bidLabel = `Log in to bid ${rupees(lot.minNextBid)}`;
  else if (topIsMe) bidLabel = 'You’re winning';
  else if (!live.connected) bidLabel = rateLimited ? `Reconnecting in ${penalty.secondsLeft} s` : live.everJoined ? 'Reconnecting…' : 'Connecting…';
  else if (closing) bidLabel = 'Closing…';
  else bidLabel = `Bid ${rupees(lot.minNextBid)}`;
  /** "+₹79 shipping once" under the amount until shipping for this show is paid (wave 2 C). */
  const shipNote = !!lot && !isHost && !topIsMe && shippingDue > 0 && !sessionUnreachable && (!me || canBid) ? `+${rupees(shippingDue)} shipping once` : null;
  const bidDisabled = !lot || isHost || sessionUnreachable || (!!me && !canBid);
  const customDisabled = !lot || isHost || sessionUnreachable || (!!me && !canBid);

  return (
    <div className="fixed inset-0 mx-auto max-w-lg overflow-hidden bg-black">
      <VideoStage showId={show.id} isHost={false} category={show.category} />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/60 via-transparent to-black/90" />

      {/* top: header and notices, stacked so they never overlap */}
      <div className="absolute inset-x-0 top-0 z-10 space-y-2 px-3 pt-[max(env(safe-area-inset-top),0.75rem)]">
        <div className="flex items-center gap-2">
          <button type="button" onClick={goBack} className="tap-44 relative flex size-9 shrink-0 items-center justify-center rounded-full bg-black/40 backdrop-blur" aria-label="Back">
            ←
          </button>
          <Link to={`/s/${show.sellerId}`} className="flex min-w-0 items-center gap-2 rounded-full bg-black/40 py-1 pl-1 pr-3 backdrop-blur">
            <Avatar name={show.storeName} size={30} />
            <span className="min-w-0 leading-tight">
              <span className="block truncate text-sm font-bold">{show.storeName}</span>
              <span className="block text-[11px] text-white/70">★ {rating(show.ratingSum, show.ratingCount)}</span>
            </span>
          </Link>
          {!isHost && (
            <button
              type="button"
              onClick={toggleFollow}
              disabled={followBusy}
              aria-pressed={following}
              className={`tap-44 relative shrink-0 rounded-full px-3 py-1.5 text-xs font-bold disabled:opacity-60 ${following ? 'bg-white/15' : 'bg-brand-strong'}`}
            >
              {following ? 'Following' : 'Follow'}
            </button>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <ShareButton title={show.title} text={`${show.storeName} is live on Boli: ${show.title}`} url={`/show/${show.id}`} label="Share this show" />
            <span className="flex items-center gap-1 rounded-full bg-bad-strong px-2 py-1 text-[11px] font-bold" aria-label={`Live, ${live.viewers} watching`}>
              <span className="size-1.5 animate-pulse rounded-full bg-white" aria-hidden="true" />
              <span aria-hidden="true">LIVE {live.viewers}</span>
            </span>
            {!isHost && (
              <button
                type="button"
                onClick={() => setMenuOpen(true)}
                aria-label="More options"
                aria-haspopup="dialog"
                className="tap-44 relative flex size-9 shrink-0 items-center justify-center rounded-full bg-black/40 text-lg font-black leading-none backdrop-blur"
              >
                ⋯
              </button>
            )}
          </div>
        </div>
        {(showOffline || rateLimited) && (
          <div role="status" className="rounded-xl bg-bad-strong/90 px-3 py-2 text-center text-sm font-semibold">
            {rateLimited ? (
              <>
                {/* The countdown ticks every second: screen readers hear the whole wait once instead. */}
                <span aria-hidden="true">{penalty.text}</span>
                <span className="sr-only">{penalty.announce}</span>
              </>
            ) : live.everJoined ? (
              'Reconnecting… bids are paused'
            ) : (
              'Connecting to the show…'
            )}
          </div>
        )}
        {live.pinned && (
          <div className="rounded-xl bg-black/50 px-3 py-2 text-sm backdrop-blur [overflow-wrap:anywhere]">
            <span aria-hidden="true">📌 </span>
            <span className="sr-only">Pinned by the seller: </span>
            {live.pinned}
          </div>
        )}
      </div>

      {/* bottom stack */}
      <div className="safe-bottom absolute inset-x-0 bottom-0 z-10 space-y-2 px-3">
        <LiveReactions subscribe={live.onReactions} onSend={live.sendReaction} canSend={!!me && live.connected} />
        {banner && (
          <div className="animate-pop mx-auto w-fit max-w-full truncate rounded-full bg-white px-4 py-2 text-sm font-black text-black" aria-hidden="true">
            {banner}
          </div>
        )}
        {outbid && lot && outbid === lot.lotId && !topIsMe && (
          <div className="animate-pop mx-auto w-fit max-w-full rounded-full bg-bad-strong px-4 py-2 text-sm font-black text-white" aria-hidden="true">
            Outbid! Bid {rupees(lot.minNextBid)} to get back on top
          </div>
        )}

        <ChatFeed messages={live.chat} meId={me?.id} />

        {lot ? (
          <LotCard
            lot={lot}
            category={show.category}
            topIsMe={topIsMe}
            meHandle={me?.handle}
            outbid={outbid === lot.lotId && !topIsMe}
            extended={extended}
            myMax={myMax}
            canSetMax={!!me && !isHost && live.connected}
            limitNote={limitNote}
            onDetails={() => setDetailsId(lot.lotId)}
            onAutoBid={() => openAutoBid(autoTargetForLive(lot))}
          />
        ) : live.everJoined && nextUp ? (
          <UpNextCard
            lot={nextUp}
            category={show.category}
            more={upcoming.length - 1}
            saved={saved(nextUp)}
            canSave={!isHost}
            onSaved={(v) => onSaved(nextUp.id, v)}
            onDetails={() => setDetailsId(nextUp.id)}
            onGuestSave={
              me || authLoading
                ? undefined
                : () => void ensureBuyer({ kind: 'action', label: 'save this item', needs: 'login', resume: () => void saveLot(nextUp) })
            }
          />
        ) : (
          <div className="rounded-2xl border border-white/10 bg-black/60 p-3 text-center text-sm text-white/70 backdrop-blur">
            {live.everJoined ? '⏳ Waiting for the next item…' : 'Connecting to the show…'}
          </div>
        )}

        {flash && (
          <div role="status" className="text-center text-xs font-bold text-gold">
            {flash}
          </div>
        )}

        {isHost ? (
          <Link to={`/seller/shows/${show.id}/studio`} className="block rounded-xl bg-brand-strong py-3 text-center font-bold">
            Open your Studio
          </Link>
        ) : (
          <div className="flex gap-2">
            <Button
              variant="secondary"
              className="shrink-0 bg-black/50 px-3"
              onClick={() => setItemsOpen(true)}
              aria-label={`Items and Buy Now${bundle.itemCount ? `, ${plural(bundle.itemCount, 'item')} in your order` : ''}`}
            >
              <span aria-hidden="true">📋</span> Items
              {bundle.itemCount > 0 && (
                <span className="rounded-full bg-good px-1.5 text-xs font-bold text-black" aria-hidden="true">
                  {bundle.itemCount}
                </span>
              )}
            </Button>
            <Button variant="secondary" className="shrink-0 bg-black/50 px-3" disabled={customDisabled} onClick={openCustom}>
              Custom
            </Button>
            <Button
              className={`min-w-0 flex-1 ${shipNote ? 'flex-col gap-0! leading-tight' : 'truncate'} ${outbid && lot && outbid === lot.lotId && !topIsMe ? 'animate-pulse ring-2 ring-bad' : ''}`}
              size="lg"
              variant={topIsMe ? 'good' : 'primary'}
              disabled={bidDisabled}
              loading={bidding || (authLoading && !!lot)}
              aria-describedby={shipNote ? shipNoteId : undefined}
              onPointerDown={onBidPointerDown}
              onClick={onBidTap}
            >
              {shipNote ? (
                <>
                  <span className="max-w-full truncate">{bidLabel}</span>
                  <span className="max-w-full truncate text-[11px] font-semibold opacity-90" aria-hidden="true">
                    {shipNote}
                  </span>
                </>
              ) : (
                bidLabel
              )}
            </Button>
            {shipNote && (
              <span id={shipNoteId} className="sr-only">
                {shipNote}
              </span>
            )}
          </div>
        )}

        <form className="flex gap-2" onSubmit={sendChat}>
          <input
            value={chatText}
            onChange={(e) => setChatText(e.target.value)}
            maxLength={200}
            enterKeyHint="send"
            placeholder="Say something…"
            aria-label="Chat message"
            className="min-w-0 flex-1 rounded-full border border-white/10 bg-black/50 px-4 py-2.5 text-sm outline-none backdrop-blur placeholder:text-white/50"
          />
          <button type="submit" className="shrink-0 rounded-full bg-white/15 px-4 text-sm font-bold">
            Send
          </button>
        </form>
        <div className="flex flex-wrap items-center justify-center gap-x-1.5 pb-1 text-center text-[11px] text-white/55">
          {me && wallet && !isHost && (
            <>
              <span className="font-semibold text-white/80">{rupees(wallet.available)} available</span>
              <button type="button" className="font-bold text-brand underline" onClick={() => openTopUp(0)}>
                Top up
              </button>
              <span aria-hidden="true">·</span>
            </>
          )}
          {me && !isHost && shippingCovered && bundle.itemCount > 0 ? (
            <button type="button" onClick={() => setItemsOpen(true)} className="rounded-full bg-good/15 px-2 py-0.5 text-xs font-bold text-good">
              Shipping paid ✓ · {plural(bundle.itemCount, 'item')}
            </button>
          ) : (
            <span>Shipping {rupees(show.shippingFeePaise)} once per show</span>
          )}
          <span>· Bids are binding</span>
        </div>
      </div>

      {won && (
        <div role="status" onClick={() => setWon(null)} className="absolute inset-0 z-40 flex cursor-pointer items-center justify-center bg-black/70 px-6">
          <div className="animate-pop text-center">
            <div className="text-7xl" aria-hidden="true">🏆</div>
            <div className="mt-3 text-3xl font-black">You won!</div>
            <div className="mt-1 text-lg">{won.title}</div>
            <div className="mt-1 text-2xl font-black text-gold">{rupees(won.price)}</div>
            <div className="mt-2 text-sm text-white/70">
              {won.shipping > 0 ? `+ ${rupees(won.shipping)} shipping (once for this show) · ` : 'Shipping already paid · '}Paid from your wallet · ships after the show
            </div>
            <div className="mt-4 text-xs text-white/50">Tap anywhere to keep bidding</div>
          </div>
        </div>
      )}

      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {said}
      </div>

      <CustomBidSheet
        open={!!customLot}
        lot={customLot}
        category={show.category}
        meId={me?.id}
        limit={limit}
        shippingDue={shippingDue}
        busy={bidding}
        onClose={() => setCustomFor(null)}
        onBid={(lotId, paise) => {
          setCustomFor(null);
          void placeBid(lotId, paise);
        }}
        onUseAsMax={(lotId, paise) => {
          setCustomFor(null);
          const st = activeRef.current;
          if (st && st.lotId === lotId) {
            setAutoTarget(autoTargetForLive(st));
            void saveAutoBid(lotId, paise);
          }
        }}
      />
      <ItemsSheet
        open={itemsOpen}
        onClose={() => setItemsOpen(false)}
        title={show.title}
        category={show.category}
        lots={lots}
        meHandle={me?.handle}
        isHost={isHost}
        connected={live.connected}
        shippingFeePaise={show.shippingFeePaise}
        shippingCovered={shippingCovered}
        availablePaise={wallet?.available}
        saved={saved}
        onSavedChange={onSaved}
        onDetails={setDetailsId}
        onBuy={buy}
        onNeedLogin={me ? undefined : () => void ensureBuyer({ kind: 'action', label: 'buy', needs: 'login' })}
      />
      <LotDetailsSheet
        open={!!detailsLot || (!!detailsId && lot?.lotId === detailsId)}
        lot={detailsLot ?? (lot && detailsId === lot.lotId ? liveAsShowLot(lot) : null)}
        liveLot={lot}
        category={show.category}
        showStatus={show.status}
        meHandle={me?.handle}
        isHost={isHost}
        saved={detailsLot ? saved(detailsLot) : false}
        onSavedChange={detailsLot ? (v) => onSaved(detailsLot.id, v) : undefined}
        myMax={detailsId ? live.autoBids[detailsId] : undefined}
        onAutoBid={() => {
          const target = detailsId && lot?.lotId === detailsId ? autoTargetForLive(lot) : detailsLot;
          if (!target) return;
          setDetailsId(null);
          openAutoBid('lotId' in target ? target : { lotId: target.id, title: target.title, imageUrl: target.imageUrl, startPricePaise: target.startPricePaise });
        }}
        onBuy={() => {
          setDetailsId(null);
          setItemsOpen(true);
        }}
        onClose={() => setDetailsId(null)}
      />
      <AutoBidSheet
        open={!!autoTarget}
        target={autoTarget}
        liveLot={lot}
        category={show.category}
        meId={me?.id}
        currentMax={autoTarget ? live.autoBids[autoTarget.lotId] : undefined}
        limit={limit}
        shippingDue={shippingDue}
        availablePaise={wallet?.available}
        busy={autoBusy}
        onClose={() => setAutoTarget(null)}
        onSave={saveAutoBid}
        onClear={clearAutoBid}
        onTopUp={(short) => openTopUp(short, `Add ${rupees(short)} so auto-bid can reach your max.`)}
      />
      <TopUpSheet
        open={!!topUp}
        shortfallPaise={topUp?.shortfall ?? 0}
        reason={topUp?.reason}
        lot={lot}
        category={show.category}
        meId={me?.id}
        onClose={() => setTopUp(null)}
      />
      <ConfirmSheet
        open={!!jump}
        title={jump ? `Bid ${rupees(jump.amount)}?` : ''}
        tone="danger"
        confirmLabel={jump ? `Yes, bid ${rupees(jump.amount)}` : 'Bid'}
        body={
          jump && (
            <p>
              The next bid jumped from {rupees(jump.from)} to {rupees(jump.amount)} a moment ago. Bids are binding.
            </p>
          )
        }
        onClose={() => setJump(null)}
        onConfirm={async () => {
          if (!jump) return;
          const j = jump;
          setJump(null);
          await placeBid(j.lotId, j.amount);
        }}
      />
      {ready && (
        <BidReadySheet
          key={ready.key}
          open
          intent={ready.intent}
          initial={ready.initial}
          lot={lot}
          category={show.category}
          connected={live.connected}
          isHost={isHost}
          onBid={readyBid}
          onClose={() => setReady(null)}
        />
      )}
      <RoomMenu open={menuOpen} onClose={() => setMenuOpen(false)} onReport={openReport} />
      <ReportSheet
        open={reportOpen}
        showId={show.id}
        onClose={() => setReportOpen(false)}
        onSent={() => {
          setReportOpen(false);
          toast({ text: 'Thanks for telling us. Our team will look into this show.', tone: 'good' });
        }}
      />
      <style>{OUTBID_STYLE}</style>
    </div>
  );
}

/** The running lot as a list entry, for a quick lot that isn't in the fetched list yet. */
function liveAsShowLot(st: LotState): ShowLot {
  return {
    id: st.lotId,
    position: 0,
    title: st.title,
    description: null,
    condition: st.condition,
    imageUrl: st.imageUrl,
    type: st.type,
    startPricePaise: st.startPrice,
    buyNowPricePaise: null,
    quantity: 1,
    quantitySold: 0,
    timerSeconds: st.timerSeconds,
    status: 'live',
    finalPricePaise: null,
    bidCount: st.bidCount,
    winnerHandle: null,
  };
}

function LotCard({
  lot,
  category,
  topIsMe,
  meHandle,
  outbid,
  extended,
  myMax,
  canSetMax,
  limitNote,
  onDetails,
  onAutoBid,
}: {
  lot: LotState;
  category?: string;
  topIsMe: boolean;
  meHandle?: string;
  outbid: boolean;
  extended: number | null;
  myMax?: number;
  canSetMax: boolean;
  /** Set after a BID_LIMIT on this lot: how far the exposure limit lets this buyer go. */
  limitNote: string | null;
  onDetails: () => void;
  onAutoBid: () => void;
}) {
  const sd = lot.type === 'sudden_death';
  const maxBeaten = myMax !== undefined && !topIsMe && myMax < lot.minNextBid;
  return (
    <div
      className={`rounded-2xl border bg-black/60 p-3 backdrop-blur transition-colors ${outbid ? 'border-bad' : topIsMe ? 'border-good/60' : 'border-white/10'}`}
    >
      <div className="flex items-center gap-3">
        <button type="button" onClick={onDetails} className="shrink-0 rounded-xl" aria-label={`Details and photos: ${lot.title}`}>
          <Thumb src={lot.imageUrl} title={lot.title} category={category} className="size-14 rounded-xl" />
        </button>
        <div className="min-w-0 flex-1">
          <button type="button" onClick={onDetails} className="flex w-full min-w-0 items-center gap-1.5 text-left">
            <span className="truncate font-bold">{lot.title}</span>
            {sd && <Badge tone="bad">Sudden death</Badge>}
          </button>
          <div className="truncate text-xs text-white/60">{lot.condition}</div>
          {sd && <div className="truncate text-[11px] font-semibold text-bad">No extra time: top bid at 0 wins</div>}
          <div className="mt-0.5 flex items-baseline gap-2">
            {/* Outbid: the price pulses red (wave 2 H); otherwise it bumps on every new bid. */}
            <span key={`${lot.price}:${outbid}`} className={`text-xl font-black ${outbid ? 'boli-outbid' : 'animate-bump text-gold'}`}>
              {rupees(lot.price)}
            </span>
            <span className="truncate text-xs text-white/70">
              {lot.highBidder ? (topIsMe ? '🟢 You’re winning' : `@${lot.highBidder.handle}`) : 'No bids yet'}
              {lot.bidCount > 0 && ` · ${lot.bidCount} bid${lot.bidCount === 1 ? '' : 's'}`}
            </span>
          </div>
        </div>
        <div className="relative shrink-0">
          <Countdown endsAt={lot.endsAt} total={lot.timerSeconds} />
          {extended !== null && (
            <span className="animate-pop absolute -right-1 -top-1 rounded-full bg-gold px-1.5 text-[11px] font-black text-black" aria-hidden="true">
              +{extended}s
            </span>
          )}
        </div>
      </div>
      {limitNote && <div className="mt-1.5 truncate text-[11px] font-semibold text-gold">{limitNote}</div>}
      {((lot.recentBids?.length ?? 0) > 0 || myMax !== undefined || canSetMax) && (
        <div className="mt-2 flex items-center gap-2">
          <BidTicker bids={lot.recentBids} meHandle={meHandle} className="flex-1" />
          {!(lot.recentBids?.length ?? 0) && <span className="min-w-0 flex-1" />}
          {myMax !== undefined ? (
            <button
              type="button"
              onClick={onAutoBid}
              className={`tap-44 relative shrink-0 rounded-full px-2.5 py-1 text-xs font-bold ${maxBeaten ? 'bg-bad/20 text-bad' : 'bg-gold/15 text-gold'}`}
            >
              {maxBeaten ? `Max ${rupees(myMax)} beaten · raise` : `⚡ Auto up to ${rupees(myMax)}`}
            </button>
          ) : (
            canSetMax && (
              <button type="button" onClick={onAutoBid} className="tap-44 relative shrink-0 rounded-full bg-white/10 px-2.5 py-1 text-xs font-bold">
                + Max bid
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}
