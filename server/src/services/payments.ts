// Wallet top-ups. Razorpay when keys are configured; an instant "dev" provider in dev mode only.
// Money is collected through a licensed payment aggregator (Razorpay) so the platform never
// holds buyer funds in its own bank account (RBI payment-aggregator rules).
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../config.ts';
import type { Queryable } from '../db/index.ts';

const API = 'https://api.razorpay.com/v1';

export const razorpayEnabled = (c: AppConfig) => Boolean(c.razorpay.keyId && c.razorpay.keySecret);

/** 'live' (rzp_live_...) or 'test' (rzp_test_...) from the key id; null for anything else. Stored on each top-up (topups.key_mode). */
export function razorpayKeyMode(keyId: string | undefined): 'live' | 'test' | null {
  if (keyId?.startsWith('rzp_live_')) return 'live';
  if (keyId?.startsWith('rzp_test_')) return 'test';
  return null;
}

/**
 * Pre-launch audit firstlaunch-1 / deploy-3: the dry run pays with Razorpay TEST keys, and a test payment credits the
 * wallet like a real one. On a database that goes live with those credits, test money is spendable and withdrawable
 * as real balance. With live keys, the preflight fails (✗) and the server warns at boot while this is above zero.
 * Paid ('paid' = credited) top-ups whose key_mode is 'test' (needs migration 008).
 */
export async function countPaidTestTopups(q: Queryable): Promise<number> {
  const { rows } = await q.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM topups WHERE key_mode = 'test' AND status = 'paid'`);
  return rows[0]?.n ?? 0;
}

/** The preflight's ✗ line and the boot warning for paid test-mode top-ups on a server with live keys. */
export function testMoneyProblem(n: number): string {
  return (
    `This database holds ${n} top-up${n === 1 ? '' : 's'} paid with Razorpay TEST keys (the dry run). Going live on it would turn test ` +
    'money into real wallet balances: point DATABASE_URL at a fresh, empty database (docs/GO-LIVE.md step 6).'
  );
}

/**
 * Every event the webhook must be subscribed to (SECURITY-13). Without the refund and dispute events a
 * refunded or charged-back top-up is never taken back out of the wallet. Keep .env.example in sync.
 */
export const RAZORPAY_WEBHOOK_EVENTS = [
  'payment.captured',
  'order.paid',
  'refund.created',
  'refund.processed',
  'refund.failed',
  'payment.dispute.created',
  'payment.dispute.won',
] as const;

export class RazorpayError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(c: AppConfig, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  if (!razorpayEnabled(c)) throw new RazorpayError(0, 'Razorpay is not configured');
  const auth = Buffer.from(`${c.razorpay.keyId}:${c.razorpay.keySecret}`).toString('base64');
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new RazorpayError(res.status, `Razorpay ${method} ${path} failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
  return (await res.json()) as T;
}

export function createRazorpayOrder(c: AppConfig, amountPaise: number, receipt: string) {
  return call<{ id: string; amount: number }>(c, 'POST', '/orders', {
    amount: amountPaise,
    currency: 'INR',
    receipt,
    notes: { purpose: 'boli_wallet_topup' },
  });
}

export interface RazorpayPayment {
  id: string;
  order_id: string | null;
  amount: number;
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
}

export const PAYMENT_ID_RE = /^pay_[A-Za-z0-9]{6,40}$/;

export function fetchRazorpayPayment(c: AppConfig, paymentId: string) {
  return call<RazorpayPayment>(c, 'GET', `/payments/${encodeURIComponent(paymentId)}`);
}

export function captureRazorpayPayment(c: AppConfig, paymentId: string, amountPaise: number) {
  return call<RazorpayPayment>(c, 'POST', `/payments/${encodeURIComponent(paymentId)}/capture`, { amount: amountPaise, currency: 'INR' });
}

export type PaymentCheck =
  | { ok: true; status: 'captured' }
  | { ok: true; status: 'pending' } // authorized, capture didn't go through yet: the webhook will credit it
  | { ok: false; reason: 'MISMATCH' | 'FAILED' };

/**
 * A checkout signature only proves a payment was authorized. Before crediting spendable wallet money,
 * confirm with Razorpay that the payment belongs to this order, is for the exact amount in INR and is
 * captured, capturing it ourselves when the account isn't set to auto-capture.
 */
export async function confirmTopupPayment(
  c: AppConfig,
  topup: { provider_order_id: string; amount_paise: number },
  paymentId: string,
): Promise<PaymentCheck> {
  const p = await fetchRazorpayPayment(c, paymentId);
  if (p.order_id !== topup.provider_order_id || p.amount !== topup.amount_paise || p.currency !== 'INR') {
    return { ok: false, reason: 'MISMATCH' };
  }
  if (p.status === 'captured') return { ok: true, status: 'captured' };
  if (p.status !== 'authorized') return { ok: false, reason: 'FAILED' };
  try {
    const captured = await captureRazorpayPayment(c, paymentId, topup.amount_paise);
    if (captured.status === 'captured') return { ok: true, status: 'captured' };
  } catch (err) {
    // Auto-capture may have won the race; look again before giving up.
    const again = await fetchRazorpayPayment(c, paymentId).catch(() => null);
    if (again?.status === 'captured') return { ok: true, status: 'captured' };
    console.error('[payments] capture failed', paymentId, err);
  }
  return { ok: true, status: 'pending' };
}

function safeEqualHex(a: string, b: string) {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Checkout callback signature: HMAC_SHA256(order_id|payment_id, key_secret). Never valid without a secret. */
export function verifyCheckoutSignature(c: AppConfig, orderId: string, paymentId: string, signature: string) {
  if (!c.razorpay.keySecret) return false;
  const expected = createHmac('sha256', c.razorpay.keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  return safeEqualHex(expected, signature);
}

/** Webhook signature: HMAC_SHA256(raw_body, webhook_secret). */
export function verifyWebhookSignature(c: AppConfig, rawBody: Buffer, signature: string) {
  if (!c.razorpay.webhookSecret || !Buffer.isBuffer(rawBody)) return false;
  const expected = createHmac('sha256', c.razorpay.webhookSecret).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature);
}
