import { useState, type ChangeEvent } from 'react';
import type { Address } from '../lib/auth';
import { isIndianMobile, normalizeIndianPhone } from '../lib/format';
import { Button, Field, Input, Select } from './ui';

const EMPTY: Address = { name: '', phone: '', line1: '', line2: '', city: '', state: '', pincode: '' };

export const INDIAN_STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
  'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
];

type Key = keyof Address;

/** Same rules as the server's addressSchema, with a message a buyer can act on. */
export function addressErrors(a: Address): Partial<Record<Key, string>> {
  const e: Partial<Record<Key, string>> = {};
  if (a.name.trim().length < 2) e.name = 'Enter the receiver’s full name';
  if (!isIndianMobile(a.phone)) e.phone = 'Enter a 10-digit mobile number starting with 6-9';
  if (a.line1.trim().length < 3) e.line1 = 'Enter house / flat number and street';
  if (a.city.trim().length < 2) e.city = 'Enter your city';
  if (a.state.trim().length < 2) e.state = 'Choose your state';
  if (!/^\d{6}$/.test(a.pincode)) e.pincode = 'Enter a 6-digit pincode';
  return e;
}

export function AddressForm({
  initial,
  onSubmit,
  submitLabel = 'Save address',
  busy,
  phoneError,
}: {
  initial?: Address | null;
  onSubmit: (a: Address) => void;
  submitLabel?: string;
  busy?: boolean;
  /** A server refusal about the phone (e.g. 429: the delivery phone can change 5 times a day), shown on that field. */
  phoneError?: string | null;
}) {
  const [a, setA] = useState<Address>({ ...EMPTY, ...(initial ?? {}), line2: initial?.line2 ?? '' });
  const [touched, setTouched] = useState<Partial<Record<Key, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const errors = addressErrors(a);
  const valid = Object.keys(errors).length === 0;
  const show = (k: Key) => ((submitted || touched[k]) && errors[k]) || undefined;

  const set = (k: Key, clean: (v: string) => string = (v) => v) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setA((prev) => ({ ...prev, [k]: clean(e.target.value) }));
  const blur = (k: Key) => () => setTouched((t) => ({ ...t, [k]: true }));
  const field = (k: Key) => ({ value: a[k] ?? '', onBlur: blur(k), 'aria-invalid': !!show(k) });

  // Keep an existing value that isn't in our list (e.g. an old abbreviation) selectable.
  const states = a.state && !INDIAN_STATES.includes(a.state) ? [a.state, ...INDIAN_STATES] : INDIAN_STATES;

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setSubmitted(true);
        if (valid && !busy) onSubmit({ ...a, name: a.name.trim(), line1: a.line1.trim(), line2: (a.line2 ?? '').trim(), city: a.city.trim() });
      }}
    >
      <Field label="Full name" error={show('name')}>
        <Input {...field('name')} onChange={set('name')} autoComplete="name" maxLength={80} />
      </Field>
      <Field label="Phone" error={show('phone') || phoneError || undefined}>
        <Input {...field('phone')} onChange={set('phone', normalizeIndianPhone)} type="tel" inputMode="numeric" autoComplete="tel-national" />
      </Field>
      <Field label="House / flat, street" error={show('line1')}>
        <Input {...field('line1')} onChange={set('line1')} autoComplete="address-line1" maxLength={200} />
      </Field>
      <Field label="Area, landmark (optional)">
        <Input value={a.line2 ?? ''} onChange={set('line2')} autoComplete="address-line2" maxLength={200} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="City" error={show('city')}>
          <Input {...field('city')} onChange={set('city')} autoComplete="address-level2" maxLength={80} />
        </Field>
        <Field label="Pincode" error={show('pincode')}>
          <Input {...field('pincode')} onChange={set('pincode', (v) => v.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="postal-code" />
        </Field>
      </div>
      <Field label="State" error={show('state')}>
        <Select {...field('state')} onChange={set('state')} autoComplete="address-level1">
          <option value="">Choose state</option>
          {states.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>
      </Field>
      <Button className="w-full" loading={busy}>
        {submitLabel}
      </Button>
      {submitted && !valid && (
        <p role="alert" className="text-center text-xs text-bad">
          Please fix the highlighted fields.
        </p>
      )}
    </form>
  );
}
