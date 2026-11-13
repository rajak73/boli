// The marketplace rules as they are enforced right now (round 4, B1): GET /api/platform serves them in `rules`, and
// the legal pages quote them instead of hard-coded copies. Every value is read from the same config field or
// constant the enforcing code uses, after env overrides, so a policy page and the behaviour can't drift apart.
import { MAX_COMMISSION_BPS, MAX_EVIDENCE_PHOTOS, MAX_SHIPPING_FEE_PAISE, MAX_WITHDRAWAL_PAISE, type AppConfig } from '../config.ts';
import { EXPORTS_PER_DAY } from './account.ts';
import { bidLimitRules, TRUSTED_ORDER_MIN_PAISE } from './auction.ts';
import { BANK_CHANGE_HOLD_HOURS } from './moderation.ts';
import { ADDRESS_PHONE_CHANGES_PER_DAY } from './risk.ts';
import { TOPUP_COOLING_DAYS } from './wallet.ts';

/** All integers (config.ts policyProblems refuses to boot on a fractional value). */
export interface PlatformRules {
  /** Issue window after delivery (orders.ts dispute; jobs.ts escrow release). */
  disputeWindowHours: number;
  /** Ship-by deadline after the show ends. */
  shipWithinHours: number;
  /** An order still unshipped this long after its ship-by deadline is refunded automatically (jobs.ts). */
  autoRefundAfterHours: number;
  /** A shipped order counts as delivered after this many days (jobs.ts). */
  autoDeliverDays: number;
  /** Top-up money can't be withdrawn for this many days (wallet.ts withdrawableBalance). */
  topupCoolingDays: number;
  minWithdrawalPaise: number;
  maxWithdrawalPaise: number;
  /** A bid with less time left than this resets the timer to it (auction.ts). */
  antiSnipeSeconds: number;
  /** Exposure limit of a new account, and of a qualified one (auction.ts bidLimitRules). */
  defaultBidLimitPaise: number;
  trustedBidLimitPaise: number;
  /** Delivered orders (each at least trustedOrderMinPaise of items) that qualify an account for the trusted limit. */
  trustedAfterOrders: number;
  trustedOrderMinPaise: number;
  standardCommissionBps: number;
  gstOnCommissionBps: number;
  tdsBps: number;
  maxCommissionBps: number;
  /** Strikes inside strikeWindowDays that suspend a seller (jobs.ts). */
  strikesToSuspend: number;
  strikeWindowDays: number;
  maxShippingFeePaise: number;
  maxEvidencePhotos: number;
  /** Payouts wait this long after the seller changes their bank account (moderation.ts). */
  bankChangeHoldHours: number;
  /** "Download my data" exports per user per 24 hours (GET /api/me/export; round 5 B4). */
  exportsPerDay: number;
  /** Delivery-address phone changes per user per 24 hours (PATCH /api/me, services/risk.ts; round 5 B4). */
  addressPhoneChangesPerDay: number;
}

export function platformRules(c: Pick<AppConfig, 'fees' | 'rules'>): PlatformRules {
  const limits = bidLimitRules(c.rules);
  return {
    disputeWindowHours: c.rules.disputeWindowHours,
    shipWithinHours: c.rules.shipWithinHours,
    autoRefundAfterHours: c.rules.autoRefundAfterShipByHours,
    autoDeliverDays: c.rules.autoDeliverDays,
    topupCoolingDays: TOPUP_COOLING_DAYS,
    minWithdrawalPaise: c.rules.minWithdrawalPaise,
    maxWithdrawalPaise: MAX_WITHDRAWAL_PAISE,
    antiSnipeSeconds: Math.round(c.rules.antiSnipeMs / 1000),
    defaultBidLimitPaise: limits.defaultPaise,
    trustedBidLimitPaise: limits.trustedPaise,
    trustedAfterOrders: c.rules.newUserOrderThreshold,
    trustedOrderMinPaise: TRUSTED_ORDER_MIN_PAISE,
    standardCommissionBps: c.fees.defaultCommissionBps,
    gstOnCommissionBps: c.fees.gstOnCommissionBps,
    tdsBps: c.fees.tdsBps,
    maxCommissionBps: MAX_COMMISSION_BPS,
    strikesToSuspend: c.rules.strikesToSuspend,
    strikeWindowDays: c.rules.strikeWindowDays,
    maxShippingFeePaise: MAX_SHIPPING_FEE_PAISE,
    maxEvidencePhotos: MAX_EVIDENCE_PHOTOS,
    bankChangeHoldHours: BANK_CHANGE_HOLD_HOURS,
    exportsPerDay: EXPORTS_PER_DAY,
    addressPhoneChangesPerDay: ADDRESS_PHONE_CHANGES_PER_DAY,
  };
}
