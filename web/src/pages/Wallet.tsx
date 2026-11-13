import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Badge, Button, Card, ConfirmSheet, ErrorState, Field, Input, PageSpinner, Sheet, TopBar } from '../components/ui';
import { useToast } from '../components/toast';
import { ApiError, friendlyError, get, post } from '../lib/api';
import { useAuth, type Me } from '../lib/auth';
import { bidRoom, cleanRupeesTyping, ledgerLabel, parseRupees, rupees, rupeesInput, rupeesSigned, timeAgo, UPI_ID_RE, when } from '../lib/format';
import { safeInternalPath } from '../lib/links';
import { DEFAULT_RULES, usePolicyRules } from './legal/rules';
import { suggestTopUpRupees, TOPUP_MAX_PAISE, TOPUP_MIN_PAISE, useTopUp } from '../lib/topup';

interface WalletData {
  balance: number;
  held: number;
  available: number;
  provider: 'razorpay' | 'dev';
  holds: WalletHold[];
  history: WalletHistoryRow[];
  /** What may leave the wallet now (top-ups cool for 7 days first). Absent from older servers. */
  withdrawablePaise?: number | null;
  /** Recent top-up money still cooling. */
  coolingPaise?: number | null;
  /** When the oldest cooling top-up becomes withdrawable (ISO), or null. */
  nextReleaseAt?: string | null;
}

export interface WalletHold {
  lotId: string;
  title: string;
  amountPaise: number;
  shippingPaise?: number | null;
  bidPaise?: number | null;
  showId?: string;
  showTitle?: string | null;
}

export interface WalletHistoryRow {
  amountPaise: number;
  createdAt: string;
  kind: string;
  refType?: string | null;
  refId?: string | null;
  memo?: string | null;
  showTitle?: string | null;
  storeName?: string | null;
  /** The order's (first) item, when the server sends it. */
  itemTitle?: string | null;
  firstTitle?: string | null;
}

export interface Withdrawal {
  id: string;
  amountPaise: number;
  upiId: string;
  status: 'pending' | 'paid' | 'rejected' | 'cancelled' | string;
  reference?: string | null;
  note?: string | null;
  createdAt: string;
  resolvedAt?: string | null;
}

/**
 * Server defaults (MIN_WITHDRAWAL_PAISE; a smaller balance can still be withdrawn in full) and the per-request maximum
 * (MAX_WITHDRAWAL_PAISE, the usual per-transaction UPI limit). The sheet uses the enforced values from GET /api/platform
 * `rules` when the server sends them.
 */
export const WITHDRAW_MIN_PAISE = DEFAULT_RULES.minWithdrawalPaise;
export const WITHDRAW_MAX_PAISE = DEFAULT_RULES.maxWithdrawalPaise;
const UPI_KEY = 'boli.lastUpi';

function rememberedUpi() {
  try {
    return localStorage.getItem(UPI_KEY) ?? '';
  } catch {
    return '';
  }
}
function rememberUpi(v: string) {
  try {
    localStorage.setItem(UPI_KEY, v);
  } catch {
    /* private mode */
  }
}

/**
 * The bid and shipping parts of a hold, when the API tells us. ship 0 means shipping is already paid
 * (an order from that show exists), so the whole hold is the bid.
 */
export function holdParts(h: WalletHold): { bid: number; ship: number } | null {
  const ship = h.shippingPaise ?? (h.bidPaise != null ? h.amountPaise - h.bidPaise : null);
  if (ship == null || ship < 0 || ship >= h.amountPaise) return null;
  return { bid: h.amountPaise - ship, ship };
}

/** "'67 Camaro · Treasure Hunt Tuesday": what a wallet line was for. */
export function historyContext(h: WalletHistoryRow): string | null {
  const item = h.itemTitle ?? h.firstTitle ?? null;
  const parts = [item, h.showTitle, h.storeName].filter((x): x is string => !!x && x.trim().length > 0);
  if (parts.length) return parts.join(' · ');
  return h.kind === 'refund' && h.memo ? h.memo : null;
}

