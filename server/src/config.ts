// Central configuration. Every value can be overridden with an environment variable.
//
// Safety model: dev conveniences (fixed OTP, demo seed, instant top-ups, a public JWT secret) are
// switched on ONLY when NODE_ENV is explicitly 'development' or 'test'. Anything else, including an
// unset NODE_ENV, is production, and production refuses to boot with unsafe or incomplete settings.
import express from 'express';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { databaseHost, DatabaseUrlError, describeDbTls, pgConnection } from './db/tls.ts';
import { captchaFromEnv, type CaptchaConfig } from './services/captcha.ts';
import { describeSms, smsFromEnv, type SmsConfig } from './services/sms.ts';

/** The server/ package root (works from src/ and from the compiled dist/). */
// (Not `new URL('..', import.meta.url)`: bundlers rewrite that pattern as an asset URL in browser-like test envs.)
export const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Where `npm run build` puts the web app. Production serves it from here unless WEB_DIST_DIR or API_ONLY=1 says otherwise. */
export const DEFAULT_WEB_DIST_DIR = resolve(SERVER_ROOT, '../web/dist');

export type Env = Record<string, string | undefined>;

/** Placeholder secrets that must never sign production tokens. */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'dev-only-secret-change-me',
  'change-me-to-a-long-random-string-of-32-plus-chars',
]);
const DEV_JWT_SECRET = 'dev-only-secret-change-me';
/** Deterministic key so dev data encrypted by one run can be read by the next. Never used in production. */
const DEV_DATA_KEY = createHash('sha256').update('boli-dev-data-encryption-key').digest('hex');

export interface S3Config {
  bucket: string;
  region: string;
  /** e.g. https://<account>.r2.cloudflarestorage.com or https://s3.ap-south-1.amazonaws.com */
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Public (CDN) base URL of the bucket. When unset, images are streamed through the API server. */
  publicUrl?: string;
  /** Key prefix inside the bucket, e.g. 'uploads/'. */
  prefix: string;
}

export interface WebPushConfig {
  /** URL-safe base64 of the uncompressed P-256 public key (65 bytes); given to browsers by GET /api/push/key. */
  publicKey: string;
  /** URL-safe base64 of the private key (32 bytes). Never leaves the server. */
  privateKey: string;
  /** Contact for push services: mailto:ops@yourdomain or the https site URL (VAPID_SUBJECT, else PUBLIC_URL). */
  subject: string;
}

/**
 * Version of the Terms of Use / Privacy Policy / Seller Terms that users accept now (round 3). Bump it (and
 * POLICIES_UPDATED_AT) whenever the policy text changes materially, so consent is recorded again.
 */
export const TERMS_VERSION = '2026-11-13';
/** "Last updated" date shown on the legal pages. */
export const POLICIES_UPDATED_AT = '2026-11-13';

// Policy limits that are fixed in code (not configurable). Each is THE constant its rule is enforced with, and
// GET /api/platform serves it in `rules` (round 4, B1), so the legal pages and the enforcement can't drift apart.
/** Largest single wallet withdrawal (routes/withdrawals.ts). */
export const MAX_WITHDRAWAL_PAISE = 1_00_000_00;
/** Highest commission an admin can set for a seller (routes/admin.ts approve / edit). */
export const MAX_COMMISSION_BPS = 3000;
/** Highest shipping fee per show bundle a seller can charge (routes/seller.ts). */
export const MAX_SHIPPING_FEE_PAISE = 500_00;
/** Photos a buyer can attach to an issue (routes/orders.ts dispute). */
export const MAX_EVIDENCE_PHOTOS = 6;

/**
 * Who runs the marketplace (GET /api/platform, receipts, statements). The Consumer Protection (E-Commerce) Rules
 * 2020 require the legal name, address, customer care and a grievance officer to be shown. Always from the
 * environment, never hard-coded; production refuses to boot without the required ones.
 */
export interface PlatformInfo {
  companyLegalName: string;
  companyAddress: string;
  /** Corporate Identity Number (or LLPIN) of the operating company. */
  cin: string | null;
  /** The platform's own GSTIN (on the "tax invoice for platform services" in seller statements). */
  gstin: string | null;
  supportEmail: string;
  supportPhone: string | null;
  grievanceOfficer: { name: string; email: string; phone: string | null };
}

