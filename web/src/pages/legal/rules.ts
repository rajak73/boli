// The numbers the policies (and the screens that quote a rule: Wallet, seller Apply, the receipt, the order page,
// Studio, admin bid limits) quote. The server sends the
// values it actually enforces, after env overrides, in GET /api/platform `rules` (round 4); usePolicyRules()
// reads them. DEFAULT_RULES is the fallback for an older server or while the details load, and mirrors the
// server's defaults (server/src/config.ts `fees` / `rules` and the constants next to them, services/wallet.ts
// TOPUP_COOLING_DAYS, services/moderation.ts BANK_CHANGE_HOLD_HOURS, services/account.ts EXPORTS_PER_DAY,
// services/risk.ts ADDRESS_PHONE_CHANGES_PER_DAY). A full-stack test checks they match.
import { useMemo } from 'react';
import { rupees } from '../../lib/format';
import { DEFAULT_RULES, usePlatform, type Platform, type PolicyRules } from '../../lib/platform';

/** The bundled fallback (lib/platform.ts, so the live room can read a rule without this formatting module). */
export { DEFAULT_RULES };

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
    exportsPerDay: r.exportsPerDay,
    addressPhoneChangesPerDay: r.addressPhoneChangesPerDay,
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
