import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { usePushPrompt } from '../components/PushPrompt';
import { ShowCard } from '../components/ShowCard';
import { Avatar, Badge, Button, Empty, ErrorState, PageSpinner, ShareButton, TopBar } from '../components/ui';
import { useToast } from '../components/toast';
import { ApiError, del, friendlyError, get, post } from '../lib/api';
import { useAuth } from '../lib/auth';
import { catLabel, rating, timeAgo } from '../lib/format';

type State = { kind: 'loading' } | { kind: 'missing' } | { kind: 'error'; error: unknown } | { kind: 'ok'; s: any };

export function SellerProfile() {
  const { id } = useParams();
  const { me, loading: authLoading } = useAuth();
  const nav = useNavigate();
  const loc = useLocation();
  const toast = useToast();
  const offerPush = usePushPrompt();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [followBusy, setFollowBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await get(`/sellers/${id}`);
      setState({ kind: 'ok', s });
    } catch (e) {
      setState(e instanceof ApiError && e.status === 404 ? { kind: 'missing' } : { kind: 'error', error: e });
    }
  }, [id]);

  useEffect(() => {
    setState({ kind: 'loading' });
    load();
  }, [load]);

  if (state.kind === 'loading') return <PageSpinner />;
  if (state.kind === 'missing') {
    return (
      <div>
        <TopBar title="Seller" back />
        <Empty icon="🏪" title="Seller not found" body="This store may have closed or the link is wrong." action={<Link to="/" className="font-semibold text-brand">Browse live shows</Link>} />
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div>
        <TopBar title="Seller" back />
        <ErrorState title="Couldn’t load this store" error={state.error} onRetry={load} />
      </div>
    );
  }

  const s = state.s;
  const toggleFollow = async () => {
    if (authLoading || followBusy) return;
    if (!me) return nav(`/login?next=${encodeURIComponent(loc.pathname)}`);
    setFollowBusy(true);
    try {
      const r = s.isFollowing ? await del(`/sellers/${id}/follow`) : await post(`/sellers/${id}/follow`);
      const delta = r.following === s.isFollowing ? 0 : r.following ? 1 : -1;
      setState({ kind: 'ok', s: { ...s, isFollowing: r.following, followers: Math.max(0, s.followers + delta) } });
      if (r.following && !s.isFollowing) {
        toast({ text: `You’ll be notified when ${s.storeName} goes live`, tone: 'good' });
        offerPush({ kind: 'follow', storeName: s.storeName });
      }
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setFollowBusy(false);
    }
  };

  const shareText = `${s.storeName} runs live auctions on Boli${s.category ? ` (${catLabel(s.category)})` : ''}. Follow to get alerts when they go live.`;
  return (
    <div>
      <TopBar title={s.storeName} back />
      <div className="px-4 py-5">
        <div className="flex items-center gap-4">
          <Avatar name={s.storeName} size={64} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-xl font-black">
              <span className="min-w-0 break-words">{s.storeName}</span> {s.founding && <Badge tone="brand">Founding</Badge>}
            </div>
            <div className="text-sm text-muted">{catLabel(s.category)} · {s.level}</div>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ['★ ' + rating(s.ratingSum, s.ratingCount), `${s.ratingCount} reviews`],
            [s.followers, 'followers'],
            [s.itemsSold, 'items sold'],
          ].map(([a, b]) => (
            <div key={String(b)} className="rounded-xl bg-panel py-3">
              <div className="font-bold">{a}</div>
              <div className="text-xs text-muted">{b}</div>
            </div>
          ))}
        </div>
        {s.bio && <p className="mt-4 whitespace-pre-line break-words text-sm text-white/80">{s.bio}</p>}
        <div className="mt-4 flex gap-2">
          {me?.id !== s.id && (
            <Button className="flex-1" variant={s.isFollowing ? 'secondary' : 'primary'} loading={followBusy} onClick={toggleFollow}>
              {s.isFollowing ? 'Following ✓' : 'Follow · get live alerts'}
            </Button>
          )}
          {me?.id === s.id ? (
            <ShareButton variant="button" className="flex-1" title={s.storeName} text={shareText} url={`/s/${s.id}`} label={`Share ${s.storeName}`} />
          ) : (
            <ShareButton variant="tile" title={s.storeName} text={shareText} url={`/s/${s.id}`} label={`Share ${s.storeName}`} />
          )}
        </div>
      </div>
      <section className="px-4">
        <h3 className="mb-3 font-bold">Shows</h3>
        {s.shows.length ? <div className="grid grid-cols-2 gap-3">{s.shows.map((x: any) => <ShowCard key={x.id} s={x} wide />)}</div> : <p className="text-sm text-muted">No upcoming shows. Follow to hear about the next one.</p>}
      </section>
      <section className="mt-6 px-4 pb-6">
        <h3 className="mb-3 font-bold">Reviews</h3>
        {s.reviews.length ? (
          <div className="space-y-2">
            {s.reviews.map((r: any, i: number) => (
              <div key={i} className="rounded-xl bg-panel p-3">
                <div className="flex justify-between gap-2 text-sm">
                  <span className="truncate font-semibold">@{r.handle}</span>
                  <span className="shrink-0 text-gold" aria-label={`${r.rating} out of 5 stars`}>{'★'.repeat(r.rating)}</span>
                </div>
                {r.comment && <p className="mt-1 break-words text-sm text-white/80">{r.comment}</p>}
                <div className="mt-1 text-xs text-muted">{timeAgo(r.createdAt)}</div>
              </div>
            ))}
          </div>
        ) : <p className="text-sm text-muted">No reviews yet.</p>}
      </section>
      <SellerBusiness business={s.business} />
    </div>
  );
}

export interface SellerBusinessInfo {
  legalName?: string | null;
  gstin?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
}

/**
 * Who the buyer is contracting with (Consumer Protection (E-Commerce) Rules, 2020): legal name, GSTIN and where the
 * seller ships from. Never a phone number or street address. Hidden when an older server sends no `business`.
 */
export function SellerBusiness({ business: b }: { business?: SellerBusinessInfo | null }) {
  if (!b || typeof b !== 'object' || !b.legalName) return null;
  const place = [b.city, [b.state, b.pincode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const row = (label: string, value: string) => (
    <div className="flex justify-between gap-3 py-2 first:pt-0 last:pb-0">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 text-right font-medium [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
  return (
    <section aria-labelledby="seller-business-h" className="px-4 pb-6">
      <h3 id="seller-business-h" className="mb-3 font-bold">Seller details</h3>
      <div className="rounded-xl border border-line bg-panel p-3 text-sm">
        <dl className="divide-y divide-line">
          {row('Legal name', b.legalName)}
          {row('GSTIN', b.gstin || 'Not provided')}
          {place && row('Ships from', place)}
        </dl>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted">
        Items are sold by this seller; Boli is the marketplace. See our{' '}
        <Link to="/legal/refunds" className="font-semibold text-white/80 underline underline-offset-2">buyer protection</Link> and{' '}
        <Link to="/contact" className="font-semibold text-white/80 underline underline-offset-2">grievance contacts</Link>.
      </p>
    </section>
  );
}
