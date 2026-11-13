// Packing & shipping: one parcel per buyer per show. Filter by show, bulk-pack, print slips,
// export for the courier, ship / correct tracking, answer disputes, cancel what can't be fulfilled.
import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { copyText } from '../../components/seller/clipboard';
import { downloadText, ordersToCsv } from '../../components/seller/csv';
import { estimateSettlement } from '../../components/seller/money';
import { ReasonSheet } from '../../components/seller/ReasonSheet';
import { isMaskedAddress, MASKED_ADDRESS_NOTE, placeLine, shortId, type SellerOrder } from '../../components/seller/types';
import { Badge, Button, Card, Empty, ErrorState, Field, Input, NEW_TAB, PageSpinner, Select, Sheet, Tabs, Textarea, Thumb, TopBar } from '../../components/ui';
import { useToast } from '../../components/toast';
import { get, patch, post, type ApiError } from '../../lib/api';
import { ORDER_STATUS, rupees, when } from '../../lib/format';
import { safeHref } from '../../lib/links';

type Tab = 'ship' | 'shipped' | 'disputed' | 'done';
const TAB_STATUS: Record<Tab, string[]> = {
  ship: ['paid', 'packed'],
  shipped: ['shipped', 'delivered'],
  disputed: ['disputed'],
  done: ['completed', 'refunded'],
};
const TABS = Object.keys(TAB_STATUS) as Tab[];
const isTab = (v: string | null): v is Tab => v !== null && (TABS as string[]).includes(v);
const CARRIERS = ['Delhivery', 'India Post', 'Blue Dart', 'DTDC', 'Ekart', 'Xpressbees', 'Shadowfax', 'Other'];
/** Why the seller cancels (POST /seller/orders/:id/cancel reasonCode). */
export type CancelCode = 'out_of_stock' | 'damaged_before_shipping' | 'other';
const CANCEL_CODES: { code: CancelCode; label: string; text: string }[] = [
  { code: 'out_of_stock', label: 'Out of stock', text: 'Sorry, this item is out of stock.' },
  { code: 'damaged_before_shipping', label: 'Damaged before shipping', text: 'Sorry, the item was damaged before it could be shipped.' },
  { code: 'other', label: 'Other reason', text: '' },
];
/** Out of stock or damaged, before the ship-by deadline: no strike (the server decides). */
export const cancelIsExcused = (code: CancelCode, shipBy: string | null, now = Date.now()) =>
  code !== 'other' && (!shipBy || new Date(shipBy).getTime() > now);

const remainingOf = (o: SellerOrder) => Math.max(0, o.totalPaise - (o.refundedPaise ?? 0));
const addressText = (o: SellerOrder) => {
  const a = o.shippingAddress;
  if (!a || isMaskedAddress(a)) return '';
  return `${a.name}${a.phone ? `, ${a.phone}` : ''}\n${a.line1}${a.line2 ? `, ${a.line2}` : ''}\n${placeLine(a)}`;
};

interface ShowOption {
  id: string;
  title: string;
  status?: string;
}

