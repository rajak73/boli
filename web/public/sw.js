/* Boli service worker: web push only (no offline caching, so a deploy is never hidden behind a stale cache).
 *
 * Push payload (JSON, sent by server/src/services/push.ts):
 *   { title, body?, url?, tag?, icon?, image? }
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
  event.waitUntil(self.registration.showNotification(title, options));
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
