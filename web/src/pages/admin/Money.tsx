// Money out: buyer wallet withdrawals to UPI, and seller payouts to bank.
import { useCallback, useEffect, useState } from 'react';
import { copyText } from '../../components/seller/clipboard';
import { cleanRupeeInput, paiseToInput, rupeesToPaise } from '../../components/seller/money';
import { ReasonSheet } from '../../components/seller/ReasonSheet';
import { Badge, Button, Card, Empty, Field, Input, PageSpinner, Sheet, Tabs } from '../../components/ui';
import { useToast } from '../../components/toast';
import { get, post } from '../../lib/api';
import { rupees, timeAgo, when } from '../../lib/format';
import { BankReveal, DELETED_USER, ErrorLine, isDeletedUser, phoneText, shouldClose, useAdminAction } from './shared';

type WStatus = 'pending' | 'paid' | 'rejected' | 'cancelled';

interface Withdrawal {
  id: string;
  userId: string;
  handle?: string | null;
  name?: string | null;
  phone?: string | null;
  banned?: boolean;
  amountPaise: number;
  upiId: string;
  status: WStatus;
  reference?: string | null;
  note?: string | null;
  createdAt: string;
  resolvedAt?: string | null;
}

export function Withdrawals() {
  const toast = useToast();
  const [status, setStatus] = useState<WStatus>('pending');
  const [rows, setRows] = useState<Withdrawal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paying, setPaying] = useState<Withdrawal | null>(null);
  const [rejecting, setRejecting] = useState<Withdrawal | null>(null);
  const load = useCallback(async () => {
    try {
      setRows(await get<Withdrawal[]>(`/admin/withdrawals?status=${status}`));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [status]);
  useEffect(() => {
    setRows(null);
    load();
  }, [load]);
  const act = useAdminAction(load);
  const shown = (rows ?? []).filter((w) => w.status === status);

  return (
    <div className="space-y-3">
      <Tabs value={status} onChange={setStatus} tabs={[{ id: 'pending', label: 'To pay' }, { id: 'paid', label: 'Paid' }, { id: 'rejected', label: 'Rejected' }, { id: 'cancelled', label: 'Cancelled' }]} />
      {status === 'pending' && <p className="text-sm text-muted">Send the money to the UPI ID, then record the UPI reference here. Rejecting returns the money to the user’s wallet.</p>}
      {error && <ErrorLine text={error} onRetry={load} />}
      {!rows ? (error ? null : <PageSpinner />) : shown.length === 0 ? <Empty icon="🏦" title={status === 'pending' ? 'No withdrawals waiting' : 'Nothing here'} /> : shown.map((w) => (
        <Card key={w.id} className="space-y-2 p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 text-sm">
              <div className="flex flex-wrap items-center gap-1.5 font-bold">
                {isDeletedUser(w) ? DELETED_USER : w.handle ? `@${w.handle}` : `User ${w.userId.slice(0, 8)}`}
                {phoneText(w.phone) ? <span className="font-normal text-muted">{phoneText(w.phone)}</span> : null}
                {w.banned && <Badge tone="bad">Banned</Badge>}
              </div>
              <div className="text-muted">Requested {timeAgo(w.createdAt)}</div>
            </div>
            <div className="shrink-0 text-lg font-black">{rupees(w.amountPaise)}</div>
          </div>
          <div className="flex items-center gap-2 rounded-lg bg-panel-2 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1 select-text truncate font-mono">{w.upiId}</span>
            <button type="button" className="shrink-0 text-xs font-semibold text-brand" onClick={async () => toast((await copyText(w.upiId)) ? { text: 'UPI ID copied', tone: 'good' } : { text: 'Couldn’t copy', tone: 'bad' })}>Copy</button>
          </div>
          {w.status === 'pending' ? (
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" className="flex-1" onClick={() => setRejecting(w)}>Reject…</Button>
              <Button size="sm" variant="good" className="flex-1" onClick={() => setPaying(w)}>Mark paid…</Button>
            </div>
          ) : (
            <div className="text-sm text-muted">
              <Badge tone={w.status === 'paid' ? 'good' : 'default'}>{w.status}</Badge>
              {w.resolvedAt ? ` ${when(w.resolvedAt)}` : ''}{w.reference ? ` · ref ${w.reference}` : ''}{w.note ? ` · ${w.note}` : ''}
            </div>
          )}
        </Card>
      ))}
      {paying && (
        <ReasonSheet key={`pay-${paying.id}`} open singleLine tone="good" title={`Mark ${rupees(paying.amountPaise)} paid?`}
          body={<>Only after the money has reached <b className="text-white">{paying.upiId}</b>.</>}
          label="UPI reference / UTR" minLength={6} maxLength={100} confirmLabel={`Mark ${rupees(paying.amountPaise)} paid`}
          onClose={() => setPaying(null)}
          onSubmit={async (reference) => shouldClose(await act(() => post(`/admin/withdrawals/${paying.id}/paid`, { reference }), 'Withdrawal marked paid'))} />
      )}
      {rejecting && (
        <ReasonSheet key={`reject-${rejecting.id}`} open title={`Reject ${rupees(rejecting.amountPaise)} withdrawal?`}
          body="The money goes back to the user’s Boli wallet and they see your note." label="Note to the user" minLength={3}
          confirmLabel="Reject & return to wallet" onClose={() => setRejecting(null)}
          onSubmit={async (note) => shouldClose(await act(() => post(`/admin/withdrawals/${rejecting.id}/reject`, { note }), 'Withdrawal rejected; money returned'))} />
      )}
    </div>
  );
}

interface PayoutRow {
  userId: string;
  storeName: string;
  bankAccountLast4?: string | null;
  bankIfsc?: string | null;
  bankAccountName?: string | null;
  payable: number;
  /** Seller status (a suspended or banned seller's payouts are held). */
  status?: string | null;
  sellerStatus?: string | null;
  banned?: boolean;
  /** Server's payout-hold flag and why (suspended | banned | bank_changed). */
  held?: boolean;
  payoutHoldReasons?: string[] | null;
  payoutHoldUntil?: string | null;
  bankChangedAt?: string | null;
  hasFullBank?: boolean;
}

const HOLD_WORDS: Record<string, string> = {
  suspended: 'The seller is suspended',
  banned: 'The seller’s account is banned',
  bank_changed: 'The bank account was changed recently',
};

const BANK_HOLD_MS = 24 * 3_600_000;

/** Why payouts to this seller are on hold right now, or null. */
export function payoutHoldOf(r: PayoutRow): string | null {
  const reasons = (r.payoutHoldReasons ?? []).map((x) => {
    if (x === 'bank_changed' && r.bankChangedAt) {
      return `Bank details changed ${timeAgo(r.bankChangedAt)}${r.payoutHoldUntil ? `, hold ends ${when(r.payoutHoldUntil)}` : ''}`;
    }
    return HOLD_WORDS[x] ?? x;
  });
  if (reasons.length) return reasons.join(' · ');
  // Older servers: work it out from the seller's state.
  const status = r.sellerStatus ?? r.status ?? null;
  if (r.banned) return HOLD_WORDS.banned;
  if (status === 'suspended') return HOLD_WORDS.suspended;
  if (r.bankChangedAt && Date.now() - new Date(r.bankChangedAt).getTime() < BANK_HOLD_MS) return `Bank details changed ${timeAgo(r.bankChangedAt)}`;
  if (r.held) return 'Payouts to this seller are on hold';
  return null;
}

export function Payouts() {
  const [rows, setRows] = useState<PayoutRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paying, setPaying] = useState<PayoutRow | null>(null);
  const load = useCallback(async () => {
    try {
      setRows(await get<PayoutRow[]>('/admin/payouts'));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!rows) return error ? <ErrorLine text={error} onRetry={load} /> : <PageSpinner />;
  return (
    <div className="space-y-3">
      {error && <ErrorLine text={error} onRetry={load} />}
      {rows.length === 0 ? <Empty icon="💸" title="No pending payouts" body="Money appears here after orders complete." /> : (
        <>
          <p className="text-sm text-muted">Send the bank transfer (RazorpayX / netbanking), then record the UTR here.</p>
          {rows.map((s) => {
            const hold = payoutHoldOf(s);
            return (
              <Card key={s.userId} className={`space-y-3 p-4 ${hold ? 'border-bad/60' : ''}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 font-bold">
                    {s.storeName}
                    {hold && <Badge tone="bad">Payout held</Badge>}
                  </div>
                  <div className="shrink-0 text-lg font-black">{rupees(s.payable)}</div>
                </div>
                {hold && <p className="rounded-lg bg-bad/10 px-3 py-2 text-sm text-bad">{hold}. Don’t transfer unless you have checked it.</p>}
                <BankReveal sellerId={s.userId} last4={s.bankAccountLast4} ifsc={s.bankIfsc} holder={s.bankAccountName} />
                <Button size="sm" variant={hold ? 'secondary' : 'primary'} className="w-full" onClick={() => setPaying(s)}>Record payout…</Button>
              </Card>
            );
          })}
        </>
      )}
      {paying && <PayoutSheet key={paying.userId} row={paying} onClose={() => setPaying(null)} onDone={load} />}
    </div>
  );
}

function PayoutSheet({ row, onClose, onDone }: { row: PayoutRow; onClose: () => void; onDone: () => void }) {
  const act = useAdminAction(onDone);
  const [amount, setAmount] = useState(paiseToInput(row.payable));
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  /** Set when the row shows a hold, or the server refused with PAYOUT_HELD (the list was stale). */
  const [hold, setHold] = useState<string | null>(() => payoutHoldOf(row));
  const [override, setOverride] = useState(false);
  const paise = rupeesToPaise(amount);
  const problem =
    paise === null || paise < 1 ? 'Enter the amount you transferred.'
      : paise > row.payable ? `That is more than the ${rupees(row.payable)} the seller is owed.`
        : reference.trim().length < 6 ? 'Enter the bank UTR / reference (at least 6 characters).'
          : hold && !override ? 'Payouts to this seller are on hold: tick the override to record it anyway.'
            : null;
  const submit = async () => {
    if (problem || busy || paise === null) return;
    setBusy(true);
    const r = await act(
      () => post('/admin/payouts', { sellerId: row.userId, amountPaise: paise, reference: reference.trim(), ...(hold && override ? { override: true } : {}) }),
      `Payout of ${rupees(paise)} recorded`,
    );
    setBusy(false);
    if (!r.ok && r.code === 'PAYOUT_HELD') {
      setHold((cur) => cur ?? 'The server says payouts to this seller are on hold');
      return;
    }
    if (shouldClose(r)) onClose();
  };
  return (
    <Sheet open onClose={() => !busy && onClose()} title={`Payout · ${row.storeName}`}>
      <div className="space-y-3">
        <Field label="Amount transferred (₹)" hint={`Owed ${rupees(row.payable)}`}>
          <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(cleanRupeeInput(e.target.value))} />
        </Field>
        <Field label="Bank UTR / reference"><Input value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} /></Field>
        {hold && (
          <label className="flex items-start gap-2 rounded-xl border border-bad/50 bg-bad/10 p-3 text-sm">
            <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-brand" checked={override} onChange={(e) => setOverride(e.target.checked)} />
            <span>
              <b>{hold}.</b> Record this payout anyway
              <span className="block text-xs text-muted">The override is recorded in the audit log with your name.</span>
            </span>
          </label>
        )}
        {problem && reference && <p className="text-sm text-bad">{problem}</p>}
        <div className="flex flex-col gap-2">
          <Button size="lg" variant="good" className="w-full" loading={busy} disabled={!!problem} onClick={submit}>Record {paise ? rupees(paise) : ''} paid</Button>
          <Button variant="ghost" className="w-full" disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
      </div>
    </Sheet>
  );
}
