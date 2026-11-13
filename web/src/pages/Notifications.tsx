import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Empty, ErrorState, PageSpinner, TopBar } from '../components/ui';
import { get, post } from '../lib/api';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/format';
import { safeInternalPath } from '../lib/links';
import { subscribe } from '../lib/socket';

const ICON: Record<string, string> = {
  show_live: '🔴', won: '🏆', outbid: '⚡', shipped: '🚚', delivered: '📦', refund: '💸', dispute: '⚠️', payout_ready: '💰',
  seller_approved: '✅', seller_rejected: '❌', seller_suspended: '⛔', seller_reinstated: '✅', sla: '⏰',
  dispute_resolved: '🛡️', dispute_rejected: '🛡️', dispute_response: '💬', saved_lot_live: '🔖', autobid_stopped: '🤖',
  order_cancelled: '↩️', show_cancelled: '📅', withdrawal_paid: '🏦', withdrawal_rejected: '↩️', ops_alert: '🚨',
};

export function NotificationsPage() {
  const { setUnread } = useAuth();
  const [items, setItems] = useState<any[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      const r = await get<{ items: any[]; unread: number }>('/me/notifications');
      setItems(r.items);
      setError(null);
      if (r.unread) {
        // Marking read is best-effort: a failure just leaves the badge for next time.
        post('/me/notifications/read').then(() => setUnread(0), () => undefined);
      } else {
        setUnread(0);
      }
    } catch (e) {
      setError(e);
    }
  }, [setUnread]);

  useEffect(() => {
    load();
  }, [load]);

  // New ones arrive while this page is open: show them here (and mark them read) instead of only bumping the
  // badge. AuthProvider's own handler runs first, so the re-fetch's read-marking clears its +1.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribe('notify', () => {
      if (timer) return; // a burst becomes one re-fetch
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 300);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  return (
    <div>
      <TopBar title="Notifications" back />
      {!items ? (
        error ? <ErrorState title="Couldn’t load notifications" error={error} onRetry={load} /> : <PageSpinner />
      ) : items.length === 0 ? (
        <Empty icon="🔔" title="All caught up" body="Follow sellers and save items to hear when they go live." />
      ) : (
        <ul className="divide-y divide-line">
          {items.map((n) => {
            const body = (
              <div className={`flex gap-3 px-4 py-3.5 ${n.read ? '' : 'bg-brand-soft'}`}>
                <span className="text-xl" aria-hidden="true">{ICON[n.kind] ?? '🔔'}</span>
                <div className="min-w-0 flex-1">
                  <div className="break-words font-semibold">{n.title}</div>
                  {n.body && <div className="break-words text-sm text-muted">{n.body}</div>}
                  <div className="mt-0.5 text-xs text-muted">{timeAgo(n.createdAt)}</div>
                </div>
              </div>
            );
            // Only in-app links are followed.
            const link = safeInternalPath(n.link);
            return <li key={n.id}>{link ? <Link to={link} className="block">{body}</Link> : body}</li>;
          })}
        </ul>
      )}
    </div>
  );
}
