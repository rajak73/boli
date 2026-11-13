// Printable seller monthly statement: /seller/statements?month=YYYY-MM (GET /api/seller/statements).
// Orders whose escrow was released in that India-time month, with commission, GST on commission, TDS
// (s.194-O) and the net payout, plus the "Tax invoice for platform services" for the commission.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { dateIst, DOC_PRINT_CSS, DocLabel, DocToolbar, inr, PlatformBlock } from '../../components/PrintDoc';
import { ErrorState, PageSpinner, Select } from '../../components/ui';
import { get } from '../../lib/api';
import { dateTimeIst, plural } from '../../lib/format';

export interface StatementOrder {
  orderId: string;
  completedAt: string;
  itemsTotalPaise: number;
  shippingPaise: number;
  refundedPaise: number;
  commissionPaise: number;
  gstPaise: number;
  tdsPaise: number;
  sellerNetPaise: number;
}

export interface StatementData {
  month: string;
  statementNumber: string;
  seller: { legalName: string; storeName: string; gstin: string | null; panMasked: string | null };
  platform: { companyLegalName: string; companyAddress: string; gstin: string | null };
  orders: StatementOrder[];
  /** GST on commission and TDS rates in basis points (1800 = 18%, 10 = 0.1%), when the server sends them. */
  rates?: { gstOnCommissionBps?: number; tdsBps?: number } | null;
  totals: {
    itemsTotalPaise: number;
    shippingPaise: number;
    refundedPaise: number;
    commissionPaise: number;
    gstPaise: number;
    tdsPaise: number;
    sellerNetPaise: number;
    orderCount: number;
  };
}

const IST_OFFSET_MS = 330 * 60_000; // India has no daylight saving

/** The current month in India time, YYYY-MM (a statement month never follows the phone's zone). */
export function istMonth(now: number = Date.now()): string {
  return new Date(now + IST_OFFSET_MS).toISOString().slice(0, 7);
}

