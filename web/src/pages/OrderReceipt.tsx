// Printable order receipt: /orders/:id/receipt (GET /api/orders/:id/receipt).
// Not a tax invoice: prices are GST-inclusive and a GST-registered seller issues their own invoice with
// the parcel. Shows the seller's full pickup address (Consumer Protection (E-Commerce) Rules 2020) but no
// phone numbers.
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { addressLines, dateIst, DOC_PRINT_CSS, DocLabel, DocToolbar, inr, PlatformBlock, type DocAddress } from '../components/PrintDoc';
import { isMaskedAddress, MASKED_ADDRESS_NOTE, placeLine } from '../components/seller/types';
import { Empty, ErrorState, PageSpinner } from '../components/ui';
import { ApiError, get } from '../lib/api';
import { dateTimeIst } from '../lib/format';
import { usePolicyRules } from './legal/rules';

export interface ReceiptData {
  orderId: string;
  receiptNumber: string;
  issuedAt: string;
  status: string;
  platform: { companyLegalName: string; companyAddress: string; gstin: string | null };
  seller: { legalName: string; storeName: string; gstin: string | null; address: DocAddress | null };
  /** For the seller of an old or refunded order the address is minimised (round 4, routes/route-utils.ts): `masked: true`. */
  buyer: { name: string; address: (DocAddress & { masked?: boolean }) | null };
  items: { title: string; pricePaise: number; kind: 'auction' | 'buy_now' | string }[];
  itemsTotalPaise: number;
  shippingPaise: number;
  totalPaise: number;
  refundedPaise: number;
  paidVia: 'wallet' | string;
}

const STATUS: Record<string, string> = {
  paid: 'Paid',
  packed: 'Paid · packed',
  shipped: 'Paid · shipped',
  delivered: 'Paid · delivered',
  completed: 'Paid · completed',
  disputed: 'Paid · issue under review',
  refunded: 'Refunded',
};

export function receiptStatus(r: Pick<ReceiptData, 'status' | 'refundedPaise' | 'totalPaise'>): string {
  const refunded = Math.max(0, r.refundedPaise ?? 0);
  if (r.status !== 'refunded' && refunded > 0 && refunded < r.totalPaise) return `${STATUS[r.status] ?? 'Paid'} · partly refunded`;
  return STATUS[r.status] ?? r.status;
}

type Load = { kind: 'loading' } | { kind: 'missing' } | { kind: 'error'; error: unknown } | { kind: 'ok'; r: ReceiptData };

/**
 * Where a receipt was opened from (`?from=seller|admin`), so Back and "not found" lead somewhere that viewer can open:
 * the order page exists only for the buyer.
 */
const ORIGINS = {
  seller: { back: '/seller/orders', label: 'Back to orders & shipping' },
  admin: { back: '/admin', label: 'Back to the admin console' },
} as const;

