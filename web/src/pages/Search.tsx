import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ShowCard, type ShowCardData } from '../components/ShowCard';
import { Avatar, Empty, ErrorState, Input, Spinner, Thumb } from '../components/ui';
import { get } from '../lib/api';
import { rating, rupees } from '../lib/format';
import { usePageTitle } from '../lib/title';

interface Results {
  shows: ShowCardData[];
  lots: any[];
  sellers: any[];
}

export function SearchPage() {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<Results | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [searching, setSearching] = useState(false);
  // Only the newest query may update the screen; a slow answer to an older query is dropped.
  const seq = useRef(0);
  usePageTitle('Search');

  const run = useCallback(async (term: string) => {
    const my = ++seq.current;
    setSearching(true);
    try {
      const r = await get<Results>(`/search?q=${encodeURIComponent(term)}`);
      if (my !== seq.current) return;
      setRes(r);
      setError(null);
    } catch (e) {
      if (my !== seq.current) return;
      setRes(null); // older results would not match what was typed
      setError(e);
    } finally {
      if (my === seq.current) setSearching(false);
    }
  }, []);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      seq.current++; // cancel anything in flight
      setRes(null);
      setError(null);
      setSearching(false);
      return;
    }
    const t = setTimeout(() => run(term), 250);
    return () => clearTimeout(t);
  }, [q, run]);

  const term = q.trim();
  return (
    <div className="px-4 pb-3 pt-[max(env(safe-area-inset-top),0.75rem)]">
      <form role="search" onSubmit={(e) => (e.preventDefault(), term.length >= 2 && run(term))}>
        <div className="relative">
          <Input
            type="search"
            enterKeyHint="search"
            autoFocus
            aria-label="Search"
            placeholder="Search Camaro, Charizard, sellers…"
            value={q}
            maxLength={60}
            onChange={(e) => setQ(e.target.value)}
            className="pr-10"
          />
          {searching && (
            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted">
              <Spinner small />
            </span>
          )}
        </div>
      </form>
      {error && term.length >= 2 ? (
        <div className="mt-4">
          <ErrorState compact title="Search failed. Check your connection." onRetry={() => run(term)} />
        </div>
      ) : null}
      {!res ? (
        error ? null : <Empty icon="🔎" title="Find your next grail" body="Search items, shows and sellers." />
      ) : res.shows.length + res.lots.length + res.sellers.length === 0 ? (
        <Empty icon="🤷" title="No results" body="Try a different name or follow sellers to get alerts." />
      ) : (
        <div className="mt-5 space-y-6">
          {res.sellers.length > 0 && (
            <section>
              <h3 className="mb-2 font-bold">Sellers</h3>
              <div className="space-y-2">
                {res.sellers.map((s) => (
                  <Link key={s.id} to={`/s/${s.id}`} className="flex items-center gap-3 rounded-xl bg-panel p-3">
                    <Avatar name={s.storeName} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-semibold">{s.storeName}</div>
                      <div className="text-xs text-muted">★ {rating(s.ratingSum, s.ratingCount)}</div>
                    </div>
                  </Link>
                ))}
              </div>
            </section>
          )}
          {res.lots.length > 0 && (
            <section>
              <h3 className="mb-2 font-bold">Items coming up</h3>
              <div className="grid grid-cols-2 gap-3">
                {res.lots.map((l) => (
                  <Link key={l.id} to={`/show/${l.showId}`} className="min-w-0">
                    <Thumb src={l.imageUrl} title={l.title} className="aspect-square w-full rounded-xl" />
                    <div className="mt-1 line-clamp-2 text-sm font-semibold">{l.title}</div>
                    <div className="truncate text-xs text-gold">
                      {l.type === 'buy_now' ? `Buy Now ${rupees(l.buyNowPricePaise)}` : `Starts ${rupees(l.startPricePaise)}`} · {l.storeName}
                    </div>
                  </Link>
                ))}
              </div>
            </section>
          )}
          {res.shows.length > 0 && (
            <section>
              <h3 className="mb-2 font-bold">Shows</h3>
              <div className="grid grid-cols-2 gap-3">{res.shows.map((s) => <ShowCard key={s.id} s={s} wide />)}</div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
