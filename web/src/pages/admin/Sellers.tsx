// Seller approvals and seller detail: bank reveal, commission/level, suspend/reinstate, history.
import { useCallback, useEffect, useState } from 'react';
import { bpsToPercentInput, cleanRupeeInput, percentInputToBps } from '../../components/seller/money';
import { Portal } from '../../components/seller/Portal';
import { ReasonSheet } from '../../components/seller/ReasonSheet';
import { useConfirm } from '../../components/seller/useConfirm';
import { Badge, Button, Card, Empty, Field, Input, PageSpinner, Select, Sheet, Tabs } from '../../components/ui';
import { get, patch, post } from '../../lib/api';
import { catLabel, dateTimeIst, when } from '../../lib/format';
import { bpsPercent, usePolicyRules } from '../legal/rules';
import { AuditList, BankReveal, DELETED_USER, ErrorLine, isDeletedUser, phoneText, REFUND_UNSHIPPED_HINT, shouldClose, useAdminAction, type AuditRow } from './shared';

/** 'closed': the seller deleted their account (round 3); hidden from buyers like a suspended store. */
type Status = 'pending' | 'approved' | 'suspended' | 'rejected' | 'closed';
const LEVELS = ['new', 'verified', 'pro', 'partner'] as const;
const MAX_COMMISSION_BPS = 3000;

export interface AdminSeller {
  userId: string;
  storeName: string;
  /** Legal name for buyers, receipts and statements (round 3). null for sellers who applied before it was asked. */
  legalName?: string | null;
  /** Seller Terms version accepted at application, and when. */
  sellerTermsVersion?: string | null;
  sellerTermsAcceptedAt?: string | null;
  handle: string;
  /** "deleted:<id>" once the account is deleted (never shown as a number). */
  phone: string;
  deletedAt?: string | null;
  category: string;
  instagram?: string;
  bio?: string;
  pan?: string;
  gstin?: string | null;
  bankAccountLast4?: string | null;
  bankIfsc?: string | null;
  bankAccountName?: string | null;
  pickupAddress?: { city?: string; state?: string; pincode?: string } | null;
  status: Status;
  level: string;
  founding: boolean;
  commissionBps: number;
  strikes: number;
  reviewNote?: string | null;
  suspendedReason?: string | null;
  approvedAt?: string | null;
  createdAt: string;
  /** When the seller last changed their bank details (payouts are held for a day after). */
  bankChangedAt?: string | null;
  /** Kill-switch pause on going live (FLOWS-13). */
  liveBlockedUntil?: string | null;
}