/** The last `n` India-time months, newest first: ["2026-11", "2026-10", …]. */
export function lastIstMonths(n = 12, now: number = Date.now()): string[] {
  const [y, m] = istMonth(now).split('-').map(Number);
  return Array.from({ length: n }, (_, i) => {
    const k = y * 12 + (m - 1) - i;
    return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`;
  });
}

/** "2026-11" -> "November 2026". */
export function monthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return ym;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** "1 Nov 2026 – 30 Nov 2026" for "2026-11". */
export function monthPeriod(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return ym;
  const fmt = (d: number) => new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return `${fmt(1)} – ${fmt(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
}

type Load = { kind: 'loading' } | { kind: 'error'; error: unknown } | { kind: 'ok'; s: StatementData };

export function SellerStatements() {
  const [params, setParams] = useSearchParams();
  const months = lastIstMonths(12);
  const asked = params.get('month') ?? '';
  const month = months.includes(asked) ? asked : months[0];
  const [state, setState] = useState<Load>({ kind: 'loading' });
  // Only the latest request may fill the page: on a slow network, switching months quickly must not let the
  // answer for the month that was left arrive late and replace the one that was picked.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const ticket = ++latest.current;
    setState({ kind: 'loading' });
    try {
      const s = await get<StatementData>(`/seller/statements?month=${encodeURIComponent(month)}`);
      if (!s || typeof s !== 'object' || !s.totals || !Array.isArray(s.orders)) throw new Error('This statement couldn’t be read. Please try again later.');
      if (ticket === latest.current) setState({ kind: 'ok', s });
    } catch (e) {
      if (ticket === latest.current) setState({ kind: 'error', error: e });
    }
  }, [month]);
  useEffect(() => {
    load();
  }, [load]);

  const s = state.kind === 'ok' ? state.s : null;
  return (
    <div className="boli-doc-page min-h-dvh">
      <style>{DOC_PRINT_CSS}</style>
      <DocToolbar title="Monthly statement" sub={monthLabel(month)} backTo="/seller" canPrint={state.kind === 'ok'}>
        <Select
          aria-label="Statement month"
          value={month}
          onChange={(e) => setParams((p) => {
            const next = new URLSearchParams(p);
            next.set('month', e.target.value);
            return next;
          }, { replace: true })}
        >
          {months.map((m, i) => (
            <option key={m} value={m}>
              {monthLabel(m)}
              {i === 0 ? ' (this month)' : ''}
            </option>
          ))}
        </Select>
      </DocToolbar>
      {state.kind === 'loading' ? (
        <PageSpinner />
      ) : state.kind === 'error' ? (
        <ErrorState
          title="Couldn’t load this statement"
          error={state.error}
          onRetry={load}
          action={<Link to="/seller" className="text-sm font-semibold text-muted underline">Back to the dashboard</Link>}
        />
      ) : s ? (
        <div className="p-3 sm:p-4">
          <StatementDocument s={s} current={month === months[0]} />
        </div>
      ) : null}
    </div>
  );
}

export function StatementDocument({ s, current }: { s: StatementData; current: boolean }) {
  const t = s.totals;
  const orders = s.orders;
  const sales = t.itemsTotalPaise + t.shippingPaise;
  const count = typeof t.orderCount === 'number' ? t.orderCount : orders.length;
  const { gst, tds } = ratesOf(s);
  const summary: [string, number][] = [
    ['Sales (items + shipping)', sales],
    ['Less: refunds to buyers', -t.refundedPaise],
    ['Less: Boli commission', -t.commissionPaise],
    [`Less: GST @ ${gst} on commission`, -t.gstPaise],
    [`Less: TDS @ ${tds} under section 194-O`, -t.tdsPaise],
  ];
  const num = 'whitespace-nowrap py-1 pl-2 text-right tabular-nums';
  return (
    <article aria-label={`Monthly statement ${s.statementNumber}`} className="boli-doc mx-auto max-w-2xl rounded-xl bg-white p-5 text-[13px] leading-snug text-black shadow-xl sm:p-8">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-black pb-4">
        <PlatformBlock p={s.platform} />
        <div className="sm:text-right">
          <h2 className="text-lg font-black uppercase tracking-wide">Monthly statement</h2>
          <dl className="mt-1 grid grid-cols-[auto_auto] justify-start gap-x-3 sm:justify-end">
            <dt className="text-neutral-500">Statement no.</dt>
            <dd className="font-mono font-semibold [overflow-wrap:anywhere]">{s.statementNumber}</dd>
            <dt className="text-neutral-500">Period</dt>
            <dd>{monthPeriod(s.month)}</dd>
            <dt className="text-neutral-500">Generated</dt>
            <dd>{dateTimeIst()}</dd>
          </dl>
        </div>
      </div>

      {current && (
        <p className="boli-doc-keep mt-3 rounded border border-amber-400 bg-amber-50 px-3 py-2 text-amber-900">
          Provisional: {monthLabel(s.month)} isn’t over yet, so orders released later this month will still be added.
        </p>
      )}

      <section className="grid gap-4 border-b border-neutral-300 py-4 sm:grid-cols-2 print:grid-cols-2">
        <div className="min-w-0">
          <DocLabel>Statement for</DocLabel>
          <div className="font-bold">{s.seller.legalName || s.seller.storeName}</div>
          {s.seller.storeName && s.seller.storeName !== s.seller.legalName && <div className="text-neutral-700">Store on Boli: {s.seller.storeName}</div>}
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3">
            <dt className="text-neutral-500">GSTIN</dt>
            <dd className="font-mono">{s.seller.gstin || 'Not registered'}</dd>
            {s.seller.panMasked && (
              <>
                <dt className="text-neutral-500">PAN</dt>
                <dd className="font-mono">{s.seller.panMasked}</dd>
              </>
            )}
          </dl>
        </div>
        <div className="boli-doc-keep min-w-0">
          <DocLabel>Summary</DocLabel>
          <table className="w-full border-collapse">
            <tbody>
              {summary.map(([k, v]) => (
                <tr key={k}>
                  <th scope="row" className="py-0.5 pr-2 text-left font-normal text-neutral-700">{k}</th>
                  <td className="whitespace-nowrap py-0.5 text-right tabular-nums">{inr(v)}</td>
                </tr>
              ))}
              <tr className="border-t-2 border-black font-black">
                <th scope="row" className="py-1 pr-2 text-left">Net payout to you</th>
                <td className="whitespace-nowrap py-1 text-right tabular-nums">{inr(t.sellerNetPaise)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <h3 className="mt-4 font-bold">Orders released from escrow ({count})</h3>
      <div className="boli-doc-scroll mt-1 overflow-x-auto" role="region" aria-label="Orders in this statement" tabIndex={0}>
        <table className="w-full min-w-[640px] border-collapse text-[11.5px] print:min-w-0">
          <thead>
            <tr className="border-y border-neutral-400 text-[10.5px] uppercase tracking-wide text-neutral-500">
              <th scope="col" className="py-1.5 pr-2 text-left font-bold">Order</th>
              <th scope="col" className="py-1.5 pr-2 text-left font-bold">Released</th>
              <th scope="col" className="py-1.5 pl-2 text-right font-bold">Items</th>
              <th scope="col" className="py-1.5 pl-2 text-right font-bold">Shipping</th>
              <th scope="col" className="py-1.5 pl-2 text-right font-bold">Refunded</th>
              <th scope="col" className="py-1.5 pl-2 text-right font-bold">Commission</th>
              <th scope="col" className="py-1.5 pl-2 text-right font-bold">GST</th>
              <th scope="col" className="py-1.5 pl-2 text-right font-bold">TDS</th>
              <th scope="col" className="py-1.5 pl-2 text-right font-bold">Net payout</th>
            </tr>
          </thead>
          <tbody>
            {orders.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-4 text-center text-neutral-500">
                  No orders were released from escrow in {monthLabel(s.month)}.
                </td>
              </tr>
            ) : (
              orders.map((o) => (
                <tr key={o.orderId} className="border-b border-neutral-200">
                  <td className="whitespace-nowrap py-1 pr-2 font-mono">#{o.orderId.slice(0, 8)}</td>
                  <td className="whitespace-nowrap py-1 pr-2">{dateIst(o.completedAt)}</td>
                  <td className={num}>{inr(o.itemsTotalPaise)}</td>
                  <td className={num}>{inr(o.shippingPaise)}</td>
                  <td className={num}>{o.refundedPaise ? inr(-o.refundedPaise) : inr(0)}</td>
                  <td className={num}>{inr(-o.commissionPaise)}</td>
                  <td className={num}>{inr(-o.gstPaise)}</td>
                  <td className={num}>{inr(-o.tdsPaise)}</td>
                  <td className={`${num} font-semibold`}>{inr(o.sellerNetPaise)}</td>
                </tr>
              ))
            )}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-black font-bold">
              <th scope="row" colSpan={2} className="py-1.5 pr-2 text-left">Total · {plural(count, 'order')}</th>
              <td className={num}>{inr(t.itemsTotalPaise)}</td>
              <td className={num}>{inr(t.shippingPaise)}</td>
              <td className={num}>{t.refundedPaise ? inr(-t.refundedPaise) : inr(0)}</td>
              <td className={num}>{inr(-t.commissionPaise)}</td>
              <td className={num}>{inr(-t.gstPaise)}</td>
              <td className={num}>{inr(-t.tdsPaise)}</td>
              <td className={num}>{inr(t.sellerNetPaise)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      {t.commissionPaise > 0 ? (
        <TaxInvoice s={s} provisional={current} />
      ) : (
        <p className="mt-4 text-neutral-600">No platform fees were charged for {monthLabel(s.month)}, so there is no tax invoice for platform services.</p>
      )}

      <section className="boli-doc-keep mt-4 space-y-1.5 border-t border-neutral-300 pt-3 text-[11.5px] leading-relaxed text-neutral-600">
        {t.tdsPaise > 0 && (
          <p>
            TDS of {inr(t.tdsPaise)} under section 194-O of the Income-tax Act ({tds} of gross sales) was withheld from these payouts. It is deposited
            against your PAN and shows in Form 26AS after the quarterly TDS return is filed.
          </p>
        )}
        <p>Commission is charged on item value only; shipping is passed to you in full. Refunds are taken from item value first.</p>
        <p>All amounts are in Indian rupees. Dates are India time (IST). Computer-generated statement; no signature required.</p>
      </section>
    </article>
  );
}

/** "18%" / "0.1%" from the server's basis points, or the standard rates. */
export function ratesOf(s: Pick<StatementData, 'rates'>): { gst: string; tds: string } {
  const pct = (bps: unknown, fallback: string) => (typeof bps === 'number' && Number.isFinite(bps) && bps >= 0 ? `${bps / 100}%` : fallback);
  return { gst: pct(s.rates?.gstOnCommissionBps, '18%'), tds: pct(s.rates?.tdsBps, '0.1%') };
}

/**
 * The tax invoice for Boli's fees. For the month that is still running it is only a preview: its amounts change as
 * more orders are released, so it carries no invoice date (that would be the month's last day, in the future) and
 * says plainly that it isn't valid as a tax invoice yet. Two printouts with one invoice number and different amounts
 * must never both look final.
 */
function TaxInvoice({ s, provisional = false }: { s: StatementData; provisional?: boolean }) {
  const t = s.totals;
  const { gst } = ratesOf(s);
  const lastDay = (() => {
    const [y, m] = s.month.split('-').map(Number);
    return new Date(Date.UTC(y, m, 0, 12)).toISOString();
  })();
  return (
    <section
      aria-label="Tax invoice for platform services"
      className={`boli-doc-keep mt-5 rounded border-2 p-3 ${provisional ? 'border-dashed border-amber-500' : 'border-black'}`}
    >
      <h3 className="text-[15px] font-black uppercase tracking-wide">
        Tax invoice for platform services{provisional ? <span className="ml-2 align-middle text-[11px] text-amber-800">Provisional</span> : null}
      </h3>
      {provisional && (
        <p className="mt-1 text-[11.5px] font-semibold text-amber-900">
          Not valid as a tax invoice until {monthLabel(s.month)} ends: the amounts can still change. The final invoice is dated {dateIst(lastDay)}.
        </p>
      )}
      <div className="mt-2 grid gap-3 sm:grid-cols-3 print:grid-cols-3">
        <div className="min-w-0">
          <DocLabel>Supplier</DocLabel>
          <div className="font-semibold">{s.platform.companyLegalName}</div>
          <div className="whitespace-pre-line break-words text-neutral-700">{s.platform.companyAddress}</div>
          {s.platform.gstin && (
            <div>
              GSTIN <span className="font-mono">{s.platform.gstin}</span>
            </div>
          )}
        </div>
        <div className="min-w-0">
          <DocLabel>Recipient</DocLabel>
          <div className="font-semibold">{s.seller.legalName || s.seller.storeName}</div>
          <div>
            GSTIN <span className="font-mono">{s.seller.gstin || 'Unregistered'}</span>
          </div>
        </div>
        <div className="min-w-0">
          <DocLabel>Invoice</DocLabel>
          <div>
            No. <span className="font-mono">{s.statementNumber}</span>
          </div>
          {provisional ? <div className="text-neutral-500">Date: after the month ends</div> : <div>Date {dateIst(lastDay)}</div>}
        </div>
      </div>
      <table className="mt-3 w-full border-collapse">
        <thead>
          <tr className="border-y border-neutral-400 text-[10.5px] uppercase tracking-wide text-neutral-500">
            <th scope="col" className="py-1 pr-2 text-left font-bold">Description</th>
            <th scope="col" className="py-1 pl-2 text-right font-bold">Taxable value</th>
            <th scope="col" className="py-1 pl-2 text-right font-bold">GST @ {gst}</th>
            <th scope="col" className="py-1 pl-2 text-right font-bold">Total</th>
          </tr>
        </thead>
        <tbody>
          <tr className="border-b border-neutral-200">
            <td className="py-1 pr-2">
              Marketplace commission, {plural(t.orderCount ?? s.orders.length, 'order')}, {monthPeriod(s.month)}
            </td>
            <td className="whitespace-nowrap py-1 pl-2 text-right tabular-nums">{inr(t.commissionPaise)}</td>
            <td className="whitespace-nowrap py-1 pl-2 text-right tabular-nums">{inr(t.gstPaise)}</td>
            <td className="whitespace-nowrap py-1 pl-2 text-right font-bold tabular-nums">{inr(t.commissionPaise + t.gstPaise)}</td>
          </tr>
        </tbody>
      </table>
      <p className="mt-2 text-[11.5px] text-neutral-600">
        GST is IGST for an inter-state supply, or half CGST and half SGST within the same state. The fee was deducted from your payouts, so nothing is due.
      </p>
    </section>
  );
}
