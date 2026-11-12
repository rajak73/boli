import { useEffect, useId, useState, type FormEvent } from 'react';
import { useAuth } from '../../lib/auth';
import { cleanRupeesTyping, parseRupees, rupees } from '../../lib/format';
import { suggestTopUpRupees, TOPUP_MAX_PAISE, TOPUP_MIN_PAISE, useTopUp } from '../../lib/topup';
import { Button, Input } from '../ui';

const PRESETS = [500, 1000, 2000];

/**
 * The "add money" form used inside live-room sheets (TopUpSheet, and the funds step of BidReadySheet).
 * Prefilled with the shortfall (at least ₹100) or ₹1,000 when opened by hand.
 */
export function TopUpForm({
  shortfallPaise,
  reason,
  onCredited,
  onBusyChange,
}: {
  /** What's missing for the action that failed (0 when opened by hand). */
  shortfallPaise: number;
  reason?: string | null;
  onCredited: (amountPaise: number) => void;
  /** The parent keeps its sheet open while a payment is in flight. */
  onBusyChange?: (busy: boolean) => void;
}) {
  const { wallet } = useAuth();
  const inputId = useId();
  const { topUp, busy, confirming } = useTopUp({ onCredited });
  const suggested = suggestTopUpRupees(shortfallPaise, 0);
  const [amount, setAmount] = useState(() => String(shortfallPaise > 0 ? suggested : 1000));

  // A new shortfall (e.g. the price moved while the form was open) re-fills it, during render.
  const [filledFor, setFilledFor] = useState(shortfallPaise);
  if (filledFor !== shortfallPaise) {
    setFilledFor(shortfallPaise);
    setAmount(String(shortfallPaise > 0 ? suggested : 1000));
  }

  const busyChange = onBusyChange;
  useEffect(() => {
    busyChange?.(busy);
  }, [busy, busyChange]);
  useEffect(() => () => busyChange?.(false), [busyChange]);

  const paise = parseRupees(amount);
  const valid = paise !== null && paise >= TOPUP_MIN_PAISE && paise <= TOPUP_MAX_PAISE;
  const chips = [...new Set([...(shortfallPaise > 0 ? [suggested] : []), ...PRESETS])].sort((a, b) => a - b).slice(0, 4);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid && !busy) void topUp(paise);
  };

  return (
    <>
      {reason && <p className="mb-2 text-sm font-semibold text-gold">{reason}</p>}
      {wallet && <p className="mb-3 text-sm text-muted">Available now: {rupees(wallet.available)}</p>}
      <form onSubmit={submit} noValidate>
        <div className="grid grid-cols-4 gap-2">
          {chips.map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={amount === String(v)}
              onClick={() => setAmount(String(v))}
              className={`rounded-xl py-2.5 text-sm font-bold ${amount === String(v) ? 'bg-white text-black' : 'bg-panel-2'}`}
            >
              ₹{v.toLocaleString('en-IN')}
            </button>
          ))}
        </div>
        <label htmlFor={inputId} className="mt-3 block text-sm text-muted">
          Amount
        </label>
        <div className="mt-1 flex items-center gap-2">
          <span className="text-xl font-bold" aria-hidden="true">₹</span>
          <Input
            id={inputId}
            inputMode="numeric"
            enterKeyHint="go"
            autoComplete="off"
            aria-label="Amount to add in rupees"
            aria-invalid={paise !== null && !valid}
            value={amount}
            onChange={(e) => setAmount(cleanRupeesTyping(e.target.value))}
          />
        </div>
        <Button type="submit" className="mt-3 w-full" size="lg" loading={busy} disabled={!valid}>
          {valid ? `Add ${rupees(paise)} via UPI` : 'Enter ₹100 to ₹1,00,000'}
        </Button>
      </form>
      <p className="mt-2 text-xs text-muted">
        {confirming ? 'Confirming your payment… don’t pay again.' : 'You stay in the show while you pay. Minimum ₹100.'}
      </p>
    </>
  );
}
