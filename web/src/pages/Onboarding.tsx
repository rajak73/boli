import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { AddressForm } from '../components/AddressForm';
import { Button, Field, Input } from '../components/ui';
import { useToast } from '../components/toast';
import { ApiError, friendlyError, patch } from '../lib/api';
import { useAuth, type Address } from '../lib/auth';
import { CATEGORIES } from '../lib/format';
import { safeInternalPath } from '../lib/links';
import { usePageTitle } from '../lib/title';

const HANDLE_RE = /^[a-z0-9_]{3,20}$/;

export function Onboarding() {
  const { me, refresh } = useAuth();
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get('next')) ?? '/';
  const nav = useNavigate();
  const toast = useToast();
  const [step, setStep] = useState<1 | 2>(1);
  const [name, setName] = useState(me?.name ?? '');
  const [handle, setHandle] = useState(me?.handle ?? '');
  const [handleError, setHandleError] = useState<string | undefined>();
  const [interests, setInterests] = useState<string[]>(me?.interests ?? []);
  const [adult, setAdult] = useState(!!me?.isAdult);
  const [busy, setBusy] = useState(false);
  usePageTitle('Set up your profile');

  const handleHint = handle.length > 0 && !HANDLE_RE.test(handle) ? '3-20 lowercase letters, numbers or _' : undefined;

  const saveProfile = async () => {
    setBusy(true);
    setHandleError(undefined);
    try {
      await patch('/me', { name: name.trim(), handle, interests, isAdult: adult });
      setStep(2);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'HANDLE_TAKEN') setHandleError('That handle is taken. Try another one.');
      else toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  const finish = async (address?: Address) => {
    setBusy(true);
    try {
      await patch('/me', { onboarded: true, ...(address ? { address } : {}) });
      await refresh();
      nav(next, { replace: true });
    } catch (e) {
      toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-md px-5 pb-8 pt-[max(env(safe-area-inset-top),2rem)]">
      <div className="mb-6 text-sm font-semibold text-muted">Step {step} of 2</div>
      {step === 1 ? (
        <div className="space-y-5">
          <h1 className="text-2xl font-black">Set up your collector profile</h1>
          <Field label="Your name">
            <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={60} />
          </Field>
          <Field label="Handle (shown when you bid)" hint="3-20 lowercase letters, numbers or _" error={handleError ?? handleHint}>
            <Input
              value={handle}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={20}
              aria-invalid={!!(handleError ?? handleHint)}
              onChange={(e) => {
                setHandleError(undefined);
                setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''));
              }}
            />
          </Field>
          <div>
            <div className="mb-2 text-sm font-medium text-muted">What do you collect?</div>
            <div className="flex flex-wrap gap-2">
              {CATEGORIES.map((c) => {
                const on = interests.includes(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setInterests(on ? interests.filter((x) => x !== c.id) : [...interests, c.id])}
                    className={`rounded-full border px-3.5 py-2 text-sm font-semibold ${on ? 'border-brand bg-brand-soft text-white' : 'border-line text-muted'}`}
                  >
                    {c.emoji} {c.label}
                  </button>
                );
              })}
            </div>
          </div>
          <label className="flex items-start gap-3 rounded-xl border border-line bg-panel p-3.5">
            <input type="checkbox" className="mt-1 size-5 shrink-0 accent-[var(--color-brand)]" checked={adult} onChange={(e) => setAdult(e.target.checked)} />
            <span className="text-sm">I am 18 or older. I understand that bids are binding and winning bids are paid automatically from my Boli wallet.</span>
          </label>
          <Button className="w-full" size="lg" loading={busy} disabled={!adult || name.trim().length < 2 || !HANDLE_RE.test(handle)} onClick={saveProfile}>
            Continue
          </Button>
          {!adult && <p className="text-center text-xs text-muted">Tick the 18+ box to continue.</p>}
        </div>
      ) : (
        <div className="space-y-5">
          <h1 className="text-2xl font-black">Where should we deliver?</h1>
          <p className="text-sm text-muted">You need a delivery address before your first bid. Everything you win in a show ships together.</p>
          <AddressForm initial={me?.address} onSubmit={(a) => finish(a)} submitLabel="Save & start bidding" busy={busy} />
          <button type="button" className="w-full py-2 text-sm text-muted" disabled={busy} onClick={() => finish()}>
            Skip for now
          </button>
        </div>
      )}
    </div>
  );
}
