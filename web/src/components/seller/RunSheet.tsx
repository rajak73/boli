// The Studio's run sheet drawer: what's next, what's done (relist), and Buy Now stock.
import { useState } from 'react';
import { rupees } from '../../lib/format';
import { Badge, Button, Sheet, Tabs, Thumb } from '../ui';
import type { Lot } from './types';

export const isUpNext = (l: Lot) => l.status === 'pending' && l.type !== 'buy_now';
export const isDone = (l: Lot) => ['sold', 'unsold', 'settlement_failed'].includes(l.status) && l.type !== 'buy_now';
export const isBuyNowListed = (l: Lot) => l.type === 'buy_now' && !['cancelled', 'withdrawn'].includes(l.status);

/** "from ₹100 · 20s · Sudden death" */
export function lotMeta(l: Lot) {
  if (l.type === 'buy_now') return `Buy Now ${rupees(l.buyNowPricePaise)} · ${Math.max(0, l.quantity - l.quantitySold)}/${l.quantity} left`;
  return `from ${rupees(l.startPricePaise)} · ${l.timerSeconds}s${l.type === 'sudden_death' ? ' · Sudden death' : ''}`;
}

type Tab = 'next' | 'done' | 'buy';

export function RunSheet({
  open,
  onClose,
  lots,
  category,
  canRelist,
  lotRunning,
  busy,
  stock,
  onStart,
  onEdit,
  onRemove,
  onRelist,
  onWithdraw,
}: {
  open: boolean;
  onClose: () => void;
  lots: Lot[];
  category: string;
  canRelist: boolean;
  lotRunning: boolean;
  busy: string | null;
  stock: Record<string, number>;
  onStart: (l: Lot) => void;
  onEdit: (l: Lot) => void;
  onRemove: (l: Lot) => void;
  onRelist: (l: Lot) => void;
  onWithdraw: (l: Lot) => void;
}) {
  const [tab, setTab] = useState<Tab>('next');
  const next = lots.filter(isUpNext);
  const done = lots.filter(isDone);
  const buyNow = lots.filter(isBuyNowListed);
  return (
    <Sheet open={open} onClose={onClose} title="Run sheet">
      <Tabs value={tab} onChange={setTab} tabs={[
        { id: 'next', label: 'Up next', count: next.length },
        { id: 'done', label: 'Done', count: done.length },
        { id: 'buy', label: 'Buy Now', count: buyNow.length },
      ]} />
      <div className="mt-4 space-y-2">
        {tab === 'next' && (next.length === 0 ? <p className="py-6 text-center text-sm text-muted">Nothing queued. Use + Quick to snap and sell an item.</p> : next.map((l, i) => (
          <div key={l.id} className={`flex items-center gap-2.5 rounded-xl border p-2.5 ${i === 0 ? 'border-brand/60 bg-brand-soft' : 'border-line bg-panel-2'}`}>
            <Thumb src={l.imageUrl} title={l.title} category={category} className="size-11 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold">{i + 1}. {l.title}</div>
              <div className="truncate text-xs text-muted">{lotMeta(l)}</div>
            </div>
            <button type="button" className="flex size-9 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Edit ${l.title}`} onClick={() => onEdit(l)}>✎</button>
            <button type="button" className="flex size-9 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Remove ${l.title}`} onClick={() => onRemove(l)}>✕</button>
            <Button size="sm" disabled={lotRunning} loading={busy === `start-${l.id}`} onClick={() => onStart(l)} aria-label={`Start ${l.title}`}>▶</Button>
          </div>
        )))}

        {tab === 'done' && (done.length === 0 ? <p className="py-6 text-center text-sm text-muted">Nothing auctioned yet.</p> : done.map((l) => (
          <div key={l.id} className="flex items-center gap-2.5 rounded-xl bg-panel-2 p-2.5">
            <Thumb src={l.imageUrl} title={l.title} category={category} className="size-11 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold">{l.title}</div>
              {l.status === 'sold' && <div className="truncate text-xs font-bold text-gold">Sold {rupees(l.finalPricePaise)}{l.winnerHandle ? ` to @${l.winnerHandle}` : ''}</div>}
              {l.status === 'unsold' && <div className="text-xs text-muted">Passed (no bids)</div>}
              {l.status === 'settlement_failed' && <div className="text-xs text-bad">Payment failed · Boli support is checking</div>}
            </div>
            {l.status === 'unsold' && canRelist && (
              <Button size="sm" variant="secondary" onClick={() => onRelist(l)}>↻ Relist</Button>
            )}
          </div>
        )))}

        {tab === 'buy' && (buyNow.length === 0 ? <p className="py-6 text-center text-sm text-muted">No Buy Now items in this show.</p> : buyNow.map((l) => {
          const left = stock[l.id] ?? Math.max(0, l.quantity - l.quantitySold);
          return (
            <div key={l.id} className="flex items-center gap-2.5 rounded-xl bg-panel-2 p-2.5">
              <Thumb src={l.imageUrl} title={l.title} category={category} className="size-11 shrink-0 rounded-lg" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{l.title}</div>
                <div className="text-xs text-muted">{rupees(l.buyNowPricePaise)} · {left > 0 ? `${left} left` : 'Sold out'} · {l.quantitySold} sold</div>
              </div>
              {l.status === 'sold_out' && <Badge>Sold out</Badge>}
              <button type="button" className="flex size-9 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Edit ${l.title}`} onClick={() => onEdit(l)}>✎</button>
              {/* A sold-out listing has nothing left to withdraw (the server refuses it). */}
              {l.status !== 'sold_out' && left > 0 && <Button size="sm" variant="secondary" onClick={() => onWithdraw(l)}>Withdraw</Button>}
            </div>
          );
        }))}
      </div>
    </Sheet>
  );
}
