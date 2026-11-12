import { randomUUID } from 'node:crypto';

export const uid = () => randomUUID();

export class HttpError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const badRequest = (code: string, msg: string, extra?: Record<string, unknown>) =>
  new HttpError(400, code, msg, extra);
export const notFound = (what = 'Resource') => new HttpError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (msg = 'Not allowed') => new HttpError(403, 'FORBIDDEN', msg);
export const conflict = (code: string, msg: string) => new HttpError(409, code, msg);

/** Converts snake_case row keys to camelCase (recursively for plain objects/arrays). */
export function camel<T = any>(value: unknown): T {
  if (Array.isArray(value)) return value.map((v) => camel(v)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())] = camel(v);
    }
    return out as T;
  }
  return value as T;
}

/** ₹1,234 · ₹1,234.50 · −₹50 (Indian digit grouping; paise shown only when there are any). */
export const rupees = (paise: number) => {
  const abs = Math.abs(paise);
  const text = (abs / 100).toLocaleString('en-IN', {
    minimumFractionDigits: abs % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${paise < 0 ? '−' : ''}₹${text}`;
};

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** Exactly the URLs our upload endpoint hands out: /uploads/<uuid>.<jpg|png|webp>. */
export const UPLOAD_URL_RE = /^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp)$/;
/**
 * True only for images uploaded through POST /api/uploads. Use it for every image URL a user can set
 * (lot photos, show covers, dispute evidence) so nobody can point the app at a third-party tracker.
 * The storage driver keeps these paths stable whether files live on disk or in S3.
 */
export const isUploadUrl = (v: unknown): v is string => typeof v === 'string' && UPLOAD_URL_RE.test(v);

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/** Postgres SQLSTATE of a driver error (e.g. '23505' unique violation), if any. */
export const pgCode = (err: unknown): string | undefined =>
  err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : undefined;

export const CATEGORIES = [
  { id: 'diecast', label: 'Diecast & Hot Wheels' },
  { id: 'trading_cards', label: 'Trading Cards' },
  { id: 'anime_figures', label: 'Anime & Figures' },
  { id: 'sneakers', label: 'Sneakers' },
  { id: 'coins_notes', label: 'Coins & Notes' },
  { id: 'comics', label: 'Comics' },
  { id: 'other', label: 'Other Collectibles' },
] as const;
export const CATEGORY_IDS = CATEGORIES.map((c) => c.id) as [string, ...string[]];