export function WalletPage() {
  const [params] = useSearchParams();
  const need = Math.max(0, Math.round(Number(params.get('need')) || 0));
  const back = safeInternalPath(params.get('back'));
  const { me, wallet, refresh, refreshWallet } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const [data, setData] = useState<WalletData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [withdrawals, setWithdrawals] = useState<Withdrawal[] | null>(null);
  const [withdrawalsError, setWithdrawalsError] = useState<unknown>(null);
  const [amount, setAmount] = useState('1000');
  const amountTouched = useRef(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [cancelling, setCancelling] = useState<Withdrawal | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await get<WalletData>('/wallet');
      setData(d);
      setError(null);
      // Pre-fill what is actually missing for the bid (not the bid's full price), in the same render.
      if (need && !amountTouched.current) setAmount(String(suggestTopUpRupees(need, d.available)));
    } catch (e) {
      setError(e);
    }
  }, [need]);
  const loadWithdrawals = useCallback(async () => {
    try {
      const r = await get<Withdrawal[] | { items: Withdrawal[] }>('/wallet/withdrawals');
      setWithdrawals(Array.isArray(r) ? r : (r?.items ?? []));
      setWithdrawalsError(null);
    } catch (e) {
      setWithdrawalsError(e);
    }
  }, []);
  useEffect(() => {
    load();
    loadWithdrawals();
  }, [load, loadWithdrawals]);

  // The shared wallet summary changes on socket events (won, outbid, refund, payout): reload the details.
  useEffect(() => {
    if (!wallet || !data) return;
    if (wallet.balance !== data.balance || wallet.held !== data.held) {
      load();
      loadWithdrawals();
    }
  }, [wallet?.balance, wallet?.held]); // eslint-disable-line react-hooks/exhaustive-deps

  // The bid limit's "in use" figure moves with holds and orders: re-read /me when they change here.
  const heldNow = data?.held;
  useEffect(() => {
    if (heldNow !== undefined) void refresh();
  }, [heldNow, refresh]);

  const shortfall = data ? Math.max(0, need - Math.max(0, data.available)) : 0;

  const { topUp, busy, confirming } = useTopUp({
    onCredited: async () => {
      await Promise.all([load(), loadWithdrawals()]);
      if (back) nav(back);
    },
  });

  if (!data) {
    return (
      <div>
        <TopBar title="Wallet" back />
        {error ? <ErrorState title="Couldn’t load your wallet" error={error} onRetry={load} /> : <PageSpinner />}
      </div>
    );
  }

  const amountPaise = /^\d{1,7}$/.test(amount) ? Number(amount) * 100 : NaN;
  const amountError = !amount
    ? 'Enter an amount'
    : !Number.isFinite(amountPaise) || amountPaise < TOPUP_MIN_PAISE
      ? 'Minimum ₹100'
      : amountPaise > TOPUP_MAX_PAISE
        ? 'Maximum ₹1,00,000 at a time'
        : undefined;
  const pendingOut = (withdrawals ?? []).filter((w) => w.status === 'pending').reduce((s, w) => s + w.amountPaise, 0);

  return (
    <div>
      <TopBar title="Wallet" back={back ?? true} />
      <div className="space-y-5 px-4 py-4">
        <Card className="bg-gradient-to-br from-brand/30 to-panel p-5">
          <div className="text-sm text-white/70">Available to bid</div>
          <div className="mt-1 break-words text-4xl font-black">{rupees(data.available)}</div>
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-white/70">
            <span>Balance {rupees(data.balance)}</span>
            {data.held > 0 && <span>Held in bids {rupees(data.held)}</span>}
            {pendingOut > 0 && <span>{rupees(pendingOut)} on the way to your UPI</span>}
            {typeof data.withdrawablePaise === 'number' && (data.coolingPaise ?? 0) > 0 && <span>{rupees(Math.max(0, data.withdrawablePaise))} can be withdrawn now</span>}
          </div>
          <Button size="sm" variant="secondary" className="mt-4" disabled={data.available <= 0} onClick={() => setWithdrawOpen(true)}>
            🏦 Withdraw to UPI
          </Button>
        </Card>

        {data.holds.length > 0 && (
          <Card className="p-4 text-sm">
            <div className="mb-1 font-semibold">Money reserved while you’re the top bidder</div>
            <p className="mb-2 text-xs text-muted">Released straight away if someone outbids you. Shipping is reserved once per show.</p>
            {data.holds.map((h) => {
              const parts = holdParts(h);
              const title = <span className="block truncate">{h.title}</span>;
              return (
                <div key={h.lotId} className="flex items-start justify-between gap-3 py-1.5 text-muted">
                  <div className="min-w-0">
                    {h.showId ? <Link to={`/show/${h.showId}`} className="underline-offset-2 hover:underline">{title}</Link> : title}
                    {h.showTitle && <span className="block truncate text-xs">{h.showTitle}</span>}
                    {parts && (
                      <span className="block text-xs">
                        {parts.ship > 0 ? `${rupees(parts.bid)} bid + ${rupees(parts.ship)} shipping` : `${rupees(parts.bid)} bid · shipping already paid`}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 font-semibold text-white">{rupees(h.amountPaise)}</span>
                </div>
              );
            })}
          </Card>
        )}

        <BidLimitCard me={me} />

        <Card className="space-y-3 p-4">
          <div className="font-semibold">Add money</div>
          {shortfall > 0 && <p className="text-sm text-gold">You need at least {rupees(shortfall)} more for that bid.</p>}
          <div className="grid grid-cols-4 gap-2">
            {[500, 1000, 2000, 5000].map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={amount === String(v)}
                onClick={() => {
                  amountTouched.current = true;
                  setAmount(String(v));
                }}
                className={`min-w-0 rounded-xl py-2.5 text-sm font-bold ${amount === String(v) ? 'bg-white text-black' : 'bg-panel-2'}`}
              >
                ₹{v.toLocaleString('en-IN')}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xl font-bold" aria-hidden="true">₹</span>
            <Input
              inputMode="numeric"
              aria-label="Amount to add in rupees"
              aria-invalid={!!amountError}
              value={amount}
              onChange={(e) => {
                amountTouched.current = true;
                setAmount(e.target.value.replace(/\D/g, '').slice(0, 7));
              }}
            />
          </div>
          {amountError && amount !== '' && <p className="text-xs text-bad">{amountError}</p>}
          <Button className="w-full" size="lg" loading={busy} disabled={!!amountError} onClick={() => topUp(amountPaise)}>
            {confirming ? 'Confirming payment…' : `Add ${Number.isFinite(amountPaise) ? rupees(amountPaise) : '₹0'} via UPI`}
          </Button>
          <p className="text-xs text-muted">
            {data.provider === 'dev' ? 'Dev mode: money is added instantly (no real payment).' : 'Secured by Razorpay. UPI, cards and netbanking supported.'} Minimum ₹100.
          </p>
        </Card>

        <WithdrawalsList withdrawals={withdrawals} error={withdrawalsError} onRetry={loadWithdrawals} onCancel={setCancelling} />

        <div>
          <h3 className="mb-2 font-bold">History</h3>
          {data.history.length === 0 ? (
            <p className="text-sm text-muted">No transactions yet.</p>
          ) : (
            <div className="divide-y divide-line rounded-2xl border border-line bg-panel">
              {data.history.map((h, i) => {
                const sub = historyContext(h);
                const inner = (
                  <>
                    <div className="min-w-0">
                      <div className="font-medium">{ledgerLabel(h.kind)}</div>
                      <div className="truncate text-xs text-muted">
                        {sub ? `${sub} · ` : ''}
                        {timeAgo(h.createdAt)}
                      </div>
                    </div>
                    <div className={`shrink-0 font-bold ${h.amountPaise > 0 ? 'text-good' : ''}`}>{rupeesSigned(h.amountPaise)}</div>
                  </>
                );
                const cls = 'flex items-center justify-between gap-3 px-4 py-3 text-sm';
                return h.refType === 'order' && h.refId ? (
                  <Link key={i} to={`/orders/${h.refId}`} className={cls}>
                    {inner}
                  </Link>
                ) : (
                  <div key={i} className={cls}>
                    {inner}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <WithdrawSheet
        open={withdrawOpen}
        available={data.available}
        withdrawable={data.withdrawablePaise}
        coolingPaise={data.coolingPaise}
        nextReleaseAt={data.nextReleaseAt}
        onClose={() => setWithdrawOpen(false)}
        onDone={async (paise, upiId) => {
          setWithdrawOpen(false);
          toast({ text: `Withdrawal of ${rupees(paise)} to ${upiId} requested`, tone: 'good' });
          await Promise.all([load(), loadWithdrawals(), refreshWallet()]);
        }}
      />
      <ConfirmSheet
        open={!!cancelling}
        title="Cancel this withdrawal?"
        body={cancelling ? <p>{rupees(cancelling.amountPaise)} goes back to your Boli wallet straight away.</p> : null}
        confirmLabel="Cancel withdrawal"
        cancelLabel="Keep it"
        tone="danger"
        onClose={() => setCancelling(null)}
        onConfirm={async () => {
          if (!cancelling) return;
          try {
            await post(`/wallet/withdrawals/${cancelling.id}/cancel`);
            toast({ text: `${rupees(cancelling.amountPaise)} is back in your wallet`, tone: 'good' });
          } catch (e) {
            // 409: ops paid or rejected it a moment ago; the refreshed list shows what happened.
            toast({ text: e instanceof ApiError && e.status === 409 ? e.message : friendlyError(e), tone: 'bad' });
          }
          setCancelling(null);
          await Promise.all([load(), loadWithdrawals(), refreshWallet()]);
        }}
      />
    </div>
  );
}

/**
 * The exposure limit: how much can be tied up in open bids and unshipped orders at once. Money still
 * has to be in the wallet to bid; this is a separate safety limit that rises with delivered orders.
 */
export function BidLimitCard({ me }: { me: Pick<Me, 'bidLimitPaise' | 'exposurePaise'> | null }) {
  const room = bidRoom(me);
  // The limits the server enforces (env-configurable, GET /api/platform rules), not the bundled defaults.
  const rules = usePolicyRules().raw;
  if (!room) return null;
  const full = room.left <= 0;
  return (
    <Card className="space-y-2 p-4 text-sm">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-semibold">Bid limit</span>
        <span className="font-bold">{rupees(room.limit)}</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-white/10" role="meter" aria-label="Bid limit used" aria-valuemin={0} aria-valuemax={room.limit} aria-valuenow={room.used}>
        <div className={`h-full rounded-full ${full ? 'bg-bad' : room.pct >= 80 ? 'bg-gold' : 'bg-good'}`} style={{ width: `${room.pct}%` }} />
      </div>
      <p className={full ? 'text-bad' : 'text-muted'}>
        {room.used > 0 && <span className="block">{rupees(room.used)} in open bids and unshipped orders.</span>}
        {full ? 'You’ve reached your limit. It frees up as orders are delivered or bids are released.' : `You can bid up to ${rupees(room.left)} more.`}
      </p>
      <p className="text-xs text-muted">
        {room.limit === rules.defaultBidLimitPaise && rules.trustedBidLimitPaise > rules.defaultBidLimitPaise
          ? `It rises to ${rupees(rules.trustedBidLimitPaise)} after ${rules.trustedAfterOrders} of your orders are delivered. `
          : ''}
        Bids still need money in your wallet; it only leaves when you win.
      </p>
    </Card>
  );
}

const WITHDRAWAL_STATUS: Record<string, { label: string; tone: 'gold' | 'good' | 'default' }> = {
  pending: { label: 'Processing', tone: 'gold' },
  paid: { label: 'Sent', tone: 'good' },
  rejected: { label: 'Returned to wallet', tone: 'default' },
  cancelled: { label: 'Cancelled', tone: 'default' },
};

function WithdrawalsList({
  withdrawals,
  error,
  onRetry,
  onCancel,
}: {
  withdrawals: Withdrawal[] | null;
  error: unknown;
  onRetry: () => unknown;
  onCancel: (w: Withdrawal) => void;
}) {
  if (!withdrawals) return error ? <ErrorState compact title="Couldn’t load your withdrawals" onRetry={onRetry} /> : null;
  if (withdrawals.length === 0) return null;
  return (
    <div>
      <h3 className="mb-2 font-bold">Withdrawals</h3>
      <div className="divide-y divide-line rounded-2xl border border-line bg-panel">
        {withdrawals.map((w) => {
          const st = WITHDRAWAL_STATUS[w.status] ?? { label: w.status, tone: 'default' as const };
          return (
            <div key={w.id} className="flex items-start justify-between gap-3 px-4 py-3 text-sm">
              <div className="min-w-0">
                <div className="truncate font-medium">To {w.upiId}</div>
                <div className="text-xs text-muted">
                  {when(w.createdAt)}
                  {w.status === 'paid' && w.reference ? ` · Ref ${w.reference}` : ''}
                </div>
                {w.status === 'rejected' && w.note && <div className="mt-0.5 break-words text-xs text-muted">{w.note}</div>}
                {w.status === 'pending' && (
                  <button type="button" className="mt-1 text-xs font-semibold text-muted underline" onClick={() => onCancel(w)}>
                    Cancel request
                  </button>
                )}
              </div>
              <div className="shrink-0 text-right">
                <div className="font-bold">{rupees(w.amountPaise)}</div>
                <Badge tone={st.tone}>{st.label}</Badge>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** "in 12 min" · "today 9:00 pm" · "on Sat, 14 Nov, 8:00 pm": when cooling money frees up, for a sentence. */
export function releasePhrase(iso: string | null | undefined): string {
  const at = when(iso);
  if (!at) return '';
  if (/^in /.test(at)) return at;
  if (/^(Today|Tomorrow)\b/.test(at)) return at.charAt(0).toLowerCase() + at.slice(1);
  return `on ${at}`;
}

export function WithdrawSheet({
  open,
  available,
  withdrawable,
  coolingPaise,
  nextReleaseAt,
  onClose,
  onDone,
}: {
  open: boolean;
  available: number;
  /** GET /wallet withdrawablePaise: the most that can leave now. Unknown on older servers. */
  withdrawable?: number | null;
  coolingPaise?: number | null;
  nextReleaseAt?: string | null;
  onClose: () => void;
  onDone: (amountPaise: number, upiId: string) => unknown;
}) {
  const [amount, setAmount] = useState('');
  const [upi, setUpi] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [touched, setTouched] = useState(false);
  const [upiBlurred, setUpiBlurred] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * What the server said can leave right now (top-ups cool for 7 days before they can be withdrawn), once a
   * refusal told us. Until then the wallet's available balance is the best guess.
   */
  const [serverCap, setServerCap] = useState<number | null>(null);
  const rules = usePolicyRules();
  const perRequestMax = rules.raw.maxWithdrawalPaise > 0 ? rules.raw.maxWithdrawalPaise : WITHDRAW_MAX_PAISE;
  const known = typeof withdrawable === 'number' && Number.isFinite(withdrawable) ? Math.max(0, withdrawable) : null;
  const upFront = Math.max(0, known === null ? available : Math.min(available, known));
  const maxOut = Math.max(0, serverCap === null ? upFront : Math.min(upFront, serverCap));
  const cooling = Math.max(0, coolingPaise ?? 0);
  const capped = maxOut < available;

  useEffect(() => {
    if (!open) return;
    setStep('form');
    setTouched(false);
    setUpiBlurred(false);
    setError(null);
    setServerCap(null);
    setAmount(upFront > 0 ? rupeesInput(Math.min(upFront, perRequestMax)) : '');
    setUpi((u) => u || rememberedUpi());
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const paise = parseRupees(amount);
  const upiId = upi.trim().toLowerCase();
  const minPaise = Math.max(1, Math.min(rules.raw.minWithdrawalPaise, maxOut));
  // The binding limit is the smaller of what can leave now and the per-request maximum, and the message names that
  // one: "up to ₹3,00,000" for ₹3,50,000 would be wrong when ₹1,00,000 is the most one request can take.
  const amountError =
    paise === null || paise === 0
      ? 'Enter an amount, e.g. 500 or 499.50'
      : paise < minPaise
        ? `The minimum withdrawal is ${rupees(minPaise)}`
        : maxOut <= 0
          ? 'Nothing can be withdrawn right now'
          : paise > Math.min(maxOut, perRequestMax)
            ? perRequestMax < maxOut
              ? `You can withdraw up to ${rupees(perRequestMax)} at a time`
              : `You can withdraw up to ${rupees(maxOut)}${capped ? ' right now' : ''}`
            : undefined;
  const upiError = !UPI_ID_RE.test(upiId) ? 'Enter your UPI ID, e.g. name@okaxis' : undefined;
  const ok = !amountError && !upiError && paise !== null;
  // Errors appear once there is something to judge: a typed amount, a finished UPI ID, or a submit.
  const amountFieldError = touched || amount !== '' ? amountError : undefined;
  const upiFieldError = touched || (upiBlurred && upi !== '') ? upiError : undefined;

  const submit = async () => {
    if (!ok || busy || paise === null) return;
    setBusy(true);
    setError(null);
    try {
      await post('/wallet/withdrawals', { amountPaise: paise, upiId });
      rememberUpi(upiId);
      await onDone(paise, upiId);
    } catch (e) {
      setError(friendlyError(e));
      // TOPUP_COOLING / INSUFFICIENT_FUNDS say how much can go now: offer exactly that instead of a guess.
      const cap = e instanceof ApiError ? Number(e.data?.withdrawable) : NaN;
      if (Number.isFinite(cap) && cap >= 0) {
        setServerCap(cap);
        setAmount(cap > 0 ? rupeesInput(Math.min(cap, available, perRequestMax)) : '');
      }
      setStep('form');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onClose={() => !busy && onClose()} title={step === 'form' ? 'Withdraw to UPI' : 'Confirm withdrawal'}>
      {step === 'form' ? (
        <form
          className="space-y-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (ok) setStep('confirm');
          }}
        >
          <p className="text-sm text-muted">
            Money you don’t need for bidding goes back to your bank through UPI.{' '}
            {maxOut <= 0 ? 'Nothing can be withdrawn at the moment.' : capped ? `Up to ${rupees(maxOut)} can be withdrawn now.` : `You can withdraw up to ${rupees(maxOut)}.`}
            {maxOut > perRequestMax ? ` At most ${rupees(perRequestMax)} per request.` : ''}
          </p>
          {cooling > 0 && (
            <p className="rounded-xl bg-gold/10 p-3 text-sm text-gold">
              {rupees(cooling)} you added in the last {rules.coolingDays} days can’t be withdrawn yet (this protects you if a card or UPI account is misused).
              {nextReleaseAt ? ` More becomes available ${releasePhrase(nextReleaseAt)}.` : ''} You can still bid with it.
            </p>
          )}
          <Field label="Amount (₹)" error={amountFieldError}>
            <div className="flex gap-2">
              <Input inputMode="decimal" aria-label="Amount to withdraw in rupees" value={amount} onChange={(e) => setAmount(cleanRupeesTyping(e.target.value))} aria-invalid={!!amountFieldError} />
              <Button type="button" variant="secondary" onClick={() => setAmount(rupeesInput(Math.min(maxOut, perRequestMax)))}>
                Max
              </Button>
            </div>
          </Field>
          <Field label="UPI ID" hint="The ID you use in GPay, PhonePe or Paytm" error={upiFieldError}>
            <Input
              type="email"
              inputMode="email"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
              placeholder="name@okaxis"
              value={upi}
              onChange={(e) => setUpi(e.target.value.replace(/\s/g, ''))}
              onBlur={() => setUpiBlurred(true)}
              aria-invalid={!!upiFieldError}
            />
          </Field>
          {error && (
            <p role="alert" className="rounded-xl bg-bad/15 p-3 text-sm text-bad">
              {error}
            </p>
          )}
          <Button className="w-full" size="lg" disabled={busy}>
            Continue
          </Button>
        </form>
      ) : (
        <div className="space-y-4">
          <div className="rounded-2xl bg-panel-2 p-4 text-center">
            <div className="text-sm text-muted">You’re sending</div>
            <div className="mt-1 text-3xl font-black">{rupees(paise ?? 0)}</div>
            <div className="mt-1 break-all text-sm">to {upiId}</div>
          </div>
          <ul className="list-disc space-y-1 pl-5 text-sm text-white/80">
            <li>The money leaves your Boli wallet now and usually reaches your bank within 1–2 working days.</li>
            <li>Check the UPI ID carefully: payouts to a wrong ID can’t be recalled.</li>
            <li>If the payout fails, the full amount comes back to your wallet.</li>
          </ul>
          <Button className="w-full" size="lg" loading={busy} onClick={submit}>
            Withdraw {rupees(paise ?? 0)}
          </Button>
          <Button className="w-full" variant="ghost" disabled={busy} onClick={() => setStep('form')}>
            Edit
          </Button>
        </div>
      )}
    </Sheet>
  );
}
