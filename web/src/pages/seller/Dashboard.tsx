import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { BankDetails, type BankInfo } from '../../components/seller/BankDetails';
import { LegalNameBanner } from '../../components/seller/LegalName';
import { bpsPercent, DEFAULT_RULES } from '../legal/rules';
import { cleanRupeeInput, paiseToInput, rupeesToPaise } from '../../components/seller/money';
import { Statements } from '../../components/seller/Statements';
import { Badge, Button, Card, Empty, ErrorState, Field, Input, LiveBadge, PageSpinner, Select, Sheet, Textarea, TopBar } from '../../components/ui';
import { useToast } from '../../components/toast';
import { get, post } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { usePlatform } from '../../lib/platform';
import { CATEGORIES, istInputToDate, istInputValue, nextIstAt, rupees, when } from '../../lib/format';

const MAX_SHIPPING_PAISE = 500_00;

interface SellerMe extends BankInfo {
  status: 'none' | 'pending' | 'approved' | 'rejected' | 'suspended';
  storeName: string;
  /** null: applied before legal names were asked (round 3); the banner asks for it. Absent from older servers. */
  legalName?: string | null;
  category: string;
  founding: boolean;
  commissionBps: number;
  reviewNote?: string | null;
  suspendedReason?: string | null;
  toShip: number;
  disputes: number;
  inEscrow: number;
  inEscrowNet?: number | null;
  payable: number;
  shippingFeePaise?: number | null;
  /** The seller's own default, or the platform's (config SHIPPING_FEE_PAISE) when they have none. */
  defaultShippingFeePaise?: number | null;
  /** After a kill switch the seller can't go live until then (unless an admin clears it). */
  liveBlockedUntil?: string | null;
  payouts?: { id: string; createdAt: string; reference: string; amountPaise: number }[];
  /** The rates the server settles with (GET /seller/me). */
  fees?: { commissionBps?: number; gstOnCommissionBps?: number; tdsBps?: number } | null;
}

interface ShowRow {
  id: string;
  title: string;
  status: 'scheduled' | 'live' | 'ended' | 'cancelled';
  scheduledAt: string;
  lotCount: number;
  gmv: number;
  /** Round 6: the most people watching at once (ended shows). */
  peakViewers?: number;
}

