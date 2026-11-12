import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { cleanRupeesTyping, parseRupees, rupees, rupeesInput } from '../../lib/format';
import type { LotState } from '../../lib/useLiveShow';
import { Button, Input, Sheet } from '../ui';
import { JUMP_FACTOR, JUMP_MIN_PAISE } from './bidGuard';
import { overLimitHint, type BidLimit } from './bidCost';
import { LotStrip } from './LotStrip';

const STEPS = [10, 50, 100, 500];
const ARM_MS = 4000;

/**
 * Custom bid for one lot (the parent closes it when that lot ends). The typed amount is never
 * overwritten by incoming bids: if the minimum rises above it, that is said instead (BUYER_UX-4).
 */
export function CustomBidSheet({
  open,
  lot,
  category,
  meId,
  limit,
  shippingDue = 0,
  busy,
  onClose,
  onBid,
  onUseAsMax,
}: {
  open: boolean;
  lot: LotState | null;
  category?: string;
  meId?: string;
  /** The exposure limit, if known (wave 2 A): over it is a warning, not a block (the server decides). */
  limit?: BidLimit | null;
  /** Shipping this bid would add (0 once shipping for the show is paid). */
  shippingDue?: number;
  busy?: boolean;
  onClose: () => void;
  onBid: (lotId: string, paise: number) => void;
  onUseAsMax?: (lotId: string, paise: number) => void;
}) {
  const [val, setVal] = useState('');
  const [armed, setArmed] = useState(false);
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintId = useId();
  const inputId = useId();

  // Fill in the minimum when the sheet opens, and only then (during render: no empty first frame).
  const openKey = open && lot ? lot.lotId : null;
  const [filledFor, setFilledFor] = useState<string | null>(null);
  if (openKey !== filledFor) {
    setFilledFor(openKey);
    setArmed(false);
    if (openKey !== null && lot) setVal(rupeesInput(lot.minNextBid));
  }
  useEffect(() => () => {
    if (armTimer.current) clearTimeout(armTimer.current);
  }, []);

  const min = lot?.minNextBid ?? 0;
  const paise = parseRupees(val);
  const tooLow = paise !== null && paise < min;
  const overLimit = overLimitHint(limit ?? null, paise, shippingDue, 'bid');
  const valid = !!lot && paise !== null && paise > 0 && !tooLow;
  const big = valid && paise > JUMP_FACTOR * Math.max(lot.price, 1) && paise > JUMP_MIN_PAISE;

  const change = (v: string) => {
    setVal(cleanRupeesTyping(v));
    setArmed(false);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    if (big && !armed) {
      // A big jump needs a second, deliberate tap.
      setArmed(true);
      if (armTimer.current) clearTimeout(armTimer.current);
      armTimer.current = setTimeout(() => setArmed(false), ARM_MS);
      return;
    }
    setArmed(false);
    onBid(lot.lotId, paise);
  };

  return (
    <Sheet open={open} onClose={onClose} title="Custom bid">
      {lot && <LotStrip lot={lot} category={category} meId={meId} />}
      <form onSubmit={submit} noValidate>
        <label htmlFor={inputId} className="text-sm text-muted">
          Your bid · minimum {rupees(min)}
        </label>
        <div className="mt-1.5 flex items-center gap-2">
          <span className="text-2xl font-black" aria-hidden="true">₹</span>
          <Input
            id={inputId}
            autoFocus
            inputMode="numeric"
            enterKeyHint="go"
            autoComplete="off"
            aria-label="Bid amount in rupees"
            aria-invalid={tooLow}
            aria-describedby={hintId}
            value={val}
            onChange={(e) => change(e.target.value)}
            className="text-2xl font-black"
          />
        </div>
        <div id={hintId} className="mt-2 min-h-5 text-sm" aria-live="polite">
          {tooLow ? (
            <span className="text-bad">
              Minimum is now {rupees(min)}.{' '}
              <button type="button" className="font-bold text-white underline" onClick={() => change(rupeesInput(min))}>
                Use {rupees(min)}
              </button>
            </span>
          ) : overLimit ? (
            <span className="text-gold">{overLimit}</span>
          ) : big ? (
            <span className="text-gold">⚠️ That’s more than {JUMP_FACTOR}× the current price. Bids are binding.</span>
          ) : null}
        </div>
        <Button type="submit" className="mt-2 w-full" size="lg" variant={armed ? 'danger' : 'primary'} disabled={!valid} loading={busy}>
          {armed ? `Tap again to bid ${rupees(paise)}` : valid ? `Place bid ${rupees(paise)}` : 'Place bid'}
        </Button>
        <div className="mt-3 flex gap-2">
          {STEPS.map((x) => (
            <button
              key={x}
              type="button"
              onClick={() => change(rupeesInput(min + x * 100))}
              className="flex-1 rounded-xl bg-panel-2 py-2 text-sm font-semibold"
              aria-label={`Minimum plus ₹${x}`}
            >
              +₹{x}
            </button>
          ))}
        </div>
        {onUseAsMax && valid && (
          <button type="button" onClick={() => onUseAsMax(lot.lotId, paise)} className="mt-3 w-full text-center text-sm font-semibold text-brand">
            Bid for me automatically, up to {rupees(paise)}
          </button>
        )}
      </form>
      <p className="mt-3 text-xs text-muted">Bids are binding. Shipping is charged once per show, however many items you win.</p>
    </Sheet>
  );
}
