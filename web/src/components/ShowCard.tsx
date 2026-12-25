import { Link } from 'react-router';
import { plural, rating, rupees, when } from '../lib/format';
import { RemindButton } from './RemindButton';
import { Badge, LiveBadge, ShareButton, Thumb } from './ui';

export interface ShowCardData {
  id: string;
  title: string;
  category: string;
  thumbnailUrl: string | null;
  scheduledAt: string;
  status: string;
  storeName: string;
  sellerId: string;
  ratingSum: number;
  ratingCount: number;
  lotCount: number;
  minPricePaise: number | null;
  viewers: number;
}

/** Share text for a show link (WhatsApp first). */
export function showShareText(s: Pick<ShowCardData, 'title' | 'storeName' | 'status' | 'scheduledAt'>) {
  return s.status === 'live'
    ? `${s.storeName} is LIVE on Boli now: ${s.title}. Join and bid!`
    : `${s.title} · live auction by ${s.storeName} on Boli, ${when(s.scheduledAt)}. Tap to get a reminder.`;
}

/** "From ₹1 · 6 items"; no price when nothing is on sale yet, never "From ₹0". */
export function priceLine(s: Pick<ShowCardData, 'minPricePaise' | 'lotCount'>) {
  if (!s.lotCount) return null;
  const items = plural(s.lotCount, 'item');
  return s.minPricePaise != null && s.minPricePaise > 0 ? `From ${rupees(s.minPricePaise)} · ${items}` : items;
}

/** `reminded` (scheduled shows only) adds a one-tap Remind me under the card. */
export function ShowCard({ s, wide, reminded }: { s: ShowCardData; wide?: boolean; reminded?: boolean }) {
  const live = s.status === 'live';
  const started = !live && new Date(s.scheduledAt).getTime() <= Date.now();
  const price = priceLine(s);
  return (
    // The share button sits beside the link (not inside it), so tapping it never opens the show.
    <div className={`relative shrink-0 ${wide ? 'w-full' : 'w-44'}`}>
      <Link to={`/show/${s.id}`} className="block">
        {/* Grid cards (2 per row on phones, 3 from 640px) need ~130px of height for the badges and the
            title/store/price block: portrait below 480px wide, 4:3 above. */}
        <div className={`relative overflow-hidden rounded-2xl border border-line ${wide ? 'aspect-[4/5] min-[480px]:aspect-[4/3]' : 'aspect-[3/4]'}`}>
          <Thumb src={s.thumbnailUrl} category={s.category} title={s.title} className="absolute inset-0 size-full" />
          <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/10 to-black/40" />
          <div className="absolute left-2 right-12 top-2 flex flex-wrap gap-1.5">
            {live ? <LiveBadge /> : <Badge>{started ? 'Starting soon' : when(s.scheduledAt)}</Badge>}
            {live && <Badge>👁 {s.viewers}</Badge>}
          </div>
          <div className="absolute inset-x-0 bottom-0 p-3">
            <div className="line-clamp-2 text-sm font-bold leading-tight">{s.title}</div>
            <div className="mt-1 truncate text-xs text-white/70">
              {s.storeName} · ★ {rating(s.ratingSum, s.ratingCount)}
            </div>
            {price && <div className="mt-1 truncate text-xs font-semibold text-gold">{price}</div>}
          </div>
        </div>
      </Link>
      <ShareButton className="absolute right-2 top-2" title={s.title} text={showShareText(s)} url={`/show/${s.id}`} label={`Share ${s.title}`} />
      {reminded !== undefined && !live && <RemindButton show={s} reminded={reminded} />}
    </div>
  );
}
