import { lazy, Suspense, useEffect, useState } from 'react';
import { createBrowserRouter, Navigate, NavLink, Outlet, RouterProvider, useLocation, useParams, type RouteObject } from 'react-router';
import { AppError } from './components/AppError';
import { PushPromptProvider } from './components/PushPrompt';
import { ErrorState, OfflineBanner, PageSpinner } from './components/ui';
import { ToastProvider } from './components/toast';
import { tokenStore } from './lib/api';
import { AuthProvider, useAuth, type Me } from './lib/auth';
import { Home } from './pages/Home';
import { ShowPage } from './pages/ShowPage';
// Home and the live room (shared show links) are in the main bundle; every other buyer screen, Log in included (once
// per device), loads on first visit (round 4: the main chunk went from 465 kB to under 400 kB). The tab bar stays
// while a tab's screen loads.
const Login = lazy(() => import('./pages/Login').then((m) => ({ default: m.Login })));
const OnboardingPage = lazy(() => import('./pages/Onboarding').then((m) => ({ default: m.Onboarding })));
const WalletPage = lazy(() => import('./pages/Wallet').then((m) => ({ default: m.WalletPage })));
const OrdersPage = lazy(() => import('./pages/Orders').then((m) => ({ default: m.OrdersPage })));
const OrderDetail = lazy(() => import('./pages/OrderDetail').then((m) => ({ default: m.OrderDetail })));
const MePage = lazy(() => import('./pages/Me').then((m) => ({ default: m.MePage })));
const AddressPage = lazy(() => import('./pages/AddressPage').then((m) => ({ default: m.AddressPage })));
const NotificationsPage = lazy(() => import('./pages/Notifications').then((m) => ({ default: m.NotificationsPage })));
const SellerProfile = lazy(() => import('./pages/SellerProfile').then((m) => ({ default: m.SellerProfile })));
const SearchPage = lazy(() => import('./pages/Search').then((m) => ({ default: m.SearchPage })));
const NotFoundPage = lazy(() => import('./pages/NotFound').then((m) => ({ default: m.NotFoundPage })));
// Seller and admin screens load on demand so buyers download less.
const SellerApply = lazy(() => import('./pages/seller/Apply').then((m) => ({ default: m.SellerApply })));
const SellerDashboard = lazy(() => import('./pages/seller/Dashboard').then((m) => ({ default: m.SellerDashboard })));
const ShowEditor = lazy(() => import('./pages/seller/ShowEditor').then((m) => ({ default: m.ShowEditor })));
const Studio = lazy(() => import('./pages/seller/Studio').then((m) => ({ default: m.Studio })));
const Fulfilment = lazy(() => import('./pages/seller/Fulfilment').then((m) => ({ default: m.Fulfilment })));
const PackingSlips = lazy(() => import('./pages/seller/PackingSlips').then((m) => ({ default: m.PackingSlips })));
const AdminPage = lazy(() => import('./pages/admin/Admin').then((m) => ({ default: m.AdminPage })));
// Legal pages and Contact (round 3, W3a): public, rarely opened, one chunk for all the policies.
const legal = () => import('./pages/legal');
const TermsPage = lazy(() => legal().then((m) => ({ default: m.TermsPage })));
const PrivacyPage = lazy(() => legal().then((m) => ({ default: m.PrivacyPage })));
const RefundsPage = lazy(() => legal().then((m) => ({ default: m.RefundsPage })));
const ShippingPage = lazy(() => legal().then((m) => ({ default: m.ShippingPage })));
const SellerTermsPage = lazy(() => legal().then((m) => ({ default: m.SellerTermsPage })));
const ProhibitedItemsPage = lazy(() => legal().then((m) => ({ default: m.ProhibitedItemsPage })));
const ContactPage = lazy(() => import('./pages/Contact').then((m) => ({ default: m.ContactPage })));
// Printable paperwork (round 3, W3b): rarely opened, so loaded on demand too.
const OrderReceipt = lazy(() => import('./pages/OrderReceipt').then((m) => ({ default: m.OrderReceipt })));
const SellerStatements = lazy(() => import('./pages/seller/Statements').then((m) => ({ default: m.SellerStatements })));

