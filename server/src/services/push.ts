// Web push (wave 2 G): browser notifications when the app is closed.
//
// Optional: on only when VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are set (config.webPush). Without them every
// function here is a cheap no-op, GET /api/push/key says {enabled: false} and the web app hides the toggle.
//
// What is pushed (see pushHook, wired to the emitter in app.ts):
//   - in-app notifications of kind show_live (followers + reminder holders), won and shipped;
//   - the 'outbid' socket event, only when the user has no connected socket (otherwise the live room shows it);
//   - "starts in 15 minutes" from the jobs (sendPush, once per (show, user) via show_push_sent).
//
// Sending never blocks the request or transaction that caused it: messages are queued, batched per message
// and sent in the background with bounded concurrency. Subscriptions the push service answers 404/410 for
// (unsubscribed, expired) are deleted.
import { createHash } from 'node:crypto';
import webpush from 'web-push';
import type { AppConfig } from '../config.ts';
import type { Queryable } from '../db/index.ts';
import { logError } from '../lib/observability.ts';
import { rupees } from '../lib/util.ts';

export type PushUrgency = 'very-low' | 'low' | 'normal' | 'high';

export interface PushMessage {
  title: string;
  body?: string;
  /** In-app path opened when the notification is tapped, e.g. /show/<id> (must start with '/'). */
  link?: string;
  /** A newer message with the same tag replaces the older one on the device (and in the push service queue). */
  tag?: string;
  /** Notification kind (show_live, won, shipped, outbid, show_starting...), for the service worker. */
  kind?: string;
  /** How long the push service keeps it for an offline device. Default 1 hour. */
  ttlSeconds?: number;
  urgency?: PushUrgency;
}

/** The JSON the service worker (web/public/sw.js) receives in the push event. */
export interface PushPayload {
  title: string;
  body: string;
  /** Deep link to open (same value as `link`; both are sent so either name works in the service worker). */
  url: string;
  link: string;
  tag?: string;
  kind?: string;
  icon: string;
  badge: string;
  /** Epoch ms when the server sent it. */
  ts: number;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface TransportOptions {
  TTL: number;
  urgency: PushUrgency;
  topic?: string;
  timeout: number;
  vapidDetails: { subject: string; publicKey: string; privateKey: string };
}

/**
 * Delivers one encrypted message to one subscription. Resolves on success; rejects with an error carrying
 * `statusCode` (web-push's WebPushError) when the push service refuses it.
 */
export type PushTransport = (sub: PushSubscriptionInput, payload: string, options: TransportOptions) => Promise<unknown>;

export interface PushResult {
  /** Subscriptions the push service accepted the message for. */
  sent: number;
  /** Deliveries that failed for another reason (network, 5xx, 429...): logged, subscription kept. */
  failed: number;
  /** Subscriptions deleted because the push service said they are gone (404/410). */
  removed: number;
}

const NONE: PushResult = { sent: 0, failed: 0, removed: 0 };
const DEFAULT_TTL_SECONDS = 3600;
const SEND_TIMEOUT_MS = 10_000;
const USERS_PER_QUERY = 500;
const MAX_TITLE = 120;
const MAX_BODY = 240;

/**
 * Push services browsers actually use (Chrome/Edge-on-Android/Samsung/Opera: FCM, Firefox: Mozilla autopush,
 * Edge desktop: WNS, Safari: Apple). Subscriptions are only accepted for these hosts so the server can't be
 * pointed at an internal address (the endpoint is a URL a client gives us and the server POSTs to).
 */
const PUSH_HOSTS: RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/,
];

/** True for an https URL of a known browser push service. */
export function isPushEndpoint(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 1024) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOSTS.some((re) => re.test(host));
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const safeLink = (l: unknown) => (typeof l === 'string' && l.startsWith('/') && !l.startsWith('//') ? l : '/');
/** Push "Topic" header: URL-safe base64, at most 32 chars. Replaces an undelivered message with the same tag. */
const topicOf = (tag: string) => createHash('sha256').update(tag).digest('base64url').slice(0, 32);

export function buildPayload(msg: PushMessage, now = Date.now()): PushPayload {
  const link = safeLink(msg.link);
  return {
    title: clip(msg.title, MAX_TITLE),
    body: clip(msg.body ?? '', MAX_BODY),
    url: link,
    link,
    ...(msg.tag ? { tag: msg.tag } : {}),
    ...(msg.kind ? { kind: msg.kind } : {}),
    icon: '/icon-192.png',
    badge: '/favicon-32.png',
    ts: now,
  };
}

const defaultTransport: PushTransport = (sub, payload, options) => webpush.sendNotification(sub, payload, options);

interface SubRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Runs fn over items with at most `limit` at a time. */
async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export interface PushServiceDeps {
  db: Queryable;
  config: Pick<AppConfig, 'webPush'>;
  transport?: PushTransport;
  /** Parallel deliveries. Default 8. */
  concurrency?: number;
  /** Queued messages wait this long to be batched with others. Default 25 ms. */
  batchDelayMs?: number;
}