export function Fulfilment() {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: Tab = isTab(tabParam) ? tabParam : 'ship';
  const showId = params.get('showId') ?? '';
  const [orders, setOrders] = useState<SellerOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shows, setShows] = useState<ShowOption[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [shipFor, setShipFor] = useState<SellerOrder | null>(null);
  const [trackFor, setTrackFor] = useState<SellerOrder | null>(null);
  const [cancelFor, setCancelFor] = useState<SellerOrder | null>(null);
  const [respondFor, setRespondFor] = useState<SellerOrder | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const rows = await get<SellerOrder[]>(`/seller/orders${showId ? `?showId=${encodeURIComponent(showId)}` : ''}`);
      setOrders(showId ? rows.filter((o) => o.showId === showId) : rows);
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [showId]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    // Suspended sellers can't list shows; the filter then falls back to shows seen in orders.
    get<ShowOption[]>('/seller/shows')
      .then((rows) => setShows(rows.filter((s) => s.status === 'live' || s.status === 'ended')))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    setSelected(new Set());
  }, [tab, showId]);

  const setView = (next: { tab?: Tab; showId?: string }) => {
    const p = new URLSearchParams(params);
    if (next.tab) p.set('tab', next.tab);
    if (next.showId !== undefined) {
      if (next.showId) p.set('showId', next.showId);
      else p.delete('showId');
    }
    setParams(p, { replace: true });
  };

  const act = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      await fn();
      toast({ text: ok, tone: 'good' });
      return true;
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
      return false;
    } finally {
      setBusy(null);
      load();
    }
  };

  const copyAddress = async (o: SellerOrder) => {
    const ok = await copyText(addressText(o));
    toast(ok ? { text: 'Address copied', tone: 'good' } : { text: 'Couldn’t copy. Long-press the address to copy it instead.', tone: 'bad' });
  };

  if (!orders) {
    return (
      <div>
        <TopBar title="Orders & shipping" back="/seller" />
        {error ? <ErrorState title="Couldn’t load your orders" body={error} onRetry={load} /> : <PageSpinner />}
      </div>
    );
  }

  const inTab = (t: Tab) => orders.filter((o) => TAB_STATUS[t].includes(o.status));
  const list = inTab(tab);
  const packable = list.filter((o) => o.status === 'paid' && o.showStatus !== 'live');
  const chosen = packable.filter((o) => selected.has(o.id));
  const shippable = orders.filter((o) => (o.status === 'paid' || o.status === 'packed') && o.showStatus !== 'live');
  const showOptions: ShowOption[] = [...shows];
  for (const o of orders) if (!showOptions.some((s) => s.id === o.showId)) showOptions.push({ id: o.showId, title: o.showTitle });
  const printUrl = `/seller/orders/print${showId ? `?showId=${encodeURIComponent(showId)}` : ''}`;

  const toggle = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const bulkPack = async () => {
    const ids = chosen.map((o) => o.id);
    if (!ids.length || busy) return;
    setBusy('bulk');
    try {
      const r = await post<{ packed?: unknown } | null>('/seller/orders/bulk-pack', { orderIds: ids });
      const packed = typeof r?.packed === 'number' ? r.packed : Array.isArray(r?.packed) ? r.packed.length : ids.length;
      const skipped = ids.length - packed;
      toast({
        text: skipped > 0 ? `${packed} marked packed · ${skipped} skipped (changed meanwhile)` : `${packed} order${packed === 1 ? '' : 's'} marked packed`,
        tone: 'good',
      });
      setSelected(new Set());
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(null);
      load();
    }
  };

  const exportCsv = () => {
    if (!shippable.length) return toast({ text: 'No orders are ready to ship', tone: 'info' });
    const ok = downloadText(`boli-shipping-${new Date().toISOString().slice(0, 10)}.csv`, ordersToCsv(shippable));
    if (!ok) toast({ text: 'This browser can’t download files', tone: 'bad' });
  };

  return (
    <div>
      <TopBar title="Orders & shipping" back="/seller" />
      <div className="space-y-3 p-4">
        {error && <ErrorState compact title={`Couldn’t refresh: ${error}`} onRetry={load} />}
        <Tabs value={tab} onChange={(t) => setView({ tab: t })} tabs={[
          { id: 'ship', label: 'To ship', count: inTab('ship').length },
          { id: 'shipped', label: 'In transit' },
          { id: 'disputed', label: 'Disputes', count: inTab('disputed').length },
          { id: 'done', label: 'Completed' },
        ]} />

        {showOptions.length > 1 || showId ? (
          <Select aria-label="Filter by show" value={showId} onChange={(e) => setView({ showId: e.target.value })}>
            <option value="">All shows</option>
            {showOptions.map((s) => <option key={s.id} value={s.id}>{s.title}{s.status === 'live' ? ' (live)' : ''}</option>)}
          </Select>
        ) : null}

        {tab === 'ship' && shippable.length > 0 && (
          <div className="grid grid-cols-2 gap-2">
            <Link to={printUrl} className="rounded-xl border border-line px-3 py-2.5 text-center text-sm font-semibold">🖨 Packing slips</Link>
            <button type="button" onClick={exportCsv} className="rounded-xl border border-line px-3 py-2.5 text-center text-sm font-semibold">⬇ Courier CSV</button>
          </div>
        )}

        {tab === 'ship' && packable.length > 0 && (
          <div className="flex items-center gap-3 rounded-xl bg-panel px-3 py-2">
            <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
              <input type="checkbox" className="size-5 shrink-0 accent-brand" checked={chosen.length === packable.length}
                onChange={(e) => setSelected(e.target.checked ? new Set(packable.map((o) => o.id)) : new Set())} />
              <span className="truncate">Select all to pack ({packable.length})</span>
            </label>
            <Button size="sm" disabled={!chosen.length} loading={busy === 'bulk'} onClick={bulkPack}>Mark {chosen.length || ''} packed</Button>
          </div>
        )}

        {list.length === 0 ? (
          <Empty icon="📦" title="Nothing here" body={tab === 'ship' ? 'Orders appear here after your show ends.' : undefined} />
        ) : (
          <div className="space-y-3">
            {list.map((o) => (
              <OrderCard
                key={o.id}
                o={o}
                selectable={tab === 'ship' && o.status === 'paid' && o.showStatus !== 'live'}
                selected={selected.has(o.id)}
                onToggle={() => toggle(o.id)}
                busy={busy}
                onPack={() => act(`pack-${o.id}`, () => post(`/seller/orders/${o.id}/pack`), 'Marked packed')}
                onShip={() => setShipFor(o)}
                onTrack={() => setTrackFor(o)}
                onCancel={() => setCancelFor(o)}
                onRespond={() => setRespondFor(o)}
                onCopy={() => copyAddress(o)}
              />
            ))}
          </div>
        )}
        <p className="pt-3 text-center text-xs text-muted">Tip: record a short packing video. It protects you if a buyer raises an issue.</p>
      </div>

      {shipFor && <ShipSheet key={`ship-${shipFor.id}`} order={shipFor} mode="ship" onClose={() => setShipFor(null)} onDone={load} />}
      {trackFor && <ShipSheet key={`track-${trackFor.id}`} order={trackFor} mode="edit" onClose={() => setTrackFor(null)} onDone={load} />}
      {cancelFor && (
        <CancelSheet
          key={`cancel-${cancelFor.id}`}
          order={cancelFor}
          onSubmit={async (reasonCode, reason) => {
            let strike: boolean | undefined;
            const ok = await act(
              `cancel-${cancelFor.id}`,
              async () => {
                const r = await post<{ strike?: boolean } | null>(`/seller/orders/${cancelFor.id}/cancel`, { reason, reasonCode });
                strike = r?.strike;
              },
              'Order cancelled · buyer refunded',
            );
            if (ok && strike) toast({ text: 'This cancellation counts as a strike on your seller account', tone: 'info' });
            return ok;
          }}
          onClose={() => setCancelFor(null)}
        />
      )}
      {respondFor && (
        <ReasonSheet
          key={`respond-${respondFor.id}`}
          open
          title={`Your side · #${shortId(respondFor.id)}`}
          body="Boli support reads this before deciding. Mention packing videos, courier proof or what you offered the buyer."
          label="Response"
          minLength={10}
          maxLength={2000}
          initialText={respondFor.disputeSellerResponse ?? ''}
          tone="primary"
          confirmLabel="Send response"
          onSubmit={(response) => act(`respond-${respondFor.id}`, () => post(`/seller/orders/${respondFor.id}/dispute-response`, { response }), 'Response sent to Boli support')}
          onClose={() => setRespondFor(null)}
        />
      )}
    </div>
  );
}