function Root() {
  return (
    <ToastProvider>
      <AuthProvider>
        <PushPromptProvider>
          <OfflineBanner />
          <Suspense fallback={<PageSpinner />}>
            <Outlet />
          </Suspense>
        </PushPromptProvider>
      </AuthProvider>
    </ToastProvider>
  );
}

type SellerAccess = 'approved' | 'fulfilment';
const sellerAllowed = (status: Me['sellerStatus'] | undefined, access: SellerAccess) =>
  status === 'approved' || (access === 'fulfilment' && status === 'suspended');

/**
 * Logged-in area. New users finish onboarding first.
 * seller="approved": show editor / studio. seller="fulfilment": orders & shipping, which a suspended
 * seller keeps so paid orders can still ship.
 */
function RequireAuth({ admin, seller }: { admin?: boolean; seller?: SellerAccess }) {
  const { me, loading, refresh, logout } = useAuth();
  const loc = useLocation();
  const here = loc.pathname + loc.search;
  // The seller status in memory can be stale (e.g. approved while the app was open): re-check once
  // before bouncing a seller away from their own pages.
  const staleSeller = !!seller && !!me && !sellerAllowed(me.sellerStatus, seller);
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!staleSeller || checkedFor === loc.pathname) return;
    let alive = true;
    const path = loc.pathname;
    refresh()
      .catch(() => null)
      .finally(() => alive && setCheckedFor(path));
    return () => {
      alive = false;
    };
  }, [staleSeller, checkedFor, loc.pathname, refresh]);

  if (loading) return <PageSpinner />;
  if (!me) {
    // The API clears the token on 401, so a token that is still here means /me failed for another
    // reason (offline, timeout, server error). Don't make a logged-in buyer sign in again.
    if (tokenStore.get()) {
      return (
        <ErrorState
          title="Can’t reach Boli"
          body="Check your internet connection. You’re still logged in."
          onRetry={refresh}
          action={
            <button type="button" className="text-sm font-semibold text-muted underline" onClick={logout}>
              Log out
            </button>
          }
        />
      );
    }
    return <Navigate to={`/login?next=${encodeURIComponent(here)}`} replace />;
  }
  if (!me.onboarded && loc.pathname !== '/onboarding') return <Navigate to={`/onboarding?next=${encodeURIComponent(here)}`} replace />;
  if (admin && !me.isAdmin) return <Navigate to="/" replace />;
  if (seller && !sellerAllowed(me.sellerStatus, seller)) {
    if (checkedFor !== loc.pathname) return <PageSpinner />;
    return <Navigate to="/seller" replace />;
  }
  return <Outlet />;
}

function TabLayout() {
  const { me, unread } = useAuth();
  const tab = (to: string, icon: string, label: string, badge?: number) => (
    <NavLink
      to={to}
      end={to === '/'}
      className={({ isActive }) => `relative flex min-w-0 flex-1 flex-col items-center gap-0.5 py-1.5 text-[11px] font-semibold ${isActive ? 'text-white' : 'text-muted'}`}
    >
      <span className="text-xl leading-none" aria-hidden="true">{icon}</span>
      {label}
      {badge ? (
        <span className="absolute right-[22%] top-0 rounded-full bg-brand-strong px-1.5 text-[10px] text-white" aria-label={`${badge} unread`}>
          {badge > 9 ? '9+' : badge}
        </span>
      ) : null}
    </NavLink>
  );
  const sells = me?.sellerStatus === 'approved' || me?.sellerStatus === 'suspended';
  return (
    <div className="mx-auto min-h-dvh max-w-2xl pb-[calc(5rem+env(safe-area-inset-bottom))]">
      <Suspense fallback={<PageSpinner />}>
        <Outlet />
      </Suspense>
      <nav aria-label="Main" data-noprint className="safe-bottom fixed inset-x-0 bottom-0 z-40 border-t border-line bg-ink/95 backdrop-blur">
        <div className="mx-auto flex max-w-2xl">
          {tab('/', '🏠', 'Home')}
          {tab('/search', '🔎', 'Search')}
          {sells && tab('/seller', '🎥', 'Sell')}
          {tab('/orders', '📦', 'Orders')}
          {tab('/me', '👤', 'Me', unread)}
        </div>
      </nav>
    </div>
  );
}

