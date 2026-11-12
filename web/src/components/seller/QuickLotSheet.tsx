// "Quick lot": photograph and list an item from the Studio. While an auction runs it queues the item
// as the very next lot; the typed draft survives closing the sheet and any failed request, but not a
// successful listing (the next "+ Quick" must not offer the item that was just sold).
import { useRef } from 'react';
import { LotForm, type LotDraft, type LotFormAction, type LotInput } from '../LotForm';
import { Sheet } from '../ui';

export type QuickMode = 'idle' | 'running' | 'prelive';
export type QuickIntent = 'start' | 'next' | 'add';

const ACTIONS: Record<QuickMode, LotFormAction[]> = {
  idle: [
    { label: 'Start auction now', intent: 'start' },
    { label: 'Add as next item', intent: 'next', variant: 'secondary' },
  ],
  running: [{ label: 'Queue as next item', intent: 'next' }],
  prelive: [{ label: 'Add to run sheet', intent: 'add' }],
};

export function QuickLotSheet({
  open,
  onClose,
  mode,
  category,
  snap,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  mode: QuickMode;
  category?: string;
  snap?: () => Promise<File | null>;
  onSubmit: (lot: LotInput, intent: QuickIntent) => Promise<boolean>;
}) {
  const draft = useRef<LotDraft | undefined>(undefined);
  return (
    <Sheet open={open} onClose={onClose} title={mode === 'running' ? 'Prepare the next item' : 'Quick lot · snap & sell'}>
      {mode === 'running' && <p className="mb-3 text-xs text-muted">An auction is running. This item goes straight to the top of Up next.</p>}
      <LotForm
        compact
        category={category}
        snap={snap}
        initial={draft.current}
        onDraftChange={(d) => {
          draft.current = d;
        }}
        actions={ACTIONS[mode]}
        onSubmit={async (lot, intent) => {
          const ok = await onSubmit(lot, intent as QuickIntent);
          // The parent usually closes the sheet in the same render, which unmounts LotForm before its
          // own reset runs, so clear the kept draft here. Type, condition, price and timer carry over.
          if (ok && draft.current) draft.current = { ...draft.current, title: '', description: '', imageUrl: null };
          return ok;
        }}
      />
    </Sheet>
  );
}
