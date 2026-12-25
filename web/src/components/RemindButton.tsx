// "Remind me" for a scheduled show: POST/DELETE /api/shows/:id/remind. Reminder holders hear 15 minutes before
// the start and at go-live.
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { del, friendlyError, post } from '../lib/api';
import { useAuth } from '../lib/auth';
import { usePushPrompt } from './PushPrompt';
import { useToast } from './toast';
import { Button } from './ui';

interface RemindShow {
  id: string;
  title: string;
  storeName: string;
}

export function useReminder(show: RemindShow, initial: boolean) {
  const { me, loading } = useAuth();
  const nav = useNavigate();
  const loc = useLocation();
  const toast = useToast();
  const offerPush = usePushPrompt();
  const [reminded, setReminded] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => setReminded(initial), [initial]);

  const toggle = async () => {
    if (loading || busy) return;
    if (!me) return nav(`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`);
    setBusy(true);
    try {
      if (reminded) {
        await del(`/shows/${show.id}/remind`);
        setReminded(false);
      } else {
        await post(`/shows/${show.id}/remind`);
        setReminded(true);
        toast({ text: 'We’ll notify you when this show goes live', tone: 'good' });
        // Interest just shown: the moment to offer push (never on first load).
        offerPush({ kind: 'remind', showTitle: show.title, storeName: show.storeName });
      }
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return { reminded, busy, toggle };
}

/** The one-tap version under a show card (not on the seller's own shows). */
export function RemindButton({ show, reminded: initial }: { show: RemindShow & { sellerId: string }; reminded: boolean }) {
  const { me } = useAuth();
  const { reminded, busy, toggle } = useReminder(show, initial);
  if (me?.id === show.sellerId) return null;
  return (
    <Button
      size="sm"
      variant={reminded ? 'secondary' : 'primary'}
      className="mt-2 w-full"
      loading={busy}
      aria-pressed={reminded}
      aria-label={reminded ? `Reminder set for ${show.title}` : `Remind me about ${show.title}`}
      onClick={() => void toggle()}
    >
      {reminded ? '🔔 Reminder set' : '🔔 Remind me'}
    </Button>
  );
}
