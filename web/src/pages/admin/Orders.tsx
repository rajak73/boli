// Order search with guarded refunds, and the late-shipping queue.
import { useCallback, useEffect, useState } from 'react';
import { shortId } from '../../components/seller/types';
import { Badge, Button, Card, Empty, Input, PageSpinner, Select } from '../../components/ui';
import { get } from '../../lib/api';
import { ORDER_STATUS, rupees, when } from '../../lib/format';
import { ErrorLine, ReceiptLink, REFUNDABLE, RefundSheet, type RefundTarget } from './shared';

export interface AdminOrder extends RefundTarget {
  itemsTotalPaise?: number;
  shippingPaise?: number;
  showTitle?: string;
  createdAt?: string;
  shipBy?: string | null;
  slaFlagged?: boolean;
  itemCount?: number;
}

const STATUSES = ['', 'paid', 'packed', 'shipped', 'delivered', 'disputed', 'completed', 'refunded'];
const canRefund = (o: AdminOrder) => REFUNDABLE.includes(o.status) && o.totalPaise - (o.refundedPaise ?? 0) > 0;

export function Orders() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState<AdminOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refundFor, setRefundFor] = useState<AdminOrder | null>(null);
  const load = useCallback(async () => {
    try {
      setRows(await get<AdminOrder[]>(`/admin/orders?q=${encodeURIComponent(q.trim().replace(/^[#@]/, ''))}&status=${encodeURIComponent(status)}`));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [q, status]);
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <Input placeholder="Order #, buyer, store or phone" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search orders" />
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-36 shrink-0" aria-label="Order status">
          {STATUSES.map((s) => <option key={s} value={s}>{s ? (ORDER_STATUS[s]?.label.split(' ·')[0] ?? s) : 'Any status'}</option>)}
        </Select>
      </div>
      {error && <ErrorLine text={error} onRetry={load} />}
      {!rows ? (error ? null : <PageSpinner />) : rows.length === 0 ? <Empty icon="🔎" title="No matching orders" /> : rows.map((o) => (
        <OrderRow key={o.id} o={o} onRefund={() => setRefundFor(o)} />
      ))}
      {refundFor && <RefundSheet key={refundFor.id} order={refundFor} onClose={() => setRefundFor(null)} onDone={load} />}
    </div>
  );
}

function OrderRow({ o, onRefund }: { o: AdminOrder; onRefund: () => void }) {
  const refunded = o.refundedPaise ?? 0;
  return (
    <Card className="flex items-center justify-between gap-3 p-3">
      <div className="min-w-0 text-sm">
        <div className="flex flex-wrap items-center gap-1.5 font-semibold">
          <span className="font-mono">#{shortId(o.id)}</span>
          <span className={`text-xs ${ORDER_STATUS[o.status]?.tone ?? ''}`}>{ORDER_STATUS[o.status]?.label ?? o.status}</span>
          {o.slaFlagged && ['paid', 'packed'].includes(o.status) && <Badge tone="bad">Late</Badge>}
        </div>
        <div className="truncate text-muted">@{o.buyerHandle}{o.storeName ? ` → ${o.storeName}` : ''}{o.showTitle ? ` · ${o.showTitle}` : ''}</div>
        <div className="text-muted">
          {rupees(o.totalPaise)}{refunded > 0 ? ` · refunded ${rupees(refunded)}` : ''}{o.createdAt ? ` · ${when(o.createdAt)}` : ''}
        </div>
        <ReceiptLink orderId={o.id} />
      </div>
      {canRefund(o) && <Button size="sm" variant="danger" className="shrink-0" onClick={onRefund}>Refund…</Button>}
    </Card>
  );
}

export function Late() {
  const [rows, setRows] = useState<AdminOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refundFor, setRefundFor] = useState<AdminOrder | null>(null);
  const load = useCallback(async () => {
    try {
      setRows(await get<AdminOrder[]>('/admin/orders/late'));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!rows) return error ? <ErrorLine text={error} onRetry={load} /> : <PageSpinner />;
  return (
    <div className="space-y-2">
      {error && <ErrorLine text={error} onRetry={load} />}
      {rows.length === 0 ? <Empty icon="⏰" title="No late orders" /> : rows.map((o) => (
        <Card key={o.id} className="flex items-center justify-between gap-3 p-4">
          <div className="min-w-0 text-sm">
            <div className="truncate font-bold">{o.storeName} → @{o.buyerHandle}</div>
            <div className="text-muted">{o.shipBy ? `Due ${when(o.shipBy)} · ` : ''}{rupees(o.totalPaise)} · {o.status}</div>
            <ReceiptLink orderId={o.id} />
          </div>
          {canRefund(o) && <Button size="sm" variant="danger" className="shrink-0" onClick={() => setRefundFor(o)}>Refund…</Button>}
        </Card>
      ))}
      {refundFor && <RefundSheet key={refundFor.id} order={refundFor} defaultNote="Seller did not ship in time" onClose={() => setRefundFor(null)} onDone={load} />}
    </div>
  );
}
