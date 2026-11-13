// The numbers the policies (and a few screens: Wallet, seller Apply, the receipt) quote. The server sends the
// values it actually enforces, after env overrides, in GET /api/platform `rules` (round 4); usePolicyRules()
// reads them. DEFAULT_RULES is the fallback for an older server or while the details load, and mirrors the
// server's defaults (server/src/config.ts `fees` / `rules` and the constants next to them, services/wallet.ts
// TOPUP_COOLING_DAYS, services/moderation.ts BANK_CHANGE_HOLD_HOURS). A full-stack test checks they match.
import { useMemo } from 'react';
import { DEFAULT_BID_LIMIT_PAISE, rupees, TRUSTED_AFTER_ORDERS, TRUSTED_BID_LIMIT_PAISE } from '../../lib/format';
import { usePlatform, type Platform, type PolicyRules } from '../../lib/platform';

export const DEFAULT_RULES: PolicyRules = {
  /** Issue window after delivery (DISPUTE_WINDOW_HOURS). */
  disputeWindowHours: 48,
  /** Seller dispatch deadline after the show ends (SHIP_WITHIN_HOURS). */
  shipWithinHours: 48,
  /** Unshipped this long after the deadline -> automatic refund (AUTO_REFUND_AFTER_SHIP_BY_HOURS). */
  autoRefundAfterHours: 72,
  /** Shipped this long without a delivery scan -> marked delivered (AUTO_DELIVER_DAYS). */
  autoDeliverDays: 10,
  /** Top-ups can't be withdrawn for this long (TOPUP_COOLING_DAYS). */
  topupCoolingDays: 7,
  minWithdrawalPaise: 100_00,
  /** Per request (MAX_WITHDRAWAL_PAISE). */
  maxWithdrawalPaise: 1_00_000_00,
  /** A late bid pushes the timer back to at least this many seconds (ANTI_SNIPE_MS / 1000). */
  antiSnipeSeconds: 5,
  defaultBidLimitPaise: DEFAULT_BID_LIMIT_PAISE,
  trustedBidLimitPaise: TRUSTED_BID_LIMIT_PAISE,
  trustedAfterOrders: TRUSTED_AFTER_ORDERS,
  trustedOrderMinPaise: 200_00,
  standardCommissionBps: 800,
  gstOnCommissionBps: 1800,
  tdsBps: 10,
  maxCommissionBps: 3000,
  strikesToSuspend: 5,
  strikeWindowDays: 30,
  maxShippingFeePaise: 500_00,
  maxEvidencePhotos: 6,
  /** Payouts wait this long after bank details change. */
  bankChangeHoldHours: 24,
};

/** 800 -> "8%", 1800 -> "18%", 10 -> "0.1%", 25 -> "0.25%". */
export const bpsPercent = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;

/** Same rounding as the server (lib/money.ts bps): to the nearest paisa. */
const ofBps = (paise: number, bps: number) => Math.round((paise * bps) / 10_000);

/**
 * The seller-terms example: a ₹1,000 lot with ₹79 shipping at the standard commission, settled exactly as the
 * server settles an order (lib/money.ts settle: commission on items only, GST on the commission, TDS on the total).
 */
export function feeExample(r: Pick<PolicyRules, 'standardCommissionBps' | 'gstOnCommissionBps' | 'tdsBps'>, itemsPaise = 1_000_00, shippingPaise = 79_00) {
  const total = itemsPaise + shippingPaise;
  const commission = ofBps(itemsPaise, r.standardCommissionBps);
  const gst = ofBps(commission, r.gstOnCommissionBps);
  const tds = ofBps(total, r.tdsBps);
  return { items: itemsPaise, shipping: shippingPaise, total, commission, gst, tds, net: total - commission - gst - tds };
}

/** Policy numbers ready for a sentence ("₹100", "8%"), plus the raw integers. */
export function formatRules(raw?: Partial<PolicyRules> | null) {
  const r: PolicyRules = { ...DEFAULT_RULES, ...(raw ?? {}) };
  return {
    raw: r,
    disputeWindowHours: r.disputeWindowHours,
    shipWithinHours: r.shipWithinHours,
    autoRefundAfterHours: r.autoRefundAfterHours,
    autoDeliverDays: r.autoDeliverDays,
    coolingDays: r.topupCoolingDays,
    minWithdrawal: rupees(r.minWithdrawalPaise),
    maxWithdrawal: rupees(r.maxWithdrawalPaise),
    antiSnipeSeconds: r.antiSnipeSeconds,
    defaultBidLimit: rupees(r.defaultBidLimitPaise),
    trustedBidLimit: rupees(r.trustedBidLimitPaise),
    trustedAfterOrders: r.trustedAfterOrders,
    trustedOrderMin: rupees(r.trustedOrderMinPaise),
    standardCommission: bpsPercent(r.standardCommissionBps),
    gstOnCommission: bpsPercent(r.gstOnCommissionBps),
    tds: bpsPercent(r.tdsBps),
    maxCommission: bpsPercent(r.maxCommissionBps),
    strikesToSuspend: r.strikesToSuspend,
    strikeWindowDays: r.strikeWindowDays,
    maxShippingFee: rupees(r.maxShippingFeePaise),
    evidencePhotos: r.maxEvidencePhotos,
    bankChangeHoldHours: r.bankChangeHoldHours,
  };
}
export type Rules = ReturnType<typeof formatRules>;

/** The bundled defaults, formatted (the fallback the pages used before the server sent `rules`). */
export const RULES: Rules = formatRules();

/** The rules for a page built from the platform details. */
export const rulesOf = (p: Pick<Platform, 'rules'>): Rules => formatRules(p.rules);

/** The enforced policy numbers (GET /api/platform `rules`), or the bundled defaults until / unless they arrive. */
export function usePolicyRules(): Rules {
  const { platform } = usePlatform();
  return useMemo(() => formatRules(platform.rules), [platform.rules]);
}
