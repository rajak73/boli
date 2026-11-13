// DPDP Act 2023 data rights in Me: "Download my data" (GET /api/me/export, a JSON file) and "Delete account"
// (DELETE /api/me with { confirm: "DELETE" }). Deletion is refused with 409 ACCOUNT_BUSY while money or
// orders are open; each reason comes with a link to the screen that fixes it.
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, friendlyError, getText } from '../lib/api';
import { useToast } from './toast';
import { Button, Field, Input, Sheet } from './ui';

/** Saves text as a file through a temporary link. False where the browser can't download files. */
export function saveTextFile(filename: string, text: string, type = 'application/json'): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return true;
}

/** The file name the server also uses: boli-data-<handle>.json (handle reduced to safe characters). */
export const exportFileName = (handle: string) => `boli-data-${handle.replace(/[^\w.-]/g, '_') || 'me'}.json`;

/** "Download my data": fetches the export and saves it. Returns [busy, start]. */
export function useDataExport(handle: string) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const start = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const text = await getText('/me/export');
      if (saveTextFile(exportFileName(handle), text)) toast({ text: 'Your data is downloading', tone: 'good' });
      else toast({ text: 'This browser can’t save files. Try again in Chrome or Safari.', tone: 'bad' });
    } catch (e) {
      // 404: a server without the export yet. 429: the 3-a-day limit, whose message says when to retry.
      const text = e instanceof ApiError && e.status === 404 ? 'Downloading your data isn’t available yet. Please try again later.' : friendlyError(e);
      toast({ text, tone: 'bad' });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return [busy, start] as const;
}

export interface BusyReason {
  code: string;
  message?: string;
}

/** Where each ACCOUNT_BUSY reason is fixed, and what it means when the server sends no message. */
export const ACCOUNT_BUSY_FIX: Record<string, { to: string; label: string; text: string }> = {
  OPEN_ORDERS: { to: '/orders', label: 'See my orders', text: 'Some of your orders haven’t been delivered yet.' },
  OPEN_DISPUTES: { to: '/orders', label: 'See my orders', text: 'An issue you raised is still being reviewed.' },
  ACTIVE_BIDS: { to: '/wallet', label: 'See my bids', text: 'You’re the top bidder on an item or have a max bid set.' },
  WALLET_BALANCE: { to: '/wallet', label: 'Withdraw my balance', text: 'There is money in your Boli wallet. Withdraw it to your UPI first.' },
  PENDING_WITHDRAWAL: { to: '/wallet', label: 'See my withdrawals', text: 'A withdrawal to your UPI is still being processed.' },
  SELLER_OPEN_ORDERS: { to: '/seller/orders', label: 'Ship my orders', text: 'Buyers are still waiting for orders from your store.' },
  SELLER_UNSETTLED: { to: '/seller', label: 'See my payouts', text: 'Some of your sales haven’t been paid out to you yet.' },
  LIVE_SHOW: { to: '/seller', label: 'See my shows', text: 'One of your shows is live right now.' },
  // Pre-launch audit firstlaunch-9: the last admin can't delete their account (admins are granted on the server).
  LAST_ADMIN: { to: '/admin', label: 'Open the admin console', text: 'You’re the only admin. Make someone else an admin first.' },
};

/** A reason this app doesn't know yet (a newer server), or one only support can settle. */
const SUPPORT_FIX = { to: '/contact', label: 'Contact support', text: 'Something on your account is still open.' };

/**
 * The fix-it links for one ACCOUNT_BUSY reason: the screen that fixes it, plus Contact when the server says only
 * support can settle it (a negative balance after a chargeback, money the store owes). Never none.
 */
export function busyFixes(r: BusyReason): { to: string; label: string }[] {
  const fix = ACCOUNT_BUSY_FIX[r.code];
  const needsSupport = /contact support/i.test(r.message ?? '');
  if (!fix) return [SUPPORT_FIX];
  return needsSupport ? [SUPPORT_FIX, fix] : [fix];
}

const CONFIRM_WORD = 'DELETE';

