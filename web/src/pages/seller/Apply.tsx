import { useState, type ChangeEvent } from 'react';
import { useNavigate } from 'react-router';
import { Button, Field, Input, Select, Textarea, TopBar } from '../../components/ui';
import { useToast } from '../../components/toast';
import { post } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { CATEGORIES } from '../../lib/format';
import { TERMS_VERSION } from '../../lib/platform';

type Form = {
  storeName: string; legalName: string; bio: string; instagram: string; category: string; pan: string; gstin: string;
  bankAccountName: string; bankAccount: string; bankAccountConfirm: string; bankIfsc: string;
  pickupName: string; pickupPhone: string; line1: string; city: string; state: string; pincode: string;
};

/** "  Arjun   Mehta " -> "Arjun Mehta": what the server stores. */
export const cleanLegalName = (s: string) => s.trim().replace(/\s+/g, ' ');
/** Same characters the server accepts (letters in any script, digits, spaces and . , & ' ( ) / -). */
const LEGAL_NAME_RE = /^[\p{L}\p{M}\d .,&'()/-]+$/u;

/** The legal-name problem, or null. Mirrors the server (2-120 characters, no symbols). */
export function legalNameProblem(raw: string): string | null {
  const v = cleanLegalName(raw);
  if (v.length < 2) return 'Enter your legal name (as on PAN or GST registration)';
  if (v.length > 120) return 'At most 120 characters';
  if (!LEGAL_NAME_RE.test(v)) return 'Letters, digits, spaces and . , & \' ( ) / - only';
  return null;
}

/** Field-level problems, mirroring the server's checks so mistakes show before submitting. */
export function applyProblems(f: Form): Partial<Record<keyof Form, string>> {
  const p: Partial<Record<keyof Form, string>> = {};
  if (f.storeName.trim().length < 3) p.storeName = 'At least 3 characters';
  const legal = legalNameProblem(f.legalName);
  if (legal) p.legalName = legal;
  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(f.pan)) p.pan = 'Enter a valid PAN, e.g. ABCDE1234F';
  if (f.gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(f.gstin)) p.gstin = 'Enter a valid 15-character GSTIN';
  if (f.bankAccountName.trim().length < 3) p.bankAccountName = 'Name exactly as on the bank account';
  if (!/^\d{9,18}$/.test(f.bankAccount)) p.bankAccount = '9-18 digits';
  else if (f.bankAccountConfirm !== f.bankAccount) p.bankAccountConfirm = 'Account numbers don’t match';
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(f.bankIfsc)) p.bankIfsc = 'Enter a valid IFSC, e.g. HDFC0001234';
  if (f.pickupName.trim().length < 2) p.pickupName = 'Required';
  if (!/^[6-9]\d{9}$/.test(f.pickupPhone)) p.pickupPhone = '10-digit mobile number';
  if (f.line1.trim().length < 3) p.line1 = 'House, street and area';
  if (f.city.trim().length < 2) p.city = 'Required';
  if (f.state.trim().length < 2) p.state = 'Required';
  if (!/^[1-9]\d{5}$/.test(f.pincode)) p.pincode = '6 digits';
  return p;
}

const UPPER: (keyof Form)[] = ['pan', 'gstin', 'bankIfsc'];
const DIGITS: (keyof Form)[] = ['bankAccount', 'bankAccountConfirm', 'pickupPhone', 'pincode'];

