import { getDeviceId } from './device';

const TOKEN_KEY = 'boli.token';

export const tokenStore = {
  get(): string | null {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  },
  set(t: string) {
    try {
      localStorage.setItem(TOKEN_KEY, t);
    } catch {
      /* private mode: session-only login */
    }
  },
  clear() {
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* ignore */
    }
  },
};

export class ApiError extends Error {
  code: string;
  status: number;
  data: any;
  constructor(message: string, code: string, status: number, data?: any) {
    super(message);
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

/** True when the request never got an answer (offline, timeout, DNS): the session is still fine. */
export const isNetworkError = (e: unknown) => e instanceof ApiError && e.status === 0;

/** A message a buyer can act on, for any thrown value. */
export function friendlyError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'NETWORK') return 'No internet connection. Check your network and try again.';
    if (e.code === 'TIMEOUT') return 'The connection is slow. Please try again.';
    if (e.status >= 500) return 'Boli is having trouble right now. Please try again in a moment.';
    return e.message;
  }
  if (e instanceof Error && e.message) return e.message;
  return 'Something went wrong. Please try again.';
}

const FIELD_WORDS: Record<string, string> = { upi: 'UPI', id: 'ID', ifsc: 'IFSC', otp: 'OTP', url: 'link', urls: 'links', gst: 'GST', pan: 'PAN' };

/** "address.pincode" -> "Pincode", "startPricePaise" -> "Start price", "upiId" -> "UPI ID". */
function fieldLabel(path: string): string {
  const seg = path.split('.').filter((p) => p && !/^\d+$/.test(p)).pop() ?? '';
  const words = seg
    .replace(/Paise$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase()
    .split(' ')
    .filter(Boolean)
    .map((w) => FIELD_WORDS[w] ?? w);
  const s = words.join(' ');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/**
 * The server's validation errors read "address.pincode: Pincode must be 6 digits" (zod path + message). People
 * see the message alone when it is a sentence, otherwise it is put in plain words with a readable field name.
 */
export function validationMessage(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return 'Please check the details and try again.';
  const m = /^([A-Za-z_][\w.]*): (.+)$/s.exec(text);
  if (!m) return text;
  const label = fieldLabel(m[1]);
  const msg = m[2].trim();
  if (!label) return msg;
  if (/^required$/i.test(msg)) return `${label} is required`;
  // "UPI ID" keeps its capitals; "Pincode" becomes "pincode" mid-sentence.
  if (/^(invalid|invalid input)$/i.test(msg)) return `Please check the ${/^[A-Z]{2}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1)}`;
  // Already a sentence ("Pincode must be 6 digits", "Enter a valid IFSC"): say just that.
  if (/^[A-Z₹]/.test(msg) && msg.split(/\s+/).length >= 3) return msg;
  return `${label}: ${msg}`;
}

/** Fired when the server rejects our token (expired, logged out elsewhere, revoked). */
export const UNAUTHORIZED_EVENT = 'boli:unauthorized';

const DEFAULT_TIMEOUT_MS = 20_000;

export async function api<T = any>(
  method: string,
  path: string,
  body?: unknown,
  opts: { timeoutMs?: number; text?: boolean; /** Send this token instead of the stored one (e.g. cleanup right after logout). */ token?: string | null } = {},
): Promise<T> {
  // Trust signal for shill-bidding review (see lib/device.ts).
  const headers: Record<string, string> = { 'X-Device-Id': getDeviceId() };
  const token = opts.token !== undefined ? opts.token : tokenStore.get();
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof Blob) {
    headers['Content-Type'] = body.type;
    payload = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  // A half-open connection on a weak mobile network can hang for minutes; give up and let the UI offer a retry.
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) : null;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload, signal: ctrl?.signal });
  } catch {
    if (ctrl?.signal.aborted) throw new ApiError('The connection is slow. Please try again.', 'TIMEOUT', 0);
    throw new ApiError('No internet connection', 'NETWORK', 0);
  } finally {
    if (timer) clearTimeout(timer);
  }
  // A file download (e.g. a CSV statement): the body as text. Errors still come back as JSON.
  if (opts.text && res.ok) return (await res.text()) as T;
  let data: any = null;
  if (res.headers.get('content-type')?.includes('json')) {
    try {
      data = await res.json();
    } catch {
      data = null; // a proxy error page or a truncated body
    }
  }
  if (!res.ok) {
    // Only the token this request carried is known to be bad: if a newer one was stored meanwhile
    // (a login here or in another tab), keep it and stay signed in.
    if (res.status === 401 && token && tokenStore.get() === token) {
      tokenStore.clear();
      try {
        window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
      } catch {
        /* non-browser */
      }
    }
    const fallback = res.status >= 500 ? 'Boli is having trouble right now. Please try again.' : 'Something went wrong';
    const message = data?.code === 'VALIDATION' ? validationMessage(data?.error) : (data?.error ?? fallback);
    throw new ApiError(message, data?.code ?? 'ERROR', res.status, data);
  }
  return data as T;
}

export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b?: unknown) => api<T>('POST', p, b ?? {});
export const patch = <T = any>(p: string, b?: unknown) => api<T>('PATCH', p, b ?? {});
export const del = <T = any>(p: string) => api<T>('DELETE', p);
/** GET a non-JSON body (CSV and other downloads) with the session's token. */
export const getText = (p: string) => api<string>('GET', p, undefined, { text: true, timeoutMs: 60_000 });

/** Shrinks phone photos to max 1600px JPEG before upload (saves data + server space). */
export async function uploadImage(file: File): Promise<string> {
  let blob: Blob = file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('encode'))), 'image/jpeg', 0.85));
  } catch {
    /* fall back to the original file */
  }
  const { url } = await api<{ url: string }>('POST', '/uploads', blob, { timeoutMs: 90_000 });
  return url;
}
