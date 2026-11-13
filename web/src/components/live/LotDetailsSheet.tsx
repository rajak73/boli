import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { get } from '../../lib/api';
import { rupees, timeAgo } from '../../lib/format';
import { usePolicyRule } from '../../lib/platform';
import type { LotState, RecentBid } from '../../lib/useLiveShow';
import { SaveLotButton } from '../SaveLotButton';
import { Badge, Button, NewTabNote, Sheet, Thumb } from '../ui';
import { buyNowLeft, type ShowLot } from './types';

const ZOOM = 2.5;

/** Photo that zooms in where it's tapped (and pinch-zooms on phones); "Full size" opens the original. */
export function ZoomableImage({ src, alt, category }: { src: string; alt: string; category?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <Thumb src={null} title={alt} category={category} className="aspect-square w-full rounded-2xl" />;

  const zoomAt = (fx: number, fy: number) => {
    setZoomed(true);
    requestAnimationFrame(() => {
      const el = box.current;
      if (!el) return;
      el.scrollLeft = fx * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = fy * el.scrollHeight - el.clientHeight / 2;
    });
  };
  const onImageClick = (e: MouseEvent<HTMLImageElement>) => {
    if (zoomed) return setZoomed(false);
    const r = e.currentTarget.getBoundingClientRect();
    zoomAt(r.width ? (e.clientX - r.left) / r.width : 0.5, r.height ? (e.clientY - r.top) / r.height : 0.5);
  };

  return (
    <div className="relative">
      <div ref={box} className="max-h-[55dvh] overflow-auto overscroll-contain rounded-2xl bg-black" style={{ touchAction: 'pan-x pan-y pinch-zoom' }}>
        <img
          src={src}
          alt={alt}
          onClick={onImageClick}
          onError={() => setFailed(true)}
          className={zoomed ? 'max-w-none cursor-zoom-out' : 'mx-auto max-h-[55dvh] w-full cursor-zoom-in object-contain'}
          style={zoomed ? { width: `${ZOOM * 100}%` } : undefined}
        />
      </div>
      <div className="absolute bottom-2 right-2 flex gap-1.5">
        <button
          type="button"
          onClick={() => (zoomed ? setZoomed(false) : zoomAt(0.5, 0.5))}
          className="rounded-full bg-black/75 px-3 py-1.5 text-xs font-bold text-white"
        >
          {zoomed ? 'Zoom out' : 'Zoom in'}
        </button>
        <a href={src} target="_blank" rel="noreferrer" className="rounded-full bg-black/75 px-3 py-1.5 text-xs font-bold text-white">
          Full size
          <NewTabNote />
        </a>
      </div>
    </div>
  );
}

function normalizeBids(r: unknown): RecentBid[] {
  const raw = r as { bids?: unknown } | unknown[] | null;
  const arr: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as { bids?: unknown })?.bids) ? ((raw as { bids: unknown[] }).bids) : [];
  return arr
    .map((x) => {
      const b = x as { handle?: string; user?: { handle?: string }; amount?: number; amountPaise?: number; at?: number | string; createdAt?: string; auto?: boolean };
      return { handle: String(b.handle ?? b.user?.handle ?? '?'), amount: Number(b.amount ?? b.amountPaise ?? 0), at: b.at ?? b.createdAt ?? '', auto: !!b.auto };
    })
    .filter((b) => Number.isSafeInteger(b.amount) && b.amount > 0);
}

