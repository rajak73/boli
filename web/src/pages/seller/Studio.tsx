// The seller's control room while live. Phone-first: the camera and the current lot stay pinned at
// the top, chat runs over the video, the run sheet lives in a drawer, and "Start next" sits under the
// thumb. Only the middle panel scrolls, so new chat or bids never move the page.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { Countdown } from '../../components/Countdown';
import { LazyVideoStage as VideoStage } from '../../components/LazyVideoStage';
import type { LotInput } from '../../components/LotForm';
import { LotEditSheet, RelistSheet } from '../../components/seller/LotSheets';
import { cleanRupeeInput, MAX_PRICE_PAISE, rupeesToPaise } from '../../components/seller/money';
import { MutedSheet } from '../../components/seller/MutedSheet';
import { QuickLotSheet, type QuickIntent, type QuickMode } from '../../components/seller/QuickLotSheet';
import { isBuyNowListed, isDone, isUpNext, lotMeta, RunSheet } from '../../components/seller/RunSheet';
import { ShowRecap, recapOf } from '../../components/seller/ShowRecap';
import { ShowSummary, summaryOf } from '../../components/seller/ShowSummary';
import { snapVideoFrame } from '../../components/seller/snap';
import { ChatOverlay, ChatPanel, type StudioChatMsg } from '../../components/seller/StudioChat';
import { recentBidsOf, type Lot, type SellerShow } from '../../components/seller/types';
import { readAutoAdvance, saveAutoAdvance, useAutoAdvance } from '../../components/seller/useAutoAdvance';
import { useConfirm } from '../../components/seller/useConfirm';
import { Badge, Button, Card, ErrorState, Input, LiveBadge, PageSpinner, Select, ShareButton, Sheet, Thumb } from '../../components/ui';
import { useToast } from '../../components/toast';
import { del, get, post } from '../../lib/api';
import { rupees } from '../../lib/format';
import { usePageTitle } from '../../lib/title';
import { useLiveShow } from '../../lib/useLiveShow';
import { useSocketPenalty } from '../../lib/useSocketPenalty';
import { usePolicyRules } from '../legal/rules';

const TIMER_CHOICES = [10, 15, 20, 30, 45, 60];

type StartedLot = NonNullable<ReturnType<typeof useLiveShow>['activeLot']>;

/** Per device: is this the camera, or only the control console (e.g. a laptop beside a phone)? */
const cameraKey = (showId: string) => `boli.studio.camera.${showId}`;
function readCameraHere(showId: string | undefined): boolean {
  if (!showId) return true;
  try {
    return localStorage.getItem(cameraKey(showId)) !== 'elsewhere';
  } catch {
    return true;
  }
}
function saveCameraHere(showId: string, here: boolean) {
  try {
    if (here) localStorage.removeItem(cameraKey(showId));
    else localStorage.setItem(cameraKey(showId), 'elsewhere');
  } catch {
    /* private mode: the choice lasts for this visit */
  }
}

/**
 * The typed start-price override: null when empty (use the lot's own price), paise when valid,
 * or an error message.
 */
export function startPriceOverride(v: string): { paise: number | null; error: string | null } {
  if (!v.trim()) return { paise: null, error: null };
  const p = rupeesToPaise(v);
  if (p === null) return { paise: null, error: 'Enter the start price in rupees' };
  if (p < 100) return { paise: null, error: 'The start price must be at least ₹1' };
  if (p > MAX_PRICE_PAISE) return { paise: null, error: `The start price can be at most ${rupees(MAX_PRICE_PAISE)}` };
  return { paise: p, error: null };
}

function Elapsed({ since }: { since: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 1000));
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return <span className="font-mono">{hh}:{mm}:{ss}</span>;
}

