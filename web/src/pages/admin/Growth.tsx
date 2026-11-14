// Growth: founder metrics week by week (Monday to Sunday, IST), from GET /admin/growth (round 7).
import { useCallback, useEffect, useState } from 'react';
import { Card, PageSpinner } from '../../components/ui';
import { get } from '../../lib/api';
import { rupees } from '../../lib/format';
import { ErrorLine } from './shared';

export interface GrowthWeek {
  start: string;
  partial: boolean;
  signups: number;
  buyers: number;
  firstTimeBuyers: number;
  repeatBuyers: number;
  orders: number;
  gmv: number;
  shows: number;
  avgPeakViewers: number | null;
  offered: number;
  sold: number;
  sellThrough: number | null;
  newSellers: number;
}

export interface GrowthData {
  weeks: GrowthWeek[];
  repeatRate: { buyers: number; repeatBuyers: number; rate: number | null };
  topSellers: { sellerId: string; storeName: string; orders: number; gmv: number; shows: number; avgPeakViewers: number | null }[];
}

const WEEK_CHOICES = [8, 12, 26] as const;

/** "10 Jun": the Monday a week starts on, in IST. */
export function weekLabel(start: string): string {
  return new Date(start).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
}

/** Change from `prev` to `cur`: "+12%", "−5%", "new" (from zero), or "" when both are zero. */
export function change(cur: number, prev: number): string {
  if (!prev) return cur ? 'new' : '';
  const p = Math.round(((cur - prev) / prev) * 100);
  return p > 0 ? `+${p}%` : p < 0 ? `−${-p}%` : '±0%';
}

const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);

