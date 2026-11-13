// Printable packing slips: one slip per parcel with the address, order number and an item
// checklist with photos. Route: /seller/orders/print?showId=<id>[&all=1]
import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { isMaskedAddress, MASKED_ADDRESS_NOTE, placeLine, shortId, type Address, type SellerOrder } from '../../components/seller/types';
import { Button, ErrorState, PageSpinner } from '../../components/ui';
import { get } from '../../lib/api';
import { dateTimeIst, rupees } from '../../lib/format';
import { usePageTitle } from '../../lib/title';

const PRINT_CSS = `
@page { size: A4 portrait; margin: 10mm; }
@media print {
  html, body, #root { background: #fff !important; color: #000 !important; }
  .slip { break-inside: avoid; page-break-inside: avoid; }
}`;

interface SellerMe {
  storeName?: string;
  pickupAddress?: Address | null;
}

const isToShip = (o: SellerOrder) => (o.status === 'paid' || o.status === 'packed') && o.showStatus !== 'live';

export function PackingSlips() {
  const [params] = useSearchParams();
  const showId = params.get('showId') ?? '';
  const all = params.get('all') === '1';
  const [orders, setOrders] = useState<SellerOrder[] | null>(null);
  const [me, setMe] = useState<SellerMe | null>(null);
  const [error, setError] = useState<string | null>(null);
  usePageTitle('Packing slips');

  const load = useCallback(async () => {
    setError(null);
    try {
      const [rows, seller] = await Promise.all([
        get<SellerOrder[]>(`/seller/orders${showId ? `?showId=${encodeURIComponent(showId)}` : ''}`),
        get<SellerMe>('/seller/me').catch(() => null),
      ]);
      setOrders(rows.filter((o) => (!showId || o.showId === showId) && (all ? o.status !== 'refunded' : isToShip(o))));
      setMe(seller);
    } catch (e: any) {
      setError(e.message);
    }
  }, [showId, all]);
  useEffect(() => {
    load();
  }, [load]);

  if (error) return <ErrorState title="Couldn’t load packing slips" body={error} onRetry={load} />;
  if (!orders) return <PageSpinner />;
  const backTo = `/seller/orders${showId ? `?showId=${encodeURIComponent(showId)}` : ''}`;
  const pickup = me?.pickupAddress;
  const printedAt = dateTimeIst();

  return (
    <div className="min-h-dvh bg-ink print:bg-white">
      <style>{PRINT_CSS}</style>
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-line bg-ink/95 px-3 py-2.5 backdrop-blur print:hidden">
        <Link to={backTo} className="flex size-9 items-center justify-center rounded-full hover:bg-white/10" aria-label="Back to orders">←</Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-bold">Packing slips</h1>
          <p className="truncate text-xs text-muted">{orders.length} parcel{orders.length === 1 ? '' : 's'}{orders[0] && showId ? ` · ${orders[0].showTitle}` : ''}</p>
        </div>
        <Button size="sm" disabled={!orders.length} onClick={() => window.print()}>🖨 Print</Button>
      </header>

      {orders.length === 0 ? (
        <p className="px-6 py-16 text-center text-sm text-muted print:hidden">
          No parcels to pack{showId ? ' for this show' : ''}. Slips appear once a show has ended and orders are waiting to ship.
        </p>
      ) : (
        <div className="mx-auto max-w-2xl space-y-4 p-3 print:max-w-none print:space-y-3 print:p-0">
          {orders.map((o) => (
            <Slip key={o.id} o={o} storeName={me?.storeName} pickup={pickup ?? null} printedAt={printedAt} />
          ))}
        </div>
      )}
    </div>
  );
}

function Slip({ o, storeName, pickup, printedAt }: { o: SellerOrder; storeName?: string; pickup: Address | null; printedAt: string }) {
  const a = o.shippingAddress;
  return (
    <article className="slip rounded-xl border-2 border-dashed border-neutral-400 bg-white p-4 text-[13px] leading-snug text-black print:rounded-none">
      <div className="flex items-start justify-between gap-3 border-b border-neutral-300 pb-2">
        <div className="min-w-0">
          <div className="text-xs font-bold uppercase tracking-wide text-neutral-500">Boli · Packing slip</div>
          <div className="truncate font-semibold">{o.showTitle}</div>
        </div>
        <div className="shrink-0 text-right">
          <div className="font-mono text-lg font-black">#{shortId(o.id)}</div>
          <div className="text-xs text-neutral-500">{o.status === 'packed' ? 'Packed' : 'To pack'} · {printedAt}</div>
        </div>
      </div>

      <div className="grid gap-3 py-3 sm:grid-cols-[3fr_2fr] print:grid-cols-[3fr_2fr]">
        <div>
          <div className="text-[11px] font-bold uppercase text-neutral-500">Ship to</div>
          {a && isMaskedAddress(a) ? (
            <>
              {a.name ? <div className="text-base font-bold">{a.name}</div> : null}
              <div>{placeLine(a)}</div>
              <div className="font-semibold text-neutral-600">{MASKED_ADDRESS_NOTE}</div>
            </>
          ) : a ? (
            <>
              <div className="text-base font-bold">{a.name}</div>
              <div>{a.line1}{a.line2 ? `, ${a.line2}` : ''}</div>
              <div>{[a.city, a.state].filter(Boolean).join(', ')}</div>
              <div className="text-base font-black tracking-wider">PIN {a.pincode}</div>
              {a.phone ? <div>📞 {a.phone}</div> : null}
            </>
          ) : (
            <div className="font-semibold text-red-700">No address on this order. Contact Boli support before shipping.</div>
          )}
        </div>
        <div>
          <div className="text-[11px] font-bold uppercase text-neutral-500">From</div>
          <div className="font-semibold">{storeName ?? 'Seller'}</div>
          {pickup && (
            <div className="text-neutral-700">
              {pickup.line1}{pickup.line2 ? `, ${pickup.line2}` : ''}, {pickup.city}, {pickup.state} {pickup.pincode}
            </div>
          )}
        </div>
      </div>

      <table className="w-full border-collapse">
        <thead>
          <tr className="border-y border-neutral-300 text-left text-[11px] uppercase text-neutral-500">
            <th className="w-7 py-1">✓</th>
            <th className="py-1" colSpan={2}>Item ({o.items.length})</th>
            <th className="py-1 text-right">Price</th>
          </tr>
        </thead>
        <tbody>
          {o.items.map((it) => (
            <tr key={it.id} className="border-b border-neutral-200 align-middle">
              <td className="py-1.5"><span className="inline-block size-4 border-2 border-neutral-700" /></td>
              <td className="w-12 py-1.5">
                {it.imageUrl ? <img src={it.imageUrl} alt="" className="size-10 rounded object-cover" /> : <div className="size-10 rounded bg-neutral-200" />}
              </td>
              <td className="py-1.5 font-medium">{it.title}</td>
              <td className="py-1.5 text-right">{rupees(it.pricePaise)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-2 flex items-center justify-between gap-3 text-xs text-neutral-600">
        <span>Buyer @{o.buyerHandle} · paid online, no cash to collect</span>
        <span>Packed by ________</span>
      </div>
    </article>
  );
}