/** A new show id must mean a fresh live room: no state (lot, chat, bid button) may carry over. */
function ShowRoute() {
  const { id } = useParams();
  return <ShowPage key={id} />;
}

export const routes: RouteObject[] = [
  {
    element: <Root />,
    // Last resort (a provider itself failed): reload only.
    errorElement: <AppError />,
    children: [
      {
        // A crash in one screen keeps the session, toasts and live connection, and can be retried in place.
        errorElement: <AppError page />,
        children: [
          { path: '/login', element: <Login /> },
          { path: '/show/:id', element: <ShowRoute /> },
          {
            element: <TabLayout />,
            children: [
              { path: '/', element: <Home /> },
              { path: '/search', element: <SearchPage /> },
              { path: '/s/:id', element: <SellerProfile /> },
              // Public policies (Razorpay KYC and the E-Commerce Rules need them reachable without logging in).
              { path: '/legal/terms', element: <TermsPage /> },
              { path: '/legal/privacy', element: <PrivacyPage /> },
              { path: '/legal/refunds', element: <RefundsPage /> },
              { path: '/legal/shipping', element: <ShippingPage /> },
              { path: '/legal/seller-terms', element: <SellerTermsPage /> },
              { path: '/legal/prohibited-items', element: <ProhibitedItemsPage /> },
              { path: '/contact', element: <ContactPage /> },
              // Unknown URLs: a real "not found" page (with the tab bar) instead of a silent jump to Home.
              { path: '*', element: <NotFoundPage /> },
              {
                element: <RequireAuth />,
                children: [
                  { path: '/orders', element: <OrdersPage /> },
                  { path: '/orders/:id', element: <OrderDetail /> },
                  // The buyer, the order's seller or an admin (the server answers 404 to anyone else).
                  { path: '/orders/:id/receipt', element: <OrderReceipt /> },
                  { path: '/wallet', element: <WalletPage /> },
                  { path: '/me', element: <MePage /> },
                  { path: '/me/address', element: <AddressPage /> },
                  { path: '/notifications', element: <NotificationsPage /> },
                  { path: '/seller', element: <SellerDashboard /> },
                  { path: '/seller/apply', element: <SellerApply /> },
                ],
              },
              {
                element: <RequireAuth seller="approved" />,
                children: [{ path: '/seller/shows/:id', element: <ShowEditor /> }],
              },
              {
                element: <RequireAuth seller="fulfilment" />,
                children: [
                  { path: '/seller/orders', element: <Fulfilment /> },
                  // A suspended seller still needs last month's paperwork.
                  { path: '/seller/statements', element: <SellerStatements /> },
                ],
              },
            ],
          },
          {
            element: <RequireAuth />,
            children: [{ path: '/onboarding', element: <OnboardingPage /> }],
          },
          {
            element: <RequireAuth seller="approved" />,
            children: [{ path: '/seller/shows/:id/studio', element: <Studio /> }],
          },
          {
            // Outside TabLayout so the slips print without the bottom navigation.
            element: <RequireAuth seller="fulfilment" />,
            children: [{ path: '/seller/orders/print', element: <PackingSlips /> }],
          },
          {
            element: <RequireAuth admin />,
            children: [{ path: '/admin', element: <AdminPage /> }],
          },
        ],
      },
    ],
  },
];

let browserRouter: ReturnType<typeof createBrowserRouter> | null = null;

export function App() {
  browserRouter ??= createBrowserRouter(routes);
  return <RouterProvider router={browserRouter} />;
}
