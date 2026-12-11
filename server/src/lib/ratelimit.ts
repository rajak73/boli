// In-memory rate limiting. Fine for the single-instance deployment this app requires
// (see the engine lock in app.ts); move the counters to Redis together with the engine.
import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isIPv4, isIPv6 } from 'node:net';
import { HttpError } from './util.ts';

export interface LimitRule {
  /** Namespaces the key, e.g. 'otp-phone'. */
  name: string;
  max: number;
  windowMs: number;
}

/** One recorded hit (what record() returns, so unrecord() can take exactly that one back). */
export interface LimitHit {
  t: number;
  n: number;
}

interface Counter {
  list: LimitHit[];
  /** The rule's limit and window, kept so sweeping and eviction can tell whether this key still limits anyone. */
  max: number;
  windowMs: number;
}

/**
 * Sliding-window counters. `check` never records, so callers can evaluate several limits and
 * record only when all of them pass (a request rejected by one limit must not burn another's quota).
 *
 * Memory is bounded (maxKeys). When full, keys whose window has passed go first; then keys furthest from
 * their limit. A key that is currently refusing requests (at its limit) is never evicted unless the map
 * reaches twice maxKeys, so flooding new keys (e.g. rotating IPs or phone numbers) cannot wipe a live block.
 */
export class RateLimiter {
  private hits = new Map<string, Counter>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(
    private clock: () => number = Date.now,
    private maxKeys = 200_000,
  ) {}

  private live(key: string, windowMs: number) {
    const now = this.clock();
    const c = this.hits.get(key);
    if (!c) return [];
    const list = c.list;
    let i = 0;
    while (i < list.length && now - list[i].t >= windowMs) i++;
    if (i) list.splice(0, i);
    if (!list.length) this.hits.delete(key);
    return list;
  }

  /** Milliseconds until `amount` more fits under the limit (0 = allowed now). */
  check(rule: LimitRule, key: string, amount = 1): number {
    const list = this.live(`${rule.name}:${key}`, rule.windowMs);
    let used = list.reduce((s, h) => s + h.n, 0);
    if (used + amount <= rule.max) return 0;
    const now = this.clock();
    for (const h of list) {
      used -= h.n;
      if (used + amount <= rule.max) return Math.max(1, h.t + rule.windowMs - now);
    }
    return rule.windowMs; // amount alone exceeds the limit
  }

  record(rule: LimitRule, key: string, amount = 1): LimitHit {
    const k = `${rule.name}:${key}`;
    const hit: LimitHit = { t: this.clock(), n: amount };
    const c = this.hits.get(k);
    if (c) {
      c.list.push(hit);
      c.max = rule.max;
      c.windowMs = rule.windowMs;
    } else {
      if (this.hits.size >= this.maxKeys) this.evict();
      this.hits.set(k, { list: [hit], max: rule.max, windowMs: rule.windowMs });
    }
    return hit;
  }

  /**
   * Takes back a hit that record() returned, because what it counted didn't happen after all (e.g. an SMS the
   * provider refused). Returns false when the hit is gone already (expired, swept or evicted).
   */
  unrecord(rule: LimitRule, key: string, hit: LimitHit): boolean {
    const k = `${rule.name}:${key}`;
    const c = this.hits.get(k);
    const i = c ? c.list.lastIndexOf(hit) : -1;
    if (i < 0) return false;
    c!.list.splice(i, 1);
    if (!c!.list.length) this.hits.delete(k);
    return true;
  }

  /** check + record in one step. Returns the wait in ms (0 = allowed and recorded). */
  take(rule: LimitRule, key: string, amount = 1): number {
    const wait = this.check(rule, key, amount);
    if (!wait) this.record(rule, key, amount);
    return wait;
  }

  /**
   * Drops keys that can no longer limit anything: no hits inside their own rule's window, or none inside
   * `maxWindowMs` (a ceiling for very long windows).
   */
  sweep(maxWindowMs = 24 * 3_600_000) {
    const now = this.clock();
    for (const [k, c] of this.hits) {
      const last = c.list.length ? c.list[c.list.length - 1].t : -Infinity;
      if (now - last >= Math.min(c.windowMs, maxWindowMs)) this.hits.delete(k);
    }
  }

  private used(c: Counter, now: number) {
    let used = 0;
    for (const h of c.list) if (now - h.t < c.windowMs) used += h.n;
    return used;
  }