/** Dev defaults: obviously unconfigured, and refused in production. */
export const DEV_PLATFORM = {
  companyLegalName: 'Boli Marketplace',
  companyAddress: 'Registered address not configured',
  supportEmail: 'support@boli.example',
  grievanceOfficerName: 'Grievance Officer (not configured)',
} as const;
const PLATFORM_REQUIRED_IN_PROD = ['COMPANY_LEGAL_NAME', 'COMPANY_ADDRESS', 'SUPPORT_EMAIL', 'GRIEVANCE_OFFICER_NAME', 'GRIEVANCE_OFFICER_EMAIL'] as const;
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[A-Za-z]{2,}$/;
/** 15-character GSTIN: state code, PAN, entity number, 'Z', check character. */
export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/;
/** CIN (L/U + industry + state + year + type + number) or an LLP's LLPIN (AAA-1234). */
const CIN_RE = /^(?:[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}|[A-Z]{3}-\d{4})$/;
/** A phone number as people write it: +91 80 1234 5678, 1800-123-4567, 080-12345678. */
const PHONE_RE = /^\+?[\d][\d ()-]{6,18}\d$/;

/** An absolute http(s) URL with a host, the way new URL() and the CSP header need it (runtime-5). */
function isAbsoluteHttpUrl(v: string): boolean {
  if (!/^https?:\/\/[^/\s?#]+(?:[/?#]\S*)?$/i.test(v)) return false;
  try {
    return Boolean(new URL(v).hostname);
  } catch {
    return false;
  }
}

const quoted = (v: string, n = 80) => JSON.stringify(v.length > n ? `${v.slice(0, n - 1)}…` : v);

/** Length in bytes of URL-safe base64 text, or -1 when it isn't URL-safe base64. */
function base64UrlBytes(v: string): number {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(v)) return -1;
  return Buffer.from(v, 'base64url').length;
}

export interface AppConfig {
  /** NODE_ENV as given ('' when unset). */
  mode: string;
  /** NODE_ENV is 'development' or 'test': dev conveniences are allowed. */
  devMode: boolean;
  /** Not dev mode. Unset NODE_ENV counts as production. */
  isProd: boolean;
  port: number;
  jwtSecret: string;
  /** 64 hex chars (32 bytes) for AES-256-GCM of sensitive fields (bank account numbers). */
  dataEncryptionKey: string;
  /** false = same-origin only. */
  corsOrigin: string | string[] | false;
  /** Express 'trust proxy' setting: hop count, true/false, or a list of trusted proxy ranges. */
  trustProxy: boolean | number | string;
  /** Absolute public URL of the site (https://boli.in), used for link previews. Derived from the request when unset. */
  publicUrl?: string;
  databaseUrl?: string;
  pgPoolMax: number;
  pgliteDir: string;
  uploadsDir: string;
  s3?: S3Config;
  /** Built web app served by this process (production default: ../web/dist when it exists). Unset = API only. */
  webDistDir?: string;
  seedDemo: boolean;
  devOtp?: string;
  /** Instant wallet top-ups without a payment gateway (dev mode only). */
  devTopups: boolean;
  /** HTTP rate limits (always on in production; off in tests unless enabled). */
  rateLimit: boolean;
  /** Per-request access log lines. */
  logRequests: boolean;
  livekit: { url?: string; apiKey?: string; apiSecret?: string };
  razorpay: { keyId?: string; keySecret?: string; webhookSecret?: string };
  /** Web push (VAPID). Push notifications are off unless VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are both set. */
  webPush?: WebPushConfig;
  /** SMS gateway for login codes (SMS_PROVIDER, services/sms.ts). Required in production; dev mode never texts. */
  sms?: SmsConfig;
  /**
   * Round 6: Cloudflare Turnstile keys for the login challenge, asked for only when one phone's code requests come from
   * several networks (TURNSTILE_SITE_KEY + TURNSTILE_SECRET_KEY, services/captcha.ts). Optional: off when unset.
   */
  captcha?: CaptchaConfig;
  /**
   * Admins are alerted (at most once an hour) when more login texts than this went out in the last hour: someone may
   * be draining the SMS balance. Logins are never refused for it. 0 turns the alert off (OTP_SMS_ALERT_PER_HOUR).
   */
  otpSmsAlertPerHour: number;
  fees: {
    defaultCommissionBps: number; // 800 = 8%
    gstOnCommissionBps: number; // 1800 = 18%
    tdsBps: number; // 10 = 0.1% (Sec 194-O / 393)
    shippingFeePaise: number; // flat per seller per show
  };
  rules: {
    antiSnipeMs: number;
    minTimerSeconds: number;
    maxTimerSeconds: number;
    /**
     * Exposure limit (paise) of an account that is not qualified yet: active bid holds plus orders not yet
     * delivered may not exceed it. users.bid_limit_paise (set by an admin) overrides it for one account.
     */
    defaultBidLimitPaise: number;
    /** Exposure limit (paise) once the account is qualified (NEW_USER_ORDER_THRESHOLD real orders delivered). */
    trustedBidLimitPaise: number;
    /** Delivered orders (₹200+ each, from 2+ sellers) that make an account "qualified" for the trusted limit. */
    newUserOrderThreshold: number;
    disputeWindowHours: number;
    shipWithinHours: number;
    autoDeliverDays: number;
    bidThrottleMs: number;
    chatThrottleMs: number;
    maxBuyNowQty: number;
    /** Socket events allowed per socket per window (all events together). */
    socketEventsPerWindow: number;
    socketWindowMs: number;
    /** Background-job thresholds. */
    staleLiveShowHours: number;
    idleLiveShowMinutes: number;
    scheduledShowGraceHours: number;
    autoRefundAfterShipByHours: number;
    strikesToSuspend: number;
    strikeWindowDays: number;
    minWithdrawalPaise: number;
  };
  /** The operating company, customer care and grievance officer (GET /api/platform). */
  platform: PlatformInfo;
  jobsIntervalMs: number;
  /** Error tracking DSN (optional). Errors go to Sentry when @sentry/node is installed; see lib/observability.ts. */
  sentryDsn?: string;
}

/** Thrown when the configuration is unsafe or incomplete. The message lists every problem. */
export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`Refusing to start, fix the configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** Loads server/.env into process.env when it exists. Variables already set in the environment win. */
export function loadDotEnv(file = resolve(SERVER_ROOT, '.env')): string | null {
  if (!existsSync(file)) return null;
  process.loadEnvFile(file);
  return file;
}

export function parseTrustProxy(v: string | undefined): boolean | number | string {
  const s = (v ?? '').trim();
  // Default: trust only proxies on private networks (PaaS routers, k8s ingress, a local nginx).
  // A client connecting straight from the internet can then never spoof X-Forwarded-For.
  if (!s) return 'loopback, linklocal, uniquelocal';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^\d+$/.test(s)) return Number(s);
  return s;
}

function parseCors(v: string | undefined, devMode: boolean): string | string[] | false {
  const s = (v ?? '').trim();
  if (!s) return devMode ? 'http://localhost:5173' : false;
  const list = s.split(',').map((x) => x.trim()).filter(Boolean);
  return list.length === 1 ? list[0] : list;
}

/**
 * The policy numbers the legal pages quote (GET /api/platform `rules`, round 4 B1) must be whole numbers in the
 * unit the policy states them in, or the page would print "48.5 hours" or round a rule that is enforced differently.
 */
function policyProblems(c: Pick<AppConfig, 'fees' | 'rules'>): string[] {
  const out: string[] = [];
  const whole = (name: string, v: number, max = Number.MAX_SAFE_INTEGER) => {
    if (!Number.isSafeInteger(v) || v < 0 || v > max) out.push(`${name} must be a whole number from 0 to ${max.toLocaleString('en-IN')}`);
  };
  whole('COMMISSION_BPS', c.fees.defaultCommissionBps, MAX_COMMISSION_BPS);
  whole('GST_ON_COMMISSION_BPS', c.fees.gstOnCommissionBps, 10_000);
  whole('TDS_BPS', c.fees.tdsBps, 10_000);
  whole('SHIPPING_FEE_PAISE', c.fees.shippingFeePaise, MAX_SHIPPING_FEE_PAISE);
  if (!Number.isSafeInteger(c.rules.antiSnipeMs) || c.rules.antiSnipeMs < 0 || c.rules.antiSnipeMs % 1000 !== 0) {
    out.push('ANTI_SNIPE_MS must be a whole number of seconds in milliseconds (e.g. 5000)');
  }
  whole('DISPUTE_WINDOW_HOURS', c.rules.disputeWindowHours);
  whole('SHIP_WITHIN_HOURS', c.rules.shipWithinHours);
  whole('AUTO_DELIVER_DAYS', c.rules.autoDeliverDays);
  whole('AUTO_REFUND_AFTER_SHIP_BY_HOURS', c.rules.autoRefundAfterShipByHours);
  whole('NEW_USER_ORDER_THRESHOLD', c.rules.newUserOrderThreshold);
  whole('STRIKES_TO_SUSPEND', c.rules.strikesToSuspend);
  whole('STRIKE_WINDOW_DAYS', c.rules.strikeWindowDays);
  whole('MIN_WITHDRAWAL_PAISE', c.rules.minWithdrawalPaise, MAX_WITHDRAWAL_PAISE);
  return out;
}

/** Format problems in the platform info (any mode: a value that is set must be valid). */
function platformProblems(p: PlatformInfo): string[] {
  const out: string[] = [];
  if (p.companyLegalName.length > 200) out.push('COMPANY_LEGAL_NAME must be at most 200 characters');
  if (p.companyAddress.length > 500) out.push('COMPANY_ADDRESS must be at most 500 characters');
  if (!EMAIL_RE.test(p.supportEmail)) out.push('SUPPORT_EMAIL must be an email address, e.g. support@yourdomain.in');
  if (p.grievanceOfficer.name.length > 120) out.push('GRIEVANCE_OFFICER_NAME must be at most 120 characters');
  if (!EMAIL_RE.test(p.grievanceOfficer.email)) out.push('GRIEVANCE_OFFICER_EMAIL must be an email address, e.g. grievance@yourdomain.in');
  if (p.gstin && !GSTIN_RE.test(p.gstin)) out.push('COMPANY_GSTIN must be a 15-character GSTIN, e.g. 29ABCDE1234F1Z5');
  if (p.cin && !CIN_RE.test(p.cin)) out.push('COMPANY_CIN must be a 21-character CIN (e.g. U74999KA2026PTC123456) or an LLPIN (e.g. ABC-1234)');
  if (p.supportPhone && !PHONE_RE.test(p.supportPhone)) out.push('SUPPORT_PHONE must be a phone number, e.g. +91 80 1234 5678');
  if (p.grievanceOfficer.phone && !PHONE_RE.test(p.grievanceOfficer.phone)) {
    out.push('GRIEVANCE_OFFICER_PHONE must be a phone number, e.g. +91 80 1234 5678');
  }
  return out;
}

/**
 * Production only: the dev defaults (or example domains) must never reach buyers, receipts or Razorpay's KYC
 * review. `missing` are the required variables already reported as unset (no second message for those).
 */
function platformPlaceholders(p: PlatformInfo, missing: readonly string[]): string[] {
  const out: string[] = [];
  const check = (name: string, bad: boolean, message: string) => {
    if (bad && !missing.includes(name)) out.push(`${name} ${message}`);
  };
  const exampleDomain = (email: string) => /@(?:[\w-]+\.)*(?:example|test|invalid|localhost)(?:\.[a-z]+)?$/i.test(email);
  check('COMPANY_ADDRESS', /not configured/i.test(p.companyAddress), 'is still the "not configured" placeholder: set the registered office address');
  check('GRIEVANCE_OFFICER_NAME', /not configured/i.test(p.grievanceOfficer.name), 'is still a placeholder: name the grievance officer');
  check('SUPPORT_EMAIL', exampleDomain(p.supportEmail), 'uses an example domain: set a mailbox people can write to');
  check('GRIEVANCE_OFFICER_EMAIL', exampleDomain(p.grievanceOfficer.email), 'uses an example domain: set a mailbox people can write to');
  return out;
}

/** The configuration, or a ConfigError that lists every problem. */
export function loadConfig(overrides: Partial<AppConfig> = {}, env: Env = process.env): AppConfig {
  const { config, problems } = inspectConfig(overrides, env);
  if (problems.length) throw new ConfigError(problems);
  return config;
}

/**
 * The configuration and every problem with it, without throwing: the preflight CLI (cli/preflight.ts) prints them
 * all and still checks the services that are configured. With problems, `config` is a best effort.
 */
export function inspectConfig(overrides: Partial<AppConfig> = {}, env: Env = process.env): { config: AppConfig; problems: string[] } {
  const problems: string[] = [];
  const num = (name: string, fallback: number): number => {
    const v = env[name];
    if (v === undefined || v === '') return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) {
      problems.push(`${name} must be a number`);
      return fallback;
    }
    return n;
  };
  const str = (name: string) => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  // Relative paths resolve against the server package, not the current working directory.
  const path = (p: string) => (p.startsWith('memory://') || isAbsolute(p) ? p : resolve(SERVER_ROOT, p));

  const mode = (env.NODE_ENV ?? '').trim();
  const devMode = mode === 'development' || mode === 'test';
  const isTest = mode === 'test';
  const apiOnly = env.API_ONLY === '1';
  // Production serves the built web app from the same process. Dev uses Vite's server (port 5173) instead,
  // so the default applies outside dev mode only; WEB_DIST_DIR always wins and API_ONLY=1 always turns it off.
  const defaultWebDist = !devMode && existsSync(join(DEFAULT_WEB_DIST_DIR, 'index.html')) ? DEFAULT_WEB_DIST_DIR : undefined;

  const s3Vars = ['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const;
  const s3Set = s3Vars.filter((k) => str(k));
  let s3: S3Config | undefined;
  if (s3Set.length === s3Vars.length) {
    const region = str('S3_REGION')!;
    s3 = {
      bucket: str('S3_BUCKET')!,
      region,
      endpoint: (str('S3_ENDPOINT') ?? `https://s3.${region}.amazonaws.com`).replace(/\/+$/, ''),
      accessKeyId: str('S3_ACCESS_KEY')!,
      secretAccessKey: str('S3_SECRET_KEY')!,
      publicUrl: str('S3_PUBLIC_URL')?.replace(/\/+$/, ''),
      prefix: (str('S3_PREFIX') ?? 'uploads/').replace(/^\/+/, ''),
    };
  } else if (s3Set.length > 0) {
    problems.push(`S3 storage is half configured: set all of ${s3Vars.join(', ')} (missing ${s3Vars.filter((k) => !str(k)).join(', ')})`);
  }

  const vapidPublic = str('VAPID_PUBLIC_KEY');
  const vapidPrivate = str('VAPID_PRIVATE_KEY');
  let webPush: WebPushConfig | undefined;
  if (vapidPublic && vapidPrivate) {
    const subject = str('VAPID_SUBJECT') ?? str('PUBLIC_URL')?.replace(/\/+$/, '');
    const vapidProblems: string[] = [];
    if (base64UrlBytes(vapidPublic) !== 65) vapidProblems.push('VAPID_PUBLIC_KEY must be a URL-safe base64 P-256 public key (npx web-push generate-vapid-keys)');
    if (base64UrlBytes(vapidPrivate) !== 32) vapidProblems.push('VAPID_PRIVATE_KEY must be a URL-safe base64 private key (npx web-push generate-vapid-keys)');
    if (!subject) vapidProblems.push('Web push needs a contact: set VAPID_SUBJECT=mailto:ops@yourdomain (or PUBLIC_URL)');
    else if (!/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s/]+.*)$/.test(subject) && !(devMode && /^http:\/\/localhost(:\d+)?$/.test(subject))) {
      vapidProblems.push('VAPID_SUBJECT must be mailto:you@yourdomain or an https:// URL');
    }
    problems.push(...vapidProblems);
    if (!vapidProblems.length) webPush = { publicKey: vapidPublic, privateKey: vapidPrivate, subject: subject! };
  } else if (vapidPublic || vapidPrivate) {
    problems.push('Web push is half configured: set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (npx web-push generate-vapid-keys), or neither');
  }

  // Login codes by SMS (go-live kit G1): a named provider must be complete, and production must name one.
  const smsEnv = smsFromEnv(env, { required: !devMode && !overrides.sms });
  problems.push(...smsEnv.problems);
  // The optional login challenge (round 6): both keys or neither.
  const captchaEnv = captchaFromEnv(env, { allowTestKeys: devMode });
  problems.push(...captchaEnv.problems);

  // Who runs the marketplace (round 3): legal pages, receipts, statements. Dev gets obviously-unconfigured defaults.
  const supportEmail = str('SUPPORT_EMAIL') ?? DEV_PLATFORM.supportEmail;
  const platform: PlatformInfo = {
    companyLegalName: str('COMPANY_LEGAL_NAME') ?? DEV_PLATFORM.companyLegalName,
    companyAddress: str('COMPANY_ADDRESS') ?? DEV_PLATFORM.companyAddress,
    cin: str('COMPANY_CIN')?.toUpperCase() ?? null,
    gstin: str('COMPANY_GSTIN')?.toUpperCase() ?? null,
    supportEmail,
    supportPhone: str('SUPPORT_PHONE') ?? null,
    grievanceOfficer: {
      name: str('GRIEVANCE_OFFICER_NAME') ?? DEV_PLATFORM.grievanceOfficerName,
      email: str('GRIEVANCE_OFFICER_EMAIL') ?? supportEmail,
      phone: str('GRIEVANCE_OFFICER_PHONE') ?? null,
    },
  };

  const base: AppConfig = {
    mode,
    devMode,
    isProd: !devMode,
    port: num('PORT', 4000),
    jwtSecret: str('JWT_SECRET') ?? (devMode ? DEV_JWT_SECRET : ''),
    dataEncryptionKey: (str('DATA_ENCRYPTION_KEY') ?? (devMode ? DEV_DATA_KEY : '')).toLowerCase(),
    corsOrigin: parseCors(env.CORS_ORIGIN, devMode),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    publicUrl: str('PUBLIC_URL')?.replace(/\/+$/, ''),
    databaseUrl: str('DATABASE_URL'),
    pgPoolMax: num('PG_POOL_MAX', 10),
    pgliteDir: path(str('PGLITE_DIR') ?? './data/pglite'),
    uploadsDir: path(str('UPLOADS_DIR') ?? './uploads'),
    s3,
    webDistDir: apiOnly ? undefined : str('WEB_DIST_DIR') ? path(str('WEB_DIST_DIR')!) : defaultWebDist,
    seedDemo: devMode && env.SEED_DEMO !== '0',
    // In dev every OTP is this fixed code. In production a real SMS provider must be wired in.
    devOtp: devMode ? (str('DEV_OTP') ?? '123456') : undefined,
    devTopups: devMode,
    rateLimit: env.RATE_LIMIT ? env.RATE_LIMIT !== '0' : !isTest,
    logRequests: env.LOG_REQUESTS ? env.LOG_REQUESTS !== '0' : !isTest,
    livekit: { url: str('LIVEKIT_URL'), apiKey: str('LIVEKIT_API_KEY'), apiSecret: str('LIVEKIT_API_SECRET') },
    razorpay: {
      keyId: str('RAZORPAY_KEY_ID'),
      keySecret: str('RAZORPAY_KEY_SECRET'),
      webhookSecret: str('RAZORPAY_WEBHOOK_SECRET'),
    },
    webPush,
    sms: smsEnv.sms,
    captcha: captchaEnv.captcha,
    otpSmsAlertPerHour: num('OTP_SMS_ALERT_PER_HOUR', 500),
    fees: {
      defaultCommissionBps: num('COMMISSION_BPS', 800),
      gstOnCommissionBps: num('GST_ON_COMMISSION_BPS', 1800),
      tdsBps: num('TDS_BPS', 10),
      shippingFeePaise: num('SHIPPING_FEE_PAISE', 7900),
    },
    rules: {
      antiSnipeMs: num('ANTI_SNIPE_MS', 5000),
      minTimerSeconds: 5,
      maxTimerSeconds: 300,
      defaultBidLimitPaise: num('DEFAULT_BID_LIMIT_PAISE', 25_000_00),
      trustedBidLimitPaise: num('TRUSTED_BID_LIMIT_PAISE', 1_00_000_00),
      newUserOrderThreshold: num('NEW_USER_ORDER_THRESHOLD', 3),
      disputeWindowHours: num('DISPUTE_WINDOW_HOURS', 48),
      shipWithinHours: num('SHIP_WITHIN_HOURS', 48),
      autoDeliverDays: num('AUTO_DELIVER_DAYS', 10),
      bidThrottleMs: 250,
      chatThrottleMs: 800,
      maxBuyNowQty: 5,
      socketEventsPerWindow: num('SOCKET_EVENTS_PER_WINDOW', 20),
      socketWindowMs: num('SOCKET_WINDOW_MS', 5000),
      staleLiveShowHours: num('STALE_LIVE_SHOW_HOURS', 6),
      idleLiveShowMinutes: num('IDLE_LIVE_SHOW_MINUTES', 30),
      scheduledShowGraceHours: num('SCHEDULED_SHOW_GRACE_HOURS', 24),
      autoRefundAfterShipByHours: num('AUTO_REFUND_AFTER_SHIP_BY_HOURS', 72),
      strikesToSuspend: num('STRIKES_TO_SUSPEND', 5),
      strikeWindowDays: num('STRIKE_WINDOW_DAYS', 30),
      minWithdrawalPaise: num('MIN_WITHDRAWAL_PAISE', 100_00),
    },
    jobsIntervalMs: num('JOBS_INTERVAL_MS', 60_000),
    platform,
    sentryDsn: str('SENTRY_DSN'),
  };
  const config: AppConfig = { ...base, ...overrides };

  // ---------------------------------------------------------------- validation
  if (!/^[0-9a-f]{64}$/.test(config.dataEncryptionKey)) {
    problems.push(
      config.dataEncryptionKey
        ? 'DATA_ENCRYPTION_KEY must be 64 hex characters (32 bytes): openssl rand -hex 32'
        : 'DATA_ENCRYPTION_KEY is required (64 hex characters): openssl rand -hex 32',
    );
  }
  const { keyId, keySecret, webhookSecret } = config.razorpay;
  if (Boolean(keyId) !== Boolean(keySecret)) problems.push('Set both RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET, or neither');
  if (config.devOtp !== undefined && !/^\d{6}$/.test(config.devOtp)) problems.push('DEV_OTP must be exactly 6 digits');
  if (config.publicUrl && !/^https?:\/\/[^/\s]+$/.test(config.publicUrl)) {
    problems.push('PUBLIC_URL must be an absolute origin such as https://boli.in (no path)');
  }
  if (!Number.isInteger(config.pgPoolMax) || config.pgPoolMax < 1) problems.push('PG_POOL_MAX must be a positive integer');
  if (!Number.isSafeInteger(config.otpSmsAlertPerHour) || config.otpSmsAlertPerHour < 0) {
    problems.push('OTP_SMS_ALERT_PER_HOUR must be a whole number of texts per hour (0 turns the alert off)');
  }
  // DATABASE_URL's sslmode / sslrootcert, read the way the server will use them (db/tls.ts): an unknown sslmode, a
  // node-postgres-only setting or a CA file that can't be read stops the boot here, with the reason.
  if (config.databaseUrl) {
    try {
      pgConnection(config.databaseUrl);
    } catch (err) {
      problems.push(err instanceof DatabaseUrlError ? err.message : `DATABASE_URL can't be used: ${(err as Error).message}`);
    }
  }
  // Both are used while the app is built (the CSP header names the image origin; Express compiles 'trust proxy'), so a
  // bad value would pass this check and then crash-loop the server at boot (runtime-5).
  if (config.s3?.publicUrl && !isAbsoluteHttpUrl(config.s3.publicUrl)) {
    problems.push(`S3_PUBLIC_URL must be an absolute URL starting with https:// (e.g. https://photos.boli.in), not ${quoted(config.s3.publicUrl)}`);
  }
  if (config.s3 && !isAbsoluteHttpUrl(config.s3.endpoint)) {
    problems.push(`S3_ENDPOINT must be an absolute URL such as https://<account>.r2.cloudflarestorage.com, not ${quoted(config.s3.endpoint)}`);
  }
  try {
    express().set('trust proxy', config.trustProxy);
  } catch (err) {
    problems.push(
      `TRUST_PROXY ${quoted(String(config.trustProxy))} is not valid (${(err as Error).message}): use a hop count such as 1, true or false, ` +
        'or proxy addresses and ranges (comma-separated, e.g. 10.0.0.0/8) and the names loopback, linklocal, uniquelocal',
    );
  }
  const { defaultBidLimitPaise, trustedBidLimitPaise } = config.rules;
  if (!Number.isSafeInteger(defaultBidLimitPaise) || defaultBidLimitPaise < 0) {
    problems.push('DEFAULT_BID_LIMIT_PAISE must be a whole number of paise (e.g. 2500000 for ₹25,000)');
  }
  if (!Number.isSafeInteger(trustedBidLimitPaise) || trustedBidLimitPaise < defaultBidLimitPaise) {
    problems.push('TRUSTED_BID_LIMIT_PAISE must be a whole number of paise, at least DEFAULT_BID_LIMIT_PAISE');
  }
  problems.push(...policyProblems(config));

  problems.push(...platformProblems(config.platform));

  if (!config.devMode) {
    const secret = config.jwtSecret;
    if (!secret) problems.push('JWT_SECRET is required: openssl rand -hex 32');
    else if (secret.length < 32) problems.push('JWT_SECRET must be at least 32 characters');
    else if (KNOWN_PLACEHOLDER_SECRETS.has(secret) || /change[-_ ]?me/i.test(secret)) {
      problems.push('JWT_SECRET is a placeholder from the docs; generate one: openssl rand -hex 32');
    }
    // Consumer Protection (E-Commerce) Rules 2020: the operator's legal name and address, customer care and a
    // grievance officer must be on the site; Razorpay's KYC also checks them on the Contact / legal pages.
    const missing = overrides.platform ? [] : PLATFORM_REQUIRED_IN_PROD.filter((name) => !str(name));
    for (const name of missing) problems.push(`${name} is required in production (shown on the legal pages, receipts and seller statements)`);
    problems.push(...platformPlaceholders(config.platform, missing));
    if (keyId && keySecret && !webhookSecret) {
      problems.push('RAZORPAY_WEBHOOK_SECRET is required when Razorpay keys are set (payments must be confirmed by webhook)');
    }
    // RATE_LIMIT=0 is a test switch: it turns off the login-code, bid, upload and export limits that the site and its
    // published rules (GET /api/platform) promise.
    if (!config.rateLimit) problems.push('RATE_LIMIT=0 turns off every rate limit (login codes, uploads, exports): it is for tests only, remove it in production');
    if (!config.databaseUrl && env.ALLOW_PGLITE !== '1') {
      problems.push('DATABASE_URL is required in production: a managed Postgres 16 database (docs/GO-LIVE.md step 2)');
    } else if (!config.databaseUrl) {
      // The embedded database's default folder (./data/pglite, inside the app) is wiped whenever the app is reinstalled or
      // its container recreated, e.g. by every deploy (deploy-2, login-4): never pick it by accident.
      const dir = overrides.pgliteDir ?? str('PGLITE_DIR');
      if (!dir || !isAbsolute(dir)) {
        problems.push(
          'ALLOW_PGLITE=1 needs PGLITE_DIR set to an absolute path on a persistent disk (e.g. /var/lib/boli/pglite): the default, ' +
            './data/pglite inside the app folder, is lost whenever the app is reinstalled or its container is recreated. ' +
            'The real launch uses DATABASE_URL (managed Postgres, docs/GO-LIVE.md step 2)',
        );
      }
    }
    if (!config.s3 && !str('UPLOADS_DIR') && overrides.uploadsDir === undefined) {
      problems.push('Configure image storage: S3_BUCKET/S3_REGION/S3_ACCESS_KEY/S3_SECRET_KEY (recommended), or UPLOADS_DIR on a persistent volume');
    }
    if (!apiOnly) {
      if (config.webDistDir && !existsSync(join(config.webDistDir, 'index.html'))) {
        problems.push(`WEB_DIST_DIR ${config.webDistDir} has no index.html (build the web app: npm ci --include=dev && npm run build, or set API_ONLY=1)`);
      } else if (!config.webDistDir && !('webDistDir' in overrides)) {
        // Never boot into a silent "Cannot GET /" while /api/health says ok.
        problems.push(
          `No web build at ${DEFAULT_WEB_DIST_DIR}: build it (npm ci --include=dev && npm run build), set WEB_DIST_DIR, ` +
            'or set API_ONLY=1 if the web app is hosted elsewhere',
        );
      }
    }
  }
  return { config, problems };
}

