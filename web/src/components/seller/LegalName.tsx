// The seller's legal name (as on PAN or GST registration): the client-side check shared by the application form and
// the dashboard banner for sellers who applied before round 3 (PATCH /api/seller/me { legalName }, round 4 B2).
import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError, friendlyError, patch } from '../../lib/api';
import { useToast } from '../toast';
import { Button, Card, Field, Input } from '../ui';

const isJoiner = (c: string) => c === '‌' || c === '‍';
const WHITESPACE = /\s/u;
const COMBINING_MARK = /^\p{M}$/u;
/** The character (a whole code point) that ends just before index `i` of `s`. */
function charBefore(s: string, i: number): string {
  const lo = s.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(i - 2, i);
  }
  return s.slice(i - 1, i);
}

/**
 * "  Arjun   Mehta " -> "Arjun Mehta": what the server stores (server/src/routes/seller.ts trimLegalName, the same loop).
 * Spaces and joiners (ZWNJ U+200C, ZWJ U+200D) go at the start; at the end spaces go, and so does a joiner unless it
 * follows a combining mark: the virama + ZWJ that ends a name like Menon in Malayalam is how older keyboards write the
 * chillu letter, so dropping it would print a different spelling. A plain loop, not a regex: a lookbehind doesn't parse
 * on iOS before 16.4 (the whole seller section would fail to load), and an end-anchored regex is slow on long input.
 */
export function cleanLegalName(raw: string): string {
  let start = 0;
  while (start < raw.length && (WHITESPACE.test(raw[start]) || isJoiner(raw[start]))) start++;
  const s = raw.slice(start);
  let end = s.length;
  while (end > 0) {
    const c = s[end - 1];
    if (WHITESPACE.test(c) || (isJoiner(c) && !(end > 1 && COMBINING_MARK.test(charBefore(s, end - 1))))) end--;
    else break;
  }
  return s.slice(0, end).replace(/\s+/g, ' ');
}
/**
 * Same characters the server accepts: letters in any script, digits, spaces and . , & ' ( ) / -, plus the zero-width
 * joiner and non-joiner (U+200D, U+200C) that Indian-language keyboards put inside Malayalam, Devanagari, Bengali and
 * other names (round 5).
 */
const LEGAL_NAME_RE = /^[\p{L}\p{M}\d .,&'()/\u200C\u200D-]+$/u;

/** The legal-name problem, or null. Mirrors the server (2-120 characters, no symbols). */
export function legalNameProblem(raw: string): string | null {
  const v = cleanLegalName(raw);
  if (v.length < 2) return 'Enter your legal name (as on PAN or GST registration)';
  if (v.length > 120) return 'At most 120 characters';
  if (!LEGAL_NAME_RE.test(v)) return 'Letters, digits, spaces and . , & \' ( ) / - only';
  return null;
}

/**
 * Banner + inline form for a seller with no legal name on file. The name can be added once; after that the server
 * answers 409 LEGAL_NAME_LOCKED (it is printed on receipts and statements already issued) and support changes it.
 */
export function LegalNameBanner({ onSaved }: { onSaved: () => unknown }) {
  const toast = useToast();
  const [value, setValue] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const problem = legalNameProblem(value);
  const fieldError = serverError ?? (tried ? problem : null) ?? undefined;

  const save = async () => {
    setTried(true);
    if (problem || busy) return;
    setBusy(true);
    setServerError(null);
    try {
      await patch('/seller/me', { legalName: cleanLegalName(value) });
      toast({ text: 'Legal name saved. Buyers now see it on your store and receipts.', tone: 'good' });
      await onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'LEGAL_NAME_LOCKED') {
        // One is on file already (added in another tab, or by support): say so and show the dashboard as it is.
        toast({ text: e.message, tone: 'info' });
        await onSaved();
      } else if (e instanceof ApiError && e.code === 'VALIDATION' && /unknown field/i.test(e.message)) {
        setServerError('Adding your legal name here isn’t available yet. Contact support to add it.');
      } else {
        setServerError(friendlyError(e)); // the server's own sentence (e.g. no phone numbers in a legal name)
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3 border-gold/50 p-4">
      <div>
        <div className="font-bold text-gold">Add your legal name</div>
        <p className="mt-1 text-sm text-muted">
          The e-commerce rules require buyers to see the seller’s legal name: it goes on your store page, order receipts and monthly statements.
          Until you add it, buyers see your store name. Use your name as on your PAN, or your business’s registered name. You can add it once;
          after that, <Link to="/contact" className="font-semibold text-white underline">support</Link> changes it.
        </p>
      </div>
      <form
        className="space-y-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field label="Legal name" error={fieldError}>
          <Input
            value={value}
            maxLength={120}
            autoComplete="name"
            placeholder="As on PAN or GST registration"
            aria-invalid={!!fieldError}
            onChange={(e) => {
              setValue(e.target.value);
              setServerError(null);
            }}
          />
        </Field>
        <Button type="submit" size="sm" className="w-full" loading={busy}>
          Save legal name
        </Button>
      </form>
    </Card>
  );
}
