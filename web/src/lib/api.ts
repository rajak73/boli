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
    throw new ApiError(data?.error ?? fallback, data?.code ?? 'ERROR', res.status, data);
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
