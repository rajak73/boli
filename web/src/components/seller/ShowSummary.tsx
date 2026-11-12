// Per-show money summary (GET /seller/shows/:id `summary`): what the show sold and what reaches the
// seller after commission, GST on commission and TDS. Open orders are estimates until they complete.
import { rupees } from '../../lib/format';

export interface ShowMoneySummary {
  gmv: number;
  refunded: number;
  orders: number;
  commission: number;
  gst: number;
  tds: number;
  sellerNet: number;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Reads the summary defensively (older servers don't send it). */
export function summaryOf(show: unknown): ShowMoneySummary | null {
  const s = (show as { summary?: Record<string, unknown> } | null | undefined)?.summary;
  if (!s || typeof s !== 'object') return null;
  return {
    gmv: num(s.gmv),
    refunded: num(s.refunded),
    orders: num(s.orders),
    commission: num(s.commission),
    gst: num(s.gst),
    tds: num(s.tds),
    sellerNet: num(s.sellerNet),
  };
}

export function ShowSummary({ summary, className = '' }: { summary: ShowMoneySummary; className?: string }) {
  const rows: [string, number][] = [
    ['Sales (after refunds)', summary.gmv],
    ['Commission', -summary.commission],
    ['GST on commission', -summary.gst],
    ['TDS', -summary.tds],
  ];
  return (
    <section aria-label="Show summary" className={`rounded-xl bg-panel-2 p-3 text-sm ${className}`}>
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <h3 className="font-bold">Show summary</h3>
        <span className="text-xs text-muted">
          {summary.orders} order{summary.orders === 1 ? '' : 's'}
          {summary.refunded > 0 ? ` · ${rupees(summary.refunded)} refunded` : ''}
        </span>
      </div>
      <dl className="space-y-0.5">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-3 text-muted">
            <dt>{k}</dt>
            <dd>{v < 0 ? `−${rupees(-v)}` : rupees(v)}</dd>
          </div>
        ))}
        <div className="flex justify-between gap-3 border-t border-line pt-1 font-semibold">
          <dt>Your payout</dt>
          <dd>{rupees(summary.sellerNet)}</dd>
        </div>
      </dl>
      <p className="mt-1.5 text-[11px] text-muted">Open orders are estimates until they complete. Shipping is passed to you on top.</p>
    </section>
  );
}
