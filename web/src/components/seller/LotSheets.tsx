// Edit / relist sheets shared by the show editor and the Studio.
import { useEffect, useState } from 'react';
import { get, patch, post } from '../../lib/api';
import { rupees } from '../../lib/format';
import { draftFromLot, LotForm, lotPatch } from '../LotForm';
import { useToast } from '../toast';
import { Button, Field, Input, Select, Sheet } from '../ui';
import { cleanRupeeInput, MAX_PRICE_PAISE, paiseToInput, rupeesToPaise } from './money';
import type { Lot } from './types';

/** Edit a pending lot, or the price/stock of a Buy Now listing (stock can't go below what's sold). */
export function LotEditSheet({ lot, category, onClose, onSaved }: { lot: Lot | null; category?: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const hasSales = !!lot && lot.quantitySold > 0;
  return (
    <Sheet open={!!lot} onClose={onClose} title={lot ? `Edit · ${lot.title}` : undefined}>
      {lot && (
        <>
          {hasSales && (
            <p className="mb-3 rounded-xl bg-panel-2 p-3 text-xs text-muted">
              {lot.quantitySold} already sold at {rupees(lot.buyNowPricePaise)}. A new price applies to future sales only.
            </p>
          )}
          <LotForm
            key={lot.id}
            initial={draftFromLot(lot)}
            category={category}
            quantitySold={lot.quantitySold}
            lockType={hasSales}
            allowBuyNow={lot.type === 'buy_now' || !hasSales}
            resetOnSuccess={false}
            submitLabel="Save changes"
            onSubmit={async (next) => {
              const body = lotPatch(lot, next);
              if (Object.keys(body).length === 0) {
                onClose();
                return true;
              }
              try {
                await patch(`/seller/lots/${lot.id}`, body);
                toast({ text: 'Item updated', tone: 'good' });
                onSaved();
                onClose();
                return true;
              } catch (e: any) {
                toast({ text: e.message, tone: 'bad' });
                return false;
              }
            }}
          />
        </>
      )}
    </Sheet>
  );
}

const isOver = (showStatus: string | undefined) => showStatus === 'ended' || showStatus === 'cancelled';

/**
 * Whether an item can be relisted: it didn't sell (no bids, failed payment), a Buy Now listing was
 * withdrawn with stock left, or the show ended before its turn came (a left-over).
 */
export function canRelist(l: Lot, showStatus: string): boolean {
  const left = l.quantity - l.quantitySold;
  if (l.type === 'buy_now') return left > 0 && (l.status === 'withdrawn' || (isOver(showStatus) && l.status === 'pending'));
  return l.status === 'unsold' || l.status === 'settlement_failed' || (isOver(showStatus) && l.status === 'pending');
}

interface TargetShow {
  id: string;
  title: string;
  status: string;
  scheduledAt?: string;
}

/**
 * Put an item that didn't sell back on a run sheet: this show's Up next while it is open, or any of
 * the seller's upcoming/live shows (the only choice once this show is over). Auctions can start cheaper.
 */
export function RelistSheet({ lot, showStatus, onClose, onDone }: { lot: Lot | null; showStatus?: string; onClose: () => void; onDone: () => void }) {
  return (
    <Sheet open={!!lot} onClose={onClose} title={lot ? `Relist · ${lot.title}` : undefined}>
      {lot && <RelistForm key={lot.id} lot={lot} showStatus={showStatus} onClose={onClose} onDone={onDone} />}
    </Sheet>
  );
}

function RelistForm({ lot, showStatus, onClose, onDone }: { lot: Lot; showStatus?: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const over = isOver(showStatus);
  const buyNow = lot.type === 'buy_now';
  const [price, setPrice] = useState(paiseToInput(lot.startPricePaise || 100));
  const [busy, setBusy] = useState(false);
  const [targets, setTargets] = useState<TargetShow[] | null>(null);
  const [target, setTarget] = useState(over ? '' : lot.showId);
  useEffect(() => {
    let alive = true;
    get<TargetShow[]>('/seller/shows')
      .then((rows) => {
        if (!alive || !Array.isArray(rows)) return;
        const open = rows.filter((s) => s.id !== lot.showId && (s.status === 'scheduled' || s.status === 'live'));
        setTargets(open);
        // Once the show is over there is only one sensible default: the next show.
        if (over && open[0]) setTarget((cur) => cur || (open.find((s) => s.status === 'live') ?? open[0]).id);
      })
      .catch(() => alive && setTargets([]));
    return () => {
      alive = false;
    };
  }, [lot.showId, over]);

  const paise = rupeesToPaise(price);
  const problem = !target
    ? over && targets && targets.length === 0
      ? 'You have no upcoming show. Create one first, then relist the item into it.'
      : 'Pick a show to relist the item into.'
    : buyNow
      ? null
      : paise === null || paise < 100
        ? 'Starting bid must be at least ₹1.'
        : paise > MAX_PRICE_PAISE
          ? 'That price is too high.'
          : null;
  const elsewhere = target && target !== lot.showId ? targets?.find((s) => s.id === target) : undefined;

  const submit = async () => {
    if (problem || busy) return;
    setBusy(true);
    try {
      await post(`/seller/lots/${lot.id}/relist`, {
        ...(buyNow || paise === null ? {} : { startPricePaise: paise }),
        ...(target !== lot.showId ? { showId: target } : {}),
      });
      toast({ text: elsewhere ? `${lot.title} added to “${elsewhere.title}”` : `${lot.title} is back in Up next`, tone: 'good' });
      onDone();
      onClose();
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        A copy of this item goes to the end of the chosen run sheet with the same photo{buyNow ? ', price and remaining stock' : ' and timer'}.
      </p>
      {(over || (targets?.length ?? 0) > 0) && (
        <Field label="Relist into">
          <Select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Relist into">
            {over ? <option value="">{targets === null ? 'Loading your shows…' : 'Pick an upcoming show'}</option> : <option value={lot.showId}>This show</option>}
            {(targets ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
                {s.status === 'live' ? ' (live now)' : ''}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {!buyNow && (
        <Field label="New starting bid (₹)" error={price && problem && target ? problem : undefined}>
          <Input inputMode="decimal" autoFocus value={price} onChange={(e) => setPrice(cleanRupeeInput(e.target.value))} />
        </Field>
      )}
      {problem && !target && targets !== null && <p className="text-sm text-muted">{problem}</p>}
      <div className="flex flex-col gap-2">
        <Button size="lg" className="w-full" loading={busy} disabled={!!problem} onClick={submit}>
          Relist{!buyNow && paise && !problem ? ` at ${rupees(paise)}` : ''}
        </Button>
        <Button variant="ghost" className="w-full" disabled={busy} onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}