function OrderCard({
  o,
  selectable,
  selected,
  onToggle,
  busy,
  onPack,
  onShip,
  onTrack,
  onCancel,
  onRespond,
  onCopy,
}: {
  o: SellerOrder;
  selectable: boolean;
  selected: boolean;
  onToggle: () => void;
  busy: string | null;
  onPack: () => void;
  onShip: () => void;
  onTrack: () => void;
  onCancel: () => void;
  onRespond: () => void;
  onCopy: () => void;
}) {
  const a = o.shippingAddress;
  const live = o.showStatus === 'live';
  const open = o.status === 'paid' || o.status === 'packed';
  const refunded = o.refundedPaise ?? 0;
  const evidence: string[] = (o.disputeEvidenceUrls ?? []).flatMap((u: unknown) => safeHref(u) ?? []);
  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        {selectable && (
          <input type="checkbox" aria-label={`Select order ${shortId(o.id)}`} className="mt-1 size-5 shrink-0 accent-brand" checked={selected} onChange={onToggle} />
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate font-bold">@{o.buyerHandle} · {rupees(o.totalPaise)}</div>
          <div className="truncate text-xs text-muted">{o.showTitle} · #{shortId(o.id)}</div>
        </div>
        <div className="shrink-0 text-right">
          <div className={`text-xs font-semibold ${ORDER_STATUS[o.status]?.tone ?? ''}`}>{ORDER_STATUS[o.status]?.label ?? o.status}</div>
          {o.slaFlagged && open && <Badge tone="bad">Late</Badge>}
        </div>
      </div>

      <ul className="mt-3 space-y-1.5 rounded-xl bg-panel-2 p-3 text-sm">
        {o.items.map((it) => (
          <li key={it.id} className="flex items-center gap-2">
            <Thumb src={it.imageUrl} title={it.title} className="size-8 shrink-0 rounded-md" />
            <span className="min-w-0 flex-1 truncate">{it.title}</span>
            <span className="shrink-0 text-muted">{rupees(it.pricePaise)}</span>
          </li>
        ))}
        <li className="flex justify-between text-xs text-muted"><span>Shipping (paid by buyer)</span><span>{rupees(o.shippingPaise)}</span></li>
        {refunded > 0 && <li className="flex justify-between text-xs text-bad"><span>Refunded to buyer</span><span>−{rupees(refunded)}</span></li>}
      </ul>

      {a && !live && (
        isMaskedAddress(a) ? (
          <div className="mt-3 text-sm">
            <div className="text-xs font-semibold text-muted">SHIPPED TO</div>
            <div>{[a.name, placeLine(a)].filter(Boolean).join(' · ')}</div>
            <div className="text-xs text-muted">{MASKED_ADDRESS_NOTE}</div>
          </div>
        ) : (
          <div className="mt-3 text-sm">
            <div className="text-xs font-semibold text-muted">SHIP TO</div>
            <div className="select-text">{a.name}{a.phone ? ` · ${a.phone}` : ''}</div>
            <div className="select-text text-muted">{a.line1}{a.line2 ? `, ${a.line2}` : ''}, {placeLine(a)}</div>
            {open && <button type="button" className="mt-1 text-xs font-semibold text-brand" onClick={onCopy}>Copy address</button>}
          </div>
        )
      )}

      {o.trackingNumber && (
        <div className="mt-2 flex items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 truncate">🚚 {o.carrier} · <span className="font-mono">{o.trackingNumber}</span></span>
          {o.status === 'shipped' && <button type="button" className="shrink-0 text-xs font-semibold text-brand" onClick={onTrack}>Edit tracking</button>}
        </div>
      )}

      {o.disputeReason && (
        <div className="mt-2 space-y-2 rounded-lg bg-bad/10 p-2.5 text-sm">
          <div className="text-bad">
            Buyer issue: <b className="capitalize">{o.disputeReason.replace(/_/g, ' ')}</b>{o.disputeDetails ? ` · “${o.disputeDetails}”` : ''}
          </div>
          {evidence.length > 0 && (
            <div className="flex gap-2 overflow-x-auto">
              {evidence.map((url) => (
                <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="shrink-0" aria-label={`Open buyer photo, ${NEW_TAB}`}>
                  <img src={url} alt="Buyer evidence" className="size-16 rounded-lg object-cover" loading="lazy" />
                </a>
              ))}
            </div>
          )}
          {o.disputeSellerResponse && <div className="text-xs text-muted">Your response: “{o.disputeSellerResponse}”</div>}
          {o.status === 'disputed' && (
            <Button size="sm" variant="secondary" className="w-full" onClick={onRespond}>{o.disputeSellerResponse ? 'Edit your response' : 'Respond to Boli support'}</Button>
          )}
        </div>
      )}

      {o.cancelReason && o.status === 'refunded' && <div className="mt-2 text-xs text-muted">Cancelled: {o.cancelReason}</div>}
      {o.shipBy && open && <div className={`mt-2 text-xs ${o.slaFlagged ? 'text-bad' : 'text-muted'}`}>Ship by {when(o.shipBy)}</div>}
      {live && (
        <div className="mt-2 text-xs text-gold">
          The show is still live: ship after it ends (more wins may be added).{' '}
          <Link to={`/seller/shows/${o.showId}/studio`} className="font-semibold underline">Open Studio</Link>
        </div>
      )}

      <Fees o={o} />
      <Link
        to={`/orders/${o.id}/receipt?from=seller`}
        aria-label={`Order receipt for order ${shortId(o.id)}`}
        className="mt-2 inline-block py-1 text-xs font-semibold text-brand"
      >
        🧾 Order receipt
      </Link>

      {open && !live && (
        <div className="mt-3 flex flex-wrap gap-2">
          {o.status === 'paid' && (
            <Button variant="secondary" size="sm" className="flex-1" loading={busy === `pack-${o.id}`} onClick={onPack}>Mark packed</Button>
          )}
          <Button size="sm" className="flex-1" onClick={onShip}>Add tracking & ship</Button>
          <button type="button" className="w-full pt-1 text-center text-xs text-muted underline" onClick={onCancel}>Can’t fulfil? Cancel & refund</button>
        </div>
      )}
    </Card>
  );
}

function Fees({ o }: { o: SellerOrder }) {
  if (o.status === 'refunded') return null;
  const est = estimateSettlement(o);
  // Prefer the server's split (its configured rates); fall back to the same formula client-side.
  const split = o.fees
    ? { commission: o.fees.commission, gst: o.fees.gst, tds: o.fees.tds, net: o.fees.sellerNet, done: !o.fees.estimated }
    : o.status === 'completed' && o.sellerNetPaise != null
      ? { commission: o.commissionPaise ?? 0, gst: o.gstPaise ?? 0, tds: o.tdsPaise ?? 0, net: o.sellerNetPaise, done: true }
      : { commission: est.commission, gst: est.gst, tds: est.tds, net: est.net, done: false };
  const done = split.done;
  const rows: [string, number][] = [
    ['Order value', est.gross],
    [`Commission (${o.commissionBps / 100}%)`, -split.commission],
    ['GST on commission', -split.gst],
    ['TDS', -split.tds],
  ];
  const net = split.net;
  return (
    <details className="mt-2 text-xs text-muted">
      <summary className="cursor-pointer select-none">{done ? `You received ${rupees(net)}` : `You get ≈ ${rupees(net)} after fees`}</summary>
      <dl className="mt-1.5 space-y-0.5 rounded-lg bg-panel-2 p-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between"><dt>{k}</dt><dd>{v < 0 ? `−${rupees(-v)}` : rupees(v)}</dd></div>
        ))}
        <div className="flex justify-between border-t border-line pt-1 font-semibold text-white"><dt>{done ? 'Paid to your earnings' : 'Estimated payout'}</dt><dd>{rupees(net)}</dd></div>
      </dl>
    </details>
  );
}

