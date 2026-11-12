import { useState } from 'react';
import { rupees } from '../../lib/format';
import { newRequestId } from '../../lib/socket';
import { SaveLotButton } from '../SaveLotButton';
import { Badge, Button, ConfirmSheet, Sheet, Tabs, Thumb } from '../ui';
import { buyNowLeft, isBuyNowListed, isFinished, isUpcomingAuction, type ShowLot } from './types';

const MAX_QTY = 5; // same as the server's rules.maxBuyNowQty

export interface BuyRequest {
  lot: ShowLot;
  qty: number;
  /** One per confirm sheet: retries from the same sheet reuse its requestId, a new sheet is a new purchase. */
  attempt: string;
}

/** 'unknown': no definitive answer (slow network, server busy). The purchase may have gone through. */
export type BuyOutcome = 'done' | 'unknown';

/** Up next / Buy Now / Done for the live room. Buy Now always goes through a confirmation (BUYER_UX-8). */
export function ItemsSheet({
  open,
  onClose,
  title,
  category,
  lots,
  meHandle,
  isHost,
  connected,
  shippingFeePaise,
  shippingCovered,
  availablePaise,
  saved,
  onSavedChange,
  onDetails,
  onBuy,
  onNeedLogin,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  category?: string;
  lots: ShowLot[];
  meHandle?: string;
  isHost: boolean;
  /** Money buttons are off while the room is offline. */
  connected: boolean;
  shippingFeePaise: number;
  /** The buyer already has an order in this show, so no extra shipping. */
  shippingCovered: boolean;
  availablePaise?: number | null;
  saved: (l: ShowLot) => boolean;
  onSavedChange: (lotId: string, saved: boolean) => void;
  onDetails: (lotId: string) => void;
  /** Resolves 'unknown' when the outcome couldn't be confirmed (the sheet then stays open for a safe retry). */
  onBuy: (req: BuyRequest) => Promise<BuyOutcome | void>;
  /** Called instead of buying when nobody is logged in. */
  onNeedLogin?: () => void;
}) {
  const [tab, setTab] = useState<'next' | 'buy' | 'sold'>('next');
  const [confirm, setConfirm] = useState<BuyRequest | null>(null);
  /** The last tap in this sheet got no definitive answer. */
  const [unsure, setUnsure] = useState(false);
  const upcoming = lots.filter(isUpcomingAuction);
  const buyNow = lots.filter(isBuyNowListed);
  const done = lots.filter(isFinished);

  const pick = (lot: ShowLot) => {
    if (onNeedLogin) return onNeedLogin();
    setUnsure(false);
    setConfirm({ lot, qty: 1, attempt: newRequestId() });
  };
  const closeConfirm = () => {
    setConfirm(null);
    setUnsure(false);
  };

  const c = confirm;
  const cLeft = c ? buyNowLeft(c.lot) : 0;
  const unit = c?.lot.buyNowPricePaise ?? 0;
  const itemsTotal = c ? unit * c.qty : 0;
  const shipping = shippingCovered ? 0 : shippingFeePaise;
  const total = itemsTotal + shipping;

  return (
    <>
      <Sheet open={open} onClose={onClose} title={title}>
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'next', label: `Up next (${upcoming.length})` },
            { id: 'buy', label: `Buy Now (${buyNow.length})` },
            { id: 'sold', label: `Done (${done.length})` },
          ]}
        />
        <div className="mt-4 space-y-2">
          {tab === 'next' &&
            (upcoming.length ? (
              upcoming.map((l) => (
                <div key={l.id} className="flex items-center gap-2 rounded-xl bg-panel-2 p-2.5">
                  <button type="button" onClick={() => onDetails(l.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                    <Thumb src={l.imageUrl} title={l.title} category={category} className="size-12 shrink-0 rounded-lg" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-semibold">{l.title}</span>
                      <span className="block truncate text-xs text-muted">
                        {l.condition} · starts {rupees(l.startPricePaise)}
                      </span>
                    </span>
                    {l.type === 'sudden_death' && <Badge tone="bad">SD</Badge>}
                  </button>
                  {!isHost && <SaveLotButton lotId={l.id} title={l.title} saved={saved(l)} onChange={(v) => onSavedChange(l.id, v)} />}
                </div>
              ))
            ) : (
              <p className="py-6 text-center text-sm text-muted">No more auction items queued.</p>
            ))}

          {tab === 'buy' &&
            (buyNow.length ? (
              buyNow.map((l) => {
                const left = buyNowLeft(l);
                return (
                  <div key={l.id} className="flex items-center gap-2 rounded-xl bg-panel-2 p-2.5">
                    <button type="button" onClick={() => onDetails(l.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                      <Thumb src={l.imageUrl} title={l.title} category={category} className="size-12 shrink-0 rounded-lg" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-semibold">{l.title}</span>
                        <span className="block text-xs text-muted">{left > 0 ? `${left} left` : 'Sold out'}</span>
                      </span>
                    </button>
                    {!isHost && (
                      <Button
                        size="sm"
                        className="shrink-0"
                        disabled={left <= 0 || !connected}
                        onClick={() => pick(l)}
                        aria-label={`Buy ${l.title} for ${rupees(l.buyNowPricePaise)}`}
                      >
                        {rupees(l.buyNowPricePaise)}
                      </Button>
                    )}
                  </div>
                );
              })
            ) : (
              <p className="py-6 text-center text-sm text-muted">No Buy Now items in this show.</p>
            ))}

          {tab === 'sold' &&
            (done.length ? (
              done.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => onDetails(l.id)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl bg-panel-2 p-3 text-left text-sm"
                >
                  <span className="min-w-0 truncate">{l.title}</span>
                  <span className={`shrink-0 ${l.status === 'sold' ? 'font-bold text-gold' : 'text-muted'}`}>
                    {l.status === 'sold' ? `${rupees(l.finalPricePaise)} · ${l.winnerHandle === meHandle ? 'you' : `@${l.winnerHandle}`}` : 'Passed'}
                  </span>
                </button>
              ))
            ) : (
              <p className="py-6 text-center text-sm text-muted">Nothing sold yet.</p>
            ))}
        </div>
        {!connected && tab === 'buy' && <p className="mt-3 text-center text-xs text-bad">Reconnecting… buying is paused.</p>}
      </Sheet>

      <ConfirmSheet
        open={!!c}
        title={c ? `Buy ${c.lot.title}?` : ''}
        confirmLabel={c ? (unsure ? `Try again · ${rupees(total)}` : `Pay ${rupees(total)} from wallet`) : 'Pay'}
        onClose={closeConfirm}
        onConfirm={async () => {
          if (!c || !connected) return;
          const outcome = await onBuy(c);
          if (outcome === 'unknown') setUnsure(true);
          else closeConfirm();
        }}
        body={
          c && (
            <>
              <div className="flex items-center gap-3">
                <Thumb src={c.lot.imageUrl} title={c.lot.title} category={category} className="size-14 shrink-0 rounded-xl" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold text-white">{c.lot.title}</div>
                  <div className="text-xs text-muted">{c.lot.condition}</div>
                </div>
              </div>
              {unsure && (
                <p role="status" className="rounded-xl bg-gold/15 p-3 text-gold">
                  We couldn’t confirm this purchase yet. Check My orders, or tap Try again: it won’t charge you twice.
                </p>
              )}
              {cLeft > 1 && !unsure && (
                <div className="flex items-center justify-between">
                  <span>Quantity</span>
                  <span className="flex items-center gap-2">
                    <button
                      type="button"
                      aria-label="One less"
                      disabled={c.qty <= 1}
                      onClick={() => setConfirm({ ...c, qty: c.qty - 1 })}
                      className="size-9 rounded-full bg-panel-2 text-lg font-bold disabled:opacity-40"
                    >
                      −
                    </button>
                    <span className="w-6 text-center font-bold text-white" aria-live="polite">
                      {c.qty}
                    </span>
                    <button
                      type="button"
                      aria-label="One more"
                      disabled={c.qty >= Math.min(cLeft, MAX_QTY)}
                      onClick={() => setConfirm({ ...c, qty: c.qty + 1 })}
                      className="size-9 rounded-full bg-panel-2 text-lg font-bold disabled:opacity-40"
                    >
                      +
                    </button>
                  </span>
                </div>
              )}
              <dl className="space-y-1 rounded-xl bg-panel-2 p-3">
                <div className="flex justify-between">
                  <dt>
                    {rupees(unit)}
                    {c.qty > 1 ? ` × ${c.qty}` : ''}
                  </dt>
                  <dd>{rupees(itemsTotal)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt>Shipping</dt>
                  <dd>{shippingCovered ? 'already covered' : rupees(shipping)}</dd>
                </div>
                <div className="flex justify-between border-t border-line pt-1 font-bold text-white">
                  <dt>Total</dt>
                  <dd>{rupees(total)}</dd>
                </div>
              </dl>
              <p className="text-xs text-muted">
                {shippingCovered
                  ? 'Ships in one parcel with your other items from this show.'
                  : `Shipping is charged once per show: if you already bought or won here, it won’t be charged again.`}{' '}
                {availablePaise != null && `Wallet: ${rupees(availablePaise)} available.`}
              </p>
            </>
          )
        }
      />
    </>
  );
}
