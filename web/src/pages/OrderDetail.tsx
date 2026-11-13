import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Badge, Button, Card, ConfirmSheet, Empty, ErrorState, Field, Input, NEW_TAB, PageSpinner, Select, Sheet, Spinner, Textarea, Thumb, TopBar } from '../components/ui';
import { useToast } from '../components/toast';
import { ApiError, friendlyError, get, post, uploadImage } from '../lib/api';
import { ORDER_STATUS, plural, rupees, when } from '../lib/format';
import { safeHref } from '../lib/links';
import { usePolicyRules } from './legal/rules';

const STEPS = [
  { key: 'paid', label: 'Paid', at: 'paidAt' },
  { key: 'packed', label: 'Packed', at: 'packedAt' },
  { key: 'shipped', label: 'Shipped', at: 'shippedAt' },
  { key: 'delivered', label: 'Delivered', at: 'deliveredAt' },
];

export const DISPUTE_MIN_CHARS = 10;
export const DISPUTE_MAX_CHARS = 2000;

type Load = { kind: 'loading' } | { kind: 'missing' } | { kind: 'error'; error: unknown } | { kind: 'ok' };

/**
 * Evidence photo URLs on the order's dispute. The buyer API nests the latest dispute under
 * `dispute` (dispute.evidenceUrls); flat fields are read too for older payloads.
 */
export function evidenceOf(o: any): string[] {
  const list = o.dispute?.evidenceUrls ?? o.disputeEvidenceUrls ?? o.evidenceUrls;
  // Server data becomes <a href>: only in-app paths and https URLs.
  if (Array.isArray(list)) return list.flatMap((u: unknown) => safeHref(u) ?? []);
  const one = safeHref(o.dispute?.evidenceUrl ?? o.disputeEvidenceUrl);
  return one ? [one] : [];
}