function CancelSheet({ order, onSubmit, onClose }: { order: SellerOrder; onSubmit: (code: CancelCode, reason: string) => Promise<boolean>; onClose: () => void }) {
  const [code, setCode] = useState<CancelCode | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const reason = text.trim();
  const refund = remainingOf(order);
  const excused = code ? cancelIsExcused(code, order.shipBy) : false;
  const problem = !code ? 'Pick a reason' : reason.length < 5 ? 'Tell the buyer why (at least 5 characters)' : null;
  const pick = (c: (typeof CANCEL_CODES)[number]) => {
    setCode(c.code);
    // Offer a ready message, but never overwrite what the seller typed themselves.
    setText((cur) => (!cur.trim() || CANCEL_CODES.some((x) => x.text === cur) ? c.text : cur));
  };
  const submit = async () => {
    if (problem || busy || !code) return;
    setBusy(true);
    let ok = false;
    try {
      ok = await onSubmit(code, reason);
    } finally {
      setBusy(false);
    }
    if (ok) onClose();
  };
  return (
    <Sheet open onClose={() => !busy && onClose()} title={`Cancel order #${shortId(order.id)}?`}>
      <div className="space-y-3">
        <p className="text-sm text-muted">
          @{order.buyerHandle} gets <b className="text-white">{rupees(refund)}</b> back in their wallet. A cancellation counts as a strike,
          unless the item is out of stock or was damaged and you cancel before the ship-by date.
        </p>
        <div className="grid gap-2" role="radiogroup" aria-label="Why are you cancelling?">
          {CANCEL_CODES.map((c) => (
            <button key={c.code} type="button" role="radio" aria-checked={code === c.code} onClick={() => pick(c)}
              className={`rounded-xl border px-3 py-2.5 text-left text-sm font-semibold ${code === c.code ? 'border-white bg-white text-black' : 'border-line text-muted'}`}>
              {c.label}
            </button>
          ))}
        </div>
        {code && (
          <p className={`rounded-xl px-3 py-2 text-xs ${excused ? 'bg-good/10 text-good' : 'bg-bad/10 text-bad'}`}>
            {excused
              ? 'No strike: you’re cancelling before the ship-by date because the item is out of stock or damaged.'
              : code === 'other'
                ? 'This cancellation counts as a strike on your seller account (one per show).'
                : 'The ship-by date has passed, so this cancellation counts as a strike (one per show).'}
          </p>
        )}
        <Field label="Message to the buyer" hint="At least 5 characters">
          <Textarea value={text} maxLength={300} placeholder="Tell the buyer why" onChange={(e) => setText(e.target.value)} />
        </Field>
        <div className="flex flex-col gap-2">
          <Button size="lg" variant="danger" className="w-full" loading={busy} disabled={!!problem} onClick={submit}>
            Cancel & refund {rupees(refund)}
          </Button>
          <Button variant="ghost" className="w-full" disabled={busy} onClick={onClose}>Keep the order</Button>
        </div>
      </div>
    </Sheet>
  );
}