/** One-line-per-setting summary for the boot log. Never prints secrets. */
export function describeConfig(c: AppConfig): string[] {
  const host = (u?: string) => {
    try {
      return u ? new URL(u).host : undefined;
    } catch {
      return 'invalid URL';
    }
  };
  return [
    `Mode     : ${c.devMode ? `DEVELOPMENT (NODE_ENV=${c.mode})` : `production${c.mode ? ` (NODE_ENV=${c.mode})` : ' (NODE_ENV unset)'}`}`,
    `Database : ${c.databaseUrl ? `Postgres ${databaseHost(c.databaseUrl) ?? 'invalid URL'} (${describeDbTls(c.databaseUrl)})` : `PGlite at ${c.pgliteDir}`}`,
    `Storage  : ${c.s3 ? `S3 bucket ${c.s3.bucket} (${host(c.s3.endpoint)})` : `local disk ${c.uploadsDir}`}`,
    `Video    : ${c.livekit.url && c.livekit.apiKey && c.livekit.apiSecret ? `LiveKit ${host(c.livekit.url)}` : 'not configured'}`,
    `Payments : ${c.razorpay.keyId && c.razorpay.keySecret ? 'Razorpay' : c.devTopups ? 'dev wallet (instant top-ups)' : 'not configured (top-ups disabled)'}`,
    `Push     : ${c.webPush ? `web push on (${c.webPush.subject})` : 'off (set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY)'}`,
    `SMS      : ${c.devOtp ? 'off (dev mode: fixed OTP, no texts)' : (describeSms(c.sms) ?? 'not configured (OTP logins are refused)')}`,
    `Login    : ${c.captcha ? 'challenge on (Cloudflare Turnstile, when a phone asks from several networks)' : 'no challenge (TURNSTILE_* unset, optional)'}`,
    `Web app  : ${c.webDistDir ?? 'not served (API only)'}`,
    `Proxy    : trust proxy = ${JSON.stringify(c.trustProxy)}`,
    `Operator : ${c.platform.companyLegalName}${c.platform.gstin ? ` (GSTIN ${c.platform.gstin})` : ''}; grievance officer ${c.platform.grievanceOfficer.name}`,
  ];
}
