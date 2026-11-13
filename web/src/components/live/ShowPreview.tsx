// A show that isn't live: scheduled (preview, reminders, saving items, max bids) or ended (results).
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, del, friendlyError, post } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { rating, rupees, when } from '../../lib/format';
import type { LiveShow } from '../../lib/useLiveShow';
import { usePushPrompt } from '../PushPrompt';
import { SaveLotButton } from '../SaveLotButton';
import { useToast } from '../toast';
import { Avatar, Badge, Button, ShareButton, Thumb, TopBar } from '../ui';
import { AutoBidSheet, type AutoBidTarget } from './AutoBidSheet';
import { limitOfMe } from './bidCost';
import { LotDetailsSheet } from './LotDetailsSheet';
import { TopUpSheet } from './TopUpSheet';
import { buyNowLeft, type ShowDetail, type ShowLot } from './types';

export function ShowPreview({
  show,
  live,
  saved,
  onSaved,
}: {
  show: ShowDetail;
  live: LiveShow;
  saved: (l: ShowLot) => boolean;
  onSaved: (lotId: string, saved: boolean) => void;
}) {
  const { me, loading: authLoading, wallet } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const offerPush = usePushPrompt();
  const ended = show.status === 'ended' || show.status === 'cancelled';
  const isHost = !!me && me.id === show.sellerId;
  const loginPath = `/login?next=${encodeURIComponent(`/show/${show.id}`)}`;
  const [reminded, setReminded] = useState(show.reminded);
  const [following, setFollowing] = useState(show.isFollowing);
  const [busy, setBusy] = useState<'remind' | 'follow' | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [autoTarget, setAutoTarget] = useState<AutoBidTarget | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [topUp, setTopUp] = useState<{ shortfall: number; reason?: string } | null>(null);
  const visible = show.lots.filter((l) => !['cancelled', 'withdrawn'].includes(l.status));
  const detailsLot = detailsId ? (visible.find((l) => l.id === detailsId) ?? null) : null;

  /** true when the action must stop here (session loading, or sent to log in). */
  const needLogin = () => {
    if (authLoading) return true;
    if (!me) {
      nav(loginPath);
      return true;
    }
    return false;
  };

  const remind = async () => {
    if (busy || needLogin()) return;
    setBusy('remind');
    try {
      if (reminded) {
        await del(`/shows/${show.id}/remind`);
        setReminded(false);
      } else {
        await post(`/shows/${show.id}/remind`);
        setReminded(true);
        toast({ text: 'We’ll notify you when this show goes live', tone: 'good' });
        // Interest just shown: the moment to offer push (never on first load).
        offerPush({ kind: 'remind', showTitle: show.title, storeName: show.storeName });
      }
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(null);
    }
  };

  const follow = async () => {
    if (busy || needLogin()) return;
    setBusy('follow');
    try {
      const r = following
        ? await del<{ following: boolean }>(`/sellers/${show.sellerId}/follow`)
        : await post<{ following: boolean }>(`/sellers/${show.sellerId}/follow`);
      setFollowing(r.following);
      if (!following && r.following) offerPush({ kind: 'follow', storeName: show.storeName });
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(null);
    }
  };

  const autoBidError = (e: unknown) => {
    if (e instanceof ApiError && e.code === 'INSUFFICIENT_FUNDS') {
      const required = Number(e.data?.required);
      const available = Number(e.data?.available);
      const shortfall = Number.isFinite(required) && Number.isFinite(available) ? Math.max(0, required - Math.max(0, available)) : 0;
      setTopUp({ shortfall, reason: shortfall > 0 ? `Add ${rupees(shortfall)} to cover that max bid.` : e.message });
      return;
    }
    if (e instanceof ApiError && e.code === 'UNAUTHENTICATED') return nav(loginPath);
    // Max bids need a bidder profile: say what is missing and take them to fix it, then back here.
    const back = encodeURIComponent(`/show/${show.id}`);
    if (e instanceof ApiError && e.code === 'NO_ADDRESS') {
      setAutoTarget(null);
      toast({ text: 'Add a delivery address to set a max bid', tone: 'info', action: { label: 'Add address', to: `/me/address?next=${back}` } });
      return;
    }
    if (e instanceof ApiError && e.code === 'NOT_ADULT') {
      setAutoTarget(null);
      toast({ text: 'Confirm you’re 18 or older to set a max bid', tone: 'info', action: { label: 'Confirm 18+', to: `/onboarding?next=${back}` } });
      return;
    }
    toast({ text: friendlyError(e), tone: 'bad' });
  };
  const saveAutoBid = async (lotId: string, maxPaise: number) => {
    setAutoBusy(true);
    try {
      await live.setAutoBid(lotId, maxPaise);
      setAutoTarget(null);
      toast({ text: `Max bid ${rupees(maxPaise)} set. It starts when this item goes live.`, tone: 'good' });
    } catch (e) {
      autoBidError(e);
    } finally {
      setAutoBusy(false);
    }
  };
  const clearAutoBid = async (lotId: string) => {
    setAutoBusy(true);
    try {
      await live.clearAutoBid(lotId);
      setAutoTarget(null);
      toast({ text: 'Max bid removed', tone: 'info' });
    } catch (e) {
      autoBidError(e);
    } finally {
      setAutoBusy(false);
    }
  };

  const shareText = ended ? `${show.title} by ${show.storeName} on Boli` : `${show.storeName} goes live on Boli ${when(show.scheduledAt)}: ${show.title}`;

  return (
    <div className="mx-auto min-h-dvh max-w-2xl pb-10">
      <TopBar title={show.storeName} pageTitle={show.title} back right={<ShareButton title={show.title} text={shareText} url={`/show/${show.id}`} label="Share this show" />} />
      <div className="relative aspect-[16/9] overflow-hidden">
        <Thumb src={show.thumbnailUrl} category={show.category} title={show.title} className="absolute inset-0 size-full" />
        <div className="absolute inset-0 bg-gradient-to-t from-ink to-transparent" />
        <div className="absolute bottom-3 left-4">
          <Badge tone={ended ? 'default' : 'gold'}>{ended ? (show.status === 'cancelled' ? 'Cancelled' : 'Ended') : when(show.scheduledAt)}</Badge>
        </div>
      </div>
      <div className="space-y-4 px-4">
        <h1 className="text-2xl font-black leading-tight">{show.title}</h1>
        <div className="flex items-center gap-3">
          <Link to={`/s/${show.sellerId}`} className="flex min-w-0 flex-1 items-center gap-3">
            <Avatar name={show.storeName} />
            <span className="min-w-0">
              <span className="block truncate font-semibold">{show.storeName}</span>
              <span className="block text-xs text-muted">
                ★ {rating(show.ratingSum, show.ratingCount)} · {show.level}
              </span>
            </span>
          </Link>
          {!isHost && (
            <button
              type="button"
              onClick={follow}
              disabled={busy === 'follow'}
              aria-pressed={following}
              className={`tap-44 relative shrink-0 rounded-full px-3 py-1.5 text-xs font-bold disabled:opacity-60 ${following ? 'bg-white/10' : 'bg-brand-strong'}`}
            >
              {following ? 'Following' : '+ Follow'}
            </button>
          )}
        </div>
        {show.description && <p className="whitespace-pre-line text-sm text-white/80">{show.description}</p>}
        {!ended && !isHost && (
          <Button className="w-full" size="lg" variant={reminded ? 'secondary' : 'primary'} loading={busy === 'remind'} onClick={remind}>
            {reminded ? '🔔 Reminder set' : '🔔 Remind me'}
          </Button>
        )}
        {isHost && !ended && (
          <div className="flex gap-2">
            <Link to={`/seller/shows/${show.id}`} className="flex-1 rounded-xl border border-line py-3 text-center font-semibold">
              Edit show
            </Link>
            <Link to={`/seller/shows/${show.id}/studio`} className="flex-1 rounded-xl bg-brand-strong py-3 text-center font-bold">
              Open Studio
            </Link>
          </div>
        )}
        <p className="text-xs text-muted">
          Shipping {rupees(show.shippingFeePaise)} once per show, however many items you win. Buyer protection on every order.
          {!ended && !isHost && ' Tap an item for photos and details, save it, or set a max bid before the show.'}
        </p>

        <h2 className="pt-2 text-lg font-bold">{ended ? 'Results' : `Items (${visible.length})`}</h2>
        <ul className="space-y-2">
          {visible.map((l) => {
            const max = live.autoBids[l.id];
            return (
              <li key={l.id} className="flex items-center gap-2 rounded-xl bg-panel p-2.5">
                <button type="button" onClick={() => setDetailsId(l.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                  <Thumb src={l.imageUrl} title={l.title} category={show.category} className="size-14 shrink-0 rounded-lg" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold">{l.title}</span>
                    <span className="block truncate text-xs text-muted">{l.condition}</span>
                    <span className="mt-0.5 block text-xs">
                      {l.status === 'sold' && l.type !== 'buy_now' ? (
                        <span className="font-bold text-gold">
                          Sold {rupees(l.finalPricePaise)} · {l.winnerHandle === me?.handle ? 'you' : `@${l.winnerHandle}`}
                        </span>
                      ) : l.status === 'unsold' ? (
                        <span className="text-muted">Passed</span>
                      ) : l.type === 'buy_now' ? (
                        <span className="text-gold">
                          Buy Now {rupees(l.buyNowPricePaise)}
                          {buyNowLeft(l) === 0 ? ' · sold out' : ''}
                        </span>
                      ) : (
                        <span className="text-gold">
                          Starts {rupees(l.startPricePaise)}
                          {l.type === 'sudden_death' ? ' · Sudden death' : ''}
                          {max ? ` · your max ${rupees(max)}` : ''}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                {l.status === 'pending' && !isHost && !ended && <SaveLotButton lotId={l.id} title={l.title} saved={saved(l)} onChange={(v) => onSaved(l.id, v)} />}
              </li>
            );
          })}
        </ul>
      </div>

      <LotDetailsSheet
        open={!!detailsLot}
        lot={detailsLot}
        liveLot={null}
        category={show.category}
        showStatus={show.status}
        meHandle={me?.handle}
        isHost={isHost}
        saved={detailsLot ? saved(detailsLot) : false}
        onSavedChange={detailsLot && !ended ? (v) => onSaved(detailsLot.id, v) : undefined}
        myMax={detailsLot ? live.autoBids[detailsLot.id] : undefined}
        onAutoBid={
          show.status === 'scheduled'
            ? () => {
                if (!detailsLot || needLogin()) return;
                setDetailsId(null);
                setAutoTarget({ lotId: detailsLot.id, title: detailsLot.title, imageUrl: detailsLot.imageUrl, startPricePaise: detailsLot.startPricePaise });
              }
            : undefined
        }
        onClose={() => setDetailsId(null)}
      />
      <AutoBidSheet
        open={!!autoTarget}
        target={autoTarget}
        liveLot={null}
        category={show.category}
        meId={me?.id}
        currentMax={autoTarget ? live.autoBids[autoTarget.lotId] : undefined}
        limit={limitOfMe(me)}
        shippingDue={show.myBundle?.shippingPaid ? 0 : show.shippingFeePaise}
        availablePaise={wallet?.available}
        busy={autoBusy}
        onClose={() => setAutoTarget(null)}
        onSave={saveAutoBid}
        onClear={clearAutoBid}
        onTopUp={(short) => setTopUp({ shortfall: short, reason: `Add ${rupees(short)} so auto-bid can reach your max.` })}
      />
      <TopUpSheet
        open={!!topUp}
        shortfallPaise={topUp?.shortfall ?? 0}
        reason={topUp?.reason}
        lot={null}
        category={show.category}
        meId={me?.id}
        onClose={() => setTopUp(null)}
      />
    </div>
  );
}
