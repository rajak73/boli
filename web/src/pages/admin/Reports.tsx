// "Report this show" queue: buyers flag fake bidding, counterfeits, abuse or misleading listings from the
// live room. Admins open the show, act through the other tabs (kill switch, suspend, ban) and mark the
// report reviewed with a note, which the server records in the audit log.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { ReasonSheet } from '../../components/seller/ReasonSheet';
import { Badge, Button, Card, Empty, PageSpinner, Tabs } from '../../components/ui';
import { get, post } from '../../lib/api';
import { timeAgo, when } from '../../lib/format';
import { ErrorLine, shouldClose, useAdminAction } from './shared';

export type ReportReason = 'fake_bidding' | 'counterfeit' | 'abuse' | 'misleading' | 'other';

export interface ShowReport {
  id: string;
  showId: string;
  showTitle?: string | null;
  showStatus?: string | null;
  storeName?: string | null;
  sellerId?: string | null;
  reporterId?: string | null;
  reporterHandle?: string | null;
  reason: ReportReason | (string & {});
  details?: string | null;
  status: 'open' | 'reviewed' | (string & {});
  reviewNote?: string | null;
  reviewedByHandle?: string | null;
  /** Older name for reviewedByHandle. */
  reviewerHandle?: string | null;
  /** Reports on this show in total (any status), from the server. */
  showReportCount?: number | null;
  reviewedAt?: string | null;
  createdAt: string;
}

export const REPORT_REASON: Record<string, { label: string; tone: 'bad' | 'gold' | 'default' }> = {
  fake_bidding: { label: 'Fake bidding', tone: 'bad' },
  counterfeit: { label: 'Counterfeit', tone: 'bad' },
  abuse: { label: 'Abuse', tone: 'gold' },
  misleading: { label: 'Misleading', tone: 'gold' },
  other: { label: 'Other', tone: 'default' },
};
const reasonOf = (r: string) => REPORT_REASON[r] ?? { label: r.replace(/_/g, ' '), tone: 'default' as const };

/** How many open reports each show has, so repeat-reported shows stand out. */
export function reportsPerShow(rows: ShowReport[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.showId] = (out[r.showId] ?? 0) + 1;
  return out;
}

const NOTE_PRESETS = ['No issue found after watching the replay', 'Warned the seller', 'Seller suspended', 'Show stopped with the kill switch'];

type Filter = 'open' | 'reviewed';

export function Reports() {
  const [filter, setFilter] = useState<Filter>('open');
  const [rows, setRows] = useState<ShowReport[] | null>(null);
  const [openCount, setOpenCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<ShowReport | null>(null);
  const load = useCallback(async () => {
    try {
      const r = await get<ShowReport[] | { items: ShowReport[]; open?: number }>(`/admin/reports?status=${filter}`);
      setRows(Array.isArray(r) ? r : (r?.items ?? []));
      setOpenCount(!Array.isArray(r) && typeof r?.open === 'number' ? r.open : null);
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [filter]);
  useEffect(() => {
    setRows(null);
    load();
  }, [load]);
  const act = useAdminAction(load);

  const perShow = rows ? reportsPerShow(rows) : {};
  return (
    <div className="space-y-3">
      <Tabs value={filter} onChange={setFilter} tabs={[{ id: 'open', label: 'Open', count: openCount ?? undefined }, { id: 'reviewed', label: 'Reviewed' }]} />
      {error && <ErrorLine text={error} onRetry={load} />}
      {!rows ? (
        !error && <PageSpinner />
      ) : rows.length === 0 ? (
        <Empty icon="🚩" title={filter === 'open' ? 'No open reports' : 'No reviewed reports yet'} />
      ) : (
        rows.map((r) => {
          const reason = reasonOf(r.reason);
          const repeat = Math.max(r.showReportCount ?? 0, filter === 'open' ? (perShow[r.showId] ?? 0) : 0);
          const reviewer = r.reviewedByHandle ?? r.reviewerHandle;
          return (
            <Card key={r.id} className={`space-y-2 p-3 text-sm ${repeat > 1 ? 'border-bad/60' : ''}`}>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone={reason.tone}>{reason.label}</Badge>
                {r.showStatus === 'live' && <Badge tone="live">Live</Badge>}
                {repeat > 1 && <Badge tone="bad">{repeat} reports on this show</Badge>}
                <span className="ml-auto text-xs text-muted" title={when(r.createdAt)}>{timeAgo(r.createdAt)}</span>
              </div>
              <div className="min-w-0">
                <Link to={`/show/${r.showId}`} className="block truncate font-semibold underline-offset-2 hover:underline">{r.showTitle ?? 'Show'}</Link>
                <div className="truncate text-xs text-muted">
                  {r.storeName ?? 'Seller'} · reported by {r.reporterHandle ? `@${r.reporterHandle}` : 'a buyer'}
                </div>
              </div>
              {r.details?.trim() ? (
                <p className="whitespace-pre-wrap break-words rounded-lg bg-panel-2 p-2">{r.details}</p>
              ) : (
                <p className="text-xs text-muted">No details given.</p>
              )}
              {r.status === 'reviewed' ? (
                <div className="rounded-lg bg-good/10 p-2 text-xs">
                  <div className="font-semibold text-good">
                    Reviewed{reviewer ? ` by @${reviewer}` : ''}{r.reviewedAt ? ` · ${timeAgo(r.reviewedAt)}` : ''}
                  </div>
                  {r.reviewNote && <div className="mt-0.5 break-words">{r.reviewNote}</div>}
                </div>
              ) : (
                <div className="flex gap-2">
                  <Link to={`/show/${r.showId}`} className="flex-1 rounded-xl border border-line py-2 text-center text-sm font-semibold">Open show</Link>
                  <Button size="sm" variant="secondary" className="flex-1" onClick={() => setReviewing(r)}>Mark reviewed…</Button>
                </div>
              )}
            </Card>
          );
        })
      )}
      {reviewing && (
        <ReasonSheet
          key={reviewing.id}
          open
          title="Mark this report reviewed?"
          body={<>{reasonOf(reviewing.reason).label} on “{reviewing.showTitle ?? 'this show'}”. Note what you checked and what you did; it goes in the audit log.</>}
          label="Review note"
          presets={NOTE_PRESETS}
          minLength={3}
          tone="primary"
          confirmLabel="Mark reviewed"
          onClose={() => setReviewing(null)}
          onSubmit={async (note) => shouldClose(await act(() => post(`/admin/reports/${reviewing.id}/review`, { note }), 'Report marked reviewed'))}
        />
      )}
    </div>
  );
}
