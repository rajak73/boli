// "Save" (watchlist) toggle for a pending lot: POST/DELETE /api/lots/:id/watch.
// The buyer gets a 'saved_lot_live' notification when a saved lot starts.
import { useEffect, useState, type MouseEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { del, friendlyError, post } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from './toast';

export function BookmarkIcon({ filled, className = 'size-5' }: { filled: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.5L5 21V4.5a1 1 0 0 1 1-1z" />
    </svg>
  );
}

export function SaveLotButton({
  lotId,
  title,
  saved,
  onChange,
  className = '',
}: {
  lotId: string;
  title?: string;
  saved: boolean;
  onChange?: (saved: boolean) => void;
  className?: string;
}) {
  const { me, loading } = useAuth();
  const nav = useNavigate();
  const loc = useLocation();
  const toast = useToast();
  const [on, setOn] = useState(saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => setOn(saved), [saved]);

  const toggle = async (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (loading || busy) return;
    if (!me) return nav(`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`);
    const next = !on;
    setOn(next); // optimistic
    setBusy(true);
    try {
      if (next) await post(`/lots/${lotId}/watch`);
      else await del(`/lots/${lotId}/watch`);
      onChange?.(next);
      if (next) toast({ text: 'Saved. We’ll tell you when it’s up for bidding.', tone: 'good' });
    } catch (err) {
      setOn(!next);
      toast({ text: friendlyError(err), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={on}
      aria-label={on ? `Remove ${title ?? 'item'} from saved` : `Save ${title ?? 'item'}`}
      className={`tap-44 relative flex size-9 shrink-0 items-center justify-center rounded-full transition active:scale-95 ${on ? 'text-gold' : 'text-white/80'} ${className}`}
    >
      <BookmarkIcon filled={on} />
    </button>
  );
}
