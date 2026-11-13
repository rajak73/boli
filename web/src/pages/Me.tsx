import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { DeleteAccountSheet, useDataExport } from '../components/AccountData';
import { PushToggle } from '../components/PushPrompt';
import { BookmarkIcon } from '../components/SaveLotButton';
import { Avatar, Badge, Button, Card, ConfirmSheet, ErrorState, Spinner, Thumb } from '../components/ui';
import { useToast } from '../components/toast';
import { del, friendlyError, get, post } from '../lib/api';
import { useAuth } from '../lib/auth';
import { LEGAL_LINKS } from '../lib/platform';
import { bidRoom, rating, rupees, when } from '../lib/format';
import { usePageTitle } from '../lib/title';

/** GET a list; null while loading. Not fetched when `enabled` is false (the list stays null). */
function useList<T = any>(path: string, enabled = true) {
  const [data, setData] = useState<T[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const r = await get<T[] | { items: T[] }>(path);
      setData(Array.isArray(r) ? r : (r?.items ?? []));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [path, enabled]);
  useEffect(() => {
    load();
  }, [load]);
  return { data, setData, error, load };
}

export interface SavedLot {
  id?: string;
  lotId?: string;
  title: string;
  imageUrl: string | null;
  type: string;
  startPricePaise: number;
  buyNowPricePaise: number | null;
  status: string;
  showId: string;
  showTitle?: string;
  showStatus?: string;
  scheduledAt?: string;
  storeName?: string;
}

/** Icons for the policy and contact pages (the list itself is lib/platform LEGAL_LINKS, shared with the footers). */
const LEGAL_ICON: Record<string, string> = {
  '/legal/terms': '📜',
  '/legal/privacy': '🔒',
  '/legal/refunds': '↩️',
  '/legal/shipping': '🚚',
  '/legal/seller-terms': '🏪',
  '/legal/prohibited-items': '🚫',
  '/contact': '💬',
};

const lotIdOf = (l: SavedLot) => l.lotId ?? l.id ?? '';

function savedStatus(l: SavedLot): { text: string; tone: string; live?: boolean } {
  if (l.status === 'live') return { text: 'Bidding now', tone: 'text-bad', live: true };
  if (l.status === 'sold' || l.status === 'sold_out') return { text: 'Sold', tone: 'text-muted' };
  if (l.status === 'unsold') return { text: 'Passed', tone: 'text-muted' };
  if (l.status === 'cancelled' || l.status === 'withdrawn') return { text: 'Removed by seller', tone: 'text-muted' };
  if (l.showStatus === 'live') return { text: 'Show is live', tone: 'text-bad', live: true };
  if (l.showStatus === 'ended' || l.showStatus === 'cancelled') return { text: 'Show ended', tone: 'text-muted' };
  return { text: l.scheduledAt ? when(l.scheduledAt) : 'Coming up', tone: 'text-gold' };
}

function Section({ title, count, children }: { title: string; count?: number | null; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-3 font-bold">
        {title}
        {count != null ? ` (${count})` : ''}
      </h3>
      {children}
    </section>
  );
}

const SuspendedNote = () => <p className="text-sm text-muted">Not available while your account is suspended.</p>;

const Loading = () => (
  <div className="flex justify-center py-4 text-muted">
    <Spinner small />
  </div>
);

