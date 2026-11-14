import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { LotForm } from '../../components/LotForm';
import { canRelist, LotEditSheet, RelistSheet } from '../../components/seller/LotSheets';
import { cleanRupeeInput, paiseToInput, rupeesToPaise } from '../../components/seller/money';
import { lotMeta } from '../../components/seller/RunSheet';
import { ShowRecap, recapOf } from '../../components/seller/ShowRecap';
import { ShowSummary, summaryOf } from '../../components/seller/ShowSummary';
import type { Lot, SellerShow } from '../../components/seller/types';
import { useConfirm } from '../../components/seller/useConfirm';
import { Badge, Button, Card, ErrorState, Field, Input, PageSpinner, Textarea, Thumb, TopBar } from '../../components/ui';
import { useToast } from '../../components/toast';
import { del, get, patch, post, uploadImage } from '../../lib/api';
import { istInputToDate, istInputValue, rupees, when } from '../../lib/format';

const MAX_SHIPPING_PAISE = 500_00;

interface ShowEdit {
  title: string;
  description: string;
  scheduledAt: string;
  shipping: string;
}

/** The start-time field shows and takes India time on every phone (lib/format istInputValue). */
const toLocalInput = (iso: string) => istInputValue(iso);
const editFromShow = (s: SellerShow): ShowEdit => ({
  title: s.title,
  description: s.description ?? '',
  scheduledAt: toLocalInput(s.scheduledAt),
  shipping: paiseToInput(s.shippingFeePaise),
});

/** Only the changed fields, or a user-facing problem. */
function showPatch(show: SellerShow, e: ShowEdit): { body: Record<string, unknown>; problem: string | null } {
  const body: Record<string, unknown> = {};
  const title = e.title.trim();
  if (title.length < 3 || title.length > 100) return { body, problem: 'Title must be 3-100 characters.' };
  if (title !== show.title) body.title = title;
  if (e.description.trim() !== (show.description ?? '')) body.description = e.description.trim();
  if (e.scheduledAt !== toLocalInput(show.scheduledAt)) {
    const at = istInputToDate(e.scheduledAt);
    if (!at) return { body, problem: 'Pick a start time.' };
    if (at.getTime() < Date.now() - 5 * 60_000) return { body, problem: 'The new start time is in the past.' };
    body.scheduledAt = at.toISOString();
  }
  const fee = rupeesToPaise(e.shipping);
  if (fee === null || fee > MAX_SHIPPING_PAISE) return { body, problem: 'Shipping must be between ₹0 and ₹500.' };
  if (fee !== show.shippingFeePaise) body.shippingFeePaise = fee;
  return { body, problem: null };
}

/** " · 30 watching" after a sold or passed lot (round 6); nothing for lots closed before round 6. */
function watching(l: Lot): string {
  return typeof l.viewersAtClose === 'number' ? ` · ${l.viewersAtClose} watching` : '';
}

