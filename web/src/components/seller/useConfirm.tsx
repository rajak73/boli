// One confirmation sheet per page, opened imperatively: ask({ title, run }) instead of window.confirm().
import { useCallback, useState, type ReactNode } from 'react';
import { ConfirmSheet } from '../ui';

export interface ConfirmRequest {
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  tone?: 'primary' | 'danger' | 'good';
  /** Runs on confirm. It reports its own errors; the sheet closes once it settles. */
  run: () => Promise<unknown>;
}

export function useConfirm() {
  const [req, setReq] = useState<ConfirmRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const ask = useCallback((r: ConfirmRequest) => setReq(r), []);
  const close = useCallback(() => {
    if (!busy) setReq(null);
  }, [busy]);
  const onConfirm = async () => {
    if (!req || busy) return;
    setBusy(true);
    try {
      await req.run();
    } catch {
      /* run() already told the user what went wrong */
    } finally {
      setBusy(false);
      setReq(null);
    }
  };
  const sheet = (
    <ConfirmSheet
      open={!!req}
      title={req?.title ?? ''}
      body={req?.body}
      confirmLabel={req?.confirmLabel ?? 'Confirm'}
      tone={req?.tone ?? 'primary'}
      busy={busy}
      onConfirm={onConfirm}
      onClose={close}
    />
  );
  return { ask, sheet };
}
