// /show/:id: the live room while the show is live, otherwise its preview or results.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { LiveRoom } from '../components/live/LiveRoom';
import { ShowPreview } from '../components/live/ShowPreview';
import type { ShowDetail, ShowLot } from '../components/live/types';
import { Empty, ErrorState, PageSpinner, TopBar } from '../components/ui';
import { ApiError, get } from '../lib/api';
import { useLiveShow } from '../lib/useLiveShow';

const RETRY_MS = [2_000, 5_000, 10_000, 20_000];

export function ShowPage() {
  const { id } = useParams();
  // A new show id is a new room: nothing (lot, chat, sheets, follow state) may carry over.
  return id ? <ShowScreen key={id} id={id} /> : <NotFound />;
}

function NotFound() {
  return (
    <div className="mx-auto min-h-dvh max-w-2xl">
      <TopBar title="Show" back />
      <Empty
        icon="🔍"
        title="Show not found"
        body="It may have been removed by the seller."
        action={
          <Link to="/" className="font-semibold text-brand">
            Go home
          </Link>
        }
      />
    </div>
  );
}

function ShowScreen({ id }: { id: string }) {
  const live = useLiveShow(id);
  const { patchSeq, applyLots, refetchKey } = live;
  /** `req`: which request this response answers (bundle math in the live room needs it). */
  const [data, setData] = useState<{ show: ShowDetail; baseSeq: number; req: number } | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [failures, setFailures] = useState(0);
  const [savedOverride, setSavedOverride] = useState<Record<string, boolean>>({});
  const request = useRef(0);

  const load = useCallback(async () => {
    const my = ++request.current;
    // Live patches newer than this point still apply on top of the response.
    const baseSeq = patchSeq();
    try {
      const show = await get<ShowDetail>(`/shows/${id}`);
      if (my !== request.current) return; // a newer request is on its way
      setData({ show, baseSeq, req: my });
      setMissing(false);
      setError(null);
      setFailures(0);
    } catch (e) {
      if (my !== request.current) return;
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else {
        // A blip never replaces the room: keep what's on screen and retry quietly (BUYER_UX-3).
        setError(e);
        setFailures((n) => n + 1);
      }
    }
  }, [id, patchSeq]);

  useEffect(() => {
    void load();
  }, [load, refetchKey]);

  useEffect(() => {
    if (!error || failures === 0) return;
    const t = setTimeout(() => void load(), RETRY_MS[Math.min(failures - 1, RETRY_MS.length - 1)]);
    return () => clearTimeout(t);
  }, [error, failures, load]);

  const lots = useMemo(() => (data ? applyLots(data.show.lots, data.baseSeq) : []), [data, applyLots]);
  const saved = useCallback((l: ShowLot) => savedOverride[l.id] ?? !!l.isWatching, [savedOverride]);
  const onSaved = useCallback((lotId: string, v: boolean) => setSavedOverride((s) => ({ ...s, [lotId]: v })), []);
  const loadCounter = useCallback(() => request.current, []);

  if (!data) {
    if (missing) return <NotFound />;
    if (error)
      return (
        <div className="mx-auto min-h-dvh max-w-2xl">
          <TopBar title="Show" back />
          <ErrorState title="Couldn’t load this show" error={error} onRetry={load} />
        </div>
      );
    return <PageSpinner />;
  }

  const show: ShowDetail = { ...data.show, lots, status: live.status ?? data.show.status };
  if (show.status === 'live')
    return (
      <LiveRoom
        show={show}
        live={live}
        reload={load}
        saved={saved}
        onSaved={onSaved}
        baseLots={data.show.lots}
        loadSeq={data.req}
        loadCounter={loadCounter}
      />
    );
  return <ShowPreview show={show} live={live} saved={saved} onSaved={onSaved} />;
}