export function ShowEditor() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const { ask, sheet: confirmSheet } = useConfirm();
  const [show, setShow] = useState<SellerShow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [edit, setEdit] = useState<ShowEdit | null>(null);
  const [editLot, setEditLot] = useState<Lot | null>(null);
  const [relistLot, setRelistLot] = useState<Lot | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await get<SellerShow>(`/seller/shows/${id}`);
      setShow(s);
      setEdit((cur) => cur ?? editFromShow(s)); // a reload (reorder, add, cover) never wipes unsaved typing
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast({ text: ok, tone: 'good' });
      return true;
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
      return false;
    } finally {
      setBusy(null);
      load();
    }
  };

  if (!show || !edit) {
    return (
      <div>
        <TopBar title="Edit show" back="/seller" />
        {error ? <ErrorState title="Couldn’t load this show" body={error} onRetry={load} /> : <PageSpinner />}
      </div>
    );
  }
  const lots = show.lots.filter((l) => l.status !== 'cancelled');
  const editable = show.status === 'scheduled';
  const lotsEditable = show.status === 'scheduled' || show.status === 'live';
  const summary = summaryOf(show);
  const recap = show.status === 'ended' ? recapOf(show) : null;
  const { body: changes, problem } = showPatch(show, edit);
  const dirty = Object.keys(changes).length > 0;

  const save = async () => {
    if (problem || !dirty || busy) return;
    setBusy('save');
    try {
      await patch(`/seller/shows/${show.id}`, changes);
      const fresh = await get<SellerShow>(`/seller/shows/${show.id}`);
      setShow(fresh);
      setEdit(editFromShow(fresh));
      toast({ text: 'Show details saved', tone: 'good' });
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(null);
    }
  };

  const move = (idx: number, dir: -1 | 1) => {
    const ids = lots.map((l) => l.id);
    const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    run('reorder', () => post(`/seller/shows/${show.id}/reorder`, { lotIds: ids }));
  };

  const askRemove = (l: Lot) =>
    ask({
      title: `Remove ${l.title}?`,
      body: 'It comes off the run sheet.',
      confirmLabel: 'Remove',
      tone: 'danger',
      run: () => run(`del-${l.id}`, () => del(`/seller/lots/${l.id}`), 'Item removed'),
    });
  const askWithdraw = (l: Lot) =>
    ask({
      title: `Withdraw ${l.title}?`,
      body: `The ${l.quantitySold} already sold stay valid. Nobody else can buy it.`,
      confirmLabel: 'Withdraw',
      tone: 'danger',
      run: () => run(`del-${l.id}`, () => del(`/seller/lots/${l.id}`), 'Listing withdrawn'),
    });
  const askCancelShow = () =>
    ask({
      title: 'Cancel this show?',
      body: 'It disappears from the home feed and can’t be restarted. People who set a reminder are told it’s cancelled.',
      confirmLabel: 'Cancel show',
      tone: 'danger',
      run: async () => {
        const ok = await run('cancel', () => post(`/seller/shows/${show.id}/cancel`), 'Show cancelled');
        if (ok) nav('/seller');
      },
    });

  return (
    <div className="pb-10">
      <TopBar title="Edit show" back="/seller" right={show.status === 'live' || show.status === 'scheduled' ? <Button size="sm" onClick={() => nav(`/seller/shows/${show.id}/studio`)}>{show.status === 'live' ? 'Studio' : 'Go to Studio'}</Button> : undefined} />
      <div className="space-y-5 p-4">
        <Card className="space-y-3 p-4">
          <div className="flex items-center justify-between">
            <Badge tone={show.status === 'live' ? 'live' : show.status === 'scheduled' ? 'gold' : 'default'}>{show.status}</Badge>
            <span className="text-sm text-muted">{when(show.scheduledAt)}</span>
          </div>
          <label className={`relative block aspect-[16/9] overflow-hidden rounded-xl ${editable ? 'cursor-pointer' : ''}`}>
            <Thumb src={show.thumbnailUrl} category={show.category} title={show.title} className="absolute inset-0 size-full" />
            {editable && <span className="absolute bottom-2 right-2 rounded-full bg-black/60 px-3 py-1 text-xs font-bold">{busy === 'cover' ? 'Uploading…' : '📷 Cover photo'}</span>}
            {editable && (
              <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden" aria-label="Cover photo" onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) run('cover', async () => patch(`/seller/shows/${show.id}`, { thumbnailUrl: await uploadImage(file) }), 'Cover updated');
              }} />
            )}
          </label>
          {editable ? (
            <>
              <Field label="Title"><Input value={edit.title} maxLength={100} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></Field>
              <Field label="Description"><Textarea value={edit.description} maxLength={1000} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Start time (IST)"><Input type="datetime-local" value={edit.scheduledAt} onChange={(e) => setEdit({ ...edit, scheduledAt: e.target.value })} /></Field>
                <Field label="Shipping per buyer (₹)"><Input inputMode="decimal" value={edit.shipping} onChange={(e) => setEdit({ ...edit, shipping: cleanRupeeInput(e.target.value) })} /></Field>
              </div>
              {problem && <p className="text-sm text-bad">{problem}</p>}
              {dirty && !problem && <p className="text-xs text-gold">Unsaved changes</p>}
              <div className="flex gap-2">
                <Button variant="secondary" className="flex-1" loading={busy === 'save'} disabled={!dirty || !!problem} onClick={save}>Save details</Button>
                <Button variant="ghost" className="text-bad" disabled={!!busy} onClick={askCancelShow}>Cancel show</Button>
              </div>
            </>
          ) : (
            <div>
              <div className="font-bold">{show.title}</div>
              <div className="text-sm text-muted">Shipping {rupees(show.shippingFeePaise)} per buyer</div>
            </div>
          )}
          <Link to={`/show/${show.id}`} className="block text-center text-sm text-brand">View as buyer ›</Link>
        </Card>

        {recap && <ShowRecap recap={recap} />}
        {summary && show.status !== 'scheduled' && <ShowSummary summary={summary} />}

        <div>
          <h2 className="mb-2 text-lg font-bold">Run sheet ({lots.length} items)</h2>
          <div className="space-y-2">
            {lots.map((l, i) => {
              const pendingFresh = l.status === 'pending' && l.quantitySold === 0;
              const liveBuyNow = l.type === 'buy_now' && l.quantitySold > 0 && !['withdrawn', 'cancelled'].includes(l.status);
              return (
                <div key={l.id} className="flex items-center gap-2.5 rounded-xl border border-line bg-panel p-2.5">
                  <Thumb src={l.imageUrl} title={l.title} category={show.category} className="size-12 shrink-0 rounded-lg" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold">{i + 1}. {l.title}</div>
                    <div className="truncate text-xs text-muted">{lotMeta(l)}</div>
                    {l.status === 'sold' && <div className="truncate text-xs font-bold text-gold">Sold {rupees(l.finalPricePaise)}{l.winnerHandle ? ` to @${l.winnerHandle}` : ''}{watching(l)}</div>}
                    {l.status === 'unsold' && <div className="text-xs text-muted">Passed (no bids){watching(l)}</div>}
                    {l.status === 'withdrawn' && <div className="text-xs text-muted">Withdrawn after {l.quantitySold} sold</div>}
                    {l.relistedFrom && l.status === 'pending' && <div className="text-xs text-muted">Relisted</div>}
                  </div>
                  {lotsEditable && pendingFresh && (
                    <>
                      <div className="flex flex-col">
                        <button type="button" onClick={() => move(i, -1)} disabled={!!busy || i === 0} className="px-1.5 text-xs text-muted disabled:opacity-30" aria-label={`Move ${l.title} up`}>▲</button>
                        <button type="button" onClick={() => move(i, 1)} disabled={!!busy || i === lots.length - 1} className="px-1.5 text-xs text-muted disabled:opacity-30" aria-label={`Move ${l.title} down`}>▼</button>
                      </div>
                      <button type="button" className="flex size-9 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Edit ${l.title}`} onClick={() => setEditLot(l)}>✎</button>
                      <button type="button" className="flex size-9 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Remove ${l.title}`} onClick={() => askRemove(l)}>✕</button>
                    </>
                  )}
                  {lotsEditable && liveBuyNow && (
                    <>
                      <button type="button" className="flex size-9 items-center justify-center rounded-lg text-muted hover:bg-white/5" aria-label={`Edit ${l.title}`} onClick={() => setEditLot(l)}>✎</button>
                      <Button size="sm" variant="secondary" onClick={() => askWithdraw(l)}>Withdraw</Button>
                    </>
                  )}
                  {canRelist(l, show.status) && (
                    <Button size="sm" variant="secondary" onClick={() => setRelistLot(l)}>↻ Relist</Button>
                  )}
                </div>
              );
            })}
            {lots.length === 0 && <p className="text-sm text-muted">No items yet. Add the first one below.</p>}
          </div>
        </div>

        {lotsEditable && (
          <Card className="p-4">
            <h3 className="mb-3 font-bold">Add item</h3>
            <LotForm busy={busy === 'add'} category={show.category} onSubmit={(l) => run('add', () => post(`/seller/shows/${show.id}/lots`, l), 'Item added')} />
          </Card>
        )}
      </div>
      <LotEditSheet lot={editLot} category={show.category} onClose={() => setEditLot(null)} onSaved={load} />
      <RelistSheet lot={relistLot} showStatus={show.status} onClose={() => setRelistLot(null)} onDone={load} />
      {confirmSheet}
    </div>
  );
}
