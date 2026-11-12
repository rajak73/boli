// The seller's payout account: shows ••last4 and lets an approved (or suspended) seller change it.
// PUT /seller/bank re-encrypts the number; payouts are held for 24 hours after a change so a hijacked
// account can't redirect money unnoticed.
import { useState } from 'react';
import { api } from '../../lib/api';
import { when } from '../../lib/format';
import { useToast } from '../toast';
import { Button, Card, Field, Input, Sheet } from '../ui';

export const BANK_HOLD_HOURS = 24;

export interface BankInfo {
  bankAccountLast4?: string | null;
  bankAccountName?: string | null;
  bankIfsc?: string | null;
  /** false when only the last 4 digits are on file (older applications): payouts need a re-entry. */
  hasBankDetails?: boolean | null;
  hasFullBank?: boolean | null;
  bankChangedAt?: string | null;
  /** End of the 24h hold after a bank change (null when payouts may go out). */
  payoutHoldUntil?: string | null;
}

/** Until when payouts are held after a bank change, or null. */
export function payoutsHeldUntil(b: BankInfo, now = Date.now()): Date | null {
  const until = b.payoutHoldUntil
    ? new Date(b.payoutHoldUntil)
    : b.bankChangedAt
      ? new Date(new Date(b.bankChangedAt).getTime() + BANK_HOLD_HOURS * 3_600_000)
      : null;
  return until && !Number.isNaN(until.getTime()) && until.getTime() > now ? until : null;
}

interface Form {
  bankAccountName: string;
  bankAccount: string;
  bankAccountConfirm: string;
  bankIfsc: string;
}

export function bankProblems(f: Form): Partial<Record<keyof Form, string>> {
  const p: Partial<Record<keyof Form, string>> = {};
  if (f.bankAccountName.trim().length < 3) p.bankAccountName = 'Name exactly as on the bank account';
  if (!/^\d{9,18}$/.test(f.bankAccount)) p.bankAccount = '9-18 digits';
  else if (f.bankAccountConfirm !== f.bankAccount) p.bankAccountConfirm = 'Account numbers don’t match';
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(f.bankIfsc)) p.bankIfsc = 'Enter a valid IFSC, e.g. HDFC0001234';
  return p;
}

export function BankDetails({ bank, onChanged }: { bank: BankInfo; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const held = payoutsHeldUntil(bank);
  const missing = (bank.hasBankDetails ?? bank.hasFullBank) === false;
  return (
    <Card className={`space-y-2 p-4 ${missing ? 'border-bad/60' : ''}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 text-sm">
          <div className="font-bold">Payout account</div>
          <div className="truncate text-muted">
            {bank.bankAccountName ?? 'Account holder not set'} · <span className="font-mono">••••{bank.bankAccountLast4 ?? '????'}</span> · {bank.bankIfsc ?? '—'}
          </div>
        </div>
        <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setOpen(true)}>
          {missing ? 'Re-enter' : 'Change'}
        </Button>
      </div>
      {missing && <p className="text-sm text-bad">We only have the last 4 digits of this account. Re-enter your bank details so Boli can pay you.</p>}
      {held && <p className="text-xs text-gold">Bank details changed: payouts resume after {when(held.toISOString())}.</p>}
      <Sheet open={open} onClose={() => setOpen(false)} title="Change bank details">
        {open && <BankForm initialName={bank.bankAccountName ?? ''} onClose={() => setOpen(false)} onSaved={onChanged} />}
      </Sheet>
    </Card>
  );
}

function BankForm({ initialName, onClose, onSaved }: { initialName: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState<Form>({ bankAccountName: initialName, bankAccount: '', bankAccountConfirm: '', bankIfsc: '' });
  const [touched, setTouched] = useState<Partial<Record<keyof Form, boolean>>>({});
  const [busy, setBusy] = useState(false);
  const problems = bankProblems(f);
  const ok = Object.keys(problems).length === 0;
  const err = (k: keyof Form) => (touched[k] ? problems[k] : undefined);
  const set = (k: keyof Form) => (e: { target: { value: string } }) => {
    const raw = e.target.value;
    const v = k === 'bankIfsc' ? raw.toUpperCase().replace(/[^A-Z0-9]/g, '') : k === 'bankAccountName' ? raw : raw.replace(/\D/g, '');
    setF((x) => ({ ...x, [k]: v }));
    setTouched((t) => ({ ...t, [k]: true }));
  };

  const save = async () => {
    setTouched({ bankAccountName: true, bankAccount: true, bankAccountConfirm: true, bankIfsc: true });
    if (!ok || busy) return;
    setBusy(true);
    try {
      await api('PUT', '/seller/bank', { bankAccountName: f.bankAccountName.trim(), bankAccount: f.bankAccount, bankIfsc: f.bankIfsc });
      toast({ text: `Bank details saved. Payouts pause for ${BANK_HOLD_HOURS} hours while we check them.`, tone: 'good' });
      onSaved();
      onClose();
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        For your safety, payouts are paused for {BANK_HOLD_HOURS} hours after a change, and Boli support may call to confirm it.
      </p>
      <Field label="Account holder name" error={err('bankAccountName')} hint="Payouts go only to an account in your or your business’s name">
        <Input value={f.bankAccountName} maxLength={100} onChange={set('bankAccountName')} autoComplete="name" />
      </Field>
      <Field label="Bank account no." error={err('bankAccount')}>
        <Input value={f.bankAccount} onChange={set('bankAccount')} inputMode="numeric" maxLength={18} autoComplete="off" />
      </Field>
      <Field label="Re-enter account no." error={err('bankAccountConfirm')}>
        <Input value={f.bankAccountConfirm} onChange={set('bankAccountConfirm')} inputMode="numeric" maxLength={18} autoComplete="off" onPaste={(e) => e.preventDefault()} />
      </Field>
      <Field label="IFSC" error={err('bankIfsc')}>
        <Input value={f.bankIfsc} onChange={set('bankIfsc')} maxLength={11} autoCapitalize="characters" />
      </Field>
      <div className="flex flex-col gap-2">
        <Button size="lg" className="w-full" loading={busy} disabled={!ok} onClick={save}>Save bank details</Button>
        <Button variant="ghost" className="w-full" disabled={busy} onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}