export function DeleteAccountSheet({
  open,
  handle,
  suspended = false,
  onClose,
  onDeleted,
  onDownload,
  downloading,
}: {
  open: boolean;
  handle: string;
  /** The account is suspended (GET /me `banned`): it can't delete itself, the Grievance Officer can erase it. */
  suspended?: boolean;
  onClose: () => void;
  /** The account is gone: log out and leave. */
  onDeleted: () => void;
  onDownload: () => unknown;
  downloading: boolean;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reasons, setReasons] = useState<BusyReason[] | null>(null);
  /** The server refused with 403 BANNED (suspended since this page loaded). */
  const [refusedBanned, setRefusedBanned] = useState(false);

  // Each opening starts clean. Reset while rendering the opening (not in an effect after it was painted), so the
  // first frame never shows the last attempt: its typed DELETE (an armed button), its checklist or its error.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setTyped('');
      setError(null);
      setReasons(null);
      setRefusedBanned(false);
    }
  }

  const ready = typed.trim().toUpperCase() === CONFIRM_WORD;
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('DELETE', '/me', { confirm: CONFIRM_WORD });
      onDeleted();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'ACCOUNT_BUSY') {
        const list: BusyReason[] = Array.isArray(e.data?.reasons) ? e.data.reasons.filter((r: unknown) => r && typeof (r as BusyReason).code === 'string') : [];
        setReasons(list);
        if (!list.length) setError(e.message);
      } else if (e instanceof ApiError && e.code === 'BANNED') {
        setRefusedBanned(true);
      } else if (e instanceof ApiError && e.status === 404) {
        setError('Deleting your account isn’t available yet. Please try again later.');
      } else {
        setError(friendlyError(e));
      }
    } finally {
      setBusy(false);
    }
  };

  if (suspended || refusedBanned) {
    // The server refuses (403 BANNED): deleting would free a suspended phone number for a fresh signup.
    return (
      <Sheet open={open} onClose={onClose} title="Your account is suspended" layer={55}>
        <div className="space-y-2 text-sm leading-relaxed text-white/80">
          <p>A suspended account can’t be deleted from the app.</p>
          <p>
            To ask for your personal data to be erased, write to our Grievance Officer. They acknowledge every request within 48 hours and
            reply within one month.
          </p>
          <p>
            You can still download a copy of your data.{' '}
            <button type="button" className="font-semibold text-brand underline disabled:opacity-50" disabled={downloading} onClick={() => void onDownload()}>
              {downloading ? 'Preparing your data…' : 'Download my data'}
            </button>
          </p>
        </div>
        <div className="mt-5 flex flex-col gap-2">
          <Link to="/contact" onClick={onClose} className="flex h-11 items-center justify-center rounded-xl bg-brand-strong px-4 font-semibold text-white">
            Contact the Grievance Officer
          </Link>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </Sheet>
    );
  }

  if (reasons && reasons.length) {
    return (
      <Sheet open={open} onClose={() => !busy && onClose()} title="Finish these first" layer={55}>
        <p className="text-sm text-white/80">Your account can be deleted once nothing is open. Fix each item below, then check again.</p>
        <ul className="mt-4 space-y-2" aria-label="What to finish before deleting your account">
          {reasons.map((r, i) => {
            const fixes = busyFixes(r);
            return (
              <li key={`${r.code}-${i}`} className="flex items-start gap-3 rounded-xl border border-line bg-panel-2 p-3 text-sm">
                <span aria-hidden="true" className="mt-0.5 inline-block size-4 shrink-0 rounded border-2 border-gold" />
                <div className="min-w-0 flex-1">
                  <p className="break-words">{r.message || ACCOUNT_BUSY_FIX[r.code]?.text || SUPPORT_FIX.text}</p>
                  <div className="mt-1 flex flex-wrap gap-x-4">
                    {fixes.map((f) => (
                      <Link key={f.to + f.label} to={f.to} onClick={onClose} className="inline-block py-1 font-semibold text-brand">
                        {f.label} ›
                      </Link>
                    ))}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        {error && (
          <p role="alert" className="mt-3 rounded-xl bg-bad/15 p-3 text-sm text-bad">
            {error}
          </p>
        )}
        <div className="mt-5 flex flex-col gap-2">
          <Button variant="secondary" loading={busy} onClick={submit}>
            Check again
          </Button>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Close
          </Button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet open={open} onClose={() => !busy && onClose()} title="Delete your account?" layer={55}>
      <div className="space-y-2 text-sm leading-relaxed text-white/80">
        <p>
          Deleting <b>@{handle}</b> can’t be undone.
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Your name, handle, phone number and address are removed, and you’re logged out on every device.</li>
          <li>Follows, saved items, max bids, reminders and notifications on your phones are deleted.</li>
          <li>If you sell on Boli, your store closes and scheduled shows are cancelled.</li>
          <li>
            Orders, receipts and wallet records are kept for 8 years, as Indian tax law requires (each order keeps the address it was shipped to).
            Your chat messages, reviews and bids stay, shown as “Deleted user”.
          </li>
          <li>Your phone number is freed: you can sign up again later as a new account.</li>
        </ul>
        <p>
          Want a copy first?{' '}
          <button type="button" className="font-semibold text-brand underline disabled:opacity-50" disabled={downloading} onClick={() => void onDownload()}>
            {downloading ? 'Preparing your data…' : 'Download my data'}
          </button>
        </p>
      </div>
      <form
        className="mt-4 space-y-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={`Type ${CONFIRM_WORD} to confirm`} error={error ?? undefined}>
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={CONFIRM_WORD}
          />
        </Field>
        <div className="flex flex-col gap-2">
          <Button type="submit" size="lg" variant="danger" loading={busy} disabled={!ready}>
            Delete my account
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            Keep my account
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
