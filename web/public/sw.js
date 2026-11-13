/* Boli service worker: web push only (no offline caching, so a deploy is never hidden behind a stale cache).
 *
 * Push payload (JSON, sent by server/src/services/push.ts):
 *   { kind?, title, body?, url?, tag?, icon?, image? }
 * `kind` is the notification kind (won, shipped, show_live, show_starting, outbid, ...): kinds the open app announces
 * itself are skipped while a Boli window is focused (IN_APP_KINDS below).
 * `url` is a same-origin path such as /show/<id> or /orders/<id>; anything else opens the home page.
 * A `tag` replaces an older notification with the same tag (e.g. repeated outbids on one item).
 */
'use strict';

const DEFAULT_ICON = '/icon-192.png';
const BADGE = '/favicon-32.png';

/** Only same-origin paths: a push can never send someone to another site. */
function safePath(u) {
  if (typeof u !== 'string' || !u.startsWith('/') || u.startsWith('//') || u.startsWith('/\\')) return '/';
  return u;
}

/**
 * Push kinds that the open app also announces itself (auth.tsx notify toasts, the live room). show_starting: the
 * 15-minute reminder also writes an in-app notification and its live "notify" event (round 3, contract 10).
 */
const IN_APP_KINDS = new Set(['won', 'shipped', 'show_live', 'show_starting']);

/** A Boli window that is visible and focused right now, if any. */
async function focusedWindow() {
  try {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    return wins.find((c) => c.focused && c.visibilityState === 'visible') || null;
  } catch (_) {
    return null;
  }
}

function parsePayload(data) {
  if (!data) return {};
  try {
    const j = data.json();
    return j && typeof j === 'object' ? j : {};
  } catch (_) {
    try {
      return { body: data.text() };
    } catch (_e) {
      return {};
    }
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  const p = parsePayload(event.data);
  const title = typeof p.title === 'string' && p.title ? p.title.slice(0, 120) : 'Boli';
  const options = {
    body: typeof p.body === 'string' ? p.body.slice(0, 300) : '',
    icon: safePath(p.icon) !== '/' ? safePath(p.icon) : DEFAULT_ICON,
    badge: BADGE,
    data: { url: safePath(p.url || p.link) },
  };
  if (typeof p.image === 'string' && safePath(p.image) !== '/') options.image = safePath(p.image);
  if (typeof p.tag === 'string' && p.tag) {
    options.tag = p.tag.slice(0, 64);
    options.renotify = true;
  }
  event.waitUntil(
    (async () => {
      // Someone looking at Boli right now already gets these in the app (a toast, or the live room's "You won!"):
      // don't add an OS alert on top. Chrome allows skipping showNotification while a window is focused.
      // Outbid pushes are sent only when the socket is down, so those always show.
      if (IN_APP_KINDS.has(p.kind) && (await focusedWindow())) return;
      await self.registration.showNotification(title, options);
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = safePath(event.notification.data && event.notification.data.url);
  const target = new URL(path, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Already open on that page: bring it forward.
      for (const c of wins) {
        if (c.url === target && 'focus' in c) return c.focus();
      }
      // A Boli tab is open elsewhere: reuse it.
      for (const c of wins) {
        if (new URL(c.url).origin === self.location.origin && 'navigate' in c) {
          try {
            const focused = 'focus' in c ? await c.focus() : c;
            return await (focused || c).navigate(target);
          } catch (_) {
            /* not controlled by this worker yet: open a new window below */
          }
        }
      }
      return self.clients.openWindow(target);
    })(),
  );
});
