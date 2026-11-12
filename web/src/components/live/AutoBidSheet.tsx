import { useId, useState, type FormEvent } from 'react';
import { cleanRupeesTyping, parseRupees, rupees, rupeesInput } from '../../lib/format';
import type { LotState } from '../../lib/useLiveShow';
import { Button, Input, Sheet, Thumb } from '../ui';
import { overLimitHint, type BidLimit } from './bidCost';
import { LotStrip } from './LotStrip';

export interface AutoBidTarget {
  lotId: string;
  title: string;
  imageUrl: string | null;
  startPricePaise: number;
}

const STEPS = [100, 500, 1000];

/**
 * Max bid (proxy bidding, F1): Boli bids the minimum needed for the buyer, up to a private max.
 * Works on the running lot, or on a queued lot (it starts when that lot goes live).
 */
export function AutoBidSheet({
  open,
  target,
  liveLot,
  category,
  meId,
  currentMax,
  limit,
  shippingDue = 0,
  availablePaise,
  busy,
  onClose,
  onSave,
  onClear,
  onTopUp,
}: {
  open: boolean;
  target: AutoBidTarget | null;
  /** The running state when this lot is live. */
  liveLot: LotState | null;
  category?: string;
  meId?: string;
  currentMax?: number;
  /** The exposure limit, if known (wave 2 A): over it is a warning, not a block (the server decides). */
  limit?: BidLimit | null;
  /** Shipping this bid would add (0 once shipping for the show is paid). */
  shippingDue?: number;
  availablePaise?: number | null;
  busy?: boolean;
  onClose: () => void;
  onSave: (lotId: string, maxPaise: number) => void;
  onClear: (lotId: string) => void;
  onTopUp?: (shortfallPaise: number) => void;
}) {
  const [val, setVal] = useState('');
  const inputId = useId();
  const hintId = useId();
  const isLive = !!liveLot && !!target && liveLot.lotId === target.lotId;
  const minAllowed = isLive ? liveLot.minNextBid : (target?.startPricePaise ?? 0);

  // Prefill when the sheet opens (during render: no empty first frame).
  const openKey = open && target ? target.lotId : null;
  const [filledFor, setFilledFor] = useState<string | null>(null);
  if (openKey !== filledFor) {
    setFilledFor(openKey);
    if (openKey !== null) setVal(rupeesInput(currentMax ?? Math.max(minAllowed, 100)));
  }

  const paise = parseRupees(val);
  const tooLow = paise !== null && paise < minAllowed;
  const overLimit = overLimitHint(limit ?? null, paise, shippingDue, 'max');
  const valid = !!target && paise !== null && paise > 0 && !tooLow;
  const short = valid && availablePaise != null && paise > availablePaise ? paise - Math.max(0, availablePaise) : 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    onSave(target.lotId, paise);
  };

  return (
    <Sheet open={open && !!target} onClose={onClose} title="Max bid">
      {target &&
        (isLive ? (
          <LotStrip lot={liveLot} category={category} meId={meId} />
        ) : (
          <div className="mb-4 flex items-center gap-3 rounded-2xl bg-panel-2 p-2.5">
            <Thumb src={target.imageUrl} title={target.title} category={category} className="size-11 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-bold">{target.title}</div>
              <div className="text-xs text-muted">Starts at {rupees(target.startPricePaise)} · not live yet</div>
            </div>
          </div>
        ))}
      <p className="mb-3 text-sm text-white/80">
        Set the most you’d pay. Boli bids for you, one step at a time and only as high as needed to keep you on top, up to your max. Nobody else sees it.
        {!isLive && ' It starts working when this item goes live.'}
      </p>
      <form onSubmit={submit} noValidate>
        <label htmlFor={inputId} className="text-sm text-muted">
          Your max · at least {rupees(minAllowed)}
        </label>
        <div className="mt-1.5 flex items-center gap-2">
          <span className="text-2xl font-black" aria-hidden="true">₹</span>
          <Input
            id={inputId}
            inputMode="numeric"
            enterKeyHint="done"
            autoComplete="off"
            aria-label="Maximum bid in rupees"
            aria-invalid={tooLow}
            aria-describedby={hintId}
            value={val}
            onChange={(e) => setVal(cleanRupeesTyping(e.target.value))}
            className="text-2xl font-black"
          />
        </div>
        <div className="mt-3 flex gap-2">
          {STEPS.map((x) => (
            <button
              key={x}
              type="button"
              onClick={() => setVal(rupeesInput(minAllowed + x * 100))}
              className="flex-1 rounded-xl bg-panel-2 py-2 text-sm font-semibold"
            >
              +₹{x.toLocaleString('en-IN')}
            </button>
          ))}
        </div>
        <div id={hintId} className="mt-2 min-h-5 text-sm" aria-live="polite">
          {tooLow ? (
            <span className="text-bad">Your max must be at least {rupees(minAllowed)}.</span>
          ) : overLimit ? (
            <span className="text-gold">{overLimit}</span>
          ) : short > 0 ? (
            <span className="text-gold">
              You have {rupees(Math.max(0, availablePaise ?? 0))} available. Auto-bid stops if your wallet can’t cover the next bid.{' '}
              {onTopUp && (
                <button type="button" className="font-bold text-white underline" onClick={() => onTopUp(short)}>
                  Top up
                </button>
              )}
            </span>
          ) : valid ? (
            <span className="text-muted">You’ll pay at most {rupees(paise)} for this item, plus shipping once per show.</span>
          ) : null}
        </div>
        <Button type="submit" className="mt-2 w-full" size="lg" disabled={!valid} loading={busy}>
          {valid ? `${currentMax ? 'Update max to' : 'Set max bid'} ${rupees(paise)}` : 'Set max bid'}
        </Button>
        {currentMax ? (
          <Button type="button" variant="ghost" className="mt-2 w-full" disabled={busy} onClick={() => target && onClear(target.lotId)}>
            Turn off auto-bid (max {rupees(currentMax)})
          </Button>
        ) : null}
      </form>
    </Sheet>
  );
}
