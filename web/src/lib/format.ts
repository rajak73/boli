// Money is integer paise everywhere. These helpers only format/parse; they never do float maths on money.
const MINUS = '−'; // typographic minus: "−₹50"

function splitPaise(paise: number | null | undefined) {
  const p = Math.round(Number.isFinite(paise as number) ? (paise as number) : 0);
  const a = Math.abs(p);
  return { negative: p < 0, whole: (a - (a % 100)) / 100, fraction: a % 100 };
}

/** ₹1,23,456 · ₹1,234.50 · −₹50. Shows paise only when there are any, always with two digits. */
export const rupees = (paise: number | null | undefined) => {
  const { negative, whole, fraction } = splitPaise(paise);
  const body = whole.toLocaleString('en-IN') + (fraction ? `.${String(fraction).padStart(2, '0')}` : '');
  return `${negative ? MINUS : ''}₹${body}`;
};

/** For money movements (wallet history): +₹500 · −₹1,079 · ₹0. */
export const rupeesSigned = (paise: number | null | undefined) => {
  const p = Math.round(paise ?? 0);
  if (p > 0) return `+${rupees(p)}`;
  return rupees(p); // negative already carries "−"
};

/**
 * Parses what a person typed in a rupee field ("1,250", "99.5", "₹ 10.05") into exact integer paise.
 * Returns null for anything that isn't a plain non-negative amount with at most two decimals.
 */
export function parseRupees(input: string): number | null {
  const s = input.replace(/[₹,\s]/g, '');
  const m = /^(\d{1,9})(?:\.(\d{0,2}))?$/.exec(s) ?? /^()\.(\d{1,2})$/.exec(s);
  if (!m) return null;
  const whole = m[1] ? Number(m[1]) : 0;
  const fraction = Number((m[2] ?? '').padEnd(2, '0') || '0');
  return whole * 100 + fraction;
}

/** Paise -> the text to put in a rupee input ("1234.5" style is avoided: 123450 -> "1234.50", 1000 -> "10"). */
export function rupeesInput(paise: number): string {
  const { whole, fraction } = splitPaise(Math.max(0, paise));
  return fraction ? `${whole}.${String(fraction).padStart(2, '0')}` : String(whole);
}

/** Keeps only what a rupee amount field may contain: digits and one dot with up to 2 decimals. */
export function cleanRupeesTyping(value: string): string {
  const s = value.replace(/[^\d.]/g, '');
  const dot = s.indexOf('.');
  if (dot < 0) return s.slice(0, 9);
  return `${s.slice(0, dot).slice(0, 9)}.${s.slice(dot + 1).replace(/\./g, '').slice(0, 2)}`;
}

/**
 * Normalises a typed or pasted Indian mobile number to 10 digits:
 * "+91 98765 43210" / "919876543210" / "09876543210" -> "9876543210".
 */
export function normalizeIndianPhone(value: string): string {
  let d = value.replace(/\D/g, '');
  if (d.length > 10 && d.startsWith('91')) d = d.slice(2);
  if (d.length > 10 && d.startsWith('0')) d = d.slice(1);
  return d.slice(0, 10);
}

export const isIndianMobile = (d: string) => /^[6-9]\d{9}$/.test(d);

export const CATEGORIES = [
  { id: 'diecast', label: 'Diecast', emoji: '🏎️' },
  { id: 'trading_cards', label: 'Cards', emoji: '🃏' },
  { id: 'anime_figures', label: 'Anime', emoji: '🗡️' },
  { id: 'sneakers', label: 'Sneakers', emoji: '👟' },
  { id: 'coins_notes', label: 'Coins', emoji: '🪙' },
  { id: 'comics', label: 'Comics', emoji: '📚' },
  { id: 'other', label: 'Other', emoji: '✨' },
] as const;

export const catEmoji = (id?: string | null) => CATEGORIES.find((c) => c.id === id)?.emoji ?? '✨';
export const catLabel = (id?: string | null) => CATEGORIES.find((c) => c.id === id)?.label ?? 'Collectibles';

// Times are India time everywhere (shows, ship-by, payouts): sellers and buyers must see the same clock.
// A phone set to another zone still sees IST, with an "IST" label so the time isn't mistaken for local.
const IST = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60_000; // India has no daylight saving
const istDay = (t: number) => Math.floor((t + IST_OFFSET_MS) / 86_400_000);
/** The device clock already shows India time (Asia/Kolkata, Asia/Calcutta or any +5:30 zone). */
const deviceOnIst = (at: Date) => at.getTimezoneOffset() === -330;

