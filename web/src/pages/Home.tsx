import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ShowCard, type ShowCardData } from '../components/ShowCard';
import { Badge, Empty, ErrorState, PageSpinner, Thumb } from '../components/ui';
import { get, tokenStore } from '../lib/api';
import { useAuth } from '../lib/auth';
import { CATEGORIES, rupees, when } from '../lib/format';
import { LEGAL_LINKS } from '../lib/platform';
import { usePageTitle } from '../lib/title';

interface HomeData {
  live: ShowCardData[];
  upcoming: ShowCardData[];
  /** Live and upcoming shows from sellers the buyer follows (logged in only). */
  following?: ShowCardData[];
  /** Ids of the shows the buyer set a reminder for. */
  reminded?: string[];
  startingAtOne: { id: string; title: string; imageUrl: string | null; startPricePaise: number; showId: string; showStatus: string; scheduledAt: string; storeName: string }[];
}

const POLL_MS = 20_000;

export function Home() {
  const { me, wallet } = useAuth();
  const [cat, setCat] = useState<string>('');
  const [data, setData] = useState<HomeData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const seq = useRef(0);
  usePageTitle(null);
  const reminded = (id: string) => !!data?.reminded?.includes(id);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const d = await get<HomeData>(`/home${cat ? `?category=${encodeURIComponent(cat)}` : ''}`);
      if (my !== seq.current) return; // an older request (e.g. previous category) answered late
      setData(d);
      setError(null);
    } catch (e) {
      if (my === seq.current) setError(e);
    }
  }, [cat]);

  useEffect(() => {
    setData(null);
    setError(null);
    load();
    // Refresh while the page is on screen; a hidden tab doesn't burn data or battery.
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') load();
    }, POLL_MS);
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      seq.current++;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  return (
    <div>
      <header className="sticky top-0 z-30 flex items-center justify-between bg-ink/90 px-4 pb-3 pt-[max(env(safe-area-inset-top),0.75rem)] backdrop-blur">
        <div className="flex items-center gap-2">
          <img src="/favicon.svg" alt="" className="size-8" />
          <span className="text-xl font-black tracking-tight">Boli</span>
        </div>
        {me ? (
          <Link to="/wallet" className="rounded-full border border-line bg-panel px-3 py-1.5 text-sm font-bold" aria-label={`Wallet, ${rupees(wallet?.available ?? 0)} available`}>
            💰 {rupees(wallet?.available ?? 0)}
          </Link>
        ) : tokenStore.get() ? (
          // Still loading the session (or offline): don't tell a logged-in buyer to log in.
          <Link to="/wallet" className="rounded-full border border-line bg-panel px-3 py-1.5 text-sm font-bold text-muted" aria-label="Wallet">
            💰 …
          </Link>
        ) : (
          <Link to="/login" className="rounded-full bg-brand-strong px-4 py-1.5 text-sm font-bold text-white">Log in</Link>
        )}
      </header>

      <div className="no-scrollbar flex gap-2 overflow-x-auto px-4 pb-3" role="group" aria-label="Categories">
        <button type="button" aria-pressed={cat === ''} onClick={() => setCat('')} className={`shrink-0 rounded-full px-4 py-2 text-sm font-semibold ${cat === '' ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}>For you</button>
        {CATEGORIES.map((c) => (
          <button key={c.id} type="button" aria-pressed={cat === c.id} onClick={() => setCat(c.id)} className={`shrink-0 rounded-full px-4 py-2 text-sm font-semibold ${cat === c.id ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}>
            {c.emoji} {c.label}
          </button>
        ))}
      </div>

      {!data ? (
        error ? <ErrorState title="Couldn’t load shows" error={error} onRetry={load} /> : <PageSpinner />
      ) : (
        <div className="space-y-7 pb-6">
          {error ? <div className="px-4"><ErrorState compact title="Couldn’t refresh. Showing earlier results." onRetry={load} /></div> : null}
          {!!data.following?.length && (
            <section>
              <h2 className="mb-3 px-4 text-lg font-bold">⭐ From sellers you follow</h2>
              <div className="no-scrollbar flex gap-3 overflow-x-auto px-4">
                {data.following.map((s) => <ShowCard key={s.id} s={s} reminded={reminded(s.id)} />)}
              </div>
            </section>
          )}

          <section className="px-4">
            <h2 className="mb-3 flex items-center gap-2 text-lg font-bold">🔴 Live now</h2>
            {data.live.length ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {data.live.map((s) => <ShowCard key={s.id} s={s} wide />)}
              </div>
            ) : (
              <div className="rounded-2xl border border-dashed border-line px-4 py-6 text-center text-sm text-muted">No one is live right now. Check the schedule below 👇</div>
            )}
          </section>

          {data.startingAtOne.length > 0 && (
            <section>
              <h2 className="mb-3 px-4 text-lg font-bold">⚡ Starting at ₹1</h2>
              <div className="no-scrollbar flex gap-3 overflow-x-auto px-4">
                {data.startingAtOne.map((l) => (
                  <Link key={l.id} to={`/show/${l.showId}`} className="w-36 shrink-0">
                    <Thumb src={l.imageUrl} title={l.title} className="aspect-square w-full rounded-xl" />
                    <div className="mt-1.5 line-clamp-2 text-sm font-semibold leading-tight">{l.title}</div>
                    <div className="truncate text-xs text-muted">{l.storeName}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs">
                      <span className="font-bold text-gold">{rupees(l.startPricePaise)}</span>
                      {l.showStatus === 'live' ? <Badge tone="live">Live</Badge> : <span className="truncate text-muted">{when(l.scheduledAt)}</span>}
                    </div>
                  </Link>
                ))}
              </div>
            </section>
          )}

          <section>
            <h2 className="mb-3 px-4 text-lg font-bold">📅 Upcoming shows</h2>
            {data.upcoming.length ? (
              <div className="no-scrollbar flex gap-3 overflow-x-auto px-4">
                {data.upcoming.map((s) => <ShowCard key={s.id} s={s} reminded={reminded(s.id)} />)}
              </div>
            ) : (
              <Empty icon="📅" title="Nothing scheduled yet" />
            )}
          </section>

          {me?.sellerStatus == null && (
            <section className="px-4">
              <Link to="/seller/apply" className="block rounded-2xl border border-brand/40 bg-brand-soft p-4">
                <div className="font-bold">Sell your collection live 🎥</div>
                <div className="mt-1 text-sm text-white/70">Founding sellers pay 0% commission during our launch period. Guaranteed payment, printable packing slips.</div>
              </Link>
            </section>
          )}
        </div>
      )}
      <LegalFooter />
    </div>
  );
}

/** Small print under the feed: the policies and Contact page, reachable without logging in. */
function LegalFooter() {
  return (
    <footer className="mx-4 mt-2 border-t border-line pb-4 pt-5 text-xs text-muted">
      <nav aria-label="Legal">
        <ul className="flex flex-wrap gap-x-4 gap-y-1">
          {LEGAL_LINKS.map((l) => (
            <li key={l.to}>
              <Link to={l.to} className="inline-block py-1.5 hover:text-white">
                {l.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <p className="mt-2 leading-relaxed">Boli is a marketplace. Items are sold by independent sellers, whose details are on their store page.</p>
    </footer>
  );
}
