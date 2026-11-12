import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Empty, ErrorState, PageSpinner, Thumb, TopBar } from '../components/ui';
import { get } from '../lib/api';
import { ORDER_STATUS, rupees, timeAgo } from '../lib/format';

export function OrdersPage() {
  const [orders, setOrders] = useState<any[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    try {
      setOrders(await get('/orders'));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  if (!orders) {
    return (
      <div>
        <TopBar title="My orders" />
        {error ? <ErrorState title="Couldn’t load your orders" error={error} onRetry={load} /> : <PageSpinner />}
      </div>
    );
  }
  return (
    <div>
      <TopBar title="My orders" />
      {orders.length === 0 ? (
        <Empty icon="📦" title="No orders yet" body="Win an auction or grab a Buy Now item and it shows up here." action={<Link to="/" className="font-semibold text-brand">Browse live shows</Link>} />
      ) : (
        <div className="space-y-2 p-4">
          {orders.map((o) => {
            const late = o.slaFlagged && ['paid', 'packed'].includes(o.status);
            const partlyRefunded = (o.refundedPaise ?? 0) > 0 && o.status !== 'refunded';
            return (
              <Link key={o.id} to={`/orders/${o.id}`} className="flex items-center gap-3 rounded-2xl border border-line bg-panel p-3">
                <Thumb src={o.coverImage} title={o.firstTitle} className="size-16 shrink-0 rounded-xl" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{o.firstTitle}{o.itemCount > 1 ? ` + ${o.itemCount - 1} more` : ''}</div>
                  <div className="truncate text-xs text-muted">{o.storeName} · {timeAgo(o.createdAt)}</div>
                  <div className={`mt-1 text-xs font-semibold ${late ? 'text-bad' : ORDER_STATUS[o.status]?.tone ?? 'text-muted'}`}>
                    {late ? '⚠️ Running late' : ORDER_STATUS[o.status]?.label ?? o.status}
                    {partlyRefunded ? <span className="text-muted"> · {rupees(o.refundedPaise)} refunded</span> : null}
                  </div>
                </div>
                <div className="shrink-0 font-bold">{rupees(o.totalPaise)}</div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
