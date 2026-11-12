import { useEffect, useRef, useState } from 'react';
import { uploadImage } from '../lib/api';
import { cleanRupeeInput, MAX_PRICE_PAISE, paiseToInput, rupeesToPaise } from './seller/money';
import type { Lot, LotType } from './seller/types';
import { Button, Field, Input, Select, Thumb } from './ui';
import { useToast } from './toast';

export interface LotInput {
  title: string;
  condition: string;
  description: string;
  imageUrl: string | null;
  type: LotType;
  startPricePaise?: number;
  buyNowPricePaise?: number;
  quantity?: number;
  timerSeconds: number;
}

/** The form's own state (prices as typed). Lifting it lets a sheet keep a half-typed item. */
export interface LotDraft {
  title: string;
  condition: string;
  description: string;
  imageUrl: string | null;
  type: LotType;
  price: string;
  qty: string;
  timer: string;
}

export interface LotFormAction {
  label: string;
  intent: string;
  variant?: 'primary' | 'secondary';
}

const TIMERS = [10, 15, 20, 30, 45, 60];
const CONDITIONS = ['Mint', 'Mint, carded', 'Sealed box', 'Near mint', 'Graded', 'Good', 'Played', 'New', 'Pre-owned'];
const TYPE_LABEL: Record<LotType, string> = { auction: 'Auction', sudden_death: 'Sudden death', buy_now: 'Buy Now' };

export const emptyDraft = (): LotDraft => ({ title: '', condition: 'Mint', description: '', imageUrl: null, type: 'auction', price: '1', qty: '1', timer: '20' });

export function draftFromLot(l: Lot): LotDraft {
  return {
    title: l.title,
    // Keep an empty condition empty: turning it into 'Mint' here would make lotPatch send a change the
    // seller never made (and a Buy Now listing with sales refuses any change but price and stock).
    condition: l.condition ?? '',
    description: l.description ?? '',
    imageUrl: l.imageUrl,
    type: l.type,
    price: paiseToInput(l.type === 'buy_now' ? l.buyNowPricePaise : l.startPricePaise),
    qty: String(l.quantity ?? 1),
    timer: String(l.timerSeconds ?? 20),
  };
}

/** Returns a user-facing problem with the draft, or null when it can be submitted. */
export function validateDraft(d: LotDraft, opts: { quantitySold?: number } = {}): string | null {
  if (d.title.trim().length < 2) return 'Add a title (at least 2 characters).';
  if (d.title.trim().length > 120) return 'Keep the title under 120 characters.';
  const paise = rupeesToPaise(d.price);
  if (paise === null || paise < 100) return d.type === 'buy_now' ? 'Buy Now price must be at least ₹1.' : 'Starting bid must be at least ₹1.';
  if (paise > MAX_PRICE_PAISE) return 'Price can be at most ₹1,00,00,000.';
  if (d.type === 'buy_now') {
    const qty = Number(d.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 500) return 'Quantity must be between 1 and 500.';
    if (opts.quantitySold && qty < opts.quantitySold) return `Quantity can’t be lower than the ${opts.quantitySold} already sold.`;
  }
  return null;
}

export function draftToInput(d: LotDraft): LotInput {
  const paise = rupeesToPaise(d.price) ?? 0;
  return {
    title: d.title.trim(),
    condition: d.condition,
    description: d.description.trim(),
    imageUrl: d.imageUrl,
    type: d.type,
    startPricePaise: d.type === 'buy_now' ? undefined : paise,
    buyNowPricePaise: d.type === 'buy_now' ? paise : undefined,
    quantity: d.type === 'buy_now' ? Number(d.qty) : 1,
    timerSeconds: Number(d.timer),
  };
}

/** Only the fields that changed, for PATCH /seller/lots/:id (the server keeps everything else). */
export function lotPatch(orig: Lot, next: LotInput): Partial<LotInput> {
  const p: Partial<LotInput> = {};
  if (next.title !== orig.title) p.title = next.title;
  if (next.condition !== (orig.condition ?? '')) p.condition = next.condition;
  if (next.description !== (orig.description ?? '')) p.description = next.description;
  if ((next.imageUrl ?? null) !== (orig.imageUrl ?? null)) p.imageUrl = next.imageUrl;
  const typeChanged = next.type !== orig.type;
  if (typeChanged) p.type = next.type;
  if (next.type === 'buy_now') {
    if (typeChanged || next.buyNowPricePaise !== orig.buyNowPricePaise) p.buyNowPricePaise = next.buyNowPricePaise;
    if (typeChanged || next.quantity !== orig.quantity) p.quantity = next.quantity;
  } else {
    if (typeChanged || next.startPricePaise !== orig.startPricePaise) p.startPricePaise = next.startPricePaise;
    if (next.timerSeconds !== orig.timerSeconds) p.timerSeconds = next.timerSeconds;
  }
  return p;
}

/**
 * Add / edit item form, used by the show editor, the Studio's quick lot and the lot edit sheet.
 * onSubmit resolves true when saved: only then are the fields cleared (create mode). On false the
 * typed title and photo stay so the seller can retry.
 */