export class PushService {
  readonly enabled: boolean;
  readonly publicKey: string | null;
  private readonly transport: PushTransport;
  private readonly concurrency: number;
  private readonly batchDelayMs: number;
  /** Messages waiting to be sent, grouped by identical content: one subscription query per group. */
  private queue = new Map<string, { msg: PushMessage; users: Set<string> }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight = new Set<Promise<unknown>>();
  private stopped = false;
  private lastErrorLogAt = 0;
  private suppressedErrors = 0;

  constructor(private deps: PushServiceDeps) {
    this.enabled = !!deps.config.webPush;
    this.publicKey = deps.config.webPush?.publicKey ?? null;
    this.transport = deps.transport ?? defaultTransport;
    this.concurrency = Math.max(1, deps.concurrency ?? 8);
    this.batchDelayMs = Math.max(0, deps.batchDelayMs ?? 25);
  }

  /** Queues a message for these users and returns at once. Never throws. */
  enqueue(userIds: string | string[], msg: PushMessage): void {
    if (!this.enabled || this.stopped) return;
    const ids = (Array.isArray(userIds) ? userIds : [userIds]).filter((u) => typeof u === 'string' && u);
    if (!ids.length) return;
    const key = JSON.stringify([msg.title, msg.body ?? '', msg.link ?? '', msg.tag ?? '', msg.kind ?? '', msg.ttlSeconds ?? 0, msg.urgency ?? '']);
    let group = this.queue.get(key);
    if (!group) this.queue.set(key, (group = { msg, users: new Set() }));
    for (const id of ids) group.users.add(id);
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.batchDelayMs);
      this.timer.unref?.();
    }
  }

  /** Sends everything queued now (in the background). */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const groups = [...this.queue.values()];
    this.queue.clear();
    for (const g of groups) this.track(this.send([...g.users], g.msg));
  }

  /**
   * Sends a message to every subscription of these users (banned users are skipped) and resolves with the
   * counts. Never rejects. Request handlers should not await it.
   */
  async send(userIds: string | string[], msg: PushMessage): Promise<PushResult> {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter((u) => typeof u === 'string' && u))];
    const vapid = this.deps.config.webPush;
    if (!vapid || this.stopped || !ids.length) return { ...NONE };
    const result = { ...NONE };
    try {
      const payload = JSON.stringify(buildPayload(msg));
      const options: TransportOptions = {
        TTL: Math.max(0, Math.floor(msg.ttlSeconds ?? DEFAULT_TTL_SECONDS)),
        urgency: msg.urgency ?? 'normal',
        ...(msg.tag ? { topic: topicOf(msg.tag) } : {}),
        timeout: SEND_TIMEOUT_MS,
        vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      };
      for (let i = 0; i < ids.length; i += USERS_PER_QUERY) {
        const { rows } = await this.deps.db.query<SubRow>(
          `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth
           FROM push_subscriptions ps JOIN users u ON u.id = ps.user_id AND NOT u.banned
           WHERE ps.user_id = ANY($1::text[])`,
          [ids.slice(i, i + USERS_PER_QUERY)],
        );
        const ok: string[] = [];
        const gone: string[] = [];
        await eachLimit(rows, this.concurrency, async (s) => {
          try {
            await this.transport({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, options);
            ok.push(s.id);
          } catch (err) {
            const status = (err as { statusCode?: unknown })?.statusCode;
            if (status === 404 || status === 410) gone.push(s.id);
            else {
              result.failed++;
              this.logFailure(err, s.endpoint, status);
            }
          }
        });
        if (gone.length) await this.deps.db.query('DELETE FROM push_subscriptions WHERE id = ANY($1::text[])', [gone]);
        if (ok.length) await this.deps.db.query('UPDATE push_subscriptions SET last_used_at = now() WHERE id = ANY($1::text[])', [ok]);
        result.sent += ok.length;
        result.removed += gone.length;
      }
    } catch (err) {
      logError('push', err, { during: 'send', kind: msg.kind });
    }
    return result;
  }

  /** Resolves once everything queued or in flight has been sent (tests, graceful shutdown). */
  async idle(): Promise<void> {
    if (this.queue.size) this.flush();
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  /** Stops accepting new messages (shutdown). Queued ones are dropped. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue.clear();
  }

  private track(p: Promise<unknown>) {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  /** One failed delivery: logged, at most once per 10 s (a push-service outage must not flood the logs). */
  private logFailure(err: unknown, endpoint: string, status: unknown) {
    const now = Date.now();
    if (now - this.lastErrorLogAt < 10_000) {
      this.suppressedErrors++;
      return;
    }
    let host = 'invalid';
    try {
      host = new URL(endpoint).host;
    } catch {
      /* keep 'invalid' */
    }
    logError('push', err, { during: 'deliver', host, status: typeof status === 'number' ? status : undefined, suppressed: this.suppressedErrors });
    this.lastErrorLogAt = now;
    this.suppressedErrors = 0;
  }
}

