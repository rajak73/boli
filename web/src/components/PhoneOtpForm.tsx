// Phone + OTP login, on the Login page and in the live room's sheet. When the server asks for the security check
// (CAPTCHA_REQUIRED / CAPTCHA_FAILED), the code request is sent again with the check's answer.
import { useEffect, useId, useState, type FormEvent } from 'react';
import { ApiError, friendlyError, post } from '../lib/api';
import { useAuth } from '../lib/auth';
import { isIndianMobile, normalizeIndianPhone } from '../lib/format';
import { TERMS_VERSION } from '../lib/platform';
import { Challenge } from './Challenge';
import { ConsentLine } from './ConsentLine';
import { useToast } from './toast';
import { Button, InlineError, Input } from './ui';

/** Seconds before "Resend OTP" unlocks (the server's per-phone cooldown). */
const RESEND_SECONDS = 30;

/** Calls onLoggedIn once the session is loaded. */
export function PhoneOtpForm({ autoFocus, onLoggedIn }: { autoFocus?: boolean; onLoggedIn?: () => void }) {
  const { login } = useAuth();
  const toast = useToast();
  const errorId = useId();
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [stage, setStage] = useState<'phone' | 'otp'>('phone');
  const [hint, setHint] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  /** A fresh widget (n) for each ask: a used or failed answer can't be sent again. */
  const [challenge, setChallenge] = useState<{ siteKey: string; resend: boolean; n: number } | null>(null);

  useEffect(() => {
    if (stage !== 'otp' || now >= resendAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [stage, now, resendAt]);

  const phoneError = phone.length > 0 && !/^[6-9]/.test(phone) ? 'Indian mobile numbers start with 6, 7, 8 or 9' : null;
  const wait = Math.max(0, Math.ceil((resendAt - now) / 1000));
  const cooldown = (seconds: number) => {
    setNow(Date.now());
    setResendAt(Date.now() + seconds * 1000);
  };

  const request = async (resend = false, captchaToken?: string) => {
    if (!isIndianMobile(phone) || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ devHint?: string; resendAfterSeconds?: number }>('/auth/otp/request', captchaToken ? { phone, captchaToken } : { phone });
      setHint(r.devHint);
      setStage('otp');
      cooldown(r.resendAfterSeconds ?? RESEND_SECONDS);
      if (resend) {
        setCode('');
        toast({ text: `New OTP sent to +91 ${phone}`, tone: 'good' });
      }
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'CAPTCHA_REQUIRED' || e.code === 'CAPTCHA_FAILED') && typeof e.data?.siteKey === 'string') {
        setChallenge({ siteKey: e.data.siteKey, resend, n: Date.now() });
        if (e.code === 'CAPTCHA_FAILED') setError(friendlyError(e));
        return;
      }
      const retry = e instanceof ApiError ? Number(e.data?.retryAfterSeconds ?? 0) : 0;
      if (retry > 0) cooldown(retry);
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (e: FormEvent) => {
    e.preventDefault();
    if (code.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { token } = await post<{ token: string }>('/auth/otp/verify', { phone, code, acceptedTermsVersion: TERMS_VERSION });
      if (await login(token)) onLoggedIn?.();
      else setError('You’re logged in, but we can’t reach Boli right now. We’ll keep trying.');
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  const restart = () => {
    setStage('phone');
    setCode('');
    setError(null);
    setChallenge(null);
  };

  return (
    <div className="space-y-3">
      {stage === 'phone' ? (
        <form className="space-y-3" onSubmit={(e) => (e.preventDefault(), void request())} noValidate>
          <div className="flex items-center gap-2">
            <span className="rounded-xl border border-line bg-panel-2 px-3.5 py-3 text-muted" aria-hidden="true">
              +91
            </span>
            <Input
              type="tel"
              inputMode="numeric"
              autoComplete="tel-national"
              autoFocus={autoFocus}
              aria-label="Mobile number"
              aria-invalid={!!phoneError}
              aria-describedby={phoneError || error ? errorId : undefined}
              placeholder="Mobile number"
              value={phone}
              onChange={(e) => {
                setPhone(normalizeIndianPhone(e.target.value));
                setError(null);
                setChallenge(null);
              }}
            />
          </div>
          <InlineError id={errorId} text={phoneError ?? error} />
          {/* While the check shows, it sends the request itself: another one would only drop it. */}
          <Button type="submit" className="w-full" size="lg" loading={busy} disabled={!isIndianMobile(phone) || !!challenge}>
            Get OTP
          </Button>
          <p className="text-center text-xs text-muted">We’ll text you a 6-digit code. No password needed.</p>
        </form>
      ) : (
        <form className="space-y-3" onSubmit={verify} noValidate>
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
          <InlineError text={error} />
          <Button type="submit" className="w-full" size="lg" loading={busy} disabled={code.length !== 6}>
            Verify & continue
          </Button>
          <div className="flex items-center justify-between text-sm">
            <button type="button" className="py-2 text-muted" onClick={restart}>
              Change number
            </button>
            {wait > 0 ? (
              <span className="py-2 text-muted" aria-live="polite">
                Resend OTP in {wait}s
              </span>
            ) : (
              <button type="button" className="py-2 font-semibold text-brand disabled:opacity-50" disabled={busy || !!challenge} onClick={() => void request(true)}>
                Resend OTP
              </button>
            )}
          </div>
        </form>
      )}
      {challenge && (
        <Challenge
          key={challenge.n}
          siteKey={challenge.siteKey}
          onToken={(token) => {
            setChallenge(null);
            void request(challenge.resend, token);
          }}
        />
      )}
      <ConsentLine />
    </div>
  );
}
