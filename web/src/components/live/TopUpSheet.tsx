import { useState } from 'react';
import type { LotState } from '../../lib/useLiveShow';
import { Sheet } from '../ui';
import { LotStrip } from './LotStrip';
import { TopUpForm } from './TopUpForm';

/**
 * Add money without leaving the live room (BUYER_UX-7): the auction keeps running behind the
 * sheet and the strip at the top keeps its price and timer in view.
 */
export function TopUpSheet({
  open,
  shortfallPaise,
  reason,
  lot,
  category,
  meId,
  onClose,
}: {
  open: boolean;
  /** What's missing for the action that failed (0 when opened by hand). */
  shortfallPaise: number;
  reason?: string;
  lot: LotState | null;
  category?: string;
  meId?: string;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Sheet open={open} onClose={() => !busy && onClose()} title="Add money">
      {lot && <LotStrip lot={lot} category={category} meId={meId} />}
      <TopUpForm shortfallPaise={shortfallPaise} reason={reason} onCredited={() => onClose()} onBusyChange={setBusy} />
    </Sheet>
  );
}