export function LotForm({
  onSubmit,
  submitLabel = 'Add item',
  actions,
  busy,
  compact,
  category,
  initial,
  onDraftChange,
  quantitySold = 0,
  lockType,
  allowBuyNow = !compact,
  snap,
  resetOnSuccess = true,
}: {
  onSubmit: (l: LotInput, intent: string) => Promise<boolean>;
  submitLabel?: string;
  actions?: LotFormAction[];
  busy?: boolean;
  compact?: boolean;
  category?: string;
  initial?: LotDraft;
  onDraftChange?: (d: LotDraft) => void;
  quantitySold?: number;
  lockType?: boolean;
  allowBuyNow?: boolean;
  snap?: () => Promise<File | null>;
  resetOnSuccess?: boolean;
}) {
  const toast = useToast();
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [f, setF] = useState<LotDraft>(() => initial ?? emptyDraft());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const draftCb = useRef(onDraftChange);
  draftCb.current = onDraftChange;
  useEffect(() => {
    draftCb.current?.(f);
  }, [f]);

  const update = (patch: Partial<LotDraft>) => {
    setError(null);
    setF((x) => ({ ...x, ...patch }));
  };

  const onFile = async (file?: File | null) => {
    if (!file) return;
    setUploading(true);
    try {
      const url = await uploadImage(file);
      if (mounted.current) update({ imageUrl: url });
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      if (mounted.current) setUploading(false);
    }
  };

  const onSnap = async () => {
    if (!snap) return;
    const file = await snap().catch(() => null);
    if (!file) return toast({ text: 'Camera isn’t showing a picture yet. Use 📷 to pick a photo instead.', tone: 'bad' });
    await onFile(file);
  };

  const submit = async (intent: string) => {
    if (submitting || uploading) return;
    const problem = validateDraft(f, { quantitySold });
    if (problem) return setError(problem);
    setSubmitting(intent);
    let ok = false;
    try {
      ok = await onSubmit(draftToInput(f), intent);
    } catch {
      ok = false;
    }
    if (!mounted.current) return;
    setSubmitting(null);
    if (ok && resetOnSuccess) setF((x) => ({ ...x, title: '', description: '', imageUrl: null }));
  };

  const types = (['auction', 'sudden_death', 'buy_now'] as const).filter((t) => t !== 'buy_now' || allowBuyNow || f.type === 'buy_now');
  const timers = TIMERS.includes(Number(f.timer)) ? TIMERS : [...TIMERS, Number(f.timer)].sort((a, b) => a - b);
  const buttons: LotFormAction[] = actions ?? [{ label: submitLabel, intent: 'submit' }];

  return (
    <div className="space-y-3">
      <div className="flex gap-3">
        <div className="flex shrink-0 flex-col gap-1.5">
          <label className="relative flex size-20 cursor-pointer items-center justify-center overflow-hidden rounded-xl border border-dashed border-line bg-panel-2 text-2xl">
            {f.imageUrl ? <Thumb src={f.imageUrl} className="size-full" /> : uploading ? '⏳' : '📷'}
            <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden" aria-label="Item photo" onChange={(e) => onFile(e.target.files?.[0])} />
          </label>
          {f.imageUrl && (
            <button type="button" className="text-xs text-muted" onClick={() => update({ imageUrl: null })}>Remove photo</button>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <Input placeholder="Item title, e.g. '67 Camaro STH" value={f.title} maxLength={120} onChange={(e) => update({ title: e.target.value })} aria-label="Item title" />
          <Select value={f.condition} onChange={(e) => update({ condition: e.target.value })} aria-label="Condition">
            {(CONDITIONS.includes(f.condition) ? CONDITIONS : [f.condition, ...CONDITIONS]).map((c) => (
              <option key={c} value={c}>{c || 'Condition not set'}</option>
            ))}
          </Select>
        </div>
      </div>
      {snap && (
        <Button type="button" variant="secondary" size="sm" className="w-full" disabled={uploading} onClick={onSnap}>
          📸 Snap from live camera
        </Button>
      )}
      {!compact && <Input placeholder="Details (optional)" value={f.description} maxLength={1000} onChange={(e) => update({ description: e.target.value })} aria-label="Details" />}
      {lockType ? (
        <div className="rounded-xl bg-panel-2 px-3 py-2 text-xs font-bold text-muted">{TYPE_LABEL[f.type]}</div>
      ) : (
        <div className={`grid gap-2 ${types.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`}>
          {types.map((t) => (
            <button key={t} type="button" aria-pressed={f.type === t} onClick={() => update({ type: t })}
              className={`rounded-xl py-2 text-xs font-bold ${f.type === t ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}>
              {TYPE_LABEL[t]}
            </button>
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Field label={f.type === 'buy_now' ? 'Price (₹)' : 'Starting bid (₹)'}>
          <Input inputMode="decimal" value={f.price} onChange={(e) => update({ price: cleanRupeeInput(e.target.value) })} />
        </Field>
        {f.type === 'buy_now' ? (
          <Field label={quantitySold > 0 ? `Quantity (${quantitySold} sold)` : 'Quantity'}>
            <Input inputMode="numeric" value={f.qty} onChange={(e) => update({ qty: e.target.value.replace(/\D/g, '').slice(0, 3) })} />
          </Field>
        ) : (
          <Field label="Timer">
            <Select value={f.timer} onChange={(e) => update({ timer: e.target.value })}>{timers.map((s) => <option key={s} value={s}>{s}s</option>)}</Select>
          </Field>
        )}
      </div>
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
      <div className={buttons.length > 1 ? 'grid gap-2' : ''}>
        {buttons.map((a) => (
          <Button key={a.intent} type="button" className="w-full" variant={a.variant ?? 'primary'} loading={submitting === a.intent}
            disabled={!!busy || uploading || (!!submitting && submitting !== a.intent)} onClick={() => submit(a.intent)}>
            {a.label}
          </Button>
        ))}
      </div>
      {category === 'trading_cards' && !compact && <p className="text-xs text-muted">Tip: graded slabs (PSA/CGC) sell for more — put the grade in the title.</p>}
    </div>
  );
}
