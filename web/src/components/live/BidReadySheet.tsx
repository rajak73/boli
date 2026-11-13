// Bid without leaving the live room (wave 2 D). Opens over the video, keeps the running lot and its
// countdown in view, walks the buyer through whatever stops them from bidding (log in, profile + 18+,
// address, money) and then places the bid they tapped, if that lot is still running and the amount is
// still enough. The steps come from bidReady.ts; this file only draws them.
import { useEffect, useRef, useState, type ComponentType, type FormEvent } from 'react';
import { ApiError, friendlyError, patch, post, tokenStore } from '../../lib/api';
import { useAuth, type Address } from '../../lib/auth';
import { isIndianMobile, normalizeIndianPhone, rupees } from '../../lib/format';
import { TERMS_VERSION } from '../../lib/platform';
import { reconnectSocket } from '../../lib/socket';
import type { LotState } from '../../lib/useLiveShow';
import { AddressForm } from '../AddressForm';
import { ConsentLine } from '../ConsentLine';
import { Button, Field, Input, Sheet, Spinner } from '../ui';
import {
  completeStep,
  missingSteps,
  retryVerdict,
  STEP_SHORT,
  STEP_TITLE,
  withBlocker,
  type FundsNeed,
  type ReadyIntent,
  type ReadyState,
  type ReadyStep,
} from './bidReady';
import { LotStrip } from './LotStrip';
import { TopUpForm } from './TopUpForm';

/** Seconds before "Resend OTP" unlocks (the server's per-phone cooldown). */
const RESEND_SECONDS = 30;
const HANDLE_RE = /^[a-z0-9_]{3,20}$/;
/** Above ordinary sheets and confirm sheets (55), below toasts (60). */
const LAYER = 57;

/** The answer to a retried bid: placed, refused for a reason the sheet can fix, or anything else (already told). */
export type ReadyBidResult = 'ok' | 'failed' | { step: ReadyStep; funds?: FundsNeed };

/** How the money step is drawn: today a wallet top-up; later e.g. "Set tonight's budget" (UPI Reserve Pay). */
export interface FundsStepProps {
  need: FundsNeed;
  onDone: () => void;
  onBusyChange: (busy: boolean) => void;
}

function WalletFundsStep({ need, onDone, onBusyChange }: FundsStepProps) {
  return <TopUpForm shortfallPaise={need.shortfallPaise > 1 ? need.shortfallPaise : 0} reason={need.reason} onCredited={onDone} onBusyChange={onBusyChange} />;
}

type Phase = { kind: 'steps' } | { kind: 'sending' } | { kind: 'moved'; minPaise: number } | { kind: 'closed' };