export function SellerApply() {
  const { me, refresh } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  /** Seller Terms + Prohibited Items accepted (sent as acceptedSellerTermsVersion). */
  const [agreed, setAgreed] = useState(false);
  const [f, setF] = useState<Form>({
    storeName: '', legalName: '', bio: '', instagram: '', category: 'diecast', pan: '', gstin: '',
    bankAccountName: me?.name ?? '', bankAccount: '', bankAccountConfirm: '', bankIfsc: '',
    pickupName: me?.address?.name ?? me?.name ?? '', pickupPhone: me?.phone ?? '', line1: me?.address?.line1 ?? '',
    city: me?.address?.city ?? '', state: me?.address?.state ?? '', pincode: me?.address?.pincode ?? '',
  });
  const set = (k: keyof Form) => (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    let v = e.target.value;
    if (UPPER.includes(k)) v = v.toUpperCase().replace(/\s+/g, '');
    if (DIGITS.includes(k)) v = v.replace(/\D/g, '');
    setF((cur) => ({ ...cur, [k]: v }));
  };
  const problems = applyProblems(f);
  const err = (k: keyof Form) => (tried ? problems[k] : undefined);

  const submit = async () => {
    setTried(true);
    if (Object.keys(problems).length > 0 || !agreed) {
      toast({ text: Object.keys(problems).length > 0 ? 'Please fix the highlighted fields' : 'Accept the Seller Terms to apply', tone: 'bad' });
      return;
    }
    setBusy(true);
    try {
      await post('/seller/apply', {
        storeName: f.storeName.trim(), legalName: cleanLegalName(f.legalName), acceptedSellerTermsVersion: TERMS_VERSION, bio: f.bio.trim(), instagram: f.instagram.trim(), category: f.category, pan: f.pan, gstin: f.gstin,
        bankAccountName: f.bankAccountName.trim(), bankAccount: f.bankAccount, bankIfsc: f.bankIfsc,
        pickupAddress: { name: f.pickupName.trim(), phone: f.pickupPhone, line1: f.line1.trim(), city: f.city.trim(), state: f.state.trim(), pincode: f.pincode },
      });
      await refresh();
      toast({ text: 'Application submitted! We usually review within 24 hours.', tone: 'good' });
      nav('/seller');
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <TopBar title="Sell on Boli" back />
      <form className="space-y-4 p-4" noValidate onSubmit={(e) => (e.preventDefault(), submit())}>
        <div className="rounded-2xl border border-brand/40 bg-brand-soft p-4 text-sm">
          <div className="font-bold">Why sell on Boli?</div>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-white/80">
            <li>Guaranteed payment: buyers pay before you ship</li>
            <li>One parcel per buyer per show, with printable packing slips</li>
            <li>Founding sellers: 0% commission during our launch period</li>
          </ul>
        </div>
        <h2 className="pt-2 font-bold">Your store</h2>
        <Field label="Store name" error={err('storeName')}><Input value={f.storeName} maxLength={60} onChange={set('storeName')} placeholder="e.g. Diecast Dada" /></Field>
        <Field label="Main category">
          <Select value={f.category} onChange={set('category')}>{CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.emoji} {c.label}</option>)}</Select>
        </Field>
        <Field label="Instagram / WhatsApp community link" hint="Helps us verify you faster"><Input value={f.instagram} maxLength={100} onChange={set('instagram')} placeholder="@yourstore" /></Field>
        <Field label="About your store"><Textarea value={f.bio} maxLength={500} onChange={set('bio')} placeholder="What do you sell? How do you pack?" /></Field>

        <h2 className="pt-2 font-bold">KYC & payouts</h2>
        <Field
          label="Legal name"
          error={err('legalName')}
          hint="Your name as on your PAN, or your business’s registered name. Buyers see it on your store page and receipts, as the e-commerce rules require."
        >
          <Input value={f.legalName} maxLength={120} onChange={set('legalName')} autoComplete="name" placeholder="As on PAN or GST registration" />
        </Field>
        <Field label="PAN" error={err('pan')}><Input value={f.pan} onChange={set('pan')} maxLength={10} placeholder="ABCDE1234F" autoCapitalize="characters" /></Field>
        <Field label="GSTIN (optional)" error={err('gstin')} hint="Needed for most interstate sales. Ask your CA if unsure."><Input value={f.gstin} onChange={set('gstin')} maxLength={15} autoCapitalize="characters" /></Field>
        <Field label="Account holder name" error={err('bankAccountName')} hint="Payouts go only to an account in your or your business’s name"><Input value={f.bankAccountName} maxLength={100} onChange={set('bankAccountName')} autoComplete="name" /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Bank account no." error={err('bankAccount')}><Input value={f.bankAccount} onChange={set('bankAccount')} inputMode="numeric" maxLength={18} autoComplete="off" /></Field>
          <Field label="IFSC" error={err('bankIfsc')}><Input value={f.bankIfsc} onChange={set('bankIfsc')} maxLength={11} autoCapitalize="characters" /></Field>
        </div>
        <Field label="Re-enter account no." error={err('bankAccountConfirm')}><Input value={f.bankAccountConfirm} onChange={set('bankAccountConfirm')} inputMode="numeric" maxLength={18} autoComplete="off" onPaste={(e) => e.preventDefault()} /></Field>
        <p className="text-xs text-muted">Your full account number is stored encrypted and is only used to send your payouts.</p>

        <h2 className="pt-2 font-bold">Pickup address</h2>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Contact name" error={err('pickupName')}><Input value={f.pickupName} onChange={set('pickupName')} /></Field>
          <Field label="Phone" error={err('pickupPhone')}><Input value={f.pickupPhone} onChange={set('pickupPhone')} inputMode="numeric" maxLength={10} /></Field>
        </div>
        <Field label="Address" error={err('line1')}><Input value={f.line1} onChange={set('line1')} /></Field>
        <div className="grid grid-cols-3 gap-3">
          <Field label="City" error={err('city')}><Input value={f.city} onChange={set('city')} /></Field>
          <Field label="State" error={err('state')}><Input value={f.state} onChange={set('state')} /></Field>
          <Field label="Pincode" error={err('pincode')}><Input value={f.pincode} onChange={set('pincode')} inputMode="numeric" maxLength={6} /></Field>
        </div>
        <p className="text-xs text-muted">Buyers see only your city, state and pincode. The full address is printed on the receipt for their order; your phone number is never shown.</p>

        <div className="space-y-2 rounded-2xl border border-line bg-panel p-4">
          <label className="flex items-start gap-3 text-sm leading-relaxed">
            <input
              type="checkbox"
              className="mt-0.5 size-5 shrink-0 accent-brand"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
              aria-invalid={tried && !agreed}
              aria-describedby={tried && !agreed ? 'seller-terms-error' : undefined}
            />
            <span>
              I have read and agree to the{' '}
              <a href="/legal/seller-terms" target="_blank" rel="noopener" className="font-semibold text-brand underline underline-offset-2">Seller Terms</a>{' '}
              and the{' '}
              <a href="/legal/prohibited-items" target="_blank" rel="noopener" className="font-semibold text-brand underline underline-offset-2">Prohibited Items Policy</a>,
              including the commission, 18% GST on it and 0.1% TDS deducted from my sales.
            </span>
          </label>
          {tried && !agreed && (
            <p id="seller-terms-error" role="alert" className="text-xs text-bad">Accept the Seller Terms to apply</p>
          )}
          <p className="text-xs text-muted">No fakes, replicas, antiques over 100 years old, wildlife products or anything illegal. Violations lead to a ban and withheld payouts.</p>
        </div>
        <Button className="w-full" size="lg" loading={busy}>Submit application</Button>
      </form>
    </div>
  );
}
