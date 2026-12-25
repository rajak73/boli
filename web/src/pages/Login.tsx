import { Navigate, useSearchParams } from 'react-router';
import { PhoneOtpForm } from '../components/PhoneOtpForm';
import { PageSpinner } from '../components/ui';
import { tokenStore } from '../lib/api';
import { useAuth } from '../lib/auth';
import { safeInternalPath } from '../lib/links';
import { usePageTitle } from '../lib/title';

export function Login() {
  const [params] = useSearchParams();
  // Only same-site paths are allowed as a post-login destination.
  const next = safeInternalPath(params.get('next')) ?? '/';
  const { me, loading } = useAuth();
  usePageTitle('Log in');

  // Already logged in (e.g. opened /login from a bookmark), or just logged in here: go where they were headed.
  if (loading && tokenStore.get()) return <PageSpinner />;
  if (me) return <Navigate to={me.onboarded ? next : `/onboarding?next=${encodeURIComponent(next)}`} replace />;

  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6 py-8">
      <div className="mb-10 text-center">
        <img src="/favicon.svg" alt="" className="mx-auto mb-4 size-16" />
        <h1 className="text-3xl font-black tracking-tight">Boli</h1>
        <p className="mt-2 text-muted">Live auctions for collectors. Bid in seconds, pay by UPI.</p>
      </div>
      <PhoneOtpForm autoFocus />
    </div>
  );
}