  private evict() {
    this.sweep();
    const target = Math.floor(this.maxKeys * 0.9);
    let excess = this.hits.size - target;
    if (excess <= 0) return;
    // Still full (key-rotation flood): forget the keys that matter least, i.e. furthest below their limit,
    // oldest activity first. Keys at their limit are refusing requests right now and are kept.
    const now = this.clock();
    const candidates: { k: string; fill: number; last: number }[] = [];
    const blocking: { k: string; last: number }[] = [];
    for (const [k, c] of this.hits) {
      const used = this.used(c, now);
      const last = c.list[c.list.length - 1]?.t ?? 0;
      if (used >= c.max) blocking.push({ k, last });
      else candidates.push({ k, fill: used / c.max, last });
    }
    candidates.sort((a, b) => a.fill - b.fill || a.last - b.last);
    for (const { k } of candidates) {
      if (excess <= 0) break;
      this.hits.delete(k);
      excess--;
    }
    // Only blocking keys left and the map at twice its budget: drop the oldest of them rather than grow without bound.
    if (this.hits.size >= this.maxKeys * 2) {
      blocking.sort((a, b) => a.last - b.last);
      for (const { k } of blocking) {
        if (this.hits.size < target) break;
        this.hits.delete(k);
      }
    }
  }

  get size() {
    return this.hits.size;
  }

  startSweeping(everyMs = 10 * 60_000) {
    this.sweeper ??= setInterval(() => this.sweep(), everyMs);
    this.sweeper.unref?.();
  }

  stop() {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}

export const tooMany = (waitMs: number, message = 'Too many requests. Please wait a moment and try again.') =>
  new HttpError(429, 'RATE_LIMITED', message, { retryAfterSeconds: Math.ceil(waitMs / 1000) });

/**
 * Express middleware enforcing every rule whose key function returns a key.
 * All rules are checked first; hits are recorded only when every rule passes.
 */
export function limitRequests(
  limiter: RateLimiter,
  rules: (LimitRule & { key: (req: Request) => string | null | undefined; message?: string })[],
  opts: { enabled?: () => boolean } = {},
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (opts.enabled && !opts.enabled()) return next();
    const keyed = rules.map((r) => ({ r, k: r.key(req) })).filter((x): x is { r: (typeof rules)[number]; k: string } => !!x.k);
    for (const { r, k } of keyed) {
      const wait = limiter.check(r, k);
      if (wait) {
        res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
        return next(tooMany(wait, r.message));
      }
    }
    for (const { r, k } of keyed) limiter.record(r, k);
    next();
  };
}

/** Token bucket for per-connection event limits (sockets). */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private capacity: number,
    private refillPerMs: number,
    private clock: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = clock();
  }
  take(n = 1): boolean {
    const now = this.clock();
    this.tokens = Math.min(this.capacity, this.tokens + (now - this.last) * this.refillPerMs);
    this.last = now;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

/** Express' compiled 'trust proxy' predicate: (address, hopIndex) => trusted. */
export type TrustFn = (addr: string, i: number) => boolean;

/**
 * The client address of a raw request (e.g. a Socket.IO handshake), resolved exactly like Express'
 * req.ip: walk X-Forwarded-For from the nearest hop and stop at the first untrusted address.
 */
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'> | undefined, trust?: TrustFn): string | undefined {
  if (!req) return undefined;
  const socketAddr = req.socket?.remoteAddress;
  if (!socketAddr) return undefined;
  if (!trust) return socketAddr;
  const header = req.headers?.['x-forwarded-for'];
  const forwarded = (Array.isArray(header) ? header.join(',') : header ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .reverse();
  const addrs = [socketAddr, ...forwarded];
  for (let i = 0; i < addrs.length - 1; i++) {
    if (!trust(addrs[i], i)) return addrs[i];
  }
  return addrs[addrs.length - 1];
}

/**
 * The key a client address is rate-limited under. One IPv6 subscriber usually holds a whole /64 and can pick
 * a fresh address per request, so IPv6 addresses are grouped by their /64 prefix; an IPv4-mapped IPv6
 * address ("::ffff:1.2.3.4") counts as the IPv4 address. For limits only: logs keep the full address.
 */
export function rateKey(ip: string | null | undefined): string {
  let s = String(ip ?? '').trim();
  if (!s) return 'unknown';
  s = s.replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '');
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped && isIPv4(mapped[1])) return mapped[1];
  if (isIPv4(s)) return s;
  if (!isIPv6(s)) return s.slice(0, 64);
  const [head, tail] = s.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const width = (g: string) => (g.includes('.') ? 2 : 1);
  const missing = 8 - [...h, ...t].reduce((n, g) => n + width(g), 0);
  const groups = tail === undefined ? h : [...h, ...Array<string>(missing).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