export function BidReadySheet({
  open,
  intent,
  initial,
  lot,
  category,
  connected,
  isHost,
  onBid,
  onClose,
  FundsStep = WalletFundsStep,
}: {
  open: boolean;
  intent: ReadyIntent | null;
  /** What the refusal that opened the sheet asked for. */
  initial: ReadyState;
  /** The running lot (may differ from the one the bid was for). */
  lot: LotState | null;
  category?: string;
  /** The room is joined (after a login the socket re-connects with the new session first). */
  connected: boolean;
  isHost: boolean;
  onBid: (lotId: string, amount: number) => Promise<ReadyBidResult>;
  onClose: () => void;
  FundsStep?: ComponentType<FundsStepProps>;
}) {
  const { me, loading: authLoading, authError } = useAuth();
  const [st, setSt] = useState<ReadyState>(initial);
  const [done, setDone] = useState<ReadyStep[]>([]);
  const [phase, setPhase] = useState<Phase>({ kind: 'steps' });
  const [busy, setBusy] = useState(false);
  /** Re-handshakes asked for after an UNAUTHENTICATED from a socket that predates the login. */
  const rejoins = useRef(0);
  const lotRef = useRef(lot);
  lotRef.current = lot;
  const onBidRef = useRef(onBid);
  onBidRef.current = onBid;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const missing = intent ? missingSteps(me, st, intent) : [];
  const step = missing[0] ?? null;
  const finish = (s: ReadyStep) => {
    setSt((cur) => completeStep(cur, s));
    setDone((d) => (d.includes(s) ? d : [...d, s]));
  };

  const attempt = async (lotId: string, amount: number) => {
    const verdict = retryVerdict({ lotId, amount }, lotRef.current, me?.id);
    if (verdict.kind === 'closed') return setPhase({ kind: 'closed' });
    if (verdict.kind === 'moved') return setPhase({ kind: 'moved', minPaise: verdict.minPaise });
    if (verdict.kind === 'winning') return onCloseRef.current();
    setPhase({ kind: 'sending' });
    const r = await onBidRef.current(lotId, verdict.amount);
    if (r === 'ok' || r === 'failed') return onCloseRef.current();
    if (r.step === 'login' && me && tokenStore.get() && rejoins.current < 1) {
      // The socket still carries the session from before the login: re-handshake, then try once more.
      rejoins.current += 1;
      reconnectSocket();
      setPhase({ kind: 'steps' });
      return;
    }
    setSt((cur) => withBlocker(cur, r));
    setPhase({ kind: 'steps' });
  };

  // Everything is in place: do what the buyer came for.
  const ready = open && !!intent && phase.kind === 'steps' && !authLoading && step === null;
  useEffect(() => {
    if (!ready || !intent) return;
    if (isHost) return onCloseRef.current();
    if (intent.kind === 'action') {
      onCloseRef.current();
      intent.resume?.();
      return;
    }
    if (!connected) return; // wait for the room (re-joined with the new session after a login)
    void attempt(intent.lotId, intent.amount);
  }, [ready, connected, isHost]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!intent) return null;
  const bid = intent.kind === 'bid' ? intent : null;
  const title =
    phase.kind === 'moved'
      ? 'The price moved'
      : phase.kind === 'closed'
        ? 'That item has closed'
        : phase.kind === 'sending' || !step
          ? bid
            ? `Bidding ${rupees(bid.amount)}`
            : 'Almost there'
          : step === 'login' && !bid
            ? `Log in to ${intent.kind === 'action' ? intent.label : 'continue'}`
            : STEP_TITLE[step];
  const shown = [...done, ...missing.filter((s) => !done.includes(s))];

  return (
    <Sheet open={open} onClose={() => !busy && phase.kind !== 'sending' && onClose()} title={title} layer={LAYER}>
      {lot && <LotStrip lot={lot} category={category} meId={me?.id} />}
      {phase.kind === 'steps' && step && shown.length > 1 && (
        <ol className="mb-3 flex flex-wrap gap-1.5 text-xs" aria-label="Steps">
          {shown.map((s) => (
            <li
              key={s}
              aria-current={s === step ? 'step' : undefined}
              className={`rounded-full px-2.5 py-1 font-semibold ${done.includes(s) ? 'bg-good/15 text-good' : s === step ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}
            >
              {done.includes(s) ? '✓ ' : ''}
              {STEP_SHORT[s]}
            </li>
          ))}
        </ol>
      )}
      {bid && phase.kind === 'steps' && step && (
        <p className="mb-3 text-sm text-white/80">
          Your bid of <b className="text-white">{rupees(bid.amount)}</b> goes in as soon as you’re done. You stay in the show.
        </p>
      )}

      {phase.kind === 'moved' && bid ? (
        <div className="space-y-3">
          <p className="text-sm text-white/80">
            Someone bid while you were getting ready. The next bid is <b className="text-white">{rupees(phase.minPaise)}</b>.
          </p>
          <Button className="w-full" size="lg" onClick={() => void attempt(bid.lotId, lotRef.current?.lotId === bid.lotId ? lotRef.current.minNextBid : phase.minPaise)}>
            Bid {rupees(lot?.lotId === bid.lotId ? lot.minNextBid : phase.minPaise)}
          </Button>
          <Button variant="ghost" className="w-full" onClick={onClose}>
            Not now
          </Button>
        </div>
      ) : phase.kind === 'closed' ? (
        <div className="space-y-3">
          <p className="text-sm text-white/80">
            {lot ? `You’re all set to bid. ${lot.title} is up now.` : 'You’re all set to bid on the next item.'}
          </p>
          <Button className="w-full" size="lg" onClick={onClose}>
            Back to the show
          </Button>
        </div>
      ) : phase.kind === 'sending' || !step ? (
        <div className="flex items-center justify-center gap-3 py-6 text-sm text-white/80" role="status">
          <Spinner small />
          {authLoading || (authError && !me) ? 'Checking your account…' : !connected ? 'Connecting to the show…' : bid ? `Placing your bid of ${rupees(bid.amount)}…` : 'Almost there…'}
        </div>
      ) : step === 'login' ? (
        <LoginStep onDone={() => finish('login')} />
      ) : step === 'profile' ? (
        <ProfileStep onDone={() => finish('profile')} />
      ) : step === 'address' ? (
        <AddressStep onDone={() => finish('address')} />
      ) : st.funds ? (
        <FundsStep need={st.funds} onDone={() => finish('funds')} onBusyChange={setBusy} />
      ) : null}
    </Sheet>
  );
}

function InlineError({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-sm text-bad">
      {text}
    </p>
  );
}

/** Phone + OTP, inside the sheet. A new account lands on the profile step next. */
function LoginStep({ onDone }: { onDone: () => void }) {
  const { login } = useAuth();
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [stage, setStage] = useState<'phone' | 'otp'>('phone');
  const [hint, setHint] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (stage !== 'otp' || now >= resendAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [stage, now, resendAt]);

  const phoneError = phone.length > 0 && !/^[6-9]/.test(phone) ? 'Indian mobile numbers start with 6, 7, 8 or 9' : null;
  const wait = Math.max(0, Math.ceil((resendAt - now) / 1000));

  const request = async (e?: FormEvent, resend = false) => {
    e?.preventDefault();
    if (!isIndianMobile(phone) || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ devHint?: string; resendAfterSeconds?: number }>('/auth/otp/request', { phone });
      setHint(r.devHint);
      setStage('otp');
      if (resend) setCode('');
      setNow(Date.now());
      setResendAt(Date.now() + (r.resendAfterSeconds ?? RESEND_SECONDS) * 1000);
    } catch (err) {
      const retry = err instanceof ApiError ? Number(err.data?.retryAfterSeconds ?? 0) : 0;
      if (retry > 0) {
        setNow(Date.now());
        setResendAt(Date.now() + retry * 1000);
      }
      setError(friendlyError(err));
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
      const r = await post<{ token: string }>('/auth/otp/verify', { phone, code, acceptedTermsVersion: TERMS_VERSION });
      const m = await login(r.token);
      if (m) onDone();
      else setError('You’re logged in, but we can’t reach Boli right now. We’ll keep trying.');
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  if (stage === 'phone') {
    return (
      <form className="space-y-3" onSubmit={request} noValidate>
        <div className="flex items-center gap-2">
          <span className="rounded-xl border border-line bg-panel-2 px-3.5 py-3 text-muted" aria-hidden="true">
            +91
          </span>
          <Input
            type="tel"
            inputMode="numeric"
            autoComplete="tel-national"
            aria-label="Mobile number"
            aria-invalid={!!phoneError}
            placeholder="Mobile number"
            value={phone}
            onChange={(e) => setPhone(normalizeIndianPhone(e.target.value))}
          />
        </div>
        <InlineError text={phoneError ?? error} />
        <Button type="submit" className="w-full" size="lg" loading={busy} disabled={!isIndianMobile(phone)}>
          Get OTP
        </Button>
        <p className="text-center text-xs text-muted">We’ll text you a 6-digit code. No password needed.</p>
        <ConsentLine />
      </form>
    );
  }
  return (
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
        <button type="button" className="py-2 text-muted" onClick={() => (setStage('phone'), setCode(''), setError(null))}>
          Change number
        </button>
        {wait > 0 ? (
          <span className="py-2 text-muted">Resend OTP in {wait}s</span>
        ) : (
          <button type="button" className="py-2 font-semibold text-brand disabled:opacity-50" disabled={busy} onClick={() => void request(undefined, true)}>
            Resend OTP
          </button>
        )}
      </div>
      <ConsentLine />
    </form>
  );
}

/** Handle + 18+ confirmation (what a new account needs before its first bid). */
function ProfileStep({ onDone }: { onDone: () => void }) {
  const { me, refresh } = useAuth();
  const [handle, setHandle] = useState(me?.handle ?? '');
  const [adult, setAdult] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handleHint = handle.length > 0 && !HANDLE_RE.test(handle) ? '3-20 lowercase letters, numbers or _' : undefined;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!adult || !HANDLE_RE.test(handle) || busy) return;
    setBusy(true);
    setError(null);
    try {
      await patch('/me', { handle, isAdult: true, onboarded: true });
      await refresh();
      onDone();
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'HANDLE_TAKEN' ? 'That handle is taken. Try another one.' : friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="space-y-3" onSubmit={save} noValidate>
      <Field label="Your handle (shown when you bid)" hint="3-20 lowercase letters, numbers or _" error={handleHint}>
        <Input
          value={handle}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={20}
          aria-invalid={!!handleHint}
          onChange={(e) => {
            setError(null);
            setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''));
          }}
        />
      </Field>
      <label className="flex items-start gap-3 rounded-xl border border-line bg-panel-2 p-3">
        <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-[var(--color-brand)]" checked={adult} onChange={(e) => setAdult(e.target.checked)} />
        <span className="text-sm">I am 18 or older. Bids are binding, and what I win is paid from my Boli wallet.</span>
      </label>
      <InlineError text={error} />
      <Button type="submit" className="w-full" size="lg" loading={busy} disabled={!adult || !HANDLE_RE.test(handle)}>
        Continue
      </Button>
    </form>
  );
}

function AddressStep({ onDone }: { onDone: () => void }) {
  const { me, refresh } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 429: the delivery phone was changed too often today; shown on the Phone field (round 4). */
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const initial: Address = me?.address ?? {
    name: me?.name ?? '',
    phone: normalizeIndianPhone(me?.phone ?? ''),
    line1: '',
    line2: '',
    city: '',
    state: '',
    pincode: '',
  };
  const save = async (a: Address) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setPhoneError(null);
    try {
      await patch('/me', { address: a });
      await refresh();
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) setPhoneError(err.message);
      else setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3">
      <p className="text-sm text-white/80">Everything you win in this show ships together to this address.</p>
      <AddressForm initial={initial} onSubmit={(a) => void save(a)} submitLabel="Save address" busy={busy} phoneError={phoneError} />
      <InlineError text={error} />
    </div>
  );
}