/** Bid history for a lot that isn't running (GET /api/lots/:id/bids, last 20). */
function useLotBids(lotId: string | null, enabled: boolean) {
  const [bids, setBids] = useState<RecentBid[] | null>(null);
  useEffect(() => {
    setBids(null);
    if (!lotId || !enabled) return;
    let alive = true;
    get(`/lots/${lotId}/bids`)
      .then((r) => alive && setBids(normalizeBids(r)))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [lotId, enabled]);
  return bids;
}

const when = (at: number | string) => (at ? timeAgo(typeof at === 'number' ? new Date(at) : at) : '');

/**
 * Everything a collector needs before a binding bid (BUYER_UX-13): the photo (zoomable), condition,
 * the seller's description, price and rules, and the bids so far.
 */
export function LotDetailsSheet({
  open,
  lot,
  liveLot,
  category,
  showStatus,
  meHandle,
  isHost,
  saved,
  onSavedChange,
  myMax,
  onAutoBid,
  onBuy,
  onClose,
}: {
  open: boolean;
  lot: ShowLot | null;
  /** Live state when this lot is the one running. */
  liveLot: LotState | null;
  category?: string;
  showStatus: string;
  meHandle?: string;
  isHost?: boolean;
  saved?: boolean;
  onSavedChange?: (saved: boolean) => void;
  myMax?: number;
  onAutoBid?: () => void;
  onBuy?: () => void;
  onClose: () => void;
}) {
  const isLive = !!lot && !!liveLot && liveLot.lotId === lot.id;
  const finished = !!lot && (lot.status === 'sold' || lot.status === 'unsold');
  const fetched = useLotBids(open && lot && !isLive && lot.type !== 'buy_now' && (finished || lot.bidCount > 0) ? lot.id : null, open);
  const bids = isLive ? (liveLot.recentBids ?? []) : (fetched ?? []);
  /** Late-bid protection as the server applies it (ANTI_SNIPE_MS is configurable). */
  const snipe = usePolicyRule('antiSnipeSeconds');
  if (!lot) return null;

  const title = isLive ? liveLot.title : lot.title;
  const image = isLive ? liveLot.imageUrl : lot.imageUrl;
  const condition = isLive ? liveLot.condition : lot.condition;
  const sd = (isLive ? liveLot.type : lot.type) === 'sudden_death';
  const showOpen = showStatus === 'live' || showStatus === 'scheduled';
  const canAutoBid = !!onAutoBid && !isHost && showOpen && lot.type !== 'buy_now' && (isLive || lot.status === 'pending');
  const left = buyNowLeft(lot);

  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <div className="space-y-4">
        {image ? (
          <ZoomableImage src={image} alt={title} category={category} />
        ) : (
          <Thumb src={null} title={title} category={category} className="aspect-[4/3] w-full rounded-2xl" />
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {lot.type === 'buy_now' ? <Badge tone="gold">Buy Now</Badge> : sd ? <Badge tone="bad">Sudden death</Badge> : <Badge>Auction</Badge>}
          {isLive && <Badge tone="live">Live now</Badge>}
          {lot.status === 'sold' && lot.type !== 'buy_now' && <Badge tone="good">Sold</Badge>}
          {lot.status === 'unsold' && <Badge>Passed</Badge>}
          {(lot.status === 'sold_out' || (lot.type === 'buy_now' && left === 0)) && <Badge>Sold out</Badge>}
          {condition && <span className="text-sm text-white/80">{condition}</span>}
        </div>

        <div className="text-sm">
          {lot.type === 'buy_now' ? (
            <div>
              <span className="text-xl font-black text-gold">{rupees(lot.buyNowPricePaise)}</span>
              <span className="ml-2 text-muted">{left > 0 ? `${left} left` : 'Sold out'}</span>
            </div>
          ) : isLive ? (
            <div>
              <span className="text-xl font-black text-gold">{rupees(liveLot.price)}</span>
              <span className="ml-2 text-muted">
                {liveLot.highBidder ? `top bid by ${liveLot.highBidder.handle === meHandle ? 'you' : `@${liveLot.highBidder.handle}`}` : `starting price`}
              </span>
            </div>
          ) : lot.status === 'sold' ? (
            <div>
              <span className="text-xl font-black text-gold">{rupees(lot.finalPricePaise)}</span>
              <span className="ml-2 text-muted">won by {lot.winnerHandle === meHandle ? 'you' : `@${lot.winnerHandle}`}</span>
            </div>
          ) : (
            <div>
              Starts at <span className="text-xl font-black text-gold">{rupees(lot.startPricePaise)}</span>
            </div>
          )}
        </div>

        <div>
          <h4 className="mb-1 text-sm font-bold">From the seller</h4>
          {lot.description?.trim() ? (
            <p className="whitespace-pre-line break-words text-sm text-white/85">{lot.description}</p>
          ) : (
            <p className="text-sm text-muted">No description. Ask the seller in chat before you bid.</p>
          )}
        </div>

        {lot.type !== 'buy_now' && (
          <p className="rounded-xl bg-panel-2 p-3 text-xs text-white/75">
            {sd
              ? 'Sudden death: no extra time. The highest bid when the timer hits 0 wins.'
              : `Late bids add time: a bid in the last ${snipe} seconds resets the timer to ${snipe} seconds.`}{' '}
            Bids are binding; shipping is charged once per show.
          </p>
        )}

        {bids.length > 0 && (
          <div>
            <h4 className="mb-1 text-sm font-bold">Bids</h4>
            <ol className="divide-y divide-line rounded-xl border border-line text-sm">
              {bids.map((b, i) => (
                <li key={`${b.handle}-${b.amount}-${i}`} className="flex items-center justify-between px-3 py-2">
                  <span className="min-w-0 truncate">
                    {b.handle === meHandle ? 'You' : `@${b.handle}`}
                    {b.auto && <span className="ml-1.5 text-[11px] text-gold">auto</span>}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    <span className="font-bold">{rupees(b.amount)}</span>
                    {when(b.at) && <span className="ml-2 text-xs text-muted">{when(b.at)}</span>}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        )}

        <div className="flex items-center gap-2">
          {lot.status === 'pending' && !isHost && onSavedChange && (
            <div className="flex items-center rounded-xl border border-line pr-3">
              <SaveLotButton lotId={lot.id} title={lot.title} saved={!!saved} onChange={onSavedChange} />
              <span className="text-sm font-semibold">{saved ? 'Saved' : 'Save'}</span>
            </div>
          )}
          {canAutoBid && (
            <Button variant="secondary" className="flex-1" onClick={onAutoBid}>
              {myMax ? `Max bid ${rupees(myMax)} · change` : 'Set a max bid'}
            </Button>
          )}
          {onBuy && lot.type === 'buy_now' && !isHost && left > 0 && showStatus === 'live' && (
            <Button className="flex-1" onClick={onBuy}>
              Buy for {rupees(lot.buyNowPricePaise)}
            </Button>
          )}
        </div>
      </div>
    </Sheet>
  );
}
