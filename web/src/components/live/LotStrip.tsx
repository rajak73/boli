import { rupees } from '../../lib/format';
import type { LotState } from '../../lib/useLiveShow';
import { Countdown } from '../Countdown';
import { Thumb } from '../ui';

/** Compact running-lot header for sheets, so the price and timer stay visible while one is open. */
export function LotStrip({ lot, category, meId }: { lot: LotState; category?: string; meId?: string }) {
  const mine = !!meId && lot.highBidder?.id === meId;
  return (
    <div className="mb-4 flex items-center gap-3 rounded-2xl bg-panel-2 p-2.5">
      <Thumb src={lot.imageUrl} title={lot.title} category={category} className="size-11 shrink-0 rounded-lg" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-bold">{lot.title}</div>
        <div className="flex items-baseline gap-2 text-xs text-muted">
          <span className="text-base font-black text-gold">{rupees(lot.price)}</span>
          <span className="truncate">{lot.highBidder ? (mine ? 'You’re winning' : `@${lot.highBidder.handle}`) : 'No bids yet'}</span>
        </div>
      </div>
      <Countdown endsAt={lot.endsAt} total={lot.timerSeconds} size={40} />
    </div>
  );
}
