// The seller's recap of an ended show (GET /seller/shows/:id `recap`, round 6): audience, sell-through, bidding and
// buyers. Money stays in ShowSummary. Older servers don't send a recap, and then nothing renders.
import { plural, rupees } from '../../lib/format';

export interface ShowRecapItem {
  lotId: string;
  title: string;
  pricePaise: number;
  bids: number;
  viewersAtClose: number | null;
}

export interface ShowRecapData {
  durationMinutes: number | null;
  audience: { peak: number; peakAt: string | null; unique: number; reminders: number; newFollowers: number };
  lots: { listed: number; offered: number; sold: number; notRun: number; itemsSold: number; sellThrough: number | null };
  activity: { bids: number; bidders: number; chatMessages: number };
  buyers: { total: number; firstOrderOnBoli: number; returning: number };
  sales: { averageItemPaise: number | null; topItem: ShowRecapItem | null };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const numOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Reads the recap defensively (older servers send none; a malformed field reads as 0). */
export function recapOf(show: unknown): ShowRecapData | null {
  const r = (show as { recap?: unknown } | null | undefined)?.recap;
  if (!r || typeof r !== 'object') return null;
  const x = obj(r);
  const a = obj(x.audience);
  const l = obj(x.lots);
  const act = obj(x.activity);
  const b = obj(x.buyers);
  const s = obj(x.sales);
  const t = s.topItem && typeof s.topItem === 'object' ? obj(s.topItem) : null;
  return {
    durationMinutes: numOrNull(x.durationMinutes),
    audience: {
      peak: num(a.peak),
      peakAt: typeof a.peakAt === 'string' ? a.peakAt : null,
      unique: num(a.unique),
      reminders: num(a.reminders),
      newFollowers: num(a.newFollowers),
    },
    lots: {
      listed: num(l.listed),
      offered: num(l.offered),
      sold: num(l.sold),
      notRun: num(l.notRun),
      itemsSold: num(l.itemsSold),
      sellThrough: numOrNull(l.sellThrough),
    },
    activity: { bids: num(act.bids), bidders: num(act.bidders), chatMessages: num(act.chatMessages) },
    buyers: { total: num(b.total), firstOrderOnBoli: num(b.firstOrderOnBoli), returning: num(b.returning) },
    sales: {
      averageItemPaise: numOrNull(s.averageItemPaise),
      topItem: t
        ? {
            lotId: String(t.lotId ?? ''),
            title: String(t.title ?? ''),
            pricePaise: num(t.pricePaise),
            bids: num(t.bids),
            viewersAtClose: numOrNull(t.viewersAtClose),
          }
        : null,
    },
  };
}

/** "1 h 5 min", "45 min". */
export function duration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** "9:05 pm" in IST. */
function timeIst(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-panel p-2.5">
      <dt className="text-[11px] font-semibold uppercase tracking-wide text-muted">{label}</dt>
      <dd className="mt-0.5 text-lg font-black tabular-nums">{value}</dd>
      {note && <dd className="truncate text-xs text-muted">{note}</dd>}
    </div>
  );
}

export function ShowRecap({ recap, className = '' }: { recap: ShowRecapData; className?: string }) {
  const { audience, lots, activity, buyers, sales } = recap;
  const peakAt = audience.peakAt ? timeIst(audience.peakAt) : '';
  const buyerNote = [
    buyers.firstOrderOnBoli ? `${buyers.firstOrderOnBoli} new to Boli` : '',
    buyers.returning ? `${buyers.returning} bought from you before` : '',
  ].filter(Boolean).join(' · ');
  const top = sales.topItem;
  const extras = [
    lots.itemsSold ? plural(lots.itemsSold, 'item') + ' sold' : '',
    sales.averageItemPaise !== null ? `${rupees(sales.averageItemPaise)} average` : '',
    lots.notRun ? `${plural(lots.notRun, 'lot')} not run` : '',
    audience.reminders ? `${plural(audience.reminders, 'reminder')} set` : '',
    activity.chatMessages ? plural(activity.chatMessages, 'chat message') : '',
  ].filter(Boolean);
  return (
    <section aria-label="Show recap" className={`rounded-xl bg-panel-2 p-3 text-sm ${className}`}>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="font-bold">Show recap</h3>
        {recap.durationMinutes !== null && <span className="text-xs text-muted">Live for {duration(recap.durationMinutes)}</span>}
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Stat label="Peak viewers" value={String(audience.peak)} note={peakAt ? `at ${peakAt}` : undefined} />
        <Stat label="Watched" value={String(audience.unique)} note={audience.unique === 1 ? 'person' : 'people'} />
        <Stat
          label="Sell-through"
          value={lots.sellThrough === null ? '—' : `${Math.round(lots.sellThrough * 100)}%`}
          note={`${lots.sold} of ${plural(lots.offered, 'lot')}`}
        />
        <Stat label="Bids" value={String(activity.bids)} note={activity.bidders ? `from ${plural(activity.bidders, 'bidder')}` : undefined} />
        <Stat label="Buyers" value={String(buyers.total)} note={buyerNote || undefined} />
        <Stat label="New followers" value={String(audience.newFollowers)} note="during the show" />
      </dl>
      {top && (
        <p className="mt-2 rounded-lg bg-panel p-2.5">
          <span className="text-muted">Top item: </span>
          <span className="font-semibold">{top.title}</span>
          <span className="font-bold text-gold"> {rupees(top.pricePaise)}</span>
          <span className="text-muted">
            {top.bids ? ` · ${plural(top.bids, 'bid')}` : ''}
            {top.viewersAtClose !== null ? ` · ${top.viewersAtClose} watching` : ''}
          </span>
        </p>
      )}
      {extras.length > 0 && <p className="mt-2 text-xs text-muted">{extras.join(' · ')}</p>}
      <p className="mt-1.5 text-[11px] text-muted">
        Viewers are people watching, you not included. A guest who reconnects counts again in Watched.
      </p>
    </section>
  );
}
