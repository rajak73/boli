// Disputes: evidence, seller response, and a resolution sheet with full / partial refund or reject.
import { useCallback, useEffect, useState } from 'react';
import { cleanRupeeInput, paiseToInput, rupeesToPaise } from '../../components/seller/money';
import { shortId } from '../../components/seller/types';
import { Badge, Button, Card, Empty, Field, Input, NEW_TAB, PageSpinner, Sheet, Tabs, Textarea } from '../../components/ui';
import { get, post } from '../../lib/api';
import { rupees, timeAgo, when } from '../../lib/format';
import { safeHref } from '../../lib/links';
import { ErrorLine, ReceiptLink, shouldClose, useAdminAction } from './shared';

type Status = 'open' | 'refunded' | 'partially_refunded' | 'rejected';
type Action = 'refund' | 'partial_refund' | 'reject';

export interface AdminDispute {
  id: string;
  orderId: string;
  reason: string;
  details: string;
  status: string;
  createdAt: string;
  resolvedAt?: string | null;
  resolutionNote?: string | null;
  refundPaise?: number | null;
  evidenceUrl?: string | null;
  evidenceUrls?: string[] | null;
  sellerResponse?: string | null;
  prevStatus?: string | null;
  totalPaise: number;
  refundedPaise?: number | null;
  orderStatus?: string;
  carrier?: string | null;
  trackingNumber?: string | null;
  shippedAt?: string | null;
  deliveredAt?: string | null;
  storeName: string;
  buyerHandle: string;
  items?: { title: string; price?: number; pricePaise?: number; imageUrl?: string | null }[] | null;
}

const itemPrice = (i: { price?: number; pricePaise?: number }) => i.pricePaise ?? i.price ?? 0;

/**
 * The server stores a partial resolution as 'refunded' (the order goes back to its previous state
 * instead of 'refunded'), so the Partial tab is the refunded list minus the full refunds.
 */
export const isPartialRefund = (d: AdminDispute) =>
  d.status === 'refunded' && (d.orderStatus ? d.orderStatus !== 'refunded' : (d.refundPaise ?? 0) < d.totalPaise);
const inTab = (s: Status, d: AdminDispute) =>
  s === 'partially_refunded' ? isPartialRefund(d) : s === 'refunded' ? d.status === 'refunded' && !isPartialRefund(d) : d.status === s;
/** Evidence photo links, de-duplicated; anything that isn't an in-app path or an https URL is dropped. */
const evidenceOf = (d: AdminDispute) =>
  [...(d.evidenceUrls ?? []), ...(d.evidenceUrl ? [d.evidenceUrl] : [])].flatMap((u) => safeHref(u) ?? []).filter((u, i, a) => a.indexOf(u) === i);