export function SellerDashboard() {
  const { me: authMe, refresh } = useAuth();
  const [me, setMe] = useState<SellerMe | null>(null);
  const [shows, setShows] = useState<ShowRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  // The app-wide seller status (used by route guards) can be stale after an approval or suspension
  // that happened while this tab was open; refresh it whenever the seller API says otherwise.
  const authStatus = useRef(authMe?.sellerStatus ?? null);
  authStatus.current = authMe?.sellerStatus ?? null;

  const load = useCallback(async () => {
    try {
      const m = await get<SellerMe>('/seller/me');
      setMe(m);
      setError(null);
      const status = m.status === 'none' ? null : m.status;
      if (status !== authStatus.current) await refresh().catch(() => null);
      if (m.status === 'approved') setShows(await get<ShowRow[]>('/seller/shows'));
    } catch (e: any) {
      setError(e.message);
    }
  }, [refresh]);
  useEffect(() => {
    load();
  }, [load]);

  if (!me) return error ? <><TopBar title="Seller" back /><ErrorState title="Couldn’t load your store" body={error} onRetry={load} /></> : <PageSpinner />;
  if (me.status === 'none' || me.status === 'rejected') {
    return (
      <div>
        <TopBar title="Seller" back />
        <Empty icon="🎥" title={me.status === 'rejected' ? 'Application not approved' : 'Start selling live'} body={me.reviewNote ?? 'Apply in 3 minutes. Founding sellers pay 0% commission.'}
          action={<Link to="/seller/apply" className="rounded-xl bg-brand px-5 py-3 font-bold">{me.status === 'rejected' ? 'Apply again' : 'Apply now'}</Link>} />
      </div>
    );
  }
  if (me.status === 'pending') {
    return (
      <div>
        <TopBar title="Seller" back />
        <Empty icon="⏳" title="Application under review" body="We’ll notify you once approved (usually within 24 hours)." />
      </div>
    );
  }
  if (me.status === 'suspended') {
    return (
      <div>
        <TopBar title={me.storeName} pageTitle="Seller dashboard" back />
        <div className="space-y-4 p-4">
          <Card className="space-y-2 border-bad/50 p-4">
            <div className="font-bold text-bad">⛔ Store suspended</div>
            <p className="text-sm text-muted">{me.suspendedReason ? `Reason: ${me.suspendedReason}` : 'Your store can’t host shows right now.'} <SupportContact /></p>
            <p className="text-sm">You still need to ship paid orders, and your earnings stay safe.</p>
          </Card>
          {me.legalName === null && <LegalNameBanner onSaved={load} />}
          <div className="grid grid-cols-2 gap-2">
            <Stat label="To ship" value={me.toShip} to="/seller/orders" highlight={me.toShip > 0} />
            <Stat label="Open disputes" value={me.disputes} to="/seller/orders?tab=disputed" highlight={me.disputes > 0} />
          </div>
          <Link to="/seller/orders" className="block rounded-xl border border-line bg-panel px-4 py-3 font-semibold">📦 Orders & shipping ›</Link>
          <BankDetails bank={me} onChanged={load} />
          <StatementsLink />
          <Statements />
        </div>
      </div>
    );
  }

  const live = shows.filter((s) => s.status === 'live');
  const upcoming = shows.filter((s) => s.status === 'scheduled').sort((a, b) => +new Date(a.scheduledAt) - +new Date(b.scheduledAt));
  // Cancelled shows stay listed (with their status) so a seller can still find them.
  const past = shows.filter((s) => s.status === 'ended' || s.status === 'cancelled').sort((a, b) => +new Date(b.scheduledAt) - +new Date(a.scheduledAt));
  const escrowNet = typeof me.inEscrowNet === 'number' ? me.inEscrowNet : null;
  return (
    <div>
      <TopBar title={me.storeName} pageTitle="Seller dashboard" right={<Button size="sm" onClick={() => setCreateOpen(true)}>+ New show</Button>} />
      <div className="space-y-5 p-4">
        {me.legalName === null && <LegalNameBanner onSaved={load} />}
        {me.founding && <div className="rounded-xl bg-brand-soft px-3 py-2 text-sm">⭐ Founding seller · {me.commissionBps / 100}% commission</div>}
        {me.liveBlockedUntil && new Date(me.liveBlockedUntil).getTime() > Date.now() && (
          <div role="status" className="rounded-xl bg-bad/10 px-3 py-2 text-sm text-bad">
            Boli stopped one of your shows. You can go live again after {when(me.liveBlockedUntil)}, or sooner if support clears it.
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Stat label="To ship" value={me.toShip} to="/seller/orders" highlight={me.toShip > 0} />
          <Stat label="Open disputes" value={me.disputes} to="/seller/orders?tab=disputed" highlight={me.disputes > 0} />
          <Stat
            label={escrowNet !== null ? 'In escrow (after fees)' : 'In escrow'}
            value={rupees(escrowNet ?? me.inEscrow)}
            sub={escrowNet !== null ? `${rupees(me.inEscrow)} before fees` : 'before fees'}
          />
          <Stat label="Ready for payout" value={rupees(me.payable)} sub="after fees" />
        </div>
        <p className="text-xs text-muted">
          Fees when an order completes: {me.commissionBps / 100}% commission on item value, {bpsPercent(me.fees?.gstOnCommissionBps ?? DEFAULT_RULES.gstOnCommissionBps)} GST
          on that commission, and {bpsPercent(me.fees?.tdsBps ?? DEFAULT_RULES.tdsBps)} TDS. Shipping is passed to you.
        </p>
        <Link to="/seller/orders" className="block rounded-xl border border-line bg-panel px-4 py-3 font-semibold">📦 Orders & shipping ›</Link>

        {live.length > 0 && <Section title="Live now" shows={live} />}
        <Section title="Upcoming" shows={upcoming} empty="No shows scheduled. Create one: evenings 7-11 pm work best." />
        {past.length > 0 && <Section title="Past shows" shows={past} />}

        <BankDetails bank={me} onChanged={load} />
        <StatementsLink />
        <Statements />

        {(me.payouts?.length ?? 0) > 0 && (
          <div>
            <h3 className="mb-2 font-bold">Payouts</h3>
            <Card className="divide-y divide-line">
              {me.payouts!.map((p) => (
                <div key={p.id} className="flex justify-between gap-3 px-4 py-3 text-sm">
                  <span className="min-w-0 truncate">{when(p.createdAt)} · {p.reference}</span>
                  <span className="shrink-0 font-bold">{rupees(p.amountPaise)}</span>
                </div>
              ))}
            </Card>
          </div>
        )}
      </div>
      <CreateShowSheet
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        defaultCategory={me.category}
        defaultShippingPaise={me.defaultShippingFeePaise ?? me.shippingFeePaise ?? null}
      />
    </div>
  );
}

/** "Write to support@… for help": the configured support address (GET /api/platform), else the Contact page. */
function SupportContact() {
  const { platform } = usePlatform();
  const email = platform.supportEmail;
  return email ? (
    <>
      Write to{' '}
      <a href={`mailto:${email}?subject=${encodeURIComponent('Store suspended')}`} className="font-semibold text-white underline">
        {email}
      </a>{' '}
      for help.
    </>
  ) : (
    <>
      <Link to="/contact" className="font-semibold text-white underline">
        Contact Boli support
      </Link>{' '}
      for help.
    </>
  );
}

/** The printable monthly statement with the tax invoice for Boli's fees (/seller/statements). */
function StatementsLink() {
  return (
    <Link to="/seller/statements" className="flex items-center gap-3 rounded-xl border border-line bg-panel px-4 py-3">
      <span aria-hidden="true">🧾</span>
      <span className="min-w-0 flex-1">
        <span className="block font-semibold">Monthly statements</span>
        <span className="block text-xs text-muted">Printable, with the tax invoice for Boli’s fees</span>
      </span>
      <span className="text-muted" aria-hidden="true">›</span>
    </Link>
  );
}

function Stat({ label, value, sub, to, highlight }: { label: string; value: ReactNode; sub?: string; to?: string; highlight?: boolean }) {
  const inner = (
    <Card className={`h-full p-3.5 ${highlight ? 'border-brand' : ''}`}>
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-xl font-black">{value}</div>
      {sub && <div className="text-[11px] text-muted">{sub}</div>}
    </Card>
  );
  return to ? <Link to={to}>{inner}</Link> : inner;
}

function Section({ title, shows, empty }: { title: string; shows: ShowRow[]; empty?: string }) {
  return (
    <div>
      <h3 className="mb-2 font-bold">{title}</h3>
      {shows.length === 0 ? <p className="text-sm text-muted">{empty}</p> : (
        <div className="space-y-2">
          {shows.map((s) => (
            <Link key={s.id} to={s.status === 'live' ? `/seller/shows/${s.id}/studio` : `/seller/shows/${s.id}`} className="flex items-center gap-3 rounded-xl border border-line bg-panel p-3">
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold">{s.title}</div>
                <div className="truncate text-xs text-muted">{when(s.scheduledAt)} · {s.lotCount} items{s.gmv ? ` · ${rupees(s.gmv)} sold` : ''}{s.status === 'ended' && s.peakViewers ? ` · ${s.peakViewers} peak viewers` : ''}</div>
              </div>
              {s.status === 'live' ? <LiveBadge /> : s.status === 'scheduled' ? <Badge tone="gold">Scheduled</Badge> : s.status === 'cancelled' ? <Badge tone="bad">Cancelled</Badge> : <Badge>Ended</Badge>}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * New show. The shipping field starts at the seller's default (or the platform's); it is only sent
 * when the seller changes it, so the server applies its current default otherwise.
 */
function CreateShowSheet({ open, onClose, defaultCategory, defaultShippingPaise }: { open: boolean; onClose: () => void; defaultCategory: string; defaultShippingPaise: number | null }) {
  const nav = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  // Start times are typed in India time on every phone (9 pm IST tonight by default), like every time shown.
  const [f, setF] = useState(() => ({
    title: '',
    description: '',
    category: defaultCategory,
    scheduledAt: istInputValue(nextIstAt(21)),
    shipping: defaultShippingPaise !== null ? paiseToInput(defaultShippingPaise) : '',
  }));
  const [shippingTouched, setShippingTouched] = useState(false);
  const shippingBlank = f.shipping.trim() === '';
  const shippingPaise = shippingBlank ? null : rupeesToPaise(f.shipping);
  const start = istInputToDate(f.scheduledAt);
  const problem =
    f.title.trim().length < 3 ? 'Add a title (at least 3 characters).'
      : !start ? 'Pick a start time.'
        : start.getTime() < Date.now() - 5 * 60_000 ? 'The start time is in the past.'
          : !shippingBlank && (shippingPaise === null || shippingPaise > MAX_SHIPPING_PAISE) ? 'Shipping must be between ₹0 and ₹500.'
            : null;

  const create = async () => {
    if (problem || busy || !start) return;
    setBusy(true);
    try {
      const r = await post<{ id: string }>('/seller/shows', {
        title: f.title.trim(),
        description: f.description.trim(),
        category: f.category,
        scheduledAt: start.toISOString(),
        ...(shippingTouched && shippingPaise !== null ? { shippingFeePaise: shippingPaise } : {}),
      });
      nav(`/seller/shows/${r.id}`);
    } catch (e: any) {
      toast({ text: e.message, tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet open={open} onClose={onClose} title="New show">
      <div className="space-y-3">
        <Field label="Title"><Input value={f.title} maxLength={100} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Treasure Hunt Tuesday 🔥" /></Field>
        <Field label="Category">
          <Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.emoji} {c.label}</option>)}</Select>
        </Field>
        <Field label="Start time (IST)" hint={start ? `Starts ${when(start)}` : undefined}><Input type="datetime-local" value={f.scheduledAt} onChange={(e) => setF({ ...f, scheduledAt: e.target.value })} /></Field>
        <Field label="Shipping per buyer (₹)" hint="Charged once per buyer for the whole show. ₹0 = free shipping.">
          <Input
            inputMode="decimal"
            value={f.shipping}
            placeholder="Boli’s standard rate"
            onChange={(e) => {
              setShippingTouched(true);
              setF({ ...f, shipping: cleanRupeeInput(e.target.value) });
            }}
          />
        </Field>
        <Field label="Description (optional)"><Textarea value={f.description} maxLength={1000} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        {problem && f.title && <p className="text-sm text-bad">{problem}</p>}
        <Button className="w-full" loading={busy} disabled={!!problem} onClick={create}>Create & add items</Button>
      </div>
    </Sheet>
  );
}
