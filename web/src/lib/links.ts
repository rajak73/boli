// In-app links that come from outside the code: ?next= / ?back= query params, notification links and push
// payloads from the server. Only same-origin paths are followed.
//
// "/x" is fine; "//evil.com", "/\evil.com" (browsers read the backslash as a slash), "/\t/evil.com" (tabs and
// newlines are dropped by the URL parser), "javascript:…" and full URLs are not.

const PROBE_ORIGIN = 'https://boli.invalid';

/** A same-origin path ("/orders/123?x=1#y") from untrusted input, or null. Never throws. */
export function safeInternalPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s.startsWith('/') || s.startsWith('//')) return null;
  // Backslashes and control characters can turn a path into another origin once the URL parser sees it.
  if (/[\\\u0000-\u001f\u007f]/.test(s)) return null;
  try {
    const u = new URL(s, PROBE_ORIGIN);
    if (u.origin !== PROBE_ORIGIN) return null;
    return u.pathname + u.search + u.hash;
  } catch {
    return null;
  }
}

/** For an `<a href>` built from server data (e.g. an evidence photo): same-origin paths or https URLs only. */
export function safeHref(raw: unknown): string | null {
  const local = safeInternalPath(raw);
  if (local) return local;
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}
