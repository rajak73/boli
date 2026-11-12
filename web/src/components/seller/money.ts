// Exact rupee <-> paise helpers for seller and admin forms. Money is integer paise everywhere;
// typed amounts are parsed with string arithmetic so '0.29' is 29 paise, never 28.999….

/** Server-side ceiling for any single price (₹1 crore). */
export const MAX_PRICE_PAISE = 10_000_000_00;

/**
 * Cleans what a person types into a rupee field: digits plus at most one decimal point
 * with up to two decimals. Commas, spaces and the ₹ sign are dropped.
 */
export function cleanRupeeInput(v: string): string {
  let out = '';
  let dot = false;
  let decimals = 0;
  for (const ch of v) {
    if (ch >= '0' && ch <= '9') {
      if (dot) {
        if (decimals >= 2) continue;
        decimals += 1;
      }
      out += ch;
    } else if (ch === '.' && !dot) {
      dot = true;
      out += out ? '.' : '0.';
    }
  }
  return out;
}

/** '499' -> 49900, '499.5' -> 49950, '' / '.' / junk -> null. Exact (no floating point). */
export function rupeesToPaise(v: string): number | null {
  const m = /^(\d{0,9})(?:\.(\d{0,2}))?$/.exec(v.trim());
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] || '0') * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** 49900 -> '499', 49950 -> '499.50' (for pre-filling inputs). */
export function paiseToInput(p: number | null | undefined): string {
  if (p == null || !Number.isFinite(p)) return '';
  const whole = Math.trunc(p / 100);
  const frac = Math.abs(p % 100);
  return frac ? `${whole}.${String(frac).padStart(2, '0')}` : String(whole);
}

/** Commission in basis points -> '8' / '7.5' (percent, for inputs). */
export const bpsToPercentInput = (b: number) => paiseToInput(b);
/** '7.5' -> 750 bps. Same arithmetic as rupees -> paise (two decimals). */
export const percentInputToBps = (v: string) => rupeesToPaise(v);

export interface FeeRates {
  gstOnCommissionBps: number;
  tdsBps: number;
}
/** Statutory defaults (18% GST on commission, 0.1% TDS u/s 194-O); the server may send its own. */
export const DEFAULT_FEE_RATES: FeeRates = { gstOnCommissionBps: 1800, tdsBps: 10 };

const bps = (amount: number, basisPoints: number) => Math.round((amount * basisPoints) / 10_000);

export interface SettlementEstimate {
  gross: number;
  commission: number;
  gst: number;
  tds: number;
  net: number;
}

/**
 * What the seller receives when an order's escrow is released. Mirrors the server's settle():
 * settles on (total - refunded), commission on max(0, items - refunded), GST on the commission,
 * TDS on the settled gross.
 */
export function estimateSettlement(
  o: { itemsTotalPaise: number; shippingPaise: number; refundedPaise?: number | null; commissionBps: number },
  rates: FeeRates = DEFAULT_FEE_RATES,
): SettlementEstimate {
  const refunded = o.refundedPaise ?? 0;
  const gross = Math.max(0, o.itemsTotalPaise + o.shippingPaise - refunded);
  const commission = bps(Math.max(0, o.itemsTotalPaise - refunded), o.commissionBps);
  const gst = bps(commission, rates.gstOnCommissionBps);
  const tds = bps(gross, rates.tdsBps);
  return { gross, commission, gst, tds, net: gross - commission - gst - tds };
}