/** "in 12 min" · "Today 9:00 pm" · "Tomorrow 7:30 pm" · "Sat, 14 Nov, 8:00 pm", in IST. "" for a bad date. */
export function when(iso: string | Date | null | undefined) {
  if (iso === null || iso === undefined || iso === '') return '';
  const d = new Date(iso);
  const t = d.getTime();
  if (!Number.isFinite(t)) return '';
  const now = Date.now();
  const tz = deviceOnIst(d) ? '' : ' IST';
  const diffMin = Math.round((t - now) / 60000);
  if (diffMin > 0 && diffMin < 60) return `in ${diffMin} min`;
  const time = d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: IST }) + tz;
  const dd = istDay(t) - istDay(now);
  if (dd === 0) return `Today ${time}`;
  if (dd === 1) return `Tomorrow ${time}`;
  if (dd === -1) return `Yesterday ${time}`;
  return d.toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: IST }) + tz;
}

/** "12 Nov 2026, 9:05 pm" in IST (statements, packing slips, audit rows). */
export function dateTimeIst(iso: string | Date | number = Date.now()) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: IST }) + (deviceOnIst(d) ? '' : ' IST');
}

export function timeAgo(iso: string | Date) {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const rating = (sum: number, count: number) => (count ? (sum / count).toFixed(1) : 'New');

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const ORDER_STATUS: Record<string, { label: string; tone: string }> = {
  paid: { label: 'Paid · waiting to ship', tone: 'text-gold' },
  packed: { label: 'Packed', tone: 'text-gold' },
  shipped: { label: 'Shipped', tone: 'text-sky-400' },
  delivered: { label: 'Delivered', tone: 'text-good' },
  disputed: { label: 'Issue raised', tone: 'text-bad' },
  completed: { label: 'Completed', tone: 'text-good' },
  refunded: { label: 'Refunded', tone: 'text-muted' },
};

export const LEDGER_LABEL: Record<string, string> = {
  topup: 'Added money',
  sale: 'Purchase',
  refund: 'Refund',
  withdrawal: 'Withdrawal to UPI',
  withdrawal_cancelled: 'Withdrawal cancelled',
  withdrawal_rejected: 'Withdrawal returned',
};

/** Human label for a ledger kind, including kinds this build doesn't know yet. */
export const ledgerLabel = (kind: string) =>
  LEDGER_LABEL[kind] ?? (kind ? kind.charAt(0).toUpperCase() + kind.slice(1).replace(/_/g, ' ') : 'Transaction');

/** UPI virtual payment address, e.g. name@okaxis (same rule as the server). */
export const UPI_ID_RE = /^[\w.-]{2,}@[a-zA-Z]{2,}$/;

/** Mirrors the server's DEFAULT_BID_LIMIT_PAISE / TRUSTED_BID_LIMIT_PAISE (copy only; the server enforces). */
export const DEFAULT_BID_LIMIT_PAISE = 25_000_00;
export const TRUSTED_BID_LIMIT_PAISE = 1_00_000_00;
/** Delivered orders before the limit rises (server NEW_USER_ORDER_THRESHOLD). */
export const TRUSTED_AFTER_ORDERS = 3;

/**
 * Room left under the exposure limit: open bids (holds) and unshipped orders count against it.
 * null when the server didn't send a limit (older server, or logged out).
 */
export function bidRoom(m: { bidLimitPaise?: number | null; exposurePaise?: number | null } | null | undefined) {
  if (!m || m.bidLimitPaise == null || !Number.isFinite(m.bidLimitPaise)) return null;
  const limit = Math.max(0, Math.round(m.bidLimitPaise));
  const used = Math.max(0, Math.round(m.exposurePaise ?? 0));
  return { limit, used, left: Math.max(0, limit - used), pct: limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100 };
}

// Seller start-time inputs (<input type="datetime-local">) are India time on every phone, like every time shown.
/** A moment as a datetime-local value in IST: "2026-11-13T21:00". "" for a bad date. */
export function istInputValue(at: string | number | Date): string {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return '';
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 16);
}

/** A datetime-local value read as IST ("2026-11-13T21:00" is 15:30 UTC), or null when it isn't one. */
export function istInputToDate(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value ?? '');
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return new Date(Date.UTC(y, mo - 1, d, h, mi) - IST_OFFSET_MS);
}

/** Today at `hour`:00 IST, or tomorrow's if that has passed (the default start for a new show). */
export function nextIstAt(hour = 21, now: number = Date.now()): Date {
  const ist = new Date(now + IST_OFFSET_MS);
  let t = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hour, 0) - IST_OFFSET_MS;
  if (t < now) t += 86_400_000;
  return new Date(t);
}
