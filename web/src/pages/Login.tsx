import { useEffect, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { Challenge } from '../components/Challenge';
import { ConsentLine } from '../components/ConsentLine';
import { Button, Input, PageSpinner } from '../components/ui';
import { useToast } from '../components/toast';
import { ApiError, friendlyError, post, tokenStore } from '../lib/api';
import { useAuth } from '../lib/auth';
import { isIndianMobile, normalizeIndianPhone } from '../lib/format';
import { safeInternalPath } from '../lib/links';
import { TERMS_VERSION } from '../lib/platform';
import { usePageTitle } from '../lib/title';

/** Seconds before "Resend OTP" unlocks (matches the server's per-phone cooldown). */
export const OTP_RESEND_SECONDS = 30;

/** Only same-site paths are allowed as a post-login destination. */
const safeNext = (raw: string | null) => safeInternalPath(raw) ?? '/';

export function Login() {
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'phone' | 'otp'>('phone');
  const [hint, setHint] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  /** Round 6: the server asked for the security check before it texts a code (CAPTCHA_REQUIRED / CAPTCHA_FAILED). */
  const [challenge, setChallenge] = useState<{ siteKey: string; resend: boolean; n: number } | null>(null);
  const { me, loading, login } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  usePageTitle('Log in');

  // Tick once a second while the resend cooldown runs.
  useEffect(() => {
    if (step !== 'otp' || now >= resendAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [step, now, resendAt]);

  const phoneError = phone.length > 0 && !/^[6-9]/.test(phone) ? 'Indian mobile numbers start with 6, 7, 8 or 9' : undefined;
  const waitSeconds = Math.max(0, Math.ceil((resendAt - now) / 1000));

  const requestOtp = async (resend = false, captchaToken?: string) => {
    if (!isIndianMobile(phone)) return;
    setBusy(true);
    try {
      const r = await post<{ devHint?: string; resendAfterSeconds?: number }>('/auth/otp/request', captchaToken ? { phone, captchaToken } : { phone });
      setChallenge(null);
      setHint(r.devHint);
      setStep('otp');
      if (resend) setCode('');
      const wait = r.resendAfterSeconds ?? OTP_RESEND_SECONDS;
      setNow(Date.now());
      setResendAt(Date.now() + wait * 1000);
      if (resend) toast({ text: `New OTP sent to +91 ${phone}`, tone: 'good' });
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'CAPTCHA_REQUIRED' || e.code === 'CAPTCHA_FAILED') && typeof e.data?.siteKey === 'string') {
        // A fresh widget each time: a used or failed answer can't be sent again.
        setChallenge({ siteKey: e.data.siteKey, resend, n: Date.now() });
        if (e.code === 'CAPTCHA_FAILED') toast({ text: friendlyError(e), tone: 'bad' });
        return;
      }
      const retry = e instanceof ApiError ? Number(e.data?.retryAfterSeconds ?? 0) : 0;
      if (retry > 0) {
        setNow(Date.now());
        setResendAt(Date.now() + retry * 1000);
      }
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setBusy(true);
    try {
      const r = await post<{ token: string }>('/auth/otp/verify', { phone, code, acceptedTermsVersion: TERMS_VERSION });
      const m = await login(r.token);
      nav(m && !m.onboarded ? `/onboarding?next=${encodeURIComponent(next)}` : next, { replace: true });
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  // Already logged in (e.g. opened /login from a bookmark): go where they were headed.
  if (step === 'phone' && !busy) {
    if (loading && tokenStore.get()) return <PageSpinner />;
    if (me) return <Navigate to={me.onboarded ? next : `/onboarding?next=${encodeURIComponent(next)}`} replace />;
  }

  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6 py-8">
      <div className="mb-10 text-center">
        <img src="/favicon.svg" alt="" className="mx-auto mb-4 size-16" />
        <h1 className="text-3xl font-black tracking-tight">Boli</h1>
        <p className="mt-2 text-muted">Live auctions for collectors. Bid in seconds, pay by UPI.</p>
      </div>
      {step === 'phone' ? (
        <form className="space-y-4" onSubmit={(e) => (e.preventDefault(), requestOtp())} noValidate>
          <div className="flex items-center gap-2">
            <span className="rounded-xl border border-line bg-panel-2 px-3.5 py-3 text-muted" aria-hidden="true">+91</span>
            <Input
              type="tel"
              inputMode="numeric"
              autoComplete="tel-national"
              autoFocus
              aria-label="Mobile number"
              aria-invalid={!!phoneError}
              aria-describedby={phoneError ? 'phone-error' : undefined}
              placeholder="Mobile number"
              value={phone}
              onChange={(e) => (setPhone(normalizeIndianPhone(e.target.value)), setChallenge(null))}
            />
          </div>
          {phoneError && (
            <p id="phone-error" role="alert" className="text-sm text-bad">
              {phoneError}
            </p>
          )}
          {/* While the security check shows, a second request would drop it (fix review): it sends the request itself. */}
          <Button className="w-full" size="lg" loading={busy} disabled={!isIndianMobile(phone) || !!challenge}>
            Get OTP
          </Button>
        </form>
      ) : (
        <form className="space-y-4" onSubmit={(e) => (e.preventDefault(), verify())} noValidate>
          <p className="text-sm text-muted">Enter the 6-digit code sent to +91 {phone}</p>
          <Input
            inputMode="numeric"
            autoFocus
            autoComplete="one-time-code"
            aria-label="6-digit OTP"
            placeholder="••••••"
            maxLength={6}
            className="text-center text-2xl tracking-[0.5em]"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          {hint && <p className="text-center text-xs text-gold">{hint}</p>}
          <Button className="w-full" size="lg" loading={busy} disabled={code.length !== 6}>
            Verify & continue
          </Button>
          <div className="flex items-center justify-between text-sm">
            <button type="button" className="py-2 text-muted" onClick={() => (setStep('phone'), setCode(''), setChallenge(null))}>
              Change number
            </button>
            {waitSeconds > 0 ? (
              <span className="py-2 text-muted" aria-live="polite">
                Resend OTP in {waitSeconds}s
              </span>
            ) : (
              <button type="button" className="py-2 font-semibold text-brand disabled:opacity-50" disabled={busy || !!challenge} onClick={() => requestOtp(true)}>
                Resend OTP
              </button>
            )}
          </div>
        </form>
      )}
      {challenge && (
        <div className="mt-4">
          <Challenge
            key={challenge.n}
            siteKey={challenge.siteKey}
            onToken={(token) => {
              setChallenge(null);
              void requestOtp(challenge.resend, token);
            }}
          />
        </div>
      )}
      <ConsentLine className="mt-10" />
    </div>
  );
}