export function Studio() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const live = useLiveShow(id);
  /** Refused for a while after flooding the server with events (round 5). */
  const penalty = useSocketPenalty();
  /** The dispatch deadline the server enforces (SHIP_WITHIN_HOURS is configurable). */
  const shipWithin = usePolicyRules().shipWithinHours;
  const { ask, sheet: confirmSheet } = useConfirm();
  const [show, setShow] = useState<SellerShow | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  // Start overrides are opt-in and apply to one start only: by default each lot runs with its own timer/type.
  const [timer, setTimer] = useState('');
  const [sudden, setSudden] = useState(false);
  const [startPrice, setStartPrice] = useState('');
  const [autoAdvance, setAutoAdvance] = useState(readAutoAdvance);
  const [busy, setBusy] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [mutedOpen, setMutedOpen] = useState(false);
  /** Bumps after each mute so an open muted list reloads. */
  const [mutes, setMutes] = useState(0);
  const [editLot, setEditLot] = useState<Lot | null>(null);
  const [relistLot, setRelistLot] = useState<Lot | null>(null);
  const [pin, setPin] = useState('');
  const [cameraHere, setCameraHere] = useState(() => readCameraHere(id));
  const pinDirty = useRef(false);
  const stageRef = useRef<HTMLDivElement>(null);
  /** The latest start-next action, for the auto-advance timer (defined after the loading guard). */
  const fireNext = useRef<() => void>(() => undefined);
  usePageTitle(show ? `Studio: ${show.title}` : 'Studio');

  const load = useCallback(async () => {
    try {
      const s = await get<SellerShow>(`/seller/shows/${id}`);
      setShow(s);
      setLoadError(null);
      setStale(false);
      if (!pinDirty.current) setPin(s.pinnedMessage ?? '');
    } catch (e: any) {
      // Keep the Studio on screen if a refresh fails mid-show; only an empty page shows the error.
      setLoadError(e.message);
      setStale(true);
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load, live.lotsVersion]);

  const showLive = (live.status ?? show?.status) === 'live';
  const runningNow = !!(live.activeLot ?? (live.connected ? null : (show?.activeLot ?? null)));
  const auto = useAutoAdvance({
    enabled: autoAdvance,
    live: showLive,
    result: live.lastResult,
    running: runningNow,
    hasNext: !!show?.lots.some(isUpNext),
    onFire: () => fireNext.current(),
  });

  /** Runs one action: one at a time, error toast, and a refresh either way (state may have moved). */
  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast({ text: ok, tone: 'good' });
      return true;
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
      return false;
    } finally {
      setBusy(null);
      load();
    }
  };

  if (!show) {
    return loadError ? <ErrorState title="Couldn’t open the Studio" body={loadError} onRetry={load} /> : <PageSpinner />;
  }

  const status = live.status ?? show.status;
  const lots = show.lots;
  // The socket is the live source of truth; while it's down, fall back to the REST snapshot.
  const lot = live.activeLot ?? (live.connected ? null : ((show.activeLot as typeof live.activeLot) ?? null));
  const upNext = lots.filter(isUpNext);
  const nextLot = upNext[0] ?? null;
  const buyNow = lots.filter(isBuyNowListed);
  const doneCount = lots.filter(isDone).length;
  const auctionCount = lots.filter((l) => l.type !== 'buy_now' && !['cancelled', 'withdrawn'].includes(l.status)).length;
  const canEditLots = status === 'live' || status === 'scheduled';
  const quickMode: QuickMode = status !== 'live' ? 'prelive' : lot ? 'running' : 'idle';

  const price = startPriceOverride(startPrice);
  const startOpts = () => {
    if (price.error) throw new Error(price.error);
    return {
      ...(timer ? { timerSeconds: Number(timer) } : {}),
      ...(sudden ? { type: 'sudden_death' as const } : {}),
      ...(price.paise !== null ? { startPricePaise: price.paise } : {}),
    };
  };
  const resetOverrides = () => {
    setTimer('');
    setSudden(false);
    setStartPrice('');
  };
  /** Shows a just-started lot right away from the REST reply, even if the socket event is late. */
  const showStarted = (st: unknown) => {
    const s = st as StartedLot | null;
    if (s && typeof s.lotId === 'string' && typeof s.endsAt === 'number') live.applyLotState(s);
  };
  const startNext = () => {
    auto.cancel();
    if (busy === 'start-next') return Promise.resolve(false);
    return run('start-next', async () => {
      const expected = nextLot;
      const st = await post<StartedLot | null>(`/seller/shows/${show.id}/start-next`, startOpts());
      resetOverrides();
      showStarted(st);
      if (expected && st?.lotId && st.lotId !== expected.id) {
        toast({ text: `Started ${st.title ?? 'a different item'}: the run sheet changed on another device`, tone: 'info' });
      }
    });
  };
  fireNext.current = () => void startNext();
  const startLot = (l: Lot) => {
    auto.cancel();
    return run(`start-${l.id}`, async () => {
      showStarted(await post(`/seller/lots/${l.id}/start`, startOpts()));
      resetOverrides();
      setDrawer(false);
    });
  };
  /** Pulls a lot nobody has bid on yet back to the top of Up next (a mis-tap, the wrong item in hand). */
  const undoStart = (l: StartedLot) =>
    run('undo', () => post(`/seller/lots/${l.lotId}/undo-start`), `${l.title} is back in Up next`);
  const toggleAutoAdvance = () => {
    const on = !autoAdvance;
    setAutoAdvance(on);
    saveAutoAdvance(on);
    if (!on) auto.cancel();
  };

  /** Moves a just-added lot to the top of Up next (so "Start next" picks it). */
  const moveToFront = async (newId: string) => {
    try {
      const fresh = await get<SellerShow>(`/seller/shows/${show.id}`);
      const ids = fresh.lots.filter((l) => l.status !== 'cancelled' && l.id !== newId).map((l) => l.id);
      const first = fresh.lots.find((l) => isUpNext(l) && l.id !== newId);
      const at = first ? ids.indexOf(first.id) : -1;
      ids.splice(at < 0 ? ids.length : at, 0, newId);
      await post(`/seller/shows/${show.id}/reorder`, { lotIds: ids });
      return true;
    } catch {
      return false;
    }
  };

  const submitQuick = async (input: LotInput, intent: QuickIntent) => {
    try {
      if (intent === 'start') {
        const r = await post<{ id: string; activeLot?: unknown }>(`/seller/shows/${show.id}/lots`, { ...input, startNow: true });
        showStarted(r?.activeLot);
        toast({ text: `${input.title} is up for auction`, tone: 'good' });
      } else {
        const created = await post<{ id: string }>(`/seller/shows/${show.id}/lots`, input);
        if (intent === 'next') {
          const first = await moveToFront(created.id);
          toast({ text: first ? `${input.title} is next up` : `${input.title} was added to the end of Up next`, tone: 'good' });
        } else {
          toast({ text: `${input.title} added to the run sheet`, tone: 'good' });
        }
      }
      setQuickOpen(false);
      return true;
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
      return false;
    } finally {
      load();
    }
  };

  const askMute = (m: StudioChatMsg) => {
    if (!m.user) return;
    const who = m.user;
    ask({
      title: `Mute @${who.handle}?`,
      body: 'They can’t chat in this show until you unmute them (Chat › Muted).',
      confirmLabel: 'Mute',
      tone: 'danger',
      run: async () => {
        if (await run('mute', () => post(`/seller/shows/${show.id}/mute`, { userId: who.id }), `@${who.handle} muted`)) setMutes((n) => n + 1);
      },
    });
  };
  const askRemove = (l: Lot) =>
    ask({
      title: `Remove ${l.title}?`,
      body: 'It comes off the run sheet. You can add it again later.',
      confirmLabel: 'Remove',
      tone: 'danger',
      run: () => run(`del-${l.id}`, () => del(`/seller/lots/${l.id}`), 'Item removed'),
    });
  const askWithdraw = (l: Lot) =>
    ask({
      title: `Withdraw ${l.title}?`,
      body: l.quantitySold > 0 ? `The ${l.quantitySold} already sold stay valid. Nobody else can buy it.` : 'Buyers can no longer buy it in this show.',
      confirmLabel: 'Withdraw',
      tone: 'danger',
      run: () => run(`del-${l.id}`, () => del(`/seller/lots/${l.id}`), 'Listing withdrawn'),
    });
  const askGoLive = () =>
    ask({
      title: 'Go live now?',
      body: 'Your camera and microphone start broadcasting to everyone, and your followers get a notification.',
      confirmLabel: '🔴 Go live',
      tone: 'danger',
      run: () => run('live', () => post(`/seller/shows/${show.id}/go-live`), 'You are live! 🎉'),
    });
  const chooseCamera = (here: boolean) => {
    if (here === cameraHere) return;
    const apply = () => {
      setCameraHere(here);
      saveCameraHere(show.id, here);
    };
    if (here || status !== 'live') return apply();
    ask({
      title: 'Stop the camera on this device?',
      body: 'Use this when another phone is your camera. Viewers then see that device; if nothing else is streaming they see a waiting screen until a camera is back.',
      confirmLabel: 'Controls only',
      tone: 'danger',
      run: async () => apply(),
    });
  };
  const askEnd = () =>
    ask({
      title: 'End the show?',
      body: (
        <>
          Buyers are told to expect shipping within {shipWithin} hours.
          {upNext.length > 0 && <> {upNext.length} item{upNext.length === 1 ? '' : 's'} in Up next won’t be auctioned.</>}
        </>
      ),
      confirmLabel: 'End show',
      tone: 'danger',
      run: () => run('end', () => post(`/seller/shows/${show.id}/end`), 'Show ended'),
    });
  const lastLot = live.lastResult ? lots.find((l) => l.id === live.lastResult!.lotId) : undefined;
  const lastTitle = live.lastResult?.title ?? lastLot?.title;
  const bids = recentBidsOf(lot);
  const nextTimer = timer ? Number(timer) : nextLot?.timerSeconds;
  const nextSudden = sudden || nextLot?.type === 'sudden_death';

  return (
    <div className="fixed inset-0 flex flex-col overflow-hidden bg-ink lg:grid lg:grid-cols-[420px_1fr] lg:grid-rows-[100%]">
      {/* camera: always visible */}
      <div ref={stageRef} className="relative h-[40%] min-h-52 shrink-0 bg-black lg:h-full">
        {(status === 'live' || status === 'scheduled') && cameraHere ? (
          <VideoStage showId={show.id} isHost category={show.category} publish={status === 'live'} />
        ) : status === 'live' ? (
          // Controls only: watch the stream like a viewer (silent, so the camera phone isn't echoed).
          <VideoStage showId={show.id} isHost={false} listen={false} category={show.category} />
        ) : status === 'scheduled' ? (
          <div className="absolute inset-0 flex items-center justify-center px-8 text-center text-sm text-white/70">
            Controls only: go live from here, and start the camera on your other device.
          </div>
        ) : null}
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/60 via-transparent to-black/70" />
        <div className="absolute inset-x-0 top-0 flex items-center gap-2 p-3 pt-[max(env(safe-area-inset-top),0.75rem)]">
          <button type="button" onClick={() => nav('/seller')} className="tap-44 relative flex size-9 shrink-0 items-center justify-center rounded-full bg-black/40 backdrop-blur" aria-label="Back to dashboard">←</button>
          <div className="min-w-0 flex-1 truncate font-bold [text-shadow:0_1px_2px_rgb(0_0_0/0.8)]">{show.title}</div>
          {status === 'live' && <Badge>👁 {live.viewers}</Badge>}
          {status === 'live' && <LiveBadge />}
          {status === 'scheduled' && <Badge>🔒 Preview</Badge>}
        </div>
        {status === 'live' && (
          <div className="absolute inset-x-3 top-[calc(env(safe-area-inset-top)+3.5rem)] flex gap-3 text-xs font-semibold text-white/90 [text-shadow:0_1px_2px_rgb(0_0_0/0.9)]">
            <span>⏱ {show.startedAt ? <Elapsed since={show.startedAt} /> : '—'}</span>
            <span>💰 {rupees(show.gmv)}</span>
            <span>{doneCount}/{auctionCount} lots</span>
          </div>
        )}
        {status === 'scheduled' && (
          <div className="absolute inset-x-3 top-[calc(env(safe-area-inset-top)+3.5rem)] text-xs text-white/80 [text-shadow:0_1px_2px_rgb(0_0_0/0.9)]">Only you can see this camera until you go live.</div>
        )}
        {status === 'live' && !live.connected && (
          <div role="status" className="absolute inset-x-3 top-[calc(env(safe-area-inset-top)+6rem)] rounded-xl bg-bad/85 px-3 py-1.5 text-center text-xs font-semibold">
            {penalty ? (
              <>
                <span aria-hidden="true">{penalty.text}</span>
                <span className="sr-only">{penalty.announce}</span>
              </>
            ) : live.everJoined ? (
              'Reconnecting… bids and chat will catch up'
            ) : (
              'Connecting to your show…'
            )}
          </div>
        )}
        {status === 'live' && (
          /* flex-end: when lines overflow, the oldest are cut at the top, never the newest at the bottom */
          <div className="absolute inset-x-3 bottom-2 flex max-h-[45%] flex-col justify-end overflow-hidden">
            <ChatOverlay chat={live.chat} hostId={show.sellerId} onPick={askMute} />
          </div>
        )}
      </div>

      {/* controls */}
      <div className="flex min-h-0 flex-1 flex-col lg:h-full">
        {status === 'live' && (
          <div className="shrink-0 border-b border-line bg-panel px-3 py-2.5">
            {lot ? (
              <div className="flex items-center gap-3">
                <Thumb src={lot.imageUrl} title={lot.title} category={show.category} className="size-14 shrink-0 rounded-xl" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-bold">{lot.title}</span>
                    {lot.type === 'sudden_death' && <Badge tone="bad">SD</Badge>}
                  </div>
                  <div key={lot.price} className="animate-bump text-2xl font-black leading-tight text-gold">{rupees(lot.price)}</div>
                  <div className="truncate text-xs text-muted">{lot.highBidder ? `@${lot.highBidder.handle} leads · ${lot.bidCount} bid${lot.bidCount === 1 ? '' : 's'}` : 'No bids yet'}</div>
                </div>
                <Countdown endsAt={lot.endsAt} total={lot.timerSeconds} size={56} />
              </div>
            ) : (
              <div className="flex min-h-14 items-center gap-2 text-sm">
                <div className="min-w-0 flex-1">
                  {live.lastResult?.result === 'sold' ? (
                    <span className="text-gold">SOLD{lastTitle ? ` ${lastTitle}` : ''} to @{live.lastResult.winner?.handle} for {rupees(live.lastResult.price)} 🎉</span>
                  ) : live.lastResult?.result === 'unsold' ? (
                    <span className="text-muted">{lastTitle ?? 'Last item'} passed with no bids.</span>
                  ) : live.lastResult?.result === 'withdrawn' ? (
                    <span className="text-muted">You pulled {lastTitle ?? 'the last item'} back to Up next.</span>
                  ) : live.lastResult?.result === 'cancelled' ? (
                    <span className="text-muted">Last auction was cancelled.</span>
                  ) : (
                    <span className="text-muted">No auction running.{nextLot ? ` Next up: ${nextLot.title}` : ''}</span>
                  )}
                </div>
                {live.lastResult?.result === 'unsold' && lastLot?.status === 'unsold' && (
                  <Button size="sm" variant="secondary" onClick={() => setRelistLot(lastLot)}>↻ Relist</Button>
                )}
              </div>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 [overflow-anchor:none]">
          {stale && (
            <button type="button" onClick={load} className="w-full rounded-xl bg-bad/15 px-3 py-2 text-left text-xs text-bad">
              Couldn’t refresh the run sheet. Tap to retry.
            </button>
          )}

          {(status === 'live' || status === 'scheduled') && (
            <div className="space-y-1">
              <div className="grid grid-cols-2 gap-1 rounded-xl bg-panel p-1" role="group" aria-label="This device">
                {([
                  [true, '📷 Camera on this device'],
                  [false, '🎛 Controls only'],
                ] as const).map(([here, label]) => (
                  <button key={label} type="button" aria-pressed={cameraHere === here} onClick={() => chooseCamera(here)}
                    className={`rounded-lg px-2 py-2 text-xs font-bold ${cameraHere === here ? 'bg-white text-black' : 'text-muted'}`}>
                    {label}
                  </button>
                ))}
              </div>
              {!cameraHere && <p className="text-[11px] text-muted">This device doesn’t broadcast. Open the Studio on your camera phone and keep “Camera on this device” there.</p>}
            </div>
          )}

          {status === 'scheduled' && (
            <Card className="space-y-3 p-4">
              <div className="text-lg font-bold">Ready to go live?</div>
              <ul className="space-y-1 text-sm text-muted">
                <li>{upNext.length > 0 ? '✅' : '⚠️'} {upNext.length} auction item{upNext.length === 1 ? '' : 's'} in the run sheet</li>
                <li>✅ Followers get a notification when you go live</li>
                <li>💡 Good light, items within arm’s reach, stable internet</li>
              </ul>
              <div className="flex gap-2">
                <Link to={`/seller/shows/${show.id}`} className="flex-1 rounded-xl border border-line py-2.5 text-center text-sm font-semibold">Edit run sheet</Link>
                <Button variant="secondary" className="flex-1" size="sm" onClick={() => setQuickOpen(true)}>+ Add item</Button>
              </div>
              <ShareButton variant="button" className="w-full" label="Share show link" title={show.title} text={`Join my live auction “${show.title}” on Boli`} url={`/show/${show.id}`} />
            </Card>
          )}

          {status === 'ended' && (
            <Card className="p-5 text-center">
              <div className="text-4xl">🎉</div>
              <div className="mt-2 text-xl font-black">Show ended · {rupees(show.gmv)} sold</div>
              <p className="mt-1 text-sm text-muted">
                {show.stoppedByAdmin ? 'This show was stopped by Boli Trust & Safety.' : `${show.buyers} buyer${show.buyers === 1 ? '' : 's'}. Pack and ship within ${shipWithin} hours.`}
              </p>
              {recapOf(show) ? (
                <ShowRecap recap={recapOf(show)!} className="mt-4 text-left" />
              ) : (
                <Link to={`/seller/shows/${show.id}`} className="mt-3 block text-sm text-brand">See your show recap ›</Link>
              )}
              {summaryOf(show) && <ShowSummary summary={summaryOf(show)!} className="mt-4 text-left" />}
              <div className="mt-4 grid gap-2">
                <Button className="w-full" onClick={() => nav(`/seller/orders?showId=${show.id}`)}>Go to orders</Button>
                <Link to={`/seller/orders/print?showId=${show.id}`} className="rounded-xl border border-line py-2.5 text-sm font-semibold">🖨 Print packing slips</Link>
              </div>
            </Card>
          )}

          {status === 'cancelled' && (
            <Card className="p-5 text-center">
              <div className="text-lg font-bold">This show was cancelled</div>
              <Button className="mt-4 w-full" variant="secondary" onClick={() => nav('/seller')}>Back to dashboard</Button>
            </Card>
          )}

          {status === 'live' && (
            <>
              {lot && (
                <div>
                  <h3 className="mb-1.5 text-sm font-bold">Bids</h3>
                  {bids.length === 0 ? (
                    <p className="text-sm text-muted">No bids yet. Call out the starting price!</p>
                  ) : (
                    <ol className="space-y-1" aria-label="Bid history">
                      {bids.map((b, i) => (
                        <li key={`${b.handle}-${b.amount}-${i}`} className={`flex items-center justify-between rounded-lg px-3 py-1.5 text-sm ${i === 0 ? 'bg-gold/15 font-bold' : 'bg-panel'}`}>
                          <span className="truncate">@{b.handle}{b.auto && <span className="ml-1.5 text-[10px] font-semibold uppercase text-muted">max bid</span>}</span>
                          <span className={i === 0 ? 'text-gold' : ''}>{rupees(b.amount)}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <Select aria-label="Timer for the next lot" value={timer} onChange={(e) => setTimer(e.target.value)} className="min-w-0 flex-1 py-2.5 text-sm">
                    <option value="">⏱ Each lot’s own timer</option>
                    {TIMER_CHOICES.map((s) => <option key={s} value={s}>⏱ {s}s for the next lot</option>)}
                  </Select>
                  <button type="button" aria-pressed={sudden} onClick={() => setSudden((v) => !v)}
                    className={`shrink-0 rounded-xl border px-3 py-2.5 text-sm font-bold ${sudden ? 'border-bad bg-bad/20 text-bad' : 'border-line text-muted'}`}>
                    ⚡ Sudden death {sudden ? 'ON' : 'off'}
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-1 rounded-xl border border-line bg-panel-2 pl-3 focus-within:border-brand">
                    <span className="text-sm text-muted" aria-hidden="true">₹</span>
                    <input
                      inputMode="decimal"
                      aria-label="Start price for the next lot"
                      aria-invalid={!!price.error}
                      placeholder={nextLot ? `Start at ${rupees(nextLot.startPricePaise).slice(1)}` : 'Start price'}
                      value={startPrice}
                      onChange={(e) => setStartPrice(cleanRupeeInput(e.target.value))}
                      className="min-w-0 flex-1 bg-transparent py-2.5 pr-2 text-sm outline-none"
                    />
                  </div>
                  <button type="button" aria-pressed={autoAdvance} onClick={toggleAutoAdvance}
                    className={`shrink-0 rounded-xl border px-3 py-2.5 text-sm font-bold ${autoAdvance ? 'border-brand bg-brand-soft text-white' : 'border-line text-muted'}`}>
                    ⏭ Auto-advance {autoAdvance ? 'ON' : 'off'}
                  </button>
                </div>
                {price.error && <p className="text-xs text-bad" role="alert">{price.error}</p>}
                <p className="text-[11px] text-muted">
                  Timer, sudden death and start price apply to the next lot you start, then reset.
                  {autoAdvance && ' Auto-advance starts the next lot 5 s after each one ends; tap the countdown to stop it.'}
                </p>
                {auto.paused && <p className="text-xs font-semibold text-gold" role="status">Auto-advance is paused: the run sheet is empty. Add an item to keep going.</p>}
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <h3 className="text-sm font-bold">Up next ({upNext.length})</h3>
                  <button type="button" className="text-xs font-semibold text-brand" onClick={() => setDrawer(true)}>Full run sheet</button>
                </div>
                <div className="space-y-1.5">
                  {upNext.slice(0, 3).map((l, i) => (
                    <div key={l.id} className={`flex items-center gap-2.5 rounded-xl border p-2 ${i === 0 ? 'border-brand/60 bg-brand-soft' : 'border-line bg-panel'}`}>
                      <Thumb src={l.imageUrl} title={l.title} category={show.category} className="size-10 shrink-0 rounded-lg" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold">{l.title}</div>
                        <div className="truncate text-xs text-muted">{lotMeta(l)}</div>
                      </div>
                      <button type="button" className="flex size-11 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Edit ${l.title}`} onClick={() => setEditLot(l)}>✎</button>
                    </div>
                  ))}
                  {upNext.length === 0 && <p className="text-sm text-muted">Run sheet is empty. Use “+ Quick” to snap and sell an item.</p>}
                  {upNext.length > 3 && <button type="button" className="w-full py-1 text-center text-xs text-muted" onClick={() => setDrawer(true)}>+ {upNext.length - 3} more</button>}
                </div>
              </div>

              {buyNow.length > 0 && (
                <div>
                  <h3 className="mb-1.5 text-sm font-bold">Buy Now stock</h3>
                  <div className="space-y-1.5">
                    {buyNow.map((l) => {
                      const left = live.buyNowStock[l.id] ?? Math.max(0, l.quantity - l.quantitySold);
                      return (
                        <div key={l.id} className="flex items-center gap-2 rounded-xl bg-panel px-3 py-2 text-sm">
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-semibold">{l.title}</div>
                            <div className="text-xs text-muted">{rupees(l.buyNowPricePaise)} · {left > 0 ? `${left} left` : 'Sold out'} · {l.quantitySold} sold</div>
                          </div>
                          <button type="button" className="flex size-11 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Edit ${l.title}`} onClick={() => setEditLot(l)}>✎</button>
                          {l.status !== 'sold_out' && left > 0 && <Button size="sm" variant="secondary" onClick={() => askWithdraw(l)}>Withdraw</Button>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <form className="flex gap-2" onSubmit={(e) => {
                e.preventDefault();
                run('pin', () => post(`/seller/shows/${show.id}/pin`, { text: pin.trim() }), pin.trim() ? 'Pinned' : 'Unpinned').then((ok) => {
                  if (ok) pinDirty.current = false;
                });
              }}>
                <Input placeholder="Pin a message (e.g. Free case over ₹999)" value={pin} maxLength={200} aria-label="Pinned message"
                  onChange={(e) => {
                    pinDirty.current = true;
                    setPin(e.target.value);
                  }} />
                <Button variant="secondary" loading={busy === 'pin'} aria-label="Save pinned message">📌</Button>
              </form>

              <div className="grid grid-cols-2 gap-2 lg:grid-cols-1">
                <Button variant="secondary" className="lg:hidden" onClick={() => setChatOpen(true)}>💬 Chat ({live.chat.filter((m) => !m.system).length})</Button>
                <ShareButton variant="button" label="Share show link" title={show.title} text={`I’m live on Boli: “${show.title}”`} url={`/show/${show.id}`} />
              </div>
              <button type="button" className="w-full text-center text-xs font-semibold text-muted underline" onClick={() => setMutedOpen(true)}>
                🔇 Muted viewers
              </button>
              <Card className="hidden p-3 lg:block">
                <div className="mb-2 flex items-center justify-between text-sm font-bold"><span>Chat</span><span className="text-xs font-normal text-muted">tap a message to mute its sender</span></div>
                <ChatPanel chat={live.chat} hostId={show.sellerId} onPick={askMute} className="h-72" />
              </Card>

              <Button variant="danger" className="w-full" disabled={!!lot} loading={busy === 'end'} onClick={askEnd}>
                {lot ? 'End show (after this auction)' : 'End show'}
              </Button>
            </>
          )}
        </div>

        {/* thumb zone */}
        {status === 'live' && (
          <div className="safe-bottom flex shrink-0 gap-2 border-t border-line bg-ink/95 px-3 pt-2">
            <Button variant="secondary" className="h-14 shrink-0 px-3" onClick={() => setDrawer(true)} aria-label="Open run sheet">☰ {upNext.length}</Button>
            {lot && lot.bidCount === 0 ? (
              <Button variant="secondary" className="h-14 min-w-0 flex-1 px-3" loading={busy === 'undo'} onClick={() => undoStart(lot)}>
                <span className="flex min-w-0 flex-col items-center leading-tight">
                  <span>↶ Undo start</span>
                  <span className="max-w-full truncate text-xs font-normal text-muted">No bids yet · back to Up next</span>
                </span>
              </Button>
            ) : lot ? (
              <div className="flex h-14 min-w-0 flex-1 flex-col justify-center rounded-xl border border-line px-3 text-sm">
                <span className="font-semibold">Auction running…</span>
                <span className="truncate text-xs text-muted">{nextLot ? `Next: ${nextLot.title}` : 'Nothing queued yet: tap + Quick'}</span>
              </div>
            ) : auto.pending && nextLot ? (
              <button
                type="button"
                onClick={auto.cancel}
                aria-label={`Starting ${nextLot.title} in ${auto.secondsLeft} seconds. Tap to cancel`}
                className="relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center overflow-hidden rounded-xl bg-brand-strong px-3 font-semibold leading-tight text-white"
              >
                <span className="absolute inset-y-0 left-0 bg-white/20" style={{ width: `${Math.round(auto.progress * 100)}%` }} aria-hidden="true" />
                <span className="relative" aria-live="polite">▶ Next in {auto.secondsLeft}s</span>
                <span className="relative max-w-full truncate text-xs font-normal opacity-90">{nextLot.title} · tap to cancel</span>
              </button>
            ) : nextLot ? (
              <Button size="lg" className="h-14 min-w-0 flex-1 px-3" loading={busy === 'start-next'} onClick={startNext}>
                <span className="flex min-w-0 flex-col items-center leading-tight">
                  <span>▶ Start next</span>
                  <span className="max-w-full truncate text-xs font-normal opacity-90">
                    {nextLot.title} · {nextTimer}s{nextSudden ? ' · ⚡ sudden death' : ''}{price.paise !== null ? ` · from ${rupees(price.paise)}` : ''}
                  </span>
                </span>
              </Button>
            ) : (
              <Button size="lg" variant="secondary" className="h-14 min-w-0 flex-1" onClick={() => setQuickOpen(true)}>Run sheet empty</Button>
            )}
            <Button variant="secondary" className="h-14 shrink-0 px-3" onClick={() => setQuickOpen(true)}>+ Quick</Button>
          </div>
        )}
        {status === 'scheduled' && (
          <div className="safe-bottom shrink-0 border-t border-line bg-ink/95 px-3 pt-2">
            <Button size="lg" className="w-full" loading={busy === 'live'} onClick={askGoLive}>🔴 Go live now</Button>
          </div>
        )}
      </div>

      <RunSheet
        open={drawer}
        onClose={() => setDrawer(false)}
        lots={lots}
        category={show.category}
        canRelist={canEditLots}
        lotRunning={!!lot}
        busy={busy}
        stock={live.buyNowStock}
        onStart={startLot}
        onEdit={setEditLot}
        onRemove={askRemove}
        onRelist={setRelistLot}
        onWithdraw={askWithdraw}
      />
      <QuickLotSheet
        open={quickOpen}
        onClose={() => setQuickOpen(false)}
        mode={quickMode}
        category={show.category}
        snap={() => snapVideoFrame(stageRef.current)}
        onSubmit={submitQuick}
      />
      <LotEditSheet lot={canEditLots ? editLot : null} category={show.category} onClose={() => setEditLot(null)} onSaved={load} />
      <RelistSheet lot={canEditLots ? relistLot : null} showStatus={status} onClose={() => setRelistLot(null)} onDone={load} />
      <MutedSheet showId={show.id} open={mutedOpen} version={mutes} onClose={() => setMutedOpen(false)} />
      <Sheet open={chatOpen} onClose={() => setChatOpen(false)} title="Chat">
        <p className="mb-2 text-xs text-muted">Tap a message to mute its sender.</p>
        <ChatPanel chat={live.chat} hostId={show.sellerId} onPick={askMute} className="h-[55dvh]" />
      </Sheet>
      {confirmSheet}
    </div>
  );
}