/** What a resolved dispute refunded (dispute.refundPaise in the nested shape). */
export function disputeRefundOf(o: any): number {
  const v = o.dispute?.refundPaise ?? o.disputeRefundPaise;
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function OrderDetail() {
  const { id } = useParams();
  const toast = useToast();
  const [o, setO] = useState<any>(null);
  const [state, setState] = useState<Load>({ kind: 'loading' });
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [rateOpen, setRateOpen] = useState(false);
  const [confirm, setConfirm] = useState<'deliver' | 'cancel' | null>(null);
  const [busy, setBusy] = useState(false);
  const rules = usePolicyRules();

  const load = useCallback(async () => {
    try {
      setO(await get(`/orders/${id}`));
      setState({ kind: 'ok' });
    } catch (e) {
      // 403 (someone else's order) looks the same as a missing one to the buyer.
      if (e instanceof ApiError && (e.status === 404 || e.status === 403)) setState({ kind: 'missing' });
      else setState({ kind: 'error', error: e });
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (path: string, body?: unknown, msg?: string) => {
    if (busy) return false;
    setBusy(true);
    try {
      setO(await post(`/orders/${id}/${path}`, body));
      if (msg) toast({ text: msg, tone: 'good' });
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        toast({ text: 'This order was just updated. Showing the latest status.', tone: 'info' });
        load();
      } else {
        toast({ text: friendlyError(e), tone: 'bad' });
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (state.kind === 'loading') return <PageSpinner />;
  if (state.kind === 'missing') {
    return (
      <div>
        <TopBar title="Order" back="/orders" />
        <Empty icon="📦" title="Order not found" body="It may belong to another account." action={<Link to="/orders" className="font-semibold text-brand">See my orders</Link>} />
      </div>
    );
  }
  if (state.kind === 'error' || !o) {
    return (
      <div>
        <TopBar title="Order" back="/orders" />
        <ErrorState title="Couldn’t load this order" error={state.kind === 'error' ? state.error : undefined} onRetry={load} />
      </div>
    );
  }

  const reached = (k: string) => STEPS.findIndex((s) => s.key === k) <= STEPS.findIndex((s) => s.key === (o.status === 'completed' ? 'delivered' : o.status));
  const a = o.shippingAddress;
  const refunded = Math.max(0, Number(o.refundedPaise ?? 0));
  const remaining = Math.max(0, o.totalPaise - refunded);
  const evidence = evidenceOf(o);
  const disputeRefund = disputeRefundOf(o);
  const disputeNote: string | null = o.dispute?.resolutionNote ?? null;
  const late = o.slaFlagged && ['paid', 'packed'].includes(o.status);
  return (
    <div className="pb-8">
      <TopBar title={`Order #${o.id.slice(0, 8)}`} back="/orders" />
      <div className="space-y-4 p-4">
        <Card className="p-4">
          <div className={`font-bold ${ORDER_STATUS[o.status]?.tone ?? ''}`}>{ORDER_STATUS[o.status]?.label ?? o.status}</div>
          <div className="mt-1 text-sm text-muted">
            From <Link to={`/s/${o.sellerUserId}`} className="text-white underline">{o.storeName}</Link> · {o.showTitle}
          </div>
          {!['refunded', 'disputed'].includes(o.status) && (
            <div className="mt-4 flex justify-between">
              {STEPS.map((s, i) => (
                <div key={s.key} className="flex flex-1 flex-col items-center text-center">
                  <div className={`flex size-7 items-center justify-center rounded-full text-xs font-bold ${reached(s.key) ? 'bg-good text-black' : 'bg-panel-2 text-muted'}`}>{reached(s.key) ? '✓' : i + 1}</div>
                  <div className="mt-1 text-[11px] text-muted">{s.label}</div>
                </div>
              ))}
            </div>
          )}
          {o.shipBy && ['paid', 'packed'].includes(o.status) && (
            <p className={`mt-3 text-xs ${late ? 'text-bad' : 'text-muted'}`}>{late ? `Seller missed the ship-by time (${when(o.shipBy)})` : `Seller ships by ${when(o.shipBy)}`}</p>
          )}
          {o.trackingNumber && <Tracking carrier={o.carrier} number={o.trackingNumber} />}
          {o.status === 'refunded' && (
            <p className="mt-3 text-sm text-white/80">
              {rupees(refunded || o.totalPaise)} was refunded to your Boli wallet{o.cancelReason ? ` · ${o.cancelReason}` : ''}.
            </p>
          )}
        </Card>

        {o.disputeId && (
          <Card className="space-y-2 p-4 text-sm">
            <div className="font-semibold text-bad">Issue: {String(o.disputeReason ?? '').replace(/_/g, ' ')}</div>
            <div className="text-muted">
              {o.disputeStatus === 'open'
                ? 'Under review by Boli. We usually decide within 24 hours.'
                : o.disputeStatus === 'rejected'
                  ? 'Closed: Boli reviewed the evidence and did not approve a refund.'
                  : `Resolved${disputeRefund > 0 ? `: ${rupees(disputeRefund)} refunded to your wallet` : ''}.`}
            </div>
            {o.disputeStatus !== 'open' && disputeNote && <p className="whitespace-pre-line break-words text-muted">Boli’s note: {disputeNote}</p>}
            {o.disputeDetails && <p className="whitespace-pre-line break-words text-white/80">{o.disputeDetails}</p>}
            {evidence.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {evidence.map((u) => (
                  <a key={u} href={u} target="_blank" rel="noopener noreferrer" aria-label={`Open evidence photo, ${NEW_TAB}`}>
                    <Thumb src={u} title="Evidence photo" className="size-16 rounded-lg" />
                  </a>
                ))}
              </div>
            )}
            {o.disputeSellerResponse && (
              <div className="rounded-xl bg-panel-2 p-3">
                <div className="text-xs font-semibold text-muted">Seller’s response</div>
                <p className="mt-1 whitespace-pre-line break-words">{o.disputeSellerResponse}</p>
              </div>
            )}
          </Card>
        )}

        <Card className="divide-y divide-line">
          {o.items.map((it: any) => (
            <div key={it.id} className="flex items-center gap-3 p-3">
              <Thumb src={it.imageUrl} title={it.title} className="size-12 shrink-0 rounded-lg" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{it.title}</div>
                <Badge tone={it.kind === 'auction' ? 'gold' : 'default'}>{it.kind === 'auction' ? 'Won' : 'Buy Now'}</Badge>
              </div>
              <div className="shrink-0 font-semibold">{rupees(it.pricePaise)}</div>
            </div>
          ))}
          <div className="space-y-1 p-3 text-sm">
            <div className="flex justify-between text-muted"><span>Items</span><span>{rupees(o.itemsTotalPaise)}</span></div>
            <div className="flex justify-between text-muted"><span>Shipping (once per show)</span><span>{rupees(o.shippingPaise)}</span></div>
            <div className="flex justify-between pt-1 text-base font-bold"><span>Total paid</span><span>{rupees(o.totalPaise)}</span></div>
            {refunded > 0 && (
              <>
                <div className="flex justify-between text-good"><span>Refunded to wallet</span><span>{rupees(-refunded)}</span></div>
                <div className="flex justify-between font-semibold"><span>Net paid</span><span>{rupees(remaining)}</span></div>
              </>
            )}
          </div>
          <Link to={`/orders/${o.id}/receipt`} className="flex items-center gap-3 px-3 py-3 text-sm font-semibold">
            <span aria-hidden="true">🧾</span>
            <span className="min-w-0 flex-1">Order receipt</span>
            <span className="text-xs font-normal text-muted">View · print</span>
            <span className="text-muted" aria-hidden="true">›</span>
          </Link>
        </Card>

        {a && (
          <Card className="p-4 text-sm">
            <div className="mb-1 font-semibold">Delivery address</div>
            <div className="break-words text-muted">{a.name}, {a.line1}{a.line2 ? `, ${a.line2}` : ''}, {a.city}, {a.state} {a.pincode}</div>
          </Card>
        )}

        <div className="space-y-2">
          {o.status === 'shipped' && (
            <Button className="w-full" variant="good" onClick={() => setConfirm('deliver')}>
              I received my order
            </Button>
          )}
          {['delivered', 'completed'].includes(o.status) && !o.reviewRating && <Button className="w-full" onClick={() => setRateOpen(true)}>⭐ Rate the seller</Button>}
          {late && (
            <Button className="w-full" variant="danger" onClick={() => setConfirm('cancel')}>
              Seller is late · cancel & refund
            </Button>
          )}
          {/* Only an OPEN issue blocks a new one: after a rejected or resolved claim the buyer can still
              report something else (e.g. "not received" rejected, then the parcel arrives damaged). */}
          {['shipped', 'delivered'].includes(o.status) && o.disputeStatus !== 'open' && (
            <Button className="w-full" variant="secondary" onClick={() => setDisputeOpen(true)}>
              {o.disputeId ? 'Report another problem' : 'Report a problem'}
            </Button>
          )}
          <p className="text-center text-xs text-muted">🛡️ Boli buyer protection: full refund if your item doesn’t arrive or isn’t as described. Record an unboxing video and take photos for faster resolution.</p>
        </div>
      </div>

      <ConfirmSheet
        open={confirm === 'deliver'}
        title="Got your order?"
        body={
          <>
            <p>Only confirm after you’ve opened the parcel and checked every item.</p>
            <p>Boli pays the seller once the protection window ends. Something wrong later? You can still report a problem within {rules.disputeWindowHours} hours.</p>
          </>
        }
        confirmLabel="Yes, I received it"
        tone="good"
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          if (await act('confirm-delivery', undefined, 'Thanks! Enjoy your item 🎉')) setConfirm(null);
        }}
      />
      <ConfirmSheet
        open={confirm === 'cancel'}
        title="Cancel this order?"
        body={
          <>
            <p>
              This cancels <b>all {plural(o.items.length, 'item')}</b> in this order and refunds <b>{rupees(remaining)}</b> to your Boli wallet.
            </p>
            <p>You can’t undo this.</p>
          </>
        }
        confirmLabel={`Cancel & refund ${rupees(remaining)}`}
        tone="danger"
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          if (await act('cancel-late', undefined, 'Order cancelled and refunded')) setConfirm(null);
        }}
      />
      <DisputeSheet
        open={disputeOpen}
        onClose={() => setDisputeOpen(false)}
        busy={busy}
        onSubmit={async (b) => {
          if (await act('dispute', b, 'Issue raised. Our team will review within 24 hours.')) setDisputeOpen(false);
        }}
      />
      <RateSheet
        open={rateOpen}
        onClose={() => setRateOpen(false)}
        busy={busy}
        onSubmit={async (b) => {
          if (await act('review', b, 'Thanks for rating!')) setRateOpen(false);
        }}
      />
    </div>
  );
}

function Tracking({ carrier, number }: { carrier?: string; number: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(number);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked: the number is on screen to select */
    }
  };
  return (
    <div className="mt-3 flex items-center justify-between gap-2 text-sm">
      <span className="min-w-0 break-all">🚚 {carrier ? `${carrier} · ` : ''}<span className="select-all font-mono">{number}</span></span>
      <button type="button" className="shrink-0 rounded-lg bg-white/10 px-2.5 py-1 text-xs font-semibold" onClick={copy}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

interface EvidencePhoto {
  key: string;
  preview: string;
  url?: string;
  error?: string;
}

const VIDEO_LINK_RE = /^https:\/\/\S+\.\S+/i;

export function DisputeSheet({ open, onClose, onSubmit, busy }: { open: boolean; onClose: () => void; onSubmit: (b: { reason: string; details: string; evidenceUrls: string[] }) => void; busy: boolean }) {
  const toast = useToast();
  const [reason, setReason] = useState('not_as_described');
  const [details, setDetails] = useState('');
  const [video, setVideo] = useState('');
  const [photos, setPhotos] = useState<EvidencePhoto[]>([]);
  /** As many as the server accepts (and the Refunds policy promises): GET /api/platform rules, else 6. */
  const maxPhotos = usePolicyRules().raw.maxEvidencePhotos;
  const fileInput = useRef<HTMLInputElement>(null);
  const previews = useRef(new Set<string>());

  useEffect(() => {
    const set = previews.current;
    return () => {
      for (const p of set) URL.revokeObjectURL(p);
      set.clear();
    };
  }, []);

  const uploading = photos.some((p) => !p.url && !p.error);
  const n = details.trim().length;
  const videoLink = video.trim();
  const videoError = videoLink && !VIDEO_LINK_RE.test(videoLink) ? 'Paste a link that starts with https://' : undefined;
  const fullDetails = videoLink && !videoError ? `${details.trim()}\n\nUnboxing video: ${videoLink}` : details.trim();
  const tooLong = fullDetails.length > DISPUTE_MAX_CHARS;
  const canSubmit = n >= DISPUTE_MIN_CHARS && !uploading && !videoError && !tooLong && !busy;

  const addFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const room = maxPhotos - photos.length;
    const picked = [...files].slice(0, Math.max(0, room));
    if (files.length > room) toast({ text: `You can attach up to ${maxPhotos} photos`, tone: 'info' });
    const added: EvidencePhoto[] = picked.map((f, i) => {
      const preview = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(f) : '';
      if (preview) previews.current.add(preview);
      return { key: `${Date.now()}-${i}-${f.name}`, preview };
    });
    setPhotos((ps) => [...ps, ...added]);
    await Promise.all(
      picked.map(async (f, i) => {
        const key = added[i].key;
        try {
          const url = await uploadImage(f);
          setPhotos((ps) => ps.map((p) => (p.key === key ? { ...p, url } : p)));
        } catch (e) {
          setPhotos((ps) => ps.map((p) => (p.key === key ? { ...p, error: friendlyError(e) } : p)));
        }
      }),
    );
  };

  const remove = (key: string) =>
    setPhotos((ps) => {
      const gone = ps.find((p) => p.key === key);
      if (gone?.preview) {
        URL.revokeObjectURL(gone.preview);
        previews.current.delete(gone.preview);
      }
      return ps.filter((p) => p.key !== key);
    });

  const submit = () => {
    if (!canSubmit) return;
    onSubmit({ reason, details: fullDetails, evidenceUrls: photos.flatMap((p) => (p.url ? [p.url] : [])) });
  };

  return (
    <Sheet open={open} onClose={onClose} title="Report a problem">
      <div className="space-y-3">
        <Field label="What went wrong?">
          <Select value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="not_received">Item not received</option>
            <option value="not_as_described">Not as described</option>
            <option value="damaged">Arrived damaged</option>
            <option value="counterfeit">Fake / counterfeit</option>
            <option value="other">Something else</option>
          </Select>
        </Field>
        <Field
          label="Details"
          hint={n < DISPUTE_MIN_CHARS ? `${n}/${DISPUTE_MIN_CHARS} characters minimum. Say what you expected and what arrived.` : `${fullDetails.length}/${DISPUTE_MAX_CHARS}`}
          error={tooLong ? `Please shorten this to ${DISPUTE_MAX_CHARS} characters` : undefined}
        >
          <Textarea value={details} maxLength={DISPUTE_MAX_CHARS} onChange={(e) => setDetails(e.target.value)} />
        </Field>

        <div>
          <div className="mb-1.5 text-sm font-medium text-muted">Photos ({photos.length}/{maxPhotos})</div>
          <div className="flex flex-wrap gap-2">
            {photos.map((p) => (
              <div key={p.key} className="relative size-20 overflow-hidden rounded-xl border border-line bg-panel-2">
                {p.preview || p.url ? <img src={p.url ?? p.preview} alt="Evidence" className="size-full object-cover" /> : null}
                {!p.url && !p.error && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/50 text-white">
                    <Spinner small />
                  </div>
                )}
                {p.error && <div className="absolute inset-0 flex items-center justify-center bg-black/70 p-1 text-center text-[10px] text-bad">Upload failed</div>}
                <button
                  type="button"
                  aria-label="Remove photo"
                  onClick={() => remove(p.key)}
                  className="tap-44 absolute right-1 top-1 flex size-7 items-center justify-center rounded-full bg-black/70 text-xs text-white"
                >
                  ✕
                </button>
              </div>
            ))}
            {photos.length < maxPhotos && (
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                className="flex size-20 flex-col items-center justify-center rounded-xl border border-dashed border-line text-xs text-muted"
              >
                <span className="text-2xl" aria-hidden="true">📷</span>
                Add photo
              </button>
            )}
          </div>
          <input
            ref={fileInput}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/*"
            multiple
            className="hidden"
            aria-label="Add evidence photos"
            data-testid="evidence-input"
            onChange={(e) => {
              void addFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <p className="mt-1.5 text-xs text-muted">The parcel, the label and the problem up close help us decide quickly.</p>
        </div>

        <Field label="Unboxing video link (optional)" hint="Upload to Google Drive or YouTube (unlisted) and paste the link." error={videoError}>
          <Input type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="https://" value={video} onChange={(e) => setVideo(e.target.value)} aria-invalid={!!videoError} />
        </Field>

        <Button className="w-full" variant="danger" disabled={!canSubmit} loading={busy} onClick={submit}>
          {uploading ? 'Uploading photos…' : 'Submit'}
        </Button>
      </div>
    </Sheet>
  );
}

function RateSheet({ open, onClose, onSubmit, busy }: { open: boolean; onClose: () => void; onSubmit: (b: { rating: number; comment: string }) => void; busy: boolean }) {
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState('');
  return (
    <Sheet open={open} onClose={onClose} title="Rate your seller">
      <div className="mb-4 flex justify-center gap-2 text-4xl" role="group" aria-label="Rating">
        {[1, 2, 3, 4, 5].map((v) => (
          <button key={v} type="button" aria-label={`${v} star${v > 1 ? 's' : ''}`} aria-pressed={v <= rating} onClick={() => setRating(v)} className={v <= rating ? 'text-gold' : 'text-line'}>
            ★
          </button>
        ))}
      </div>
      <Textarea aria-label="Review (optional)" placeholder="How was the item and packing? (optional)" maxLength={500} value={comment} onChange={(e) => setComment(e.target.value)} />
      <Button className="mt-3 w-full" loading={busy} onClick={() => onSubmit({ rating, comment: comment.trim() })}>
        Submit rating
      </Button>
    </Sheet>
  );
}