export function OrderReceipt() {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const from = params.get('from');
  const origin = from === 'seller' || from === 'admin' ? ORIGINS[from] : null;
  const [state, setState] = useState<Load>({ kind: 'loading' });

  const load = useCallback(async () => {
    try {
      const r = await get<ReceiptData>(`/orders/${encodeURIComponent(id)}/receipt`);
      if (!r || typeof r !== 'object' || !r.receiptNumber) throw new Error('This receipt couldn’t be read. Please try again later.');
      setState({ kind: 'ok', r });
    } catch (e) {
      // 404: not this account's order (the server never says whose it is), or no such order.
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) setState({ kind: 'missing' });
      else setState({ kind: 'error', error: e });
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const r = state.kind === 'ok' ? state.r : null;
  return (
    <div className="boli-doc-page min-h-dvh">
      <style>{DOC_PRINT_CSS}</style>
      <DocToolbar title="Order receipt" sub={r ? r.receiptNumber : `Order #${id.slice(0, 8)}`} backTo={origin?.back ?? `/orders/${id}`} canPrint={!!r} />
      {state.kind === 'loading' ? (
        <PageSpinner />
      ) : state.kind === 'missing' ? (
        <Empty
          icon="🧾"
          title="Receipt not found"
          body="It may belong to another account."
          action={<Link to={origin?.back ?? '/orders'} className="font-semibold text-brand">{origin?.label ?? 'See my orders'}</Link>}
        />
      ) : state.kind === 'error' ? (
        <ErrorState title="Couldn’t load this receipt" error={state.error} onRetry={load} />
      ) : (
        <div className="p-3 sm:p-4">
          <ReceiptDocument r={state.r} />
        </div>
      )}
    </div>
  );
}

export function ReceiptDocument({ r }: { r: ReceiptData }) {
  const items = Array.isArray(r.items) ? r.items : [];
  const refunded = Math.max(0, r.refundedPaise ?? 0);
  const sellerLines = addressLines(r.seller?.address);
  const buyerMasked = isMaskedAddress(r.buyer?.address);
  const buyerLines = buyerMasked ? [placeLine(r.buyer.address ?? {})].filter(Boolean) : addressLines(r.buyer?.address);
  const rules = usePolicyRules();
  const showStore = !!r.seller?.storeName && r.seller.storeName !== r.seller.legalName;
  return (
    <article aria-label={`Order receipt ${r.receiptNumber}`} className="boli-doc mx-auto max-w-2xl rounded-xl bg-white p-5 text-[13px] leading-snug text-black shadow-xl sm:p-8">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-black pb-4">
        <PlatformBlock p={r.platform} />
        <div className="sm:text-right">
          <h2 className="text-lg font-black uppercase tracking-wide">Order receipt</h2>
          <dl className="mt-1 grid grid-cols-[auto_auto] justify-start gap-x-3 sm:justify-end">
            <dt className="text-neutral-500">Receipt no.</dt>
            <dd className="font-mono font-semibold [overflow-wrap:anywhere]">{r.receiptNumber}</dd>
            <dt className="text-neutral-500">Date</dt>
            <dd>{dateIst(r.issuedAt)}</dd>
            <dt className="text-neutral-500">Order ID</dt>
            <dd className="break-all font-mono text-[11px]">{r.orderId}</dd>
            <dt className="text-neutral-500">Status</dt>
            <dd className="font-semibold">{receiptStatus(r)}</dd>
          </dl>
        </div>
      </div>

      <section className="grid gap-4 border-b border-neutral-300 py-4 sm:grid-cols-2 print:grid-cols-2">
        <div className="min-w-0">
          <DocLabel>Sold by</DocLabel>
          <div className="font-bold">{r.seller?.legalName || r.seller?.storeName}</div>
          {showStore && <div className="text-neutral-700">Store on Boli: {r.seller.storeName}</div>}
          {sellerLines.map((l, i) => (
            <div key={i} className="break-words text-neutral-700">{l}</div>
          ))}
          {r.seller?.gstin && (
            <div className="mt-1">
              GSTIN <span className="font-mono">{r.seller.gstin}</span>
            </div>
          )}
        </div>
        <div className="min-w-0">
          <DocLabel>Billed and shipped to</DocLabel>
          <div className="font-bold">{r.buyer?.name}</div>
          {buyerLines.map((l, i) => (
            <div key={i} className="break-words text-neutral-700">{l}</div>
          ))}
          {buyerMasked && <div className="text-neutral-500">{MASKED_ADDRESS_NOTE}</div>}
        </div>
      </section>

      <table className="mt-4 w-full border-collapse">
        <thead>
          <tr className="border-y border-neutral-400 text-left text-[11px] uppercase tracking-wide text-neutral-500">
            <th scope="col" className="w-7 py-1.5 pr-2 font-bold">#</th>
            <th scope="col" className="py-1.5 pr-2 font-bold">Item</th>
            <th scope="col" className="py-1.5 pr-2 font-bold">Type</th>
            <th scope="col" className="py-1.5 text-right font-bold">Amount</th>
          </tr>
        </thead>
        <tbody>
          {items.map((it, i) => (
            <tr key={i} className="border-b border-neutral-200 align-top">
              <td className="py-1.5 pr-2 text-neutral-500">{i + 1}</td>
              <td className="break-words py-1.5 pr-2 font-medium [overflow-wrap:anywhere]">{it.title}</td>
              <td className="whitespace-nowrap py-1.5 pr-2 text-neutral-700">{it.kind === 'auction' ? 'Auction win' : 'Buy Now'}</td>
              <td className="whitespace-nowrap py-1.5 text-right tabular-nums">{inr(it.pricePaise)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot className="boli-doc-keep">
          <tr>
            <th scope="row" colSpan={3} className="pt-2 pr-2 text-right font-normal text-neutral-700">Items total</th>
            <td className="pt-2 text-right tabular-nums">{inr(r.itemsTotalPaise)}</td>
          </tr>
          <tr>
            <th scope="row" colSpan={3} className="py-0.5 pr-2 text-right font-normal text-neutral-700">Shipping (once per show)</th>
            <td className="py-0.5 text-right tabular-nums">{inr(r.shippingPaise)}</td>
          </tr>
          <tr className="border-t-2 border-black text-[15px] font-black">
            <th scope="row" colSpan={3} className="py-1.5 pr-2 text-right">Total paid</th>
            <td className="py-1.5 text-right tabular-nums">{inr(r.totalPaise)}</td>
          </tr>
          {refunded > 0 && (
            <>
              <tr>
                <th scope="row" colSpan={3} className="py-0.5 pr-2 text-right font-normal text-neutral-700">Refunded to Boli wallet</th>
                <td className="py-0.5 text-right tabular-nums">{inr(-refunded)}</td>
              </tr>
              <tr className="font-bold">
                <th scope="row" colSpan={3} className="py-0.5 pr-2 text-right">Net paid</th>
                <td className="py-0.5 text-right tabular-nums">{inr(Math.max(0, r.totalPaise - refunded))}</td>
              </tr>
            </>
          )}
        </tfoot>
      </table>

      <p className="mt-3 text-neutral-700">
        Paid {r.paidVia === 'wallet' ? 'from the buyer’s Boli wallet' : `via ${r.paidVia}`} on {dateIst(r.issuedAt)}. All prices are in Indian rupees and include GST.
      </p>

      <section className="boli-doc-keep mt-4 space-y-1.5 border-t border-neutral-300 pt-3 text-[11.5px] leading-relaxed text-neutral-600">
        <p>
          <b className="text-neutral-800">This is an order receipt, not a tax invoice.</b> {r.seller?.gstin
            ? 'The seller is registered for GST and issues their own tax invoice with the parcel.'
            : 'If the seller is registered for GST, they issue their own tax invoice with the parcel.'}
        </p>
        <p>
          {r.platform?.companyLegalName || 'Boli Marketplace'} runs the Boli marketplace as an intermediary; the items above are sold by the seller named on this receipt.
          Problems with an order can be reported in the Boli app within {rules.disputeWindowHours} hours of delivery.
        </p>
        <p>Computer-generated receipt; no signature required. Printed {dateTimeIst()}.</p>
      </section>
    </article>
  );
}
