// "Report this show" (wave 2 F): reached from the live room's overflow menu. Trust & Safety reviews
// reports in the admin Reports tab; the server allows 5 per hour per account.
import { useId, useState, type FormEvent } from 'react';
import { ApiError, friendlyError, post } from '../../lib/api';
import { Button, Sheet, Textarea } from '../ui';

export const REPORT_REASONS = [
  { id: 'fake_bidding', label: 'Fake bidding', hint: 'The seller or friends pushing prices up' },
  { id: 'counterfeit', label: 'Counterfeit or fake items', hint: 'Replicas sold as real' },
  { id: 'misleading', label: 'Misleading listing', hint: 'Condition, grade or contents not as described' },
  { id: 'abuse', label: 'Abuse or harassment', hint: 'In the video or the chat' },
  { id: 'other', label: 'Something else', hint: 'E.g. asked to pay outside Boli' },
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number]['id'];

const MAX_DETAILS = 1000;
/** The server wants a few words when the reason is "Something else". */
const OTHER_MIN = 5;

export function ReportSheet({ open, showId, onClose, onSent }: { open: boolean; showId: string; onClose: () => void; onSent: () => void }) {
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const detailsId = useId();

  // A fresh form every time the sheet opens.
  const [openedFor, setOpenedFor] = useState(open);
  if (openedFor !== open) {
    setOpenedFor(open);
    if (open) {
      setReason(null);
      setDetails('');
      setError(null);
    }
  }

  const text = details.trim();
  const needsWords = reason === 'other' && text.length < OTHER_MIN;
  const valid = !!reason && !needsWords && text.length <= MAX_DETAILS;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/shows/${showId}/report`, { reason, details: text });
      onSent();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 429 || err.code === 'RATE_LIMITED')) {
        setError('You’ve sent several reports recently. Please try again in a while.');
      } else setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onClose={() => !busy && onClose()} title="Report this show">
      <form onSubmit={submit} noValidate className="space-y-3">
        <fieldset>
          <legend className="mb-2 text-sm text-muted">What’s wrong? The seller won’t know who reported.</legend>
          <div className="space-y-1.5">
            {REPORT_REASONS.map((r) => (
              <label
                key={r.id}
                className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 ${reason === r.id ? 'border-brand bg-brand-soft' : 'border-line bg-panel-2'}`}
              >
                <input
                  type="radio"
                  name="report-reason"
                  value={r.id}
                  checked={reason === r.id}
                  onChange={() => setReason(r.id)}
                  className="mt-1 size-4 shrink-0 accent-[var(--color-brand)]"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-semibold">{r.label}</span>
                  <span className="block text-xs text-muted">{r.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div>
          <label htmlFor={detailsId} className="text-sm text-muted">
            Details {reason === 'other' ? '(required)' : '(optional)'}
          </label>
          <Textarea
            id={detailsId}
            value={details}
            maxLength={MAX_DETAILS}
            placeholder="What did you see? Item names and times help."
            onChange={(e) => setDetails(e.target.value)}
            className="mt-1"
          />
          {needsWords && text.length > 0 && <p className="mt-1 text-xs text-muted">A few more words, please.</p>}
        </div>
        {error && (
          <p role="alert" className="text-sm text-bad">
            {error}
          </p>
        )}
        <Button type="submit" className="w-full" size="lg" variant="danger" loading={busy} disabled={!valid}>
          Send report
        </Button>
      </form>
    </Sheet>
  );
}

/** The live room's ⋯ menu. */
export function RoomMenu({ open, onClose, onReport }: { open: boolean; onClose: () => void; onReport: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} label="More options">
      <div className="flex flex-col gap-1">
        <button type="button" onClick={onReport} className="flex items-center gap-3 rounded-xl px-3 py-3 text-left font-semibold hover:bg-white/5">
          <span aria-hidden="true">🚩</span> Report this show
        </button>
        <button type="button" onClick={onClose} className="rounded-xl px-3 py-3 text-left text-muted hover:bg-white/5">
          Cancel
        </button>
      </div>
    </Sheet>
  );
}