export function Disputes() {
  const [status, setStatus] = useState<Status>('open');
  const [rows, setRows] = useState<AdminDispute[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [resolving, setResolving] = useState<AdminDispute | null>(null);
  const load = useCallback(async () => {
    try {
      // The server filters partially_refunded itself; the client-side filter keeps an older server (which
      // answers unknown statuses with the open list) from showing open disputes under "Partial".
      const r = await get<AdminDispute[]>(`/admin/disputes?status=${status}`);
      setRows(r.filter((d) => inTab(status, d)));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [status]);
  useEffect(() => {
    setRows(null);
    load();
  }, [load]);

  const needle = q.trim().toLowerCase().replace(/^[#@]/, '');
  const shown = (rows ?? []).filter((d) => !needle || d.orderId.toLowerCase().startsWith(needle) || d.buyerHandle.toLowerCase().includes(needle) || d.storeName.toLowerCase().includes(needle));

  return (
    <div className="space-y-3">
      <Tabs value={status} onChange={setStatus} tabs={[
        { id: 'open', label: 'Open' },
        { id: 'refunded', label: 'Refunded' },
        { id: 'partially_refunded', label: 'Partial' },
        { id: 'rejected', label: 'Rejected' },
      ]} />
      <Input placeholder="Search order #, buyer or store" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search disputes" />
      {error && <ErrorLine text={error} onRetry={load} />}
      {!rows ? (error ? null : <PageSpinner />) : shown.length === 0 ? <Empty icon="🕊️" title={status === 'open' ? 'No open disputes' : 'Nothing here'} /> : shown.map((d) => (
        <DisputeCard key={d.id} d={d} onResolve={() => setResolving(d)} />
      ))}
      {resolving && <ResolveSheet key={resolving.id} d={resolving} onClose={() => setResolving(null)} onDone={load} />}
    </div>
  );
}

function DisputeCard({ d, onResolve }: { d: AdminDispute; onResolve: () => void }) {
  const evidence = evidenceOf(d);
  const facts = [
    d.prevStatus && `was ${d.prevStatus}`,
    d.shippedAt && `shipped ${when(d.shippedAt)}`,
    d.deliveredAt && `delivered ${when(d.deliveredAt)}`,
    d.trackingNumber && `${d.carrier ?? ''} ${d.trackingNumber}`.trim(),
  ].filter(Boolean);
  return (
    <Card className="space-y-2 p-4">
      <div className="flex items-start justify-between gap-2">
        <span className="font-bold capitalize">{d.reason.replace(/_/g, ' ')}</span>
        <span className="shrink-0 font-bold">{rupees(d.totalPaise)}</span>
      </div>
      <div className="text-sm text-muted">@{d.buyerHandle} vs {d.storeName} · #{shortId(d.orderId)} · opened {timeAgo(d.createdAt)}</div>
      <ReceiptLink orderId={d.orderId} />
      {facts.length > 0 && <div className="text-xs text-muted">{facts.join(' · ')}</div>}
      <p className="rounded-lg bg-panel-2 p-2 text-sm">“{d.details}”</p>
      {evidence.length > 0 && (
        <div className="flex gap-2 overflow-x-auto" aria-label="Buyer evidence">
          {evidence.map((url) => (
            <a key={url} href={url} target="_blank" rel="noopener noreferrer" className="shrink-0" aria-label={`Open buyer evidence, ${NEW_TAB}`}>
              <img src={url} alt="Buyer evidence" className="size-20 rounded-lg object-cover" loading="lazy" />
            </a>
          ))}
        </div>
      )}
      <div className="rounded-lg border border-line p-2 text-sm">
        <div className="text-xs font-semibold text-muted">SELLER’S SIDE</div>
        {d.sellerResponse ? <p>“{d.sellerResponse}”</p> : <p className="text-muted">No response from the seller yet.</p>}
      </div>
      {(d.items?.length ?? 0) > 0 && (
        <div className="text-xs text-muted">Items: {d.items!.map((i) => `${i.title} (${rupees(itemPrice(i))})`).join(', ')}</div>
      )}
      {(d.refundedPaise ?? 0) > 0 && <div className="text-xs text-bad">Already refunded {rupees(d.refundedPaise)}</div>}
      {d.status === 'open' ? (
        <Button size="sm" className="w-full" onClick={onResolve}>Resolve…</Button>
      ) : (
        <div className="text-sm">
          <Badge tone={d.status === 'rejected' ? 'default' : 'good'}>{isPartialRefund(d) ? 'partially refunded' : d.status.replace(/_/g, ' ')}</Badge>
          {d.refundPaise ? <span className="ml-2 font-semibold">{rupees(d.refundPaise)} refunded</span> : null}
          {d.resolutionNote && <p className="mt-1 text-muted">{d.resolutionNote}</p>}
        </div>
      )}
    </Card>
  );
}

export function ResolveSheet({ d, onClose, onDone }: { d: AdminDispute; onClose: () => void; onDone: () => void }) {
  const act = useAdminAction(onDone);
  const remaining = Math.max(0, d.totalPaise - (d.refundedPaise ?? 0));
  const items = d.items ?? [];
  const [action, setAction] = useState<Action>('refund');
  const [picked, setPicked] = useState<number[]>([]);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [strike, setStrike] = useState(false);
  const [busy, setBusy] = useState(false);
  const partial = rupeesToPaise(amount);
  const refundPaise = action === 'refund' ? remaining : action === 'partial_refund' ? (partial ?? 0) : 0;
  const problem =
    note.trim().length < 3 ? 'Write a note (at least 3 characters). The buyer and the seller both see it.'
      : action !== 'reject' && remaining <= 0 ? 'Nothing left to refund on this order.'
        : action === 'partial_refund' && (partial === null || partial < 100) ? 'Enter a refund of at least ₹1, or tick the affected items.'
          : action === 'partial_refund' && (partial ?? 0) >= remaining ? 'That covers everything that is left: choose Full refund instead.'
            : null;

  const pick = (idx: number) => {
    const next = picked.includes(idx) ? picked.filter((x) => x !== idx) : [...picked, idx];
    setPicked(next);
    setAmount(next.length ? paiseToInput(next.reduce((sum, k) => sum + itemPrice(items[k]), 0)) : '');
  };

  const submit = async () => {
    if (problem || busy) return;
    setBusy(true);
    const r = await act(
      () => post(`/admin/disputes/${d.id}/resolve`, {
        action,
        note: note.trim(),
        strikeSeller: action !== 'reject' && strike,
        ...(action === 'partial_refund' ? { amountPaise: refundPaise } : {}),
      }),
      action === 'reject' ? 'Claim rejected' : `Refunded ${rupees(refundPaise)} to @${d.buyerHandle}`,
    );
    setBusy(false);
    if (shouldClose(r)) onClose();
  };

  return (
    <Sheet open onClose={() => !busy && onClose()} title={`Resolve · #${shortId(d.orderId)}`}>
      <div className="space-y-3">
        <div className="rounded-xl bg-panel-2 p-3 text-sm">
          <div className="font-semibold">@{d.buyerHandle} vs {d.storeName}</div>
          <div className="text-muted">Paid {rupees(d.totalPaise)}{(d.refundedPaise ?? 0) > 0 ? ` · refunded ${rupees(d.refundedPaise)}` : ''} · refundable {rupees(remaining)}</div>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {([['refund', 'Full refund'], ['partial_refund', 'Partial'], ['reject', 'Reject']] as const).map(([a, label]) => (
            <button key={a} type="button" aria-pressed={action === a} onClick={() => setAction(a)}
              className={`rounded-xl py-2.5 text-sm font-bold ${action === a ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}>{label}</button>
          ))}
        </div>

        {action === 'partial_refund' && (
          <div className="space-y-2">
            {items.length > 0 && (
              <div className="space-y-1 rounded-xl bg-panel-2 p-2">
                <div className="px-1 text-xs text-muted">Tick the affected items to fill in the amount</div>
                {items.map((i, idx) => (
                  <label key={`${i.title}-${idx}`} className="flex items-center gap-2 rounded-lg px-1 py-1 text-sm">
                    <input type="checkbox" className="size-5 accent-brand" checked={picked.includes(idx)} onChange={() => pick(idx)} />
                    <span className="min-w-0 flex-1 truncate">{i.title}</span>
                    <span className="shrink-0 text-muted">{rupees(itemPrice(i))}</span>
                  </label>
                ))}
              </div>
            )}
            <Field label="Refund amount (₹)"><Input inputMode="decimal" value={amount} onChange={(e) => (setPicked([]), setAmount(cleanRupeeInput(e.target.value)))} /></Field>
          </div>
        )}

        {action === 'reject' && (
          <p className="text-sm text-muted">
            No refund. The order goes back to {d.prevStatus ? <b className="text-white">{d.prevStatus}</b> : 'its previous state'} and the seller is paid when the order completes.
          </p>
        )}

        <Field label="Note to buyer & seller"><Textarea value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /></Field>
        {action !== 'reject' && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-brand" checked={strike} onChange={(e) => setStrike(e.target.checked)} />
            <span>Give the seller a strike <span className="text-muted">(5 strikes in 30 days suspends them automatically)</span></span>
          </label>
        )}
        {problem && (note || action === 'partial_refund') && <p className="text-sm text-bad">{problem}</p>}
        <div className="flex flex-col gap-2">
          <Button size="lg" variant={action === 'reject' ? 'primary' : 'danger'} className="w-full" loading={busy} disabled={!!problem} onClick={submit}>
            {action === 'reject' ? 'Reject claim · no refund' : `Refund ${rupees(refundPaise)} to @${d.buyerHandle}`}
          </Button>
          <Button variant="ghost" className="w-full" disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </div>
    </Sheet>
  );
}