function ShipSheet({ order, mode, onClose, onDone }: { order: SellerOrder; mode: 'ship' | 'edit'; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const known = !order.carrier || CARRIERS.includes(order.carrier);
  const [carrier, setCarrier] = useState(mode === 'edit' && order.carrier ? (known ? order.carrier : 'Other') : 'Delhivery');
  const [otherCarrier, setOtherCarrier] = useState(mode === 'edit' && !known ? (order.carrier ?? '') : '');
  const [tracking, setTracking] = useState(mode === 'edit' ? (order.trackingNumber ?? '') : '');
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const carrierName = carrier === 'Other' ? otherCarrier.trim() : carrier;
  const problem = carrierName.length < 2 ? 'Enter the courier name' : tracking.length < 4 ? 'Enter the tracking (AWB) number, at least 4 characters' : null;
  const unchanged = mode === 'edit' && carrierName === order.carrier && tracking === order.trackingNumber;
  const a = order.shippingAddress;

  const submit = async (confirmDuplicate: boolean) => {
    if (problem || busy) return;
    setBusy(true);
    try {
      const body = { carrier: carrierName, trackingNumber: tracking, ...(confirmDuplicate ? { confirmDuplicate: true } : {}) };
      if (mode === 'ship') await post(`/seller/orders/${order.id}/ship`, body);
      else await patch(`/seller/orders/${order.id}/tracking`, body);
      toast({ text: mode === 'ship' ? 'Shipped! Buyer notified' : 'Tracking updated. Buyer notified', tone: 'good' });
      onDone();
      onClose();
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'DUPLICATE_TRACKING' && !confirmDuplicate) {
        setDuplicate(err.message);
      } else {
        toast({ text: err.message, tone: 'bad' });
        if (err.code === 'STATE_CHANGED') {
          onDone();
          onClose();
        }
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open onClose={() => !busy && onClose()} title={`${mode === 'ship' ? 'Ship' : 'Edit tracking'} #${shortId(order.id)} → @${order.buyerHandle}`}>
      <div className="space-y-3">
        <div className="rounded-xl bg-panel-2 p-3 text-sm">
          <div className="text-xs font-semibold text-muted">{order.items.length} ITEM{order.items.length === 1 ? '' : 'S'} IN THIS PARCEL</div>
          <ul className="mt-1 space-y-0.5">
            {order.items.map((i) => <li key={i.id} className="truncate">☐ {i.title}</li>)}
          </ul>
          {a && <div className="mt-2 text-xs text-muted">To {[a.name, placeLine(a)].filter(Boolean).join(' · ')}</div>}
        </div>
        <Field label="Courier">
          <Select value={carrier} onChange={(e) => (setDuplicate(null), setCarrier(e.target.value))}>
            {CARRIERS.map((c) => <option key={c}>{c}</option>)}
          </Select>
        </Field>
        {carrier === 'Other' && (
          <Field label="Courier name"><Input value={otherCarrier} maxLength={60} onChange={(e) => setOtherCarrier(e.target.value)} /></Field>
        )}
        <Field label="Tracking / AWB number" hint={problem && tracking ? problem : undefined}>
          <Input value={tracking} maxLength={60} autoComplete="off" onChange={(e) => (setDuplicate(null), setTracking(e.target.value.replace(/\s+/g, '')))} />
        </Field>
        {duplicate ? (
          <div className="space-y-2 rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm">
            <p>{duplicate}</p>
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" className="flex-1" disabled={busy} onClick={() => setDuplicate(null)}>Fix number</Button>
              <Button size="sm" className="flex-1" loading={busy} onClick={() => submit(true)}>Use it anyway</Button>
            </div>
          </div>
        ) : (
          <Button className="w-full" loading={busy} disabled={!!problem || unchanged} onClick={() => submit(false)}>
            {mode === 'ship' ? 'Mark as shipped' : 'Save tracking'}
          </Button>
        )}
      </div>
    </Sheet>
  );
}
