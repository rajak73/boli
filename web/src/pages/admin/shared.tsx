// Building blocks shared by the admin tabs.
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { copyText } from '../../components/seller/clipboard';
import { cleanRupeeInput, rupeesToPaise } from '../../components/seller/money';
import { shortId } from '../../components/seller/types';
import { Button, Field, Input, Sheet, Textarea } from '../../components/ui';
import { useToast } from '../../components/toast';
import { get, post, type ApiError } from '../../lib/api';
import { rupees, timeAgo, when } from '../../lib/format';

/**
 * A deleted (anonymised) account. The admin users and sellers lists say so with `deletedAt` (ISO or null, round 5);
 * a payload without the key (an older server, or a list that doesn't send it) falls back to the placeholder the
 * deletion leaves: phone "deleted:<id>" (handle "deleted_<8>", name "Deleted user", round 3).
 */
export function isDeletedUser(u: { phone?: string | null; deletedAt?: string | null }): boolean {
  if (u.deletedAt !== undefined) return typeof u.deletedAt === 'string' && u.deletedAt !== '';
  return typeof u.phone === 'string' && u.phone.startsWith('deleted:');
}

/** "+91 98765 43210" for a real number; null for a deleted account's placeholder (never shown as a phone number). */
export function phoneText(phone: string | null | undefined): string | null {
  if (!phone || phone.startsWith('deleted:')) return null;
  return `+91 ${phone}`;
}

/** The phone line for a person in an admin list: none for a deleted account, whatever its phone field holds. */
export const userPhoneText = (u: { phone?: string | null; deletedAt?: string | null }): string | null =>
  isDeletedUser(u) ? null : phoneText(u.phone);

export const DELETED_USER = 'Deleted user';

/** "🧾 Receipt" for an order: the printable order receipt (admins may open any; Back returns to the console). */
export function ReceiptLink({ orderId, className = '' }: { orderId: string; className?: string }) {
  return (
    <Link
      to={`/orders/${encodeURIComponent(orderId)}/receipt?from=admin`}
      aria-label={`Receipt for order ${shortId(orderId)}`}
      className={`inline-block py-1 text-xs font-semibold text-brand ${className}`}
    >
      🧾 Receipt
    </Link>
  );
}

export type ActionResult = { ok: true } | { ok: false; code: string };

/** Runs an admin action with a toast, then reloads the list either way (it may have moved on). */
export function useAdminAction(reload: () => void) {
  const toast = useToast();
  return async (fn: () => Promise<unknown>, ok: string): Promise<ActionResult> => {
    try {
      await fn();
      toast({ text: ok, tone: 'good' });
      return { ok: true };
    } catch (e) {
      const err = e as ApiError;
      // Other 409s (e.g. DUPLICATE_REFERENCE) are fixable in the open sheet, so they keep it open.
      const stale = err.code === 'STATE_CHANGED';
      toast({ text: stale ? `${err.message.replace(/\.$/, '')}. The list was refreshed: check it and try again.` : err.message, tone: 'bad' });
      return { ok: false, code: err.code ?? 'ERROR' };
    } finally {
      reload();
    }
  };
}

/** Closes a sheet after success, or when the target changed underneath us (nothing left to retry). */
export const shouldClose = (r: ActionResult) => r.ok || r.code === 'STATE_CHANGED' || r.code === 'NOT_FOUND';

export function ErrorLine({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-bad/10 px-3 py-2 text-sm text-bad">
      <span>{text}</span>
      <button type="button" className="shrink-0 font-semibold underline" onClick={onRetry}>Retry</button>
    </div>
  );
}

export const REFUNDABLE = ['paid', 'packed', 'shipped', 'delivered', 'disputed'];

/** Shown under every "Refund unshipped orders" option (kill switch, suspend, ban). */
export const REFUND_UNSHIPPED_HINT = 'Every paid or packed order of this seller is cancelled and its buyer refunded to their wallet now, instead of waiting for the shipping deadline. Shipped orders are not touched.';

export interface RefundTarget {
  id: string;
  status: string;
  totalPaise: number;
  refundedPaise?: number | null;
  buyerHandle: string;
  storeName?: string;
}

/**
 * Full or partial refund of an order. Sends the status the admin was looking at, so the server
 * refuses (409) if the order shipped, completed or was refunded meanwhile.
 */
