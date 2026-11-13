// Who runs Boli and how to reach them (GET /api/platform), for the legal pages, the Contact page and the
// footers. The values come from the server's environment, never from this bundle. The answer is cached for
// five minutes and shared by every caller; when the server can't be reached the pages still render, with
// neutral wording in place of the missing details (see FALLBACK_PLATFORM).
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { DEFAULT_BID_LIMIT_PAISE, TRUSTED_AFTER_ORDERS, TRUSTED_BID_LIMIT_PAISE } from './format';

/**
 * Version of the Terms, Privacy Policy and Seller Terms whose text ships in this app. Sent as
 * `acceptedTermsVersion` (OTP verify) and `acceptedSellerTermsVersion` (seller application): the version a
 * person actually saw, so a stale tab can't record consent to text it never showed.
 */
export const TERMS_VERSION = '2026-11-13';
/** "Last updated" date of the bundled policy text (server/src/config.ts POLICIES_UPDATED_AT; a parity test keeps them equal). */
export const POLICIES_UPDATED_AT = '2026-11-13';

/**
 * The numbers the policies quote, as the server enforces them after env overrides (GET /api/platform `rules`,
 * round 4). All integers. Older servers don't send them; pages then use pages/legal/rules.ts DEFAULT_RULES.
 */
export interface PolicyRules {
  disputeWindowHours: number;
  shipWithinHours: number;
  autoRefundAfterHours: number;
  autoDeliverDays: number;
  topupCoolingDays: number;
  minWithdrawalPaise: number;
  maxWithdrawalPaise: number;
  antiSnipeSeconds: number;
  defaultBidLimitPaise: number;
  trustedBidLimitPaise: number;
  trustedAfterOrders: number;
  trustedOrderMinPaise: number;
  standardCommissionBps: number;
  gstOnCommissionBps: number;
  tdsBps: number;
  maxCommissionBps: number;
  strikesToSuspend: number;
  strikeWindowDays: number;
  maxShippingFeePaise: number;
  maxEvidencePhotos: number;
  bankChangeHoldHours: number;
  /** Me → Download my data, per 24 hours (round 5; services/account.ts EXPORTS_PER_DAY). */
  exportsPerDay: number;
  /** Changes of the (unverified) delivery-address phone per 24 hours (round 5; services/risk.ts). */
  addressPhoneChangesPerDay: number;
}

/**
 * The fallback for an older server or while the details load; mirrors the server's defaults (server/src/config.ts
 * `fees` / `rules` and the constants next to them). A full-stack test checks they match. pages/legal/rules.ts formats
 * them for the policies.
 */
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
  /** Data downloads per 24 hours (EXPORTS_PER_DAY; in `rules` from round 5). */
  exportsPerDay: 3,
  /** Delivery-phone changes per 24 hours (ADDRESS_PHONE_CHANGES_PER_DAY; in `rules` from round 5). */
  addressPhoneChangesPerDay: 5,
};

/** One enforced rule (GET /api/platform `rules`), or its bundled default until / unless it arrives. */
export function usePolicyRule<K extends keyof PolicyRules>(key: K): number {
  const { platform } = usePlatform();
  return platform.rules?.[key] ?? DEFAULT_RULES[key];
}

export const POLICY_RULE_KEYS = [
  'disputeWindowHours', 'shipWithinHours', 'autoRefundAfterHours', 'autoDeliverDays', 'topupCoolingDays',
  'minWithdrawalPaise', 'maxWithdrawalPaise', 'antiSnipeSeconds', 'defaultBidLimitPaise', 'trustedBidLimitPaise',
  'trustedAfterOrders', 'trustedOrderMinPaise', 'standardCommissionBps', 'gstOnCommissionBps', 'tdsBps',
  'maxCommissionBps', 'strikesToSuspend', 'strikeWindowDays', 'maxShippingFeePaise', 'maxEvidencePhotos',
  'bankChangeHoldHours', 'exportsPerDay', 'addressPhoneChangesPerDay',
] as const satisfies readonly (keyof PolicyRules)[];

/**
 * The server's `rules`, keeping only whole, non-negative numbers (a missing or malformed value falls back to the
 * bundled default for that one rule). null when the server sent no rules at all (an older server).
 */
