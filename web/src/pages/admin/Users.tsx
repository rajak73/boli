// User search, bans (a reason is required and recorded) and bid-limit overrides (audited server-side).
import { useCallback, useEffect, useState } from 'react';
import { cleanRupeeInput, rupeesToPaise } from '../../components/seller/money';
import { ReasonSheet } from '../../components/seller/ReasonSheet';
import { Badge, Button, Card, Empty, Field, Input, Sheet } from '../../components/ui';
import { get, patch, post } from '../../lib/api';
import { rupees, rupeesInput, timeAgo } from '../../lib/format';
import { usePolicyRules } from '../legal/rules';
import { DELETED_USER, ErrorLine, isDeletedUser, phoneText, REFUND_UNSHIPPED_HINT, shouldClose, useAdminAction } from './shared';

export interface AdminUser {
  id: string;
  phone: string;
  handle: string;
  name: string;
  banned: boolean;
  strikes: number;
  createdAt: string;
  sellerStatus: string | null;
  isAdmin?: boolean;
  /** When the account was deleted (anonymised), if the server sends it; else the "deleted:" phone tells. */
  deletedAt?: string | null;
  /** Admin override of the exposure limit (paise); null = the default rule. */
  bidLimitPaise?: number | null;
  /** The limit that applies now (override, or ₹25,000 / ₹1,00,000 by delivered orders), when the server sends it. */
  effectiveBidLimitPaise?: number | null;
  exposurePaise?: number | null;
}

/** Highest override the form accepts (₹1 crore); the column is a 32-bit INT of paise. */
export const MAX_BID_LIMIT_PAISE = 1_00_00_000_00;

/** "Bid limit ₹50,000 (override) · ₹3,200 in use" for a user card. */
export function bidLimitLine(u: Pick<AdminUser, 'bidLimitPaise' | 'effectiveBidLimitPaise' | 'exposurePaise'>): string {
  const override = u.bidLimitPaise ?? null;
  const limit = override ?? u.effectiveBidLimitPaise ?? null;
  const head = limit == null ? 'Bid limit: default rule' : `Bid limit ${rupees(limit)}${override != null ? ' (override)' : ''}`;
  return (u.exposurePaise ?? 0) > 0 ? `${head} · ${rupees(u.exposurePaise)} in use` : head;
}

/**
 * Sets or clears a user's bid limit override. The amount is whole rupees or paise-exact decimals;
 * "Use default" sends null so the new/trusted rule applies again.
 */
export function BidLimitSheet({ user, onClose, onDone }: { user: AdminUser; onClose: () => void; onDone: () => void }) {
  const act = useAdminAction(onDone);
  /** The default / trusted limits the server enforces (env-configurable). */
  const rules = usePolicyRules().raw;
  const [amount, setAmount] = useState(user.bidLimitPaise != null ? rupeesInput(user.bidLimitPaise) : '');
  const [busy, setBusy] = useState<'set' | 'clear' | null>(null);
  const paise = rupeesToPaise(amount);
  const problem =
    paise === null ? 'Enter an amount in rupees.'
      : paise > MAX_BID_LIMIT_PAISE ? `At most ${rupees(MAX_BID_LIMIT_PAISE)}.`
        : paise === user.bidLimitPaise ? 'That is already their limit.'
          : null;
  const send = async (value: number | null) => {
    if (busy) return;
    setBusy(value === null ? 'clear' : 'set');
    const r = await act(
      () => patch(`/admin/users/${user.id}`, { bidLimitPaise: value }),
      value === null ? `@${user.handle} is back on the default bid limit` : `@${user.handle} can now bid up to ${rupees(value)}`,
    );
    setBusy(null);
    if (shouldClose(r)) onClose();
  };
  return (
    <Sheet open onClose={() => !busy && onClose()} title={`Bid limit for @${user.handle}`}>
      <div className="space-y-3">
        <div className="rounded-xl bg-panel-2 p-3 text-sm">
          <div className="font-semibold">{bidLimitLine(user)}</div>
          <p className="mt-1 text-xs text-muted">
            Open bids plus paid, packed, shipped and disputed orders can’t go above the limit. Default: {rupees(rules.defaultBidLimitPaise)}, or {rupees(rules.trustedBidLimitPaise)} after {rules.trustedAfterOrders} delivered orders.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {[...new Set([rules.defaultBidLimitPaise, rules.trustedBidLimitPaise, 2_50_000_00, 5_00_000_00])].map((v) => (
            <button key={v} type="button" aria-pressed={paise === v} onClick={() => setAmount(rupeesInput(v))}
              className={`rounded-xl px-3 py-2 text-sm font-bold ${paise === v ? 'bg-white text-black' : 'bg-panel-2 text-muted'}`}>
              {rupees(v)}
            </button>
          ))}
        </div>
        <Field label="Override (₹)" hint={paise === 0 ? 'A ₹0 limit stops them bidding and buying entirely.' : undefined}>
          <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(cleanRupeeInput(e.target.value))} aria-invalid={!!problem && amount !== ''} />
        </Field>
        {problem && amount !== '' && <p className="text-sm text-bad">{problem}</p>}
        <div className="flex flex-col gap-2">
          <Button size="lg" className="w-full" loading={busy === 'set'} disabled={!!problem || busy !== null} onClick={() => paise !== null && send(paise)}>
            {paise !== null && !problem ? `Set limit to ${rupees(paise)}` : 'Set limit'}
          </Button>
          {user.bidLimitPaise != null && (
            <Button variant="secondary" className="w-full" loading={busy === 'clear'} disabled={busy !== null} onClick={() => send(null)}>
              Remove override (use default rule)
            </Button>
          )}
          <Button variant="ghost" className="w-full" disabled={busy !== null} onClick={onClose}>Cancel</Button>
        </div>
      </div>
    </Sheet>
  );
}

