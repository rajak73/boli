// A sheet that asks for a short reason/reference before a consequential action (reject, suspend,
// ban, cancel, mark paid). Cancel always aborts; the action runs only from the confirm button.
// An optional checkbox (e.g. "Refund unshipped orders") rides along with the reason.
import { useState, type ReactNode } from 'react';
import { Button, Field, Input, Sheet, Textarea } from '../ui';

export function ReasonSheet({
  open,
  title,
  body,
  label = 'Reason',
  placeholder,
  presets,
  minLength = 3,
  maxLength = 500,
  singleLine,
  initialText = '',
  confirmLabel,
  tone = 'danger',
  option,
  onSubmit,
  onClose,
}: {
  open: boolean;
  title: string;
  body?: ReactNode;
  label?: string;
  placeholder?: string;
  presets?: string[];
  minLength?: number;
  maxLength?: number;
  singleLine?: boolean;
  initialText?: string;
  confirmLabel: string;
  tone?: 'primary' | 'danger' | 'good';
  /** A checkbox shown above the confirm button; its value is passed to onSubmit. */
  option?: { label: ReactNode; hint?: ReactNode; defaultChecked?: boolean };
  /** Resolve true to close the sheet; false keeps it open with the text intact. */
  onSubmit: (text: string, optionChecked: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [checked, setChecked] = useState(!!option?.defaultChecked);
  const [busy, setBusy] = useState(false);
  const value = text.trim();
  const short = value.length < minLength;
  const submit = async () => {
    if (short || busy) return;
    setBusy(true);
    let ok = false;
    try {
      ok = await onSubmit(value, checked);
    } finally {
      setBusy(false);
    }
    if (ok) {
      setText('');
      onClose();
    }
  };
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <Sheet open={open} onClose={close} title={title}>
      <div className="space-y-3">
        {body && <div className="text-sm text-muted">{body}</div>}
        {presets && presets.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {presets.map((p) => (
              <button key={p} type="button" onClick={() => setText(p)} className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${text === p ? 'border-white bg-white text-black' : 'border-line text-muted'}`}>
                {p}
              </button>
            ))}
          </div>
        )}
        <Field label={label} hint={minLength > 1 ? `At least ${minLength} characters` : undefined}>
          {singleLine ? (
            <Input autoFocus value={text} maxLength={maxLength} placeholder={placeholder} onChange={(e) => setText(e.target.value)} />
          ) : (
            <Textarea autoFocus value={text} maxLength={maxLength} placeholder={placeholder} onChange={(e) => setText(e.target.value)} />
          )}
        </Field>
        {option && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-brand" checked={checked} disabled={busy} onChange={(e) => setChecked(e.target.checked)} />
            <span>
              {option.label}
              {option.hint && <span className="block text-xs text-muted">{option.hint}</span>}
            </span>
          </label>
        )}
        <div className="flex flex-col gap-2">
          <Button size="lg" variant={tone} className="w-full" loading={busy} disabled={short} onClick={submit}>{confirmLabel}</Button>
          <Button variant="ghost" className="w-full" disabled={busy} onClick={close}>Cancel</Button>
        </div>
      </div>
    </Sheet>
  );
}