export function RefundSheet({ order, defaultNote = '', onClose, onDone }: { order: RefundTarget; defaultNote?: string; onClose: () => void; onDone: () => void }) {
  const act = useAdminAction(onDone);
  const remaining = Math.max(0, order.totalPaise - (order.refundedPaise ?? 0));
  const [mode, setMode] = useState<'full' | 'partial'>('full');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState(defaultNote);
  const [busy, setBusy] = useState(false);
  const partial = rupeesToPaise(amount);
  const amountPaise = mode === 'full' ? remaining : (partial ?? 0);
  const problem =
    remaining <= 0 ? 'Nothing left to refund on this order.'
      : note.trim().length < 3 ? 'Add a note (at least 3 characters). The buyer and the seller see it.'
        : mode === 'partial' && (partial === null || partial < 100) ? 'Enter at least ₹1.'
          : mode === 'partial' && (partial ?? 0) >= remaining ? 'That is the whole remaining amount: choose Full refund.'
            : null;
  const submit = async () => {
    if (problem || busy) return;
    setBusy(true);
    const r = await act(
      () => post(`/admin/orders/${order.id}/refund`, { expectedStatuses: [order.status], note: note.trim(), ...(mode === 'partial' ? { amountPaise } : {}) }),
      `Refunded ${rupees(amountPaise)} to @${order.buyerHandle}`,
    );
    setBusy(false);
    if (shouldClose(r)) onClose();
  };
  return (
    <Sheet open onClose={() => !busy && onClose()} title={`Refund order #${shortId(order.id)}`}>
      <div className="space-y-3">
        <div className="rounded-xl bg-panel-2 p-3 text-sm">
          <div className="font-semibold">@{order.buyerHandle}{order.storeName ? ` · ${order.storeName}` : ''} · {order.status}</div>
          <div className="text-muted">
            Paid {rupees(order.totalPaise)}{(order.refundedPaise ?? 0) > 0 ? ` · already refunded ${rupees(order.refundedPaise)}` : ''} · refundable {rupees(remaining)}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {(['full', 'partial'] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}
              className={`rounded-xl py-2.5 text-sm font-bold ${mode === m ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}>
              {m === 'full' ? `Full · ${rupees(remaining)}` : 'Partial'}
            </button>
          ))}
        </div>
        {mode === 'partial' && (
          <Field label="Amount to refund (₹)"><Input inputMode="decimal" autoFocus value={amount} onChange={(e) => setAmount(cleanRupeeInput(e.target.value))} /></Field>
        )}
        <Field label="Note to buyer & seller"><Textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
        {problem && (note || mode === 'partial') && <p className="text-sm text-bad">{problem}</p>}
        <div className="flex flex-col gap-2">
          <Button size="lg" variant="danger" className="w-full" loading={busy} disabled={!!problem} onClick={submit}>
            Refund {rupees(amountPaise)} to @{order.buyerHandle}
          </Button>
          <Button variant="ghost" className="w-full" disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </div>
    </Sheet>
  );
}

/** Shows ••last4 until an admin explicitly reveals the full number (the server logs each reveal). */
export function BankReveal({ sellerId, last4, ifsc, holder }: { sellerId: string; last4?: string | null; ifsc?: string | null; holder?: string | null }) {
  const toast = useToast();
  const [acct, setAcct] = useState<{ number: string; ifsc?: string; name?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!acct) return;
    const t = setTimeout(() => setAcct(null), 60_000); // don't leave it on screen
    return () => clearTimeout(t);
  }, [acct]);
  const reveal = async () => {
    setBusy(true);
    try {
      const r = await get<Record<string, string | null | undefined>>(`/admin/sellers/${sellerId}/bank`);
      const number = r.bankAccount ?? r.accountNumber ?? null;
      if (!number) throw new Error('No full account number on file. Ask the seller to re-submit bank details.');
      setAcct({ number, ifsc: r.bankIfsc ?? undefined, name: r.bankAccountName ?? undefined });
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    if (!acct) return;
    toast((await copyText(acct.number)) ? { text: 'Account number copied', tone: 'good' } : { text: 'Couldn’t copy. Select the number instead.', tone: 'bad' });
  };
  return (
    <div className="space-y-1.5 rounded-xl bg-panel-2 p-3 text-sm">
      <div className="text-xs font-semibold text-muted">BANK ACCOUNT</div>
      <div>{acct?.name ?? holder ?? 'Holder name not provided'}</div>
      <div className="select-text font-mono">{acct ? acct.number : `••••${last4 ?? '????'}`} · {acct?.ifsc ?? ifsc ?? '—'}</div>
      {acct ? (
        <div className="flex items-center gap-3">
          <button type="button" className="text-xs font-semibold text-brand" onClick={copy}>Copy number</button>
          <button type="button" className="text-xs text-muted" onClick={() => setAcct(null)}>Hide</button>
        </div>
      ) : (
        <Button size="sm" variant="secondary" loading={busy} onClick={reveal}>Reveal full number</Button>
      )}
      <p className="text-[11px] text-muted">Each reveal is recorded in the audit log with your name.</p>
    </div>
  );
}

export interface AuditRow {
  id: string;
  actorId?: string | null;
  actorHandle?: string | null;
  action: string;
  targetType: string;
  targetId: string;
  details?: Record<string, unknown> | null;
  createdAt: string;
}

const fmtDetail = (k: string, v: unknown) => {
  if (typeof v === 'number' && /paise$/i.test(k)) return rupees(v);
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 80);
  return String(v);
};

export function AuditList({ rows, empty = 'No admin actions yet.' }: { rows: AuditRow[]; empty?: string }) {
  if (!rows.length) return <p className="py-6 text-center text-sm text-muted">{empty}</p>;
  return (
    <ol className="space-y-2">
      {rows.map((a) => {
        const details = Object.entries(a.details ?? {}).slice(0, 6);
        return (
          <li key={a.id} className="rounded-xl border border-line bg-panel p-3 text-sm">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <span className="font-semibold capitalize">{a.action.replace(/[._]/g, ' ')}</span>
                <span className="text-muted"> · {a.targetType} #{shortId(a.targetId)}</span>
              </div>
              <span className="shrink-0 text-xs text-muted" title={when(a.createdAt)}>{timeAgo(a.createdAt)}</span>
            </div>
            <div className="text-xs text-muted">by {a.actorHandle ? `@${a.actorHandle}` : a.actorId ? `#${shortId(a.actorId)}` : 'system'}</div>
            {details.length > 0 && (
              <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 text-xs">
                {details.map(([k, v]) => (
                  <div key={k} className="contents"><dt className="text-muted">{k}</dt><dd className="truncate">{fmtDetail(k, v)}</dd></div>
                ))}
              </dl>
            )}
          </li>
        );
      })}
    </ol>
  );
}
