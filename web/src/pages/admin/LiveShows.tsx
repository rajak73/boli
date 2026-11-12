// Live monitoring: what's on air, shill-bidding signals, and the kill switch.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { ReasonSheet } from '../../components/seller/ReasonSheet';
import { Badge, Button, Card, Empty, PageSpinner } from '../../components/ui';
import { get, post } from '../../lib/api';
import { rupees, timeAgo } from '../../lib/format';
import { ErrorLine, REFUND_UNSHIPPED_HINT, shouldClose, useAdminAction } from './shared';

interface LiveShow {
  id: string;
  title: string;
  startedAt: string;
  storeName: string;
  sellerId: string;
  gmv: number;
  viewers: number;
  activeLot: { title: string; price: number; highBidder?: { handle: string } | null } | null;
  /** Bidders whose bid IP equals the seller's last login IP (possible shill accounts). */
  sharedIpBidders?: unknown[];
  /** Bidders who used one of the seller's devices (same device id). */
  sharedDeviceBidders?: unknown[];
  /** Combined form: [{handle, sharedDevice, sharedIp}] (or device/ip, or via: 'device' | 'ip' | [...]). */
  sharedBidders?: unknown[];
}

/** Accepts handles or {handle} objects, whichever the server sends. */
export function shillHandles(v: unknown[] | undefined): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => (typeof x === 'string' ? x : (x as { handle?: string } | null)?.handle ?? ''))
    .filter((h): h is string => !!h);
}

export interface ShillSignal {
  handle: string;
  device: boolean;
  ip: boolean;
  /** Bids this account placed in the show, when the server says. */
  bids?: number;
}

/**
 * Every bidder linked to the seller, with how: same device (strong: one phone, two accounts) and/or
 * same IP (weaker: could be one home Wi-Fi or a mobile carrier's shared address). Device matches first.
 */
export function shillSignals(s: Pick<LiveShow, 'sharedIpBidders' | 'sharedDeviceBidders' | 'sharedBidders'>): ShillSignal[] {
  const by = new Map<string, ShillSignal>();
  const add = (handle: string, device: boolean, ip: boolean, bids?: number) => {
    if (!handle) return;
    const cur = by.get(handle) ?? { handle, device: false, ip: false };
    const n = typeof bids === 'number' && Number.isFinite(bids) ? Math.max(bids, cur.bids ?? 0) : cur.bids;
    by.set(handle, { handle, device: cur.device || device, ip: cur.ip || ip, ...(n !== undefined ? { bids: n } : {}) });
  };
  shillHandles(s.sharedDeviceBidders).forEach((h) => add(h, true, false));
  shillHandles(s.sharedIpBidders).forEach((h) => add(h, false, true));
  for (const x of Array.isArray(s.sharedBidders) ? s.sharedBidders : []) {
    if (typeof x === 'string') {
      add(x, false, false);
      continue;
    }
    const o = (x ?? {}) as { handle?: string; sharedDevice?: boolean; sharedIp?: boolean; device?: boolean; ip?: boolean; via?: string | string[]; bidCount?: number };
    const via = Array.isArray(o.via) ? o.via : o.via ? [o.via] : [];
    add(o.handle ?? '', !!(o.sharedDevice || o.device || via.includes('device')), !!(o.sharedIp || o.ip || via.includes('ip')), o.bidCount);
  }
  return [...by.values()].sort((a, b) => Number(b.device) - Number(a.device) || a.handle.localeCompare(b.handle));
}

const signalLabel = (g: ShillSignal) => (g.device && g.ip ? 'same device + IP' : g.device ? 'same device' : g.ip ? 'same IP' : 'linked');

export function LiveShows() {
  const [rows, setRows] = useState<LiveShow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState<LiveShow | null>(null);
  const load = useCallback(async () => {
    try {
      setRows(await get<LiveShow[]>('/admin/shows/live'));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);
  const act = useAdminAction(load);

  if (!rows) return error ? <ErrorLine text={error} onRetry={load} /> : <PageSpinner />;
  return (
    <div className="space-y-3">
      {error && <ErrorLine text={`Live data is stale: ${error}`} onRetry={load} />}
      {rows.length === 0 ? <Empty icon="📺" title="No live shows right now" /> : (
        <div className="grid gap-3 sm:grid-cols-2">
          {rows.map((s) => {
            const shills = shillSignals(s);
            const strong = shills.some((g) => g.device);
            return (
              <Card key={s.id} className={`space-y-2 p-4 ${shills.length ? 'border-bad/70' : ''}`}>
                <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate font-bold">{s.title}</span><Badge tone="live">Live</Badge></div>
                <div className="text-sm text-muted">{s.storeName} · started {timeAgo(s.startedAt)} · 👁 {s.viewers} · {rupees(s.gmv)}</div>
                {s.activeLot && <div className="text-sm">Now: {s.activeLot.title} at {rupees(s.activeLot.price)}{s.activeLot.highBidder ? ` (@${s.activeLot.highBidder.handle})` : ''}</div>}
                {shills.length > 0 && (
                  <div className="space-y-1 rounded-lg bg-bad/15 p-2 text-sm text-bad" role="alert">
                    <div className="font-semibold">
                      ⚠ Shill signal: {shills.length} bidder{shills.length === 1 ? '' : 's'} share{shills.length === 1 ? 's' : ''} {strong ? 'a device or IP address' : 'an IP address'} with the seller
                    </div>
                    <ul className="flex flex-wrap gap-1.5" aria-label="Linked bidders">
                      {shills.map((g) => (
                        <li key={g.handle} className={`rounded-full px-2 py-0.5 text-xs ${g.device ? 'bg-bad/30 font-bold' : 'bg-bad/15'}`}>
                          @{g.handle} · {signalLabel(g)}{g.bids ? ` · ${g.bids} bid${g.bids === 1 ? '' : 's'}` : ''}
                        </li>
                      ))}
                    </ul>
                    {!strong && <p className="text-[11px] text-bad/80">A shared IP alone can be one home Wi-Fi or a mobile carrier’s address. Check the bidding pattern before acting.</p>}
                  </div>
                )}
                <div className="flex gap-2">
                  <Link to={`/show/${s.id}`} className="flex-1 rounded-xl border border-line py-2 text-center text-sm font-semibold">Watch</Link>
                  <Button size="sm" variant="danger" className="flex-1" onClick={() => setStopping(s)}>Kill switch</Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}
      {stopping && (
        <ReasonSheet
          key={stopping.id}
          open
          title={`Stop “${stopping.title}”?`}
          body="The show ends for everyone and any running auction is cancelled (bidders’ money is released). It can’t go live again."
          label="Reason (optional, kept in the audit log)"
          minLength={0}
          confirmLabel="Stop show"
          option={{ label: 'Refund unshipped orders', hint: REFUND_UNSHIPPED_HINT, defaultChecked: false }}
          onClose={() => setStopping(null)}
          onSubmit={async (reason, refundUnshipped) =>
            shouldClose(
              await act(
                () => post(`/admin/shows/${stopping.id}/stop`, { ...(reason ? { reason } : {}), refundUnshipped }),
                refundUnshipped ? 'Show stopped · unshipped orders refunded' : 'Show stopped',
              ),
            )
          }
        />
      )}
    </div>
  );
}