const sells = (u: AdminUser) => u.sellerStatus === 'approved' || u.sellerStatus === 'suspended';

export function Users() {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<AdminUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<AdminUser | null>(null);
  const [limitFor, setLimitFor] = useState<AdminUser | null>(null);
  const load = useCallback(async () => {
    try {
      setRows(await get<AdminUser[]>(`/admin/users?q=${encodeURIComponent(q.trim().replace(/^@/, ''))}`));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [q]);
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);
  const act = useAdminAction(load);

  return (
    <div className="space-y-3">
      <Input placeholder="Search handle or phone" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search users" />
      {error && <ErrorLine text={error} onRetry={load} />}
      {rows && rows.length === 0 && <Empty icon="👤" title="No users found" />}
      {rows?.map((u) => isDeletedUser(u) ? (
        // An anonymised account: nothing to act on, and its placeholder phone is not a phone number.
        <Card key={u.id} className="flex items-center justify-between gap-3 p-3">
          <div className="min-w-0 text-sm">
            <div className="flex flex-wrap items-center gap-1.5 font-semibold">
              {DELETED_USER}
              <Badge>Deleted</Badge>
              {u.sellerStatus && <Badge tone="brand">{u.sellerStatus}</Badge>}
            </div>
            <div className="truncate text-muted">
              {[`@${u.handle}`, `joined ${timeAgo(u.createdAt)}`, u.deletedAt ? `deleted ${timeAgo(u.deletedAt)}` : null].filter(Boolean).join(' · ')}
            </div>
          </div>
        </Card>
      ) : (
        <Card key={u.id} className="flex items-center justify-between gap-3 p-3">
          <div className="min-w-0 text-sm">
            <div className="flex flex-wrap items-center gap-1.5 font-semibold">
              @{u.handle}
              {u.sellerStatus && <Badge tone="brand">{u.sellerStatus}</Badge>}
              {u.banned && <Badge tone="bad">Banned</Badge>}
            </div>
            <div className="truncate text-muted">{[phoneText(u.phone), `${u.strikes} strikes`, `joined ${timeAgo(u.createdAt)}`].filter(Boolean).join(' · ')}</div>
            <div className={`truncate text-xs ${u.bidLimitPaise != null ? 'text-gold' : 'text-muted'}`}>{bidLimitLine(u)}</div>
          </div>
          <div className="flex shrink-0 flex-col gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => setLimitFor(u)} aria-label={`Bid limit for @${u.handle}`}>Limit…</Button>
            {!u.isAdmin && (
              <Button size="sm" variant={u.banned ? 'secondary' : 'danger'} onClick={() => setTarget(u)}>
                {u.banned ? 'Unban…' : 'Ban…'}
              </Button>
            )}
          </div>
        </Card>
      ))}
      {limitFor && <BidLimitSheet key={limitFor.id} user={limitFor} onClose={() => setLimitFor(null)} onDone={load} />}
      {target && (
        <ReasonSheet
          key={target.id}
          open
          title={target.banned ? `Unban @${target.handle}?` : `Ban @${target.handle}?`}
          body={target.banned
            ? 'They can log in, bid and chat again.'
            : <>They are logged out everywhere and can’t bid, buy or chat.{target.sellerStatus === 'approved' ? ' Their store is suspended and any live show stops.' : ''} Their wallet balance stays theirs.</>}
          minLength={5}
          tone={target.banned ? 'good' : 'danger'}
          confirmLabel={target.banned ? 'Unban' : 'Ban user'}
          // A banned seller can't log in to ship, so their buyers are refunded by default.
          option={!target.banned && sells(target) ? { label: 'Refund unshipped orders', hint: REFUND_UNSHIPPED_HINT, defaultChecked: true } : undefined}
          onClose={() => setTarget(null)}
          onSubmit={async (reason, refundUnshipped) =>
            shouldClose(
              await act(
                () => post(`/admin/users/${target.id}/ban`, { banned: !target.banned, reason, ...(!target.banned && sells(target) ? { refundUnshipped } : {}) }),
                target.banned ? `@${target.handle} unbanned` : `@${target.handle} banned`,
              ),
            )
          }
        />
      )}
    </div>
  );
}
