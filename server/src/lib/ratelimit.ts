// In-memory rate limiting. Fine for the single-instance deployment this app requires
// (see the engine lock in app.ts); move the counters to Redis together with the engine.
import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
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

/**
 * Sliding-window counters. `check` never records, so callers can evaluate several limits and
 * record only when all of them pass (a request rejected by one limit must not burn another's quota).
 */
export class RateLimiter {
  private hits = new Map<string, LimitHit[]>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(
    private clock: () => number = Date.now,
    private maxKeys = 200_000,
  ) {}

  private live(key: string, windowMs: number) {
    const now = this.clock();
    const list = this.hits.get(key);
    if (!list) return [];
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
    const list = this.hits.get(k);
    if (list) list.push(hit);
    else {
      if (this.hits.size >= this.maxKeys) this.evict();
      this.hits.set(k, [hit]);
    }
    return hit;
  }

  /**
   * Takes back a hit that record() returned, because what it counted didn't happen after all (e.g. an SMS the
   * provider refused). Returns false when the hit is gone already (expired, swept or evicted).
   */
  unrecord(rule: LimitRule, key: string, hit: LimitHit): boolean {
    const k = `${rule.name}:${key}`;
    const list = this.hits.get(k);
    const i = list ? list.lastIndexOf(hit) : -1;
    if (i < 0) return false;
    list!.splice(i, 1);
    if (!list!.length) this.hits.delete(k);
    return true;
  }

  /** check + record in one step. Returns the wait in ms (0 = allowed and recorded). */
  take(rule: LimitRule, key: string, amount = 1): number {
    const wait = this.check(rule, key, amount);
    if (!wait) this.record(rule, key, amount);
    return wait;
  }

  /** Drops keys with no hits inside `maxWindowMs`. */
  sweep(maxWindowMs = 24 * 3_600_000) {
    const now = this.clock();
    for (const [k, list] of this.hits) {
      if (!list.length || now - list[list.length - 1].t >= maxWindowMs) this.hits.delete(k);
    }
  }

  private evict() {
    this.sweep(3_600_000);
    // Still full (key-rotation attack): forget the oldest keys rather than grow without bound.
    const excess = this.hits.size - Math.floor(this.maxKeys * 0.9);
    if (excess > 0) {
      let n = 0;
      for (const k of this.hits.keys()) {
        this.hits.delete(k);
        if (++n >= excess) break;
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
