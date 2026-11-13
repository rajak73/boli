// Between lots (wave 2 I): the next item on the run sheet instead of dead air.
import { rupees } from '../../lib/format';
import { BookmarkIcon, SaveLotButton } from '../SaveLotButton';
import { Badge, Thumb } from '../ui';
import type { ShowLot } from './types';

export function UpNextCard({
  lot,
  category,
  more,
  saved,
  canSave,
  onSaved,
  onDetails,
  onGuestSave,
}: {
  lot: ShowLot;
  category?: string;
  /** How many more items wait after this one. */
  more: number;
  saved: boolean;
  /** false for the host (nothing to save in your own show). */
  canSave: boolean;
  onSaved: (saved: boolean) => void;
  onDetails: () => void;
  /** Guests log in without leaving the room (SaveLotButton would navigate away). */
  onGuestSave?: () => void;
}) {
  return (
    <div className="rounded-2xl border border-white/10 bg-black/60 p-3 backdrop-blur" role="group" aria-label="Up next">
      <div className="mb-2 flex items-center justify-between text-[11px] uppercase tracking-wide text-white/60">
        <span>
          <span aria-hidden="true">⏭ </span>Up next
        </span>
        {more > 0 && <span className="normal-case tracking-normal">+{more} more after this</span>}
      </div>
      <div className="flex items-center gap-3">
        <button type="button" onClick={onDetails} className="shrink-0 rounded-xl" aria-label={`Details and photos: ${lot.title}`}>
          <Thumb src={lot.imageUrl} title={lot.title} category={category} className="size-14 rounded-xl" />
        </button>
        <button type="button" onClick={onDetails} className="min-w-0 flex-1 text-left">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-bold">{lot.title}</span>
            {lot.type === 'sudden_death' && <Badge tone="bad">Sudden death</Badge>}
          </span>
          {lot.condition && <span className="block truncate text-xs text-white/60">{lot.condition}</span>}
          <span className="block text-sm font-black text-gold">Starts at {rupees(lot.startPricePaise)}</span>
        </button>
        {canSave &&
          (onGuestSave ? (
            <button
              type="button"
              onClick={onGuestSave}
              aria-label={`Save ${lot.title}`}
              aria-pressed={false}
              className="tap-44 relative flex size-9 shrink-0 items-center justify-center rounded-full text-white/80 active:scale-95"
            >
              <BookmarkIcon filled={false} />
            </button>
          ) : (
            <SaveLotButton lotId={lot.id} title={lot.title} saved={saved} onChange={onSaved} />
          ))}
      </div>
      <p className="mt-2 text-center text-xs text-white/50">Waiting for the seller to start it…</p>
    </div>
  );
}