export function MePage() {
  const { me, wallet, unread, logout } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  // A suspended account keeps a restricted session (orders, wallet, data download): these lists answer 403 BANNED,
  // so they aren't asked for and the page says why instead of showing three "Couldn’t load" errors with a useless Retry.
  const suspended = !!me?.banned;
  const listsOn = !!me && !suspended;
  const saved = useList<SavedLot>('/me/watchlist', listsOn);
  const collection = useList('/me/collection', listsOn);
  const following = useList('/me/following', listsOn);
  const [removing, setRemoving] = useState<string | null>(null);
  const [askLogoutAll, setAskLogoutAll] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [exporting, exportData] = useDataExport(me?.handle ?? 'me');
  usePageTitle('Me');
  // Signing out from here: the session is dropped once this page has left the screen (see leaveSignedOut).
  const signOutOnLeave = useRef(false);
  const logoutRef = useRef(logout);
  logoutRef.current = logout;
  const finishSignOut = useCallback(() => {
    if (!signOutOnLeave.current) return;
    signOutOnLeave.current = false;
    logoutRef.current();
  }, []);
  useEffect(() => finishSignOut, [finishSignOut]);

  if (!me) return null;
  const room = bidRoom(me);

  /**
   * Signed out: go home, and drop the session when this page unmounts (the route change has committed by then).
   * Logging out first made the logged-in-only /me route re-render without a user before React Router's
   * transition navigation landed, and RequireAuth sent people to Log in instead of home.
   */
  const leaveSignedOut = () => {
    signOutOnLeave.current = true;
    nav('/', { replace: true });
    setTimeout(finishSignOut, 1500); // still here somehow: sign out anyway
  };

  /** Revokes every token of this account (lost or shared phone), then signs out here too. */
  const logoutEverywhere = async () => {
    try {
      await post('/auth/logout-all');
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
      return;
    }
    setAskLogoutAll(false);
    leaveSignedOut();
    toast({ text: 'Logged out on all devices', tone: 'good' });
  };

  /** The server anonymised the account and revoked every session: leave as a guest. */
  const accountDeleted = () => {
    setAskDelete(false);
    leaveSignedOut();
    toast({ text: 'Your account has been deleted. Thank you for using Boli.', tone: 'good' });
  };

  const unsave = async (l: SavedLot) => {
    const id = lotIdOf(l);
    if (!id || removing) return;
    setRemoving(id);
    const before = saved.data;
    saved.setData((xs) => (xs ? xs.filter((x) => lotIdOf(x) !== id) : xs));
    try {
      await del(`/lots/${id}/watch`);
    } catch (e) {
      saved.setData(before);
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setRemoving(null);
    }
  };

  const row = (to: string, icon: string, label: string, right?: ReactNode) => (
    <Link to={to} className="flex items-center gap-3 px-4 py-3.5">
      <span className="text-lg" aria-hidden="true">{icon}</span>
      <span className="min-w-0 flex-1 font-medium">{label}</span>
      {right}
      <span className="text-muted" aria-hidden="true">›</span>
    </Link>
  );
  const sellerRow = () => {
    switch (me.sellerStatus) {
      case 'approved':
        return row('/seller', '🎥', 'Seller dashboard');
      case 'pending':
        return row('/seller', '⏳', 'Seller application', <Badge tone="gold">Pending</Badge>);
      case 'suspended':
        return row('/seller', '⛔', 'Seller account', <Badge tone="bad">Suspended</Badge>);
      case 'rejected':
        return row('/seller', '🎥', 'Seller application', <Badge tone="bad">Not approved</Badge>);
      default:
        return row('/seller/apply', '🎥', 'Become a seller');
    }
  };

  return (
    <div className="space-y-5 px-4 pb-5 pt-[max(env(safe-area-inset-top),1.25rem)]">
      <div className="flex items-center gap-4">
        <Avatar name={me.handle} size={60} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xl font-black">{me.name || me.handle}</div>
          <div className="truncate text-sm text-muted">@{me.handle} · +91 {me.phone}</div>
        </div>
      </div>

      {suspended && (
        <Card className="space-y-1 border-bad/50 p-4 text-sm">
          <div className="font-bold text-bad">⛔ Your account is suspended</div>
          <p className="text-muted">
            You can’t bid, buy or chat. You can still see your orders, confirm deliveries, raise issues, withdraw your wallet balance and download
            your data.{' '}
            <Link to="/contact" className="font-semibold text-white underline">
              Contact us
            </Link>{' '}
            if you think this is a mistake.
          </p>
        </Card>
      )}

      <Card className="divide-y divide-line">
        {row('/wallet', '💰', 'Wallet', <span className="font-bold">{rupees(wallet?.available ?? 0)}</span>)}
        {room && row('/wallet', '🎯', 'Bid limit', <span className={`text-sm ${room.left > 0 ? 'text-muted' : 'font-semibold text-bad'}`}>{room.left > 0 ? `${rupees(room.left)} of ${rupees(room.limit)} free` : 'Limit reached'}</span>)}
        {row('/notifications', '🔔', 'Notifications', unread ? <Badge tone="brand">{unread}</Badge> : null)}
        <PushToggle />
        {row('/me/address', '📍', 'Delivery address', !me.address ? <Badge tone="bad">Add</Badge> : null)}
        {sellerRow()}
        {me.isAdmin && row('/admin', '🛡️', 'Admin console')}
      </Card>

      <Section title="Saved items" count={saved.data?.length}>
        {suspended ? (
          <SuspendedNote />
        ) : saved.data === null ? (
          saved.error ? <ErrorState compact title="Couldn’t load saved items" onRetry={saved.load} /> : <Loading />
        ) : saved.data.length === 0 ? (
          <p className="text-sm text-muted">Tap the bookmark on an upcoming item to save it. We’ll tell you the moment it goes up for bidding.</p>
        ) : (
          <div className="space-y-2">
            {saved.data.map((l) => {
              const st = savedStatus(l);
              const id = lotIdOf(l);
              return (
                <div key={id} className="flex items-center gap-3 rounded-xl bg-panel p-2.5">
                  <Link to={`/show/${l.showId}`} className="flex min-w-0 flex-1 items-center gap-3">
                    <Thumb src={l.imageUrl} title={l.title} className="size-14 shrink-0 rounded-lg" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-semibold">{l.title}</div>
                      <div className="truncate text-xs text-muted">
                        {l.type === 'buy_now' ? `Buy Now ${rupees(l.buyNowPricePaise)}` : `Starts ${rupees(l.startPricePaise)}`}
                        {l.storeName ? ` · ${l.storeName}` : ''}
                      </div>
                      <div className={`mt-0.5 flex items-center gap-1.5 text-xs font-semibold ${st.tone}`}>
                        {st.live && <span className="size-1.5 animate-pulse rounded-full bg-bad" aria-hidden="true" />}
                        {st.text}
                      </div>
                    </div>
                  </Link>
                  <button
                    type="button"
                    onClick={() => unsave(l)}
                    disabled={removing === id}
                    aria-label={`Remove ${l.title} from saved`}
                    className="tap-44 relative flex size-10 shrink-0 items-center justify-center rounded-full bg-white/5 text-gold disabled:opacity-50"
                  >
                    <BookmarkIcon filled />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section title="My collection" count={collection.data?.length}>
        {suspended ? (
          <SuspendedNote />
        ) : collection.data === null ? (
          collection.error ? <ErrorState compact title="Couldn’t load your collection" onRetry={collection.load} /> : <Loading />
        ) : collection.data.length === 0 ? (
          <p className="text-sm text-muted">Items you win show up here.</p>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            {collection.data.map((c: any) => (
              <Link key={c.id} to={`/orders/${c.orderId}`} className="block min-w-0">
                <Thumb src={c.imageUrl} title={c.title} className="aspect-square w-full rounded-xl" />
                <div className="mt-1 truncate text-xs font-medium">{c.title}</div>
                <div className="text-xs text-gold">{rupees(c.pricePaise)}</div>
              </Link>
            ))}
          </div>
        )}
      </Section>

      <Section title="Following" count={following.data?.length}>
        {suspended ? (
          <SuspendedNote />
        ) : following.data === null ? (
          following.error ? <ErrorState compact title="Couldn’t load who you follow" onRetry={following.load} /> : <Loading />
        ) : following.data.length === 0 ? (
          <p className="text-sm text-muted">Follow sellers to get alerts when they go live.</p>
        ) : (
          <div className="space-y-2">
            {following.data.map((s: any) => (
              <Link key={s.id} to={`/s/${s.id}`} className="flex items-center gap-3 rounded-xl bg-panel p-3">
                <Avatar name={s.storeName} />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{s.storeName}</div>
                  <div className="text-xs text-muted">★ {rating(s.ratingSum, s.ratingCount)}</div>
                </div>
                {s.isLive && <Badge tone="live">Live</Badge>}
              </Link>
            ))}
          </div>
        )}
      </Section>

      <Section title="About & legal">
        <Card className="divide-y divide-line">
          {LEGAL_LINKS.map(({ to, label }) => (
            <div key={to}>{row(to, LEGAL_ICON[to] ?? '📄', label)}</div>
          ))}
        </Card>
      </Section>

      <Section title="Your data">
        <Card className="divide-y divide-line">
          <button type="button" className="flex w-full items-center gap-3 px-4 py-3.5 text-left disabled:opacity-60" disabled={exporting} onClick={() => void exportData()}>
            <span className="text-lg" aria-hidden="true">⬇️</span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{exporting ? 'Preparing your data…' : 'Download my data'}</span>
              <span className="block text-xs text-muted">Profile, orders, bids, wallet and more, as a JSON file</span>
            </span>
            {exporting && <Spinner small />}
          </button>
          <button type="button" className="flex w-full items-center gap-3 px-4 py-3.5 text-left" onClick={() => setAskDelete(true)}>
            <span className="text-lg" aria-hidden="true">🗑️</span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-bad">Delete account</span>
              <span className="block text-xs text-muted">Permanently removes your profile</span>
            </span>
            <span className="text-muted" aria-hidden="true">›</span>
          </button>
        </Card>
      </Section>

      <div className="space-y-1">
        <Button variant="ghost" className="w-full text-muted" onClick={leaveSignedOut}>
          Log out
        </Button>
        <Button variant="ghost" className="w-full text-sm text-muted" onClick={() => setAskLogoutAll(true)}>
          Log out of all devices
        </Button>
      </div>
      <ConfirmSheet
        open={askLogoutAll}
        title="Log out of all devices?"
        tone="danger"
        confirmLabel="Log out everywhere"
        body={<p>Every phone and browser signed in to @{me.handle} is signed out, including this one. Use this if you lost a phone or logged in on someone else’s.</p>}
        onConfirm={logoutEverywhere}
        onClose={() => setAskLogoutAll(false)}
      />
      <DeleteAccountSheet
        open={askDelete}
        handle={me.handle}
        suspended={suspended}
        onClose={() => setAskDelete(false)}
        onDeleted={accountDeleted}
        onDownload={exportData}
        downloading={exporting}
      />
    </div>
  );
}
