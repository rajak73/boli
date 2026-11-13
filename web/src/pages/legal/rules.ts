// The numbers the policies quote, in one place. They mirror the server's defaults (server/src/config.ts
// `fees` and `rules`, services/wallet.ts TOPUP_COOLING_DAYS): change both together.
import { rupees, DEFAULT_BID_LIMIT_PAISE, TRUSTED_AFTER_ORDERS, TRUSTED_BID_LIMIT_PAISE } from '../../lib/format';

export const RULES = {
  /** Issue window after delivery (DISPUTE_WINDOW_HOURS). */
  disputeWindowHours: 48,
  /** Seller dispatch deadline after the show ends (SHIP_WITHIN_HOURS). */
  shipWithinHours: 48,
  /** Unshipped this long after the deadline -> automatic refund (AUTO_REFUND_AFTER_SHIP_BY_HOURS). */
  autoRefundAfterHours: 72,
  /** Shipped this long without a delivery scan -> marked delivered (AUTO_DELIVER_DAYS). */
  autoDeliverDays: 10,
  /** Top-ups can't be withdrawn for this long (TOPUP_COOLING_DAYS). */
  coolingDays: 7,
  minWithdrawal: rupees(100_00),
  /** Per request (routes/withdrawals.ts MAX_WITHDRAWAL_PAISE). */
  maxWithdrawal: rupees(1_00_000_00),
  /** A late bid pushes the timer back to at least this many seconds (ANTI_SNIPE_MS). */
  antiSnipeSeconds: 5,
  defaultBidLimit: rupees(DEFAULT_BID_LIMIT_PAISE),
  trustedBidLimit: rupees(TRUSTED_BID_LIMIT_PAISE),
  trustedAfterOrders: TRUSTED_AFTER_ORDERS,
  trustedOrderMin: rupees(200_00),
  standardCommission: '8%',
  gstOnCommission: '18%',
  tds: '0.1%',
  maxCommission: '30%',
  strikesToSuspend: 5,
  strikeWindowDays: 30,
  maxShippingFee: rupees(500_00),
  evidencePhotos: 6,
  /** Payouts wait this long after bank details change. */
  bankChangeHoldHours: 24,
} as const;
