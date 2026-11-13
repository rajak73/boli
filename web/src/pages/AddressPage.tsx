import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { AddressForm } from '../components/AddressForm';
import { TopBar } from '../components/ui';
import { useToast } from '../components/toast';
import { ApiError, friendlyError, patch } from '../lib/api';
import { useAuth, type Address } from '../lib/auth';
import { safeInternalPath } from '../lib/links';

export function AddressPage() {
  const { me, refresh } = useAuth();
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get('next'));
  const nav = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const save = async (a: Address) => {
    setBusy(true);
    setPhoneError(null);
    try {
      await patch('/me', { address: a });
      await refresh();
      toast({ text: 'Address saved', tone: 'good' });
      // Back to where the buyer was (e.g. the live room they were bidding in).
      nav(next ?? '/me', { replace: !!next });
    } catch (e) {
      // 429: the delivery phone number was changed too often today (it isn't verified, so changes are limited).
      // The server's sentence stays on the Phone field instead of a toast that disappears.
      if (e instanceof ApiError && e.status === 429) setPhoneError(e.message);
      else toast({ text: friendlyError(e), tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <TopBar title="Delivery address" back={next ?? true} />
      <div className="p-4">
        {next && <p className="mb-4 rounded-xl bg-brand-soft p-3 text-sm">Add your delivery address to start bidding. Everything you win in a show ships together.</p>}
        <AddressForm initial={me?.address} onSubmit={save} busy={busy} phoneError={phoneError} />
      </div>
    </div>
  );
}
