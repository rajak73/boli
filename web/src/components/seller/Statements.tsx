// Monthly statement for GST/TDS reconciliation: GET /seller/statements?month=YYYY-MM (JSON totals and
// orders) and the same with &format=csv as a download.
import { useState } from 'react';
import { getText, get } from '../../lib/api';
import { rupees } from '../../lib/format';
import { useToast } from '../toast';
import { Button, Card, Input } from '../ui';
import { downloadText } from './csv';

export interface StatementTotals {
  orders: number;
  gross: number;
  refunded: number;
  commission: number;
  gst: number;
  tds: number;
  net: number;
  payouts: number | null;
}

const num = (...vs: unknown[]) => {
  for (const v of vs) if (typeof v === 'number' && Number.isFinite(v)) return v;
  return 0;
};

/** The current month as YYYY-MM in India time (statement months are IST months, whatever the phone's zone). */
export function thisMonth(now = new Date()) {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 7);
}

/**
 * Reads the statement totals (GET /seller/statements: { totals: { orders, grossPaise, commissionPaise,
 * gstPaise, tdsPaise, netPaise, refundedPaise, refundedOrdersPaise, payoutsPaise }, lines }), falling
 * back to summing the order lines.
 */
export function statementTotals(data: unknown): StatementTotals {
  const d = (data ?? {}) as Record<string, any>;
  const t = (d.totals ?? d.summary ?? {}) as Record<string, unknown>;
  const lines: Record<string, unknown>[] = Array.isArray(d.lines) ? d.lines : Array.isArray(d.orders) ? d.orders : [];
  const sum = (...keys: string[]) => lines.reduce((acc, o) => acc + num(...keys.map((k) => o[k])), 0);
  const pick = (keys: string[], lineKeys: string[]) => {
    const k = keys.find((x) => typeof t[x] === 'number');
    return k ? num(t[k]) : sum(...lineKeys);
  };
  const payoutKey = ['payoutsPaise', 'payouts'].find((x) => typeof t[x] === 'number');
  // Round 3 contract (orderCount, itemsTotalPaise, shippingPaise, sellerNetPaise) first; older key names as a fallback.
  const has = (k: string) => typeof t[k] === 'number';
  const grossNew = has('itemsTotalPaise') && has('shippingPaise') ? num(t.itemsTotalPaise) + num(t.shippingPaise) - num(t.refundedPaise) : null;
  return {
    orders: has('orderCount') ? num(t.orderCount) : typeof t.orders === 'number' ? t.orders : lines.length,
    gross: has('grossPaise') || grossNew === null ? pick(['grossPaise', 'gross', 'gmv'], ['grossPaise']) : grossNew,
    // Partial refunds on completed orders plus orders refunded in full during the month.
    refunded: pick(['refundedPaise', 'refunded'], ['refundedPaise']) + num(t.refundedOrdersPaise),
    commission: pick(['commissionPaise', 'commission'], ['commissionPaise']),
    gst: pick(['gstPaise', 'gst'], ['gstPaise']),
    tds: pick(['tdsPaise', 'tds'], ['tdsPaise']),
    net: pick(['sellerNetPaise', 'netPaise', 'net', 'sellerNet'], ['sellerNetPaise', 'netPaise']),
    payouts: payoutKey ? num(t[payoutKey]) : null,
  };
}

export function Statements() {
  const toast = useToast();
  const [month, setMonth] = useState(thisMonth);
  const [data, setData] = useState<{ month: string; totals: StatementTotals } | null>(null);
  const [busy, setBusy] = useState<'view' | 'csv' | null>(null);
  const valid = /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month <= thisMonth();

  const view = async () => {
    if (!valid || busy) return;
    setBusy('view');
    try {
      const r = await get(`/seller/statements?month=${encodeURIComponent(month)}`);
      setData({ month, totals: statementTotals(r) });
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(null);
    }
  };
  const csv = async () => {
    if (!valid || busy) return;
    setBusy('csv');
    try {
      const text = await getText(`/seller/statements?month=${encodeURIComponent(month)}&format=csv`);
      if (!downloadText(`boli-statement-${month}.csv`, text)) toast({ text: 'This browser can’t download files', tone: 'bad' });
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(null);
    }
  };

  const t = data?.month === month ? data.totals : null;
  const rows: [string, number][] = t
    ? [
        ['Sales', t.gross],
        ['Commission', -t.commission],
        ['GST on commission', -t.gst],
        ['TDS', -t.tds],
      ]
    : [];
  return (
    <Card className="space-y-3 p-4">
      <div>
        <h3 className="font-bold">Monthly statement</h3>
        <p className="text-xs text-muted">Quick totals and the CSV for your accountant. For a printable statement with the tax invoice, open Monthly statements above.</p>
      </div>
      <div className="flex items-center gap-2">
        <Input type="month" aria-label="Statement month" value={month} max={thisMonth()} onChange={(e) => setMonth(e.target.value)} className="min-w-0 flex-1" />
        <Button size="sm" variant="secondary" loading={busy === 'view'} disabled={!valid || !!busy} onClick={view}>View</Button>
        <Button size="sm" variant="secondary" loading={busy === 'csv'} disabled={!valid || !!busy} onClick={csv}>⬇ CSV</Button>
      </div>
      {t && (
        <dl className="space-y-0.5 rounded-xl bg-panel-2 p-3 text-sm" aria-label={`Statement ${month}`}>
          <div className="mb-1 flex justify-between text-xs text-muted"><dt>Orders</dt><dd>{t.orders}</dd></div>
          {rows.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3 text-muted">
              <dt>{k}</dt>
              <dd>{v < 0 ? `−${rupees(-v)}` : rupees(v)}</dd>
            </div>
          ))}
          <div className="flex justify-between gap-3 border-t border-line pt-1 font-semibold">
            <dt>Net earnings</dt>
            <dd>{rupees(t.net)}</dd>
          </div>
          {t.refunded > 0 && <div className="flex justify-between text-xs text-muted"><dt>Refunded to buyers</dt><dd>{rupees(t.refunded)}</dd></div>}
          {t.payouts !== null && <div className="flex justify-between text-xs text-muted"><dt>Paid out this month</dt><dd>{rupees(t.payouts)}</dd></div>}
        </dl>
      )}
    </Card>
  );
}