export function Sellers() {
  const [status, setStatus] = useState<Status>('pending');
  const [rows, setRows] = useState<AdminSeller[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<AdminSeller | null>(null);
  const load = useCallback(async () => {
    try {
      const r = await get<AdminSeller[]>(`/admin/sellers?status=${status}`);
      setRows(r);
      setError(null);
      // keep an open detail sheet in sync with the refreshed row (or close it if it moved tabs)
      setOpen((cur) => (cur ? (r.find((s) => s.userId === cur.userId) ?? null) : null));
    } catch (e: any) {
      setError(e.message);
    }
  }, [status]);
  useEffect(() => {
    setRows(null);
    load();
  }, [load]);

  return (
    <div className="space-y-3">
      <Tabs value={status} onChange={setStatus} tabs={[{ id: 'pending', label: 'Pending' }, { id: 'approved', label: 'Approved' }, { id: 'suspended', label: 'Suspended' }, { id: 'rejected', label: 'Rejected' }, { id: 'closed', label: 'Closed' }]} />
      {error && <ErrorLine text={error} onRetry={load} />}
      {!rows ? (error ? null : <PageSpinner />) : rows.length === 0 ? <Empty title="No sellers here" /> : rows.map((s) => (
        <Card key={s.userId} className="space-y-1.5 p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 font-bold">{s.storeName} <span className="text-sm font-normal text-muted">{isDeletedUser(s) ? DELETED_USER : `@${s.handle}`}</span></div>
            <div className="flex shrink-0 gap-1">
              {s.status === 'closed' && <Badge>Closed</Badge>}
              {s.founding && <Badge tone="brand">Founding</Badge>}
              {s.strikes > 0 && <Badge tone="bad">{s.strikes} strikes</Badge>}
            </div>
          </div>
          <div className="text-sm">Legal name: {s.legalName || <span className="text-muted">not given</span>}</div>
          <div className="text-sm text-muted">{catLabel(s.category)} · {s.commissionBps / 100}% · {s.level} · applied {when(s.createdAt)}</div>
          {s.suspendedReason && s.status === 'suspended' && <div className="text-sm text-bad">Suspended: {s.suspendedReason}</div>}
          {s.status === 'closed' && <div className="text-sm text-muted">Store closed: the seller deleted their account. Sales records are kept.</div>}
          <Button size="sm" variant={s.status === 'pending' ? 'primary' : 'secondary'} onClick={() => setOpen(s)}>{s.status === 'pending' ? 'Review application' : 'Manage seller'}</Button>
        </Card>
      ))}
      <Sheet open={!!open} onClose={() => setOpen(null)} title={open ? `${open.storeName} · ${isDeletedUser(open) ? DELETED_USER : `@${open.handle}`}` : undefined}>
        {open && <SellerDetail key={open.userId} s={open} onChanged={load} />}
      </Sheet>
    </div>
  );
}

function SellerDetail({ s, onChanged }: { s: AdminSeller; onChanged: () => void }) {
  const act = useAdminAction(onChanged);
  const { ask, sheet: confirmSheet } = useConfirm();
  const [reason, setReason] = useState<null | 'reject' | 'suspend'>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [history, setHistory] = useState<AuditRow[] | null>(null);
  const [terms, setTerms] = useState({ commission: bpsToPercentInput(s.commissionBps), level: s.level, founding: s.founding });
  // The standard rate is the server's (COMMISSION_BPS), the same one the Seller Terms quote (pre-launch audit firstlaunch-4).
  const standardBps = usePolicyRules().raw.standardCommissionBps;
  // null until the admin types: the field shows the standard rate, also once the server's rules arrive after mount.
  const [customTyped, setCustom] = useState<string | null>(null);
  const custom = customTyped ?? bpsToPercentInput(standardBps);

  useEffect(() => {
    get<AuditRow[]>(`/admin/audit?targetId=${encodeURIComponent(s.userId)}`)
      .then((rows) => setHistory(rows.filter((r) => r.targetId === s.userId)))
      .catch(() => setHistory([]));
  }, [s.userId, s.status, s.commissionBps, s.level]);

  const bps = percentInputToBps(terms.commission);
  const termsChanges: Record<string, unknown> = {};
  if (bps !== null && bps !== s.commissionBps) termsChanges.commissionBps = bps;
  if (terms.level !== s.level) termsChanges.level = terms.level;
  if (terms.founding !== s.founding) termsChanges.founding = terms.founding;
  const termsProblem = bps === null || bps > MAX_COMMISSION_BPS ? 'Commission must be between 0% and 30%.' : null;
  const customBps = percentInputToBps(custom);

  const saveTerms = async () => {
    if (termsProblem || !Object.keys(termsChanges).length) return;
    setBusy('terms');
    await act(() => patch(`/admin/sellers/${s.userId}`, termsChanges), 'Seller terms updated');
    setBusy(null);
  };
  const approve = async (founding: boolean, commissionBps: number) => {
    setBusy(`approve-${founding}-${commissionBps}`);
    await act(() => post(`/admin/sellers/${s.userId}/approve`, { founding, commissionBps }), `Approved at ${commissionBps / 100}% commission`);
    setBusy(null);
  };

  return (
    <div className="space-y-4">
      <div className="space-y-1 text-sm">
        <div className="text-muted">{[catLabel(s.category), isDeletedUser(s) ? 'account deleted' : phoneText(s.phone), s.instagram || 'no social link'].filter(Boolean).join(' · ')}</div>
        <div>Legal name <b className="break-words">{s.legalName || '—'}</b>{!s.legalName && <span className="text-muted"> (applied before legal names were asked; buyers see the store name)</span>}</div>
        <div>PAN {s.pan ?? '—'} · GSTIN {s.gstin ?? '—'}</div>
        <div className="text-muted">{s.sellerTermsAcceptedAt ? `Seller Terms v${s.sellerTermsVersion ?? '?'} accepted ${dateTimeIst(s.sellerTermsAcceptedAt)}` : 'Seller Terms not accepted yet'}</div>
        <div className="text-muted">Pickup: {s.pickupAddress?.city}, {s.pickupAddress?.state} {s.pickupAddress?.pincode}</div>
        {s.bio && <p className="rounded-lg bg-panel-2 p-2">{s.bio}</p>}
        <div className="text-muted">Status <b className="text-white">{s.status}</b>{s.approvedAt ? ` · approved ${when(s.approvedAt)}` : ''} · {s.strikes} strike{s.strikes === 1 ? '' : 's'}</div>
        {s.reviewNote && <div className="text-muted">Review note: {s.reviewNote}</div>}
        {s.suspendedReason && <div className="text-bad">Suspended: {s.suspendedReason}</div>}
      </div>

      <BankReveal sellerId={s.userId} last4={s.bankAccountLast4} ifsc={s.bankIfsc} holder={s.bankAccountName} />
      {s.bankChangedAt && <p className="text-xs text-gold">Bank details changed {when(s.bankChangedAt)}. Check the new account before paying out.</p>}

      {s.status === 'pending' && (
        <div className="space-y-2">
          <h4 className="text-sm font-bold">Approve</h4>
          <div className="grid grid-cols-2 gap-2">
            <Button size="sm" variant="good" loading={busy === 'approve-true-0'} disabled={!!busy} onClick={() => approve(true, 0)}>Founding · 0%</Button>
            <Button size="sm" variant="secondary" loading={busy === `approve-false-${standardBps}`} disabled={!!busy} onClick={() => approve(false, standardBps)}>Standard · {bpsPercent(standardBps)}</Button>
          </div>
          <div className="flex items-end gap-2">
            <Field label="Custom commission (%)"><Input inputMode="decimal" value={custom} onChange={(e) => setCustom(cleanRupeeInput(e.target.value))} /></Field>
            <Button size="sm" variant="secondary" className="mb-0.5 h-12" disabled={!!busy || customBps === null || customBps > MAX_COMMISSION_BPS}
              loading={busy === `approve-false-${customBps}`} onClick={() => customBps !== null && approve(false, customBps)}>Approve</Button>
          </div>
          <Button size="sm" variant="danger" className="w-full" disabled={!!busy} onClick={() => setReason('reject')}>Reject application…</Button>
        </div>
      )}

      {(s.status === 'approved' || s.status === 'suspended') && (
        <div className="space-y-2">
          <h4 className="text-sm font-bold">Terms</h4>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Commission (%)" error={termsProblem ?? undefined}>
              <Input inputMode="decimal" value={terms.commission} onChange={(e) => setTerms({ ...terms, commission: cleanRupeeInput(e.target.value) })} />
            </Field>
            <Field label="Level">
              <Select value={terms.level} onChange={(e) => setTerms({ ...terms, level: e.target.value })}>
                {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
              </Select>
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="size-5 accent-brand" checked={terms.founding} onChange={(e) => setTerms({ ...terms, founding: e.target.checked })} />
            Founding seller badge
          </label>
          <p className="text-[11px] text-muted">A new commission applies to lots started from now on; existing orders keep their rate.</p>
          <Button size="sm" className="w-full" loading={busy === 'terms'} disabled={!!termsProblem || !Object.keys(termsChanges).length} onClick={saveTerms}>Save terms</Button>
        </div>
      )}

      {s.liveBlockedUntil && new Date(s.liveBlockedUntil).getTime() > Date.now() && (
        <div className="space-y-2 rounded-xl border border-bad/40 p-3 text-sm">
          <p>Can’t go live until <b>{when(s.liveBlockedUntil)}</b> (kill switch).</p>
          <Button size="sm" variant="secondary" className="w-full" onClick={() => ask({
            title: `Let ${s.storeName} go live again?`,
            body: 'Lifts the 24-hour pause from the kill switch now. The seller is notified and the action is audited.',
            confirmLabel: 'Clear the pause',
            tone: 'primary',
            run: () => act(() => post(`/admin/sellers/${s.userId}/clear-live-block`, {}), 'The seller can go live again'),
          })}>Clear go-live pause</Button>
        </div>
      )}

      {s.status === 'approved' && (
        <Button size="sm" variant="danger" className="w-full" onClick={() => setReason('suspend')}>Suspend seller…</Button>
      )}
      {s.status === 'suspended' && (
        <Button size="sm" variant="good" className="w-full" onClick={() => ask({
          title: `Reinstate ${s.storeName}?`,
          body: 'They can schedule shows and go live again.',
          confirmLabel: 'Reinstate',
          tone: 'good',
          run: () => act(() => post(`/admin/sellers/${s.userId}/reinstate`), 'Seller reinstated'),
        })}>Reinstate seller</Button>
      )}

      <div>
        <h4 className="mb-2 text-sm font-bold">History</h4>
        {history ? <AuditList rows={history} empty="No admin actions on this seller yet." /> : <PageSpinner />}
      </div>

      <Portal>
        {reason === 'reject' && (
          <ReasonSheet open title={`Reject ${s.storeName}?`} body="The applicant sees this reason and can apply again." label="Reason (shown to the applicant)" minLength={3}
            confirmLabel="Reject application" onClose={() => setReason(null)}
            onSubmit={async (note) => shouldClose(await act(() => post(`/admin/sellers/${s.userId}/reject`, { note }), 'Application rejected'))} />
        )}
        {reason === 'suspend' && (
          <ReasonSheet open title={`Suspend ${s.storeName}?`} label="Reason (shown to the seller)" minLength={5}
            body="Their live show is stopped and scheduled shows are cancelled. They keep access to orders so paid parcels still ship, unless you refund them now."
            option={{ label: 'Refund unshipped orders', hint: REFUND_UNSHIPPED_HINT, defaultChecked: false }}
            confirmLabel="Suspend seller" onClose={() => setReason(null)}
            onSubmit={async (r, refundUnshipped) =>
              shouldClose(await act(() => post(`/admin/sellers/${s.userId}/suspend`, { reason: r, refundUnshipped }), refundUnshipped ? 'Seller suspended · unshipped orders refunded' : 'Seller suspended'))} />
        )}
        {confirmSheet}
      </Portal>
    </div>
  );
}