export function parseRules(raw: unknown): Partial<PolicyRules> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: Partial<PolicyRules> = {};
  for (const k of POLICY_RULE_KEYS) {
    const v = r[k];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

export interface Platform {
  /** null only while the server can't be reached. */
  companyLegalName: string | null;
  companyAddress: string | null;
  cin: string | null;
  gstin: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  grievanceOfficer: { name: string | null; email: string | null; phone: string | null };
  termsVersion: string;
  /** YYYY-MM-DD */
  policiesUpdatedAt: string;
  /** The enforced policy numbers (only the valid ones); absent from a server that doesn't send them. */
  rules?: Partial<PolicyRules>;
}

/** Shown until the real details arrive, or when they can't be loaded. Never invented contact details. */
export const FALLBACK_PLATFORM: Platform = {
  companyLegalName: null,
  companyAddress: null,
  cin: null,
  gstin: null,
  supportEmail: null,
  supportPhone: null,
  grievanceOfficer: { name: null, email: null, phone: null },
  termsVersion: TERMS_VERSION,
  policiesUpdatedAt: POLICIES_UPDATED_AT,
};

/** Public pages that every footer and "About & legal" list links to. */
export const LEGAL_LINKS = [
  { to: '/legal/terms', label: 'Terms of Use' },
  { to: '/legal/privacy', label: 'Privacy Policy' },
  { to: '/legal/refunds', label: 'Refund & Cancellation' },
  { to: '/legal/shipping', label: 'Shipping & Delivery' },
  { to: '/legal/seller-terms', label: 'Seller Terms' },
  { to: '/legal/prohibited-items', label: 'Prohibited Items' },
  { to: '/contact', label: 'Contact & Grievances' },
] as const;

export const PLATFORM_TTL_MS = 5 * 60_000;

const text = (v: unknown, max = 500): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
};
const isoDay = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

/** Reads the server's answer defensively: a missing or malformed field becomes the neutral fallback. */
export function parsePlatform(raw: unknown): Platform {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const g = (r.grievanceOfficer && typeof r.grievanceOfficer === 'object' ? r.grievanceOfficer : {}) as Record<string, unknown>;
  const rules = parseRules(r.rules);
  return {
    companyLegalName: text(r.companyLegalName, 200),
    companyAddress: text(r.companyAddress),
    cin: text(r.cin, 40),
    gstin: text(r.gstin, 20),
    supportEmail: text(r.supportEmail, 200),
    supportPhone: text(r.supportPhone, 40),
    grievanceOfficer: { name: text(g.name, 200), email: text(g.email, 200), phone: text(g.phone, 40) },
    termsVersion: text(r.termsVersion, 40) ?? TERMS_VERSION,
    policiesUpdatedAt: isoDay(r.policiesUpdatedAt) ?? POLICIES_UPDATED_AT,
    ...(rules ? { rules } : {}),
  };
}

let cached: { data: Platform; at: number } | null = null;
let inflight: Promise<Platform> | null = null;

/** The platform details, from the 5-minute cache when fresh. Concurrent callers share one request. */
export function loadPlatform(force = false): Promise<Platform> {
  if (!force && cached && Date.now() - cached.at < PLATFORM_TTL_MS) return Promise.resolve(cached.data);
  inflight ??= api<unknown>('GET', '/platform', undefined, { timeoutMs: 10_000 })
    .then((raw) => {
      const data = parsePlatform(raw);
      cached = { data, at: Date.now() };
      return data;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Tests only: forget the cached answer. */
export function resetPlatformCache() {
  cached = null;
  inflight = null;
}

/**
 * The platform details for a page. `platform` is always usable: the last good answer (even if older than five
 * minutes, while a refresh runs) or FALLBACK_PLATFORM. `failed` is true when nothing could be loaded at all.
 */
export function usePlatform() {
  const [state, setState] = useState(() => ({ platform: cached?.data ?? FALLBACK_PLATFORM, ready: !!cached, failed: false }));
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    loadPlatform(attempt > 0).then(
      (platform) => alive && setState({ platform, ready: true, failed: false }),
      () => alive && setState((s) => ({ ...s, failed: !s.ready })),
    );
    return () => {
      alive = false;
    };
  }, [attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, retry };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-11-13" -> "13 November 2026" (no time zone involved). */
export function formatPolicyDate(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return day;
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}