export function Growth() {
  const [weeks, setWeeks] = useState<(typeof WEEK_CHOICES)[number]>(8);
  const [data, setData] = useState<GrowthData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await get<GrowthData>(`/admin/growth?weeks=${weeks}`));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [weeks]);
  useEffect(() => {
    load();
  }, [load]);

  if (!data) return error ? <ErrorLine text={error} onRetry={load} /> : <PageSpinner />;
  // The last full week against the one before (the current week is still running).
  const [, last, before] = data.weeks;
  const tiles: { label: string; value: string; delta: string }[] = last
    ? [
        { label: 'GMV', value: rupees(last.gmv), delta: before ? change(last.gmv, before.gmv) : '' },
        { label: 'Orders', value: String(last.orders), delta: before ? change(last.orders, before.orders) : '' },
        { label: 'Buyers', value: String(last.buyers), delta: before ? change(last.buyers, before.buyers) : '' },
        { label: 'Signups', value: String(last.signups), delta: before ? change(last.signups, before.signups) : '' },
      ]
    : [];
  const rr = data.repeatRate;

  return (
    <div className="space-y-5">
      {error && <ErrorLine text={error} onRetry={load} />}
      {last && (
        <section aria-label="Last week">
          <h2 className="mb-2 text-sm font-bold text-muted">Last full week (from {weekLabel(last.start)}){before ? ', against the week before' : ''}</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {tiles.map((t) => (
              <Card key={t.label} className="p-4">
                <div className="text-xs text-muted">{t.label}</div>
                <div className="mt-1 text-xl font-black tabular-nums">{t.value}</div>
                {t.delta && (
                  <div className={`text-xs font-semibold ${t.delta.startsWith('−') ? 'text-bad' : t.delta === '±0%' ? 'text-muted' : 'text-good'}`}>{t.delta}</div>
                )}
              </Card>
            ))}
          </div>
        </section>
      )}

      <section aria-label="Week by week">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-muted">Week by week (Monday to Sunday, IST)</h2>
          <div className="flex gap-1" role="group" aria-label="Weeks shown">
            {WEEK_CHOICES.map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={weeks === n}
                onClick={() => setWeeks(n)}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${weeks === n ? 'bg-brand text-white' : 'bg-panel-2 text-muted'}`}
              >
                {n} weeks
              </button>
            ))}
          </div>
        </div>
        <div className="overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-panel-2 text-left text-xs text-muted">
              <tr>
                <th className="px-3 py-2 font-semibold">Week of</th>
                <th className="px-3 py-2 text-right font-semibold">Signups</th>
                <th className="px-3 py-2 text-right font-semibold">Buyers (new · repeat)</th>
                <th className="px-3 py-2 text-right font-semibold">Orders</th>
                <th className="px-3 py-2 text-right font-semibold">GMV</th>
                <th className="px-3 py-2 text-right font-semibold">Shows</th>
                <th className="px-3 py-2 text-right font-semibold">Avg peak viewers</th>
                <th className="px-3 py-2 text-right font-semibold">Sell-through</th>
                <th className="px-3 py-2 text-right font-semibold">New sellers</th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {data.weeks.map((w) => (
                <tr key={w.start} className="border-t border-line">
                  <td className="whitespace-nowrap px-3 py-2 font-semibold">
                    {weekLabel(w.start)}
                    {w.partial && <span className="ml-1.5 text-xs font-normal text-muted">so far</span>}
                  </td>
                  <td className="px-3 py-2 text-right">{w.signups}</td>
                  <td className="px-3 py-2 text-right">
                    {w.buyers}
                    {w.buyers > 0 && <span className="text-xs text-muted"> ({w.firstTimeBuyers} · {w.repeatBuyers})</span>}
                  </td>
                  <td className="px-3 py-2 text-right">{w.orders}</td>
                  <td className="px-3 py-2 text-right">{rupees(w.gmv)}</td>
                  <td className="px-3 py-2 text-right">{w.shows}</td>
                  <td className="px-3 py-2 text-right">{w.avgPeakViewers ?? '—'}</td>
                  <td className="px-3 py-2 text-right">
                    {pct(w.sellThrough)}
                    {w.offered > 0 && <span className="text-xs text-muted"> ({w.sold}/{w.offered})</span>}
                  </td>
                  <td className="px-3 py-2 text-right">{w.newSellers}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-1.5 text-[11px] text-muted">Refunded orders are left out. Sell-through counts the lots put up in that week’s shows, as in each show’s recap.</p>
      </section>

      <section aria-label="Repeat buyers">
        <Card className="p-4 text-sm">
          <span className="font-bold">Repeat buyers: {pct(rr.rate)}</span>
          <span className="text-muted">
            {' '}
            · {rr.repeatBuyers} of {rr.buyers} buyer{rr.buyers === 1 ? '' : 's'} have ordered more than once (all time)
          </span>
        </Card>
      </section>

      <section aria-label="Top sellers">
        <h2 className="mb-2 text-sm font-bold text-muted">Top sellers, last 30 days</h2>
        {data.topSellers.length === 0 ? (
          <p className="text-sm text-muted">No orders in the last 30 days yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-line">
            <table className="w-full min-w-[480px] text-sm">
              <thead className="bg-panel-2 text-left text-xs text-muted">
                <tr>
                  <th className="px-3 py-2 font-semibold">Store</th>
                  <th className="px-3 py-2 text-right font-semibold">GMV</th>
                  <th className="px-3 py-2 text-right font-semibold">Orders</th>
                  <th className="px-3 py-2 text-right font-semibold">Shows</th>
                  <th className="px-3 py-2 text-right font-semibold">Avg peak viewers</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {data.topSellers.map((s) => (
                  <tr key={s.sellerId} className="border-t border-line">
                    <td className="px-3 py-2 font-semibold">{s.storeName}</td>
                    <td className="px-3 py-2 text-right">{rupees(s.gmv)}</td>
                    <td className="px-3 py-2 text-right">{s.orders}</td>
                    <td className="px-3 py-2 text-right">{s.shows}</td>
                    <td className="px-3 py-2 text-right">{s.avgPeakViewers ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