/**
 * For jobs and services: sends a push to these users through the app's push service, if there is one
 * (no-op when push is off or ctx has none, e.g. in unit tests). Resolves with the counts; never rejects.
 * Request handlers must not await it (fire and forget); jobs may.
 */
export function sendPush(ctx: { push?: PushService }, userIds: string | string[], msg: PushMessage): Promise<PushResult> {
  const push = ctx.push;
  if (!push?.enabled) return Promise.resolve({ ...NONE });
  return push.send(userIds, msg);
}

// ---------------------------------------------------------------- which events become pushes

/** The push for an in-app notification payload (see services/notifications.ts), or null when it isn't pushed. */
export function pushForNotification(p: Record<string, unknown>): PushMessage | null {
  const title = typeof p.title === 'string' ? p.title : '';
  const body = typeof p.body === 'string' ? p.body : '';
  const link = typeof p.link === 'string' ? p.link : undefined;
  if (!title) return null;
  switch (p.kind) {
    case 'show_live':
      // A live show is only worth opening while it is live: keep it for 30 minutes at most.
      return { kind: 'show_live', title, body, link, tag: `show:${p.showId ?? link}`, urgency: 'high', ttlSeconds: 30 * 60 };
    case 'won':
      return { kind: 'won', title, body, link, tag: `won:${p.lotId ?? link}`, urgency: 'normal', ttlSeconds: 24 * 3600 };
    case 'shipped':
      return { kind: 'shipped', title, body, link, tag: `shipped:${link}`, urgency: 'normal', ttlSeconds: 3 * 24 * 3600 };
    default:
      return null;
  }
}

/** The push for the engine's 'outbid' socket event ({lotId, title, price, showId}). */
export function pushForOutbid(p: Record<string, unknown>): PushMessage | null {
  if (typeof p.lotId !== 'string' || typeof p.showId !== 'string') return null;
  const title = typeof p.title === 'string' ? p.title : 'an item';
  const price = typeof p.price === 'number' && Number.isFinite(p.price) ? p.price : null;
  return {
    kind: 'outbid',
    title: 'You’ve been outbid',
    body: price !== null ? `${title} is now at ${rupees(price)}. Bid again before the timer runs out.` : `Someone outbid you on ${title}.`,
    link: `/show/${p.showId}`,
    tag: `outbid:${p.lotId}`,
    urgency: 'high',
    // Lots last seconds to minutes: a stale "you've been outbid" is noise.
    ttlSeconds: 120,
  };
}

/** How many notification ids pushHook remembers, so a re-pushed notification (same id) isn't sent twice. */
const SEEN_MAX = 5_000;

/**
 * The emitter tap (app.ts): every emit.toUser(userId, event, payload) also goes through here.
 * 'notify' with a pushed kind -> push (once per notification id); 'outbid' -> push only when the user has
 * no connected socket. Never throws.
 */
export function pushHook(push: PushService, isOnline: (userId: string) => boolean): (userId: string, event: string, payload: unknown) => void {
  const seen = new Set<string>();
  return (userId, event, payload) => {
    if (!push.enabled || !payload || typeof payload !== 'object') return;
    try {
      const p = payload as Record<string, unknown>;
      let msg: PushMessage | null = null;
      if (event === 'notify') {
        msg = pushForNotification(p);
        if (msg && typeof p.id === 'string') {
          if (seen.has(p.id)) return;
          seen.add(p.id);
          if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
        }
      } else if (event === 'outbid' && !isOnline(userId)) {
        msg = pushForOutbid(p);
      }
      if (msg) push.enqueue(userId, msg);
    } catch (err) {
      logError('push', err, { during: 'hook', event, user: userId });
    }
  };
}

// ---------------------------------------------------------------- subscriptions

/** Most browsers a user can have notifications on at once; the oldest is dropped beyond this. */
export const MAX_SUBSCRIPTIONS_PER_USER = 10;

/**
 * Saves (or moves to this user) a browser subscription. The endpoint is unique: the same browser signing in
 * to another account takes the subscription with it, so the previous account stops getting pushes there.
 */
export async function saveSubscription(q: Queryable, userId: string, sub: PushSubscriptionInput, id: string): Promise<void> {
  await q.query(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
       created_at = CASE WHEN push_subscriptions.user_id = EXCLUDED.user_id THEN push_subscriptions.created_at ELSE now() END`,
    [id, userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth],
  );
  await q.query(
    `DELETE FROM push_subscriptions WHERE user_id = $1 AND id IN (
       SELECT id FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC, id OFFSET $2)`,
    [userId, MAX_SUBSCRIPTIONS_PER_USER],
  );
}
