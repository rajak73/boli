// Real-time layer (socket protocol v2): show rooms, bidding, auto-bid, Buy Now, chat, clock sync.
//
// Every client event is untrusted. Payloads are validated with zod, the ack argument may be
// anything (or missing), each socket is rate limited, and no handler can throw or reject out of
// the event loop (one bad packet must never take the process, and every live auction, down).
import type { Server, Socket } from 'socket.io';
import { z, ZodError } from 'zod';
import type { Ctx } from '../context.ts';
import { loadAuthUser, verifyToken } from '../lib/auth.ts';
import { loadMyBundle } from '../lib/bundle.ts';
import { parseDeviceId, recordDevice } from '../lib/devices.ts';
import { logError, type ErrorContext } from '../lib/observability.ts';
import { clientIp, TokenBucket, type TrustFn } from '../lib/ratelimit.ts';
import { camel, HttpError, UUID_RE } from '../lib/util.ts';
import { BidError } from '../services/auction.ts';
import { AudienceRecorder } from '../services/audience.ts';
import '../lib/validation.ts'; // plain-sentence zod messages in acks too (also installed by app.ts)
import { showRoom, userRoom } from '../services/emitter.ts';
import { recordLinkedAccountRefusal } from '../services/risk.ts';
import { postChatMessage, postSystemMessage } from '../services/shows.ts';

/** Socket.IO max message size; every v2 payload is tiny. */
export const SOCKET_MAX_BUFFER = 16 * 1024;
/** A socket can watch this many shows at once; joining another leaves the oldest. */
const MAX_JOINED = 3;
/**
 * Successful bid / Buy Now results are replayed from memory for repeats of the same requestId for this long.
 * This is only a fast path: bids (bids_user_request_uniq) and Buy Now (purchase_requests) are also
 * idempotent in the database, which survives restarts and evictions.
 */
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const IDEMPOTENCY_MAX = 20_000;
/** A socket that keeps ignoring rate limits is disconnected: this many refused events within RATE_STRIKE_WINDOW_MS. */
const MAX_RATE_STRIKES = 60;
/**
 * Round 5: refusals older than this no longer count toward MAX_RATE_STRIKES (they used to count for the socket's
 * whole life, so a fast bidder in a long show could reach the limit over hours and, with the penalty below, be
 * locked out mid-auction). A flood reaches it in well under a second.
 */
const RATE_STRIKE_WINDOW_MS = 60_000;
/**
 * Round 5 B5: after that disconnect, the user (a guest: the IP) can't connect again for this long; the handshake is
 * refused with a RATE_LIMITED connect error that says how many seconds are left.
 */
export const RATE_PENALTY_MS = 60_000;
/** Penalties remembered at once (each needs a connection that flooded; this only bounds a key-rotation attack). */
const MAX_PENALTIES = 50_000;
/** Live reactions (wave 2 H): the only emoji accepted. */
export const REACTION_EMOJI = ['🔥', '😍', '👏', '😮', '💸'] as const;
/** One reaction per person per this long. */
export const REACTION_INTERVAL_MS = 1_000;
/** Reactions to a show are counted and broadcast as one 'reactions' event at most this often. */
export const REACTION_FLUSH_MS = 500;

interface SocketUser {
  id: string;
  handle: string;
  banned: boolean;
  /** users.token_version the handshake saw: a "log out everywhere", ban or deletion since then bumps it. */
  tokenVersion: number;
}

export type AckPayload = { ok: true; data?: unknown } | { ok: false; code: string; error: string; extra?: unknown };
type Ack = (res: AckPayload) => void;

const id = z.string().regex(UUID_RE, 'Invalid id');
const paise = z.number().int().positive().max(10_000_000_00);
/** Client-generated per tap and reused on retry (a UUID; any 8-64 char token is accepted). */
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid requestId');

export const schemas = {
  'show:join': z.object({ showId: id }),
  /** joinSeq: the value from that join's ack. A leave older than the socket's latest join of the show is ignored. */
  'show:leave': z.object({ showId: id, joinSeq: z.number().int().nonnegative().optional() }),
  'time:sync': z
    .object({ t0: z.number().finite().optional() })
    .nullish()
    .transform((v) => v ?? {}),
  'bid:place': z.object({ lotId: id, amount: paise, requestId }),
  'buynow:purchase': z.object({ lotId: id, qty: z.number().int().min(1).max(50).default(1), expectedPricePaise: paise, requestId }),
  'autobid:set': z.object({ lotId: id, maxPaise: paise }),
  'autobid:clear': z.object({ lotId: id }),
  'chat:send': z.object({ showId: id, text: z.string().trim().min(1, 'Type a message').max(500) }),
  reaction: z.object({ showId: id, emoji: z.enum(REACTION_EMOJI, { message: 'Unsupported reaction' }) }),
};

/** Whatever the client passed as the last argument, this is always safe to call. */
function toAck(raw: unknown, context: ErrorContext = {}): Ack {
  if (typeof raw !== 'function') return () => undefined;
  return (res) => {
    try {
      (raw as Ack)(res);
    } catch (err) {
      logError('socket', err, { ...context, during: 'ack' });
    }
  };
}

/** Maps an error to an ack. Unexpected errors are logged with `context` (socket id, user id, event). */
export function toFailure(err: unknown, context: ErrorContext = {}): AckPayload {
  if (err instanceof ZodError) {
    const first = err.issues[0];
    const error = first ? (first.path.length ? `${first.path.join('.')}: ${first.message}` : first.message) : 'Invalid input';
    return { ok: false, code: 'BAD_INPUT', error };
  }
  if (err instanceof BidError) return { ok: false, code: err.code, error: err.message, extra: err.extra };
  if (err instanceof HttpError) return { ok: false, code: err.code, error: err.message, extra: err.extra };
  logError('socket', err, context);
  return { ok: false, code: 'SERVER_ERROR', error: 'Something went wrong. Please try again.' };
}

export interface RealtimeOptions {
  /** Express' compiled 'trust proxy' predicate, so socket client IPs match req.ip. */
  trustProxy?: TrustFn;
  /** Round 6: records audience numbers (tests pass one with short timers). Default: one on ctx.db. */
  audience?: AudienceRecorder;
}

export interface Realtime {
  /** Stop accepting money-moving events (graceful shutdown). */
  drain(): void;
  stop(): void;
  /** People watching a show: distinct logged-in users plus guest sockets, not counting the host. */
  viewerCount(showId: string): number;
  /** Anyone at all is connected to the show's room, the host's Studio included (pre-launch audit firstlaunch-3). */
  roomOccupied(showId: string): boolean;
  /** Round 6: a lot of this show closed (sold or passed); records the people watching at that moment. */
  lotClosed(showId: string, lotId: string): void;
  /** Round 6: the show ended or was cancelled: its audience numbers are written and who joined is forgotten. */
  showClosed(showId: string): void;
  /** Round 6: writes the audience numbers still pending (graceful shutdown, before the database closes). */
  flushAudience(): Promise<void>;
}

export function attachRealtime(io: Server, ctx: Ctx, opts: RealtimeOptions = {}): Realtime {
  const lastChatAt = new Map<string, number>();
  /** Last reaction per person (user id, or socket id for guests). */
  const lastReactionAt = new Map<string, number>();
  /** Reactions counted since the show's last broadcast, and the pending broadcast timers. */
  const reactionCounts = new Map<string, Map<string, number>>();
  const reactionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const viewerTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const results = new Map<string, { at: number; p: Promise<unknown> }>();
  /** showId -> host (seller) user id, learned on show:join, so the host's own tabs aren't counted as viewers. */
  const hostOf = new Map<string, string>();
  /**
   * Round 5 B5: who may not connect again yet (RATE_PENALTY_MS after a flood disconnect), as key -> until (ctx.clock).
   * Keyed by user for a signed-in socket and by IP only for a guest: many people share one carrier IP (CGNAT), so
   * one flooding account must not lock out everyone behind its address.
   */
  const penalties = new Map<string, number>();
  const penaltyKey = (userId: string | undefined, ip: string | undefined) => (userId ? `u:${userId}` : ip ? `ip:${ip}` : null);
  const penaltyLeftMs = (key: string | null): number => {
    const until = key ? penalties.get(key) : undefined;
    if (until === undefined) return 0;
    const left = until - ctx.clock();
    if (left > 0) return left;
    penalties.delete(key!);
    return 0;
  };
  const penalize = (key: string | null) => {
    if (!key) return; // a guest without a known address: nothing to key the penalty on
    if (penalties.size >= MAX_PENALTIES) {
      const now = ctx.clock();
      for (const [k, until] of penalties) if (until <= now) penalties.delete(k);
      // Still full (a key-rotation flood): forget the oldest entries rather than grow without bound.
      for (const k of penalties.keys()) {
        if (penalties.size < MAX_PENALTIES * 0.9) break;
        penalties.delete(k);
      }
    }
    penalties.delete(key); // re-insert: Map order stays "oldest first" for the eviction above
    penalties.set(key, ctx.clock() + RATE_PENALTY_MS);
  };
  let draining = false;
  const audience = opts.audience ?? new AudienceRecorder(ctx.db, ctx.clock);

  const viewerCount = (showId: string): number => {
    const members = io.sockets.adapter.rooms.get(showRoom(showId)) as Set<unknown> | undefined;
    if (!members?.size) return 0;
    const host = hostOf.get(showId);
    const byId = (io.sockets as { sockets?: Map<string, Socket> }).sockets;
    const people = new Set<unknown>();
    for (const m of members) {
      // Socket.IO rooms hold socket ids; the in-memory test server holds socket objects.
      const s = (typeof m === 'string' ? byId?.get(m) : m) as { data?: { user?: SocketUser } } | undefined;
      const userId = s?.data?.user?.id;
      if (userId && userId === host) continue;
      people.add(userId ? `user:${userId}` : m); // one person with three tabs is one viewer
    }
    return people.size;
  };

  const roomOccupied = (showId: string): boolean => ((io.sockets.adapter.rooms.get(showRoom(showId)) as Set<unknown> | undefined)?.size ?? 0) > 0;

  // Broadcast viewer counts at most twice a second per show.
  const broadcastViewers = (showId: string) => {
    if (viewerTimers.has(showId)) return;
    viewerTimers.set(
      showId,
      setTimeout(() => {
        viewerTimers.delete(showId);
        if (!io.sockets.adapter.rooms.get(showRoom(showId))?.size) {
          hostOf.delete(showId);
          audience.emptied(showId);
        }
        io.to(showRoom(showId)).emit('viewers', { showId, count: ctx.viewerCount(showId) });
      }, 500),
    );
  };

  /**
   * Runs fn once per key: a repeat (a retry after a timeout or reconnect) gets the original result
   * instead of a second bid or purchase. Failures are forgotten so a retry runs again.
   */
  const idempotent = <T>(key: string, fn: () => Promise<T>): { p: Promise<T>; fresh: boolean } => {
    const now = Date.now();
    const hit = results.get(key);
    if (hit && now - hit.at < IDEMPOTENCY_TTL_MS) return { p: hit.p as Promise<T>, fresh: false };
    const p = fn();
    results.set(key, { at: now, p });
    p.catch(() => {
      if (results.get(key)?.p === p) results.delete(key);
    });
    if (results.size > IDEMPOTENCY_MAX) {
      for (const [k, v] of results) {
        if (results.size <= IDEMPOTENCY_MAX * 0.9 && now - v.at < IDEMPOTENCY_TTL_MS) break;
        results.delete(k);
      }
    }
    return { p, fresh: true };
  };

  /** Counts one reaction; the show gets one aggregated 'reactions' event per REACTION_FLUSH_MS. */
  const addReaction = (showId: string, emoji: string) => {
    let counts = reactionCounts.get(showId);
    if (!counts) reactionCounts.set(showId, (counts = new Map()));
    counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
    if (reactionTimers.has(showId)) return;
    const timer = setTimeout(() => {
      reactionTimers.delete(showId);
      const c = reactionCounts.get(showId);
      reactionCounts.delete(showId);
      if (c?.size) io.to(showRoom(showId)).emit('reactions', { showId, counts: Object.fromEntries(c) });
    }, REACTION_FLUSH_MS);
    timer.unref?.();
    reactionTimers.set(showId, timer);
  };

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of results) if (now - v.at >= IDEMPOTENCY_TTL_MS) results.delete(k);
    for (const [k, t] of lastChatAt) if (now - t > 60_000) lastChatAt.delete(k);
    for (const [k, t] of lastReactionAt) if (now - t > 60_000) lastReactionAt.delete(k);
    const clockNow = ctx.clock();
    for (const [k, until] of penalties) if (until <= clockNow) penalties.delete(k);
  }, 60_000);
  sweeper.unref?.();

  // ---------------------------------------------------------------- handshake
  const authenticate = async (socket: Socket) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== 'string' || !token) return;
    const claims = verifyToken(ctx.config.jwtSecret, token);
    if (!claims) return; // invalid or expired: connect as a guest
    const u = await loadAuthUser(ctx, claims.userId, claims.tokenVersion);
    if (!u) return; // unknown user or revoked token: guest
    socket.data.user = { id: u.id, handle: u.handle, banned: u.banned, tokenVersion: u.tokenVersion } satisfies SocketUser;
  };
  io.use((socket, next) => {
    // Never let this reject: socket.io ignores a middleware's promise, so a DB error here would crash the process.
    authenticate(socket).then(
      () => {
        // Round 5 B5: still serving a flood penalty? Say so, and for how long, instead of letting it in.
        const user = socket.data.user as SocketUser | undefined;
        const left = penaltyLeftMs(penaltyKey(user?.id, clientIp(socket.request, opts.trustProxy)));
        if (left <= 0) return next();
        const seconds = Math.ceil(left / 1000);
        const e = new Error('RATE_LIMITED') as Error & { data?: unknown };
        e.data = { code: 'RATE_LIMITED', error: `Too many requests. Try again in ${seconds} s.`, retryAfterSeconds: seconds, retry: true };
        next(e);
      },
      (err) => {
        logError('socket', err, { socket: socket.id, during: 'auth lookup' });
        const e = new Error('AUTH_UNAVAILABLE') as Error & { data?: unknown };
        e.data = { code: 'AUTH_UNAVAILABLE', retry: true };
        next(e);
      },
    );
  });

  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as SocketUser | undefined;
    const ip = clientIp(socket.request, opts.trustProxy);
    // The web app's localStorage device id (trust signal F); recorded on bids and in user_devices.
    const deviceId = parseDeviceId((socket.handshake.auth as { deviceId?: unknown } | undefined)?.deviceId);
    /**
     * Round 4 B6: the handshake read the user BEFORE this socket joined its user room. A deletion, ban or "log out
     * everywhere" that committed in between ran its disconnectUser while the room was still empty, so this socket
     * would keep the old identity. So the identity is checked again once the socket is in the room (anything that
     * changes after that reaches it through the room), and privileged events wait for that check.
     */
    let verified = false;
    let revoked = false;
    let checking: Promise<void> | null = null;
    const verify = (u: SocketUser) =>
      (checking ??= (async () => {
        const fresh = await loadAuthUser(ctx, u.id, u.tokenVersion);
        if (!fresh || fresh.banned !== u.banned) {
          revoked = true;
          socket.disconnect(true); // the client reconnects with whatever its token is worth now
          return;
        }
        verified = true;
      })().catch((err) => {
        checking = null; // a database hiccup: the next privileged event checks again
        throw err;
      }));
    if (user) {
      socket.join(userRoom(user.id));
      verify(user).catch((err) => logError('socket', err, { socket: socket.id, user: user.id, during: 'identity re-check' }));
      if (ip) {
        // Shill signal: the admin console compares bidder IPs with the seller's last IP.
        ctx.db
          .query('UPDATE users SET last_ip = $2 WHERE id = $1 AND last_ip IS DISTINCT FROM $2', [user.id, ip])
          .catch((err) => logError('socket', err, { socket: socket.id, user: user.id, during: 'last_ip update' }));
      }
      recordDevice(ctx.db, user.id, deviceId, ip).catch((err) =>
        logError('socket', err, { socket: socket.id, user: user.id, during: 'device record' }),
      );
    }
    /** Passed to the engine with every bid / Buy Now / auto-bid (bids.device_id). */
    const meta = { ip, deviceId };
    const joined = new Set<string>();
    /**
     * Join/leave ordering (REALTIME-12). show:join awaits the database before entering the room while
     * show:leave acts at once, so a leave can overtake the join it was meant to undo:
     * - every effective leave bumps the show's epoch, and a join that sees the epoch move while it was
     *   waiting doesn't enter the room (it fails with LEFT, so the client's late ack sends no extra leave);
     * - every join gets a sequence number (returned as joinSeq), and a leave that carries an older
     *   joinSeq than the socket's latest join of that show is ignored (a stale unmount can't evict a
     *   newer mount of the same show).
     */
    const leaveEpoch = new Map<string, number>();
    const latestJoin = new Map<string, number>();
    /** show:join handlers still awaiting the database, per show. */
    const pendingJoins = new Map<string, number>();
    // Exposed for tests: this bookkeeping must stay as small as the shows the socket is actually in.
    socket.data.joinState = { leaveEpoch, latestJoin, pendingJoins };
    let joinCounter = 0;
    /**
     * Drops a show's join/leave bookkeeping once the socket is neither in it nor joining it. Without this,
     * every show:join of an unknown id and every show:leave of any id left an entry behind for the life of
     * the connection: a client looping over random ids (within the rate limit) grew the maps without bound.
     */
    const forgetShow = (showId: string) => {
      if (joined.has(showId) || pendingJoins.has(showId)) return;
      leaveEpoch.delete(showId);
      latestJoin.delete(showId);
    };
    const bucket = new TokenBucket(
      ctx.config.rules.socketEventsPerWindow,
      ctx.config.rules.socketEventsPerWindow / ctx.config.rules.socketWindowMs,
    );
    let strikes = 0;
    /** When the current strike window started (ctx.clock). */
    let strikesSince = 0;

    /** The signed-in user, once the post-join re-check confirmed the identity is still valid (B6). */
    const requireUser = async (): Promise<SocketUser> => {
      if (!user) throw new BidError('UNAUTHENTICATED', 'Log in to continue');
      if (!verified) {
        if (!revoked) await verify(user);
        if (revoked) throw new BidError('UNAUTHENTICATED', 'Your session has ended. Log in again.');
      }
      if (user.banned) throw new BidError('BANNED', 'Your account is suspended');
      return user;
    };
    /**
     * Round 4 B4: a LINKED_ACCOUNT refusal is counted (risk_events) so repeated ones alert the admins. Recorded after
     * the refused transaction, never holding up the reply. `fresh` false: a repeat of a request (same requestId) that
     * joined the attempt still in flight (idempotent below); that attempt is counted once, by its first copy (round 5
     * review: a retried tap counted twice or three times and could alert the admins on its own).
     */
    const watchLinked = async <T>(userId: string, lotId: string, work: Promise<T>, fresh = true): Promise<T> => {
      try {
        return await work;
      } catch (err) {
        if (fresh && err instanceof BidError && err.code === 'LINKED_ACCOUNT') {
          recordLinkedAccountRefusal(ctx, userId, lotId).catch((e) =>
            logError('socket', e, { socket: socket.id, user: userId, during: 'linked-account refusal record' }),
          );
        }
        throw err;
      }
    };
    const requireOpen = () => {
      if (draining) throw new BidError('UPDATING', 'Boli is updating. Try again in a minute.');
    };

    /**
     * Reactions have their own, roomier bucket: someone tapping 🔥 as fast as they can must never use up
     * the budget their next bid needs (the 1-per-second rule is enforced in the handler, without strikes).
     * Only a flood far beyond human tapping speed counts toward a disconnect.
     */
    const reactionBucket = new TokenBucket(20, 10 / 1000);

    /** Registers a handler: rate limit, then validate, then run; every outcome is acked exactly once. */
    const on = <S extends z.ZodType>(
      event: string,
      schema: S,
      fn: (p: z.infer<S>, reply: Ack) => unknown,
      cost = 1,
      limiter: TokenBucket = bucket,
    ) => {
      socket.on(event, (raw: unknown, rawAck: unknown) => {
        const context: ErrorContext = { socket: socket.id, user: user?.id, event };
        const reply = toAck(rawAck, context);
        if (!limiter.take(cost)) {
          const now = ctx.clock();
          if (now - strikesSince > RATE_STRIKE_WINDOW_MS) {
            strikes = 0;
            strikesSince = now;
          }
          if (++strikes >= MAX_RATE_STRIKES) {
            penalize(penaltyKey(user?.id, ip)); // round 5 B5: no reconnect for RATE_PENALTY_MS
            socket.disconnect(true);
          }
          return reply({ ok: false, code: 'RATE_LIMITED', error: 'Slow down a little' });
        }
        const parsed = schema.safeParse(raw);
        if (!parsed.success) return reply(toFailure(parsed.error));
        Promise.resolve()
          .then(() => fn(parsed.data, reply))
          .catch((err) => reply(toFailure(err, context)));
      });
    };

    const leave = (showId: string) => {
      if (!joined.delete(showId)) return;
      socket.leave(showRoom(showId));
      broadcastViewers(showId);
    };

    /** show:join after the bookkeeping: read the show, enter the room, answer with the room's state. */
    const joinShow = async (showId: string, reply: Ack) => {
      const epoch = leaveEpoch.get(showId) ?? 0;
      const joinSeq = ++joinCounter;
      latestJoin.set(showId, joinSeq);
      const overtaken = () => (leaveEpoch.get(showId) ?? 0) !== epoch;
      const { rows } = await ctx.db.query('SELECT id, status, pinned_message, seller_id FROM shows WHERE id = $1', [showId]);
      if (!rows[0]) throw new BidError('NOT_FOUND', 'Show not found');
      if (overtaken()) throw new BidError('LEFT', 'You left this show before joining finished');
      hostOf.set(showId, rows[0].seller_id);
      if (!joined.has(showId)) {
        for (const old of joined) {
          if (joined.size < MAX_JOINED) break;
          leave(old);
          forgetShow(old);
        }
        socket.join(showRoom(showId));
        joined.add(showId);
        broadcastViewers(showId);
        // Round 6: audience numbers count while the show is scheduled (its waiting room) or live; never the host.
        const status = rows[0].status;
        if ((status === 'scheduled' || status === 'live') && user?.id !== rows[0].seller_id) {
          audience.joined(showId, user ? `u:${user.id}` : `s:${socket.id}`, ctx.viewerCount(showId));
        }
      }
      const [{ rows: chat }, myBundle] = await Promise.all([
        ctx.db.query(
          `SELECT c.id, c.text, c.system, c.created_at, u.id AS user_id, u.handle
           FROM chat_messages c LEFT JOIN users u ON u.id = c.user_id
           WHERE c.show_id = $1 ORDER BY c.created_at DESC LIMIT 40`,
          [showId],
        ),
        // C: what the viewer already has in this show's parcel (null for guests and before the first win).
        user ? loadMyBundle(ctx.db, showId, user.id) : Promise.resolve(null),
      ]);
      // A leave arrived while the chat was loading: it already took us out of the room.
      if (overtaken()) throw new BidError('LEFT', 'You left this show before joining finished');
      reply({
        ok: true,
        data: {
          joinSeq,
          status: rows[0].status,
          pinned: rows[0].pinned_message,
          // The viewer's own auto-bid max is included for them only (never broadcast).
          activeLot: ctx.engine.activeLot(showId, user?.id),
          viewers: ctx.viewerCount(showId),
          myBundle,
          serverNow: ctx.clock(),
          chat: camel<any[]>(chat)
            .reverse()
            .map((m) => ({ id: m.id, text: m.text, system: m.system, createdAt: m.createdAt, user: m.userId ? { id: m.userId, handle: m.handle } : null })),
        },
      });
    };

    on(
      'show:join',
      schemas['show:join'],
      async ({ showId }, reply) => {
        pendingJoins.set(showId, (pendingJoins.get(showId) ?? 0) + 1);
        try {
          await joinShow(showId, reply);
        } finally {
          const n = (pendingJoins.get(showId) ?? 1) - 1;
          if (n > 0) pendingJoins.set(showId, n);
          else pendingJoins.delete(showId);
          forgetShow(showId);
        }
      },
      3,
    );

    on('show:leave', schemas['show:leave'], ({ showId, joinSeq }, reply) => {
      const latest = latestJoin.get(showId);
      if (joinSeq !== undefined && latest !== undefined && joinSeq < latest) {
        return reply({ ok: true, data: { ignored: true } });
      }
      // Only a show this socket is in, or is still joining, has anything to leave or a join to overtake.
      if (joined.has(showId) || pendingJoins.has(showId)) {
        leaveEpoch.set(showId, (leaveEpoch.get(showId) ?? 0) + 1);
        leave(showId);
      }
      forgetShow(showId);
      reply({ ok: true });
    });

    // Clock sync: the client sends its send time t0 and computes offset = serverNow - (t0 + rtt/2).
    on('time:sync', schemas['time:sync'], ({ t0 }, reply) => {
      reply({ ok: true, data: { serverNow: ctx.clock(), t0 } });
    });

    on('bid:place', schemas['bid:place'], async ({ lotId, amount, requestId }, reply) => {
      const u = await requireUser();
      requireOpen();
      const { p, fresh } = idempotent(`bid:${u.id}:${requestId}`, () => ctx.engine.placeBid(u.id, lotId, amount, { ...meta, requestId }));
      reply({ ok: true, data: await watchLinked(u.id, lotId, p, fresh) });
    });

    on('buynow:purchase', schemas['buynow:purchase'], async ({ lotId, qty, expectedPricePaise, requestId }, reply) => {
      const u = await requireUser();
      requireOpen();
      // The database makes Buy Now idempotent per (user, requestId), across restarts, deploys and purchases
      // that committed after a BUSY answer (purchase_requests); the engine answers a repeat with replay: true.
      // The in-memory map only collapses duplicates that arrive while the first attempt is still running.
      const { p, fresh } = idempotent(`buy:${u.id}:${requestId}`, () =>
        ctx.engine.buyNow(u.id, lotId, qty, expectedPricePaise, { ...meta, requestId }),
      );
      const out = await watchLinked(u.id, lotId, p, fresh);
      reply({ ok: true, data: out });
      // Announce after acking: a chat hiccup must never turn a completed purchase into an error.
      if (fresh && !out.replay) {
        postSystemMessage(ctx, out.showId, `@${out.handle} bought ${out.title} with Buy Now`).catch((err) =>
          logError('socket', err, { socket: socket.id, user: u.id, event: 'buynow:purchase', during: 'announcement' }),
        );
      }
    });

    on('autobid:set', schemas['autobid:set'], async ({ lotId, maxPaise }, reply) => {
      const u = await requireUser();
      requireOpen();
      reply({ ok: true, data: { lotState: (await watchLinked(u.id, lotId, ctx.engine.setAutoBid(u.id, lotId, maxPaise, meta))) ?? null } });
    });

    on('autobid:clear', schemas['autobid:clear'], async ({ lotId }, reply) => {
      const u = await requireUser();
      reply({ ok: true, data: { lotState: (await ctx.engine.clearAutoBid(u.id, lotId)) ?? null } });
    });

    on('chat:send', schemas['chat:send'], async ({ showId, text }, reply) => {
      const u = await requireUser();
      if (!joined.has(showId)) throw new BidError('NOT_JOINED', 'Join the show first');
      const now = Date.now();
      if (now - (lastChatAt.get(u.id) ?? 0) < ctx.config.rules.chatThrottleMs) throw new BidError('TOO_FAST', 'Slow down');
      lastChatAt.set(u.id, now);
      // Re-read the account on every message: a ban must silence an already-open socket at once, and a deleted or
      // logged-out-everywhere account must never post under its old handle (B6). The handle is refreshed too.
      const { rows } = await ctx.db.query<{ banned: boolean; muted: boolean; handle: string; valid: boolean }>(
        `SELECT u.banned, u.handle, (u.deleted_at IS NULL AND u.token_version = $3) AS valid,
                EXISTS (SELECT 1 FROM show_mutes m WHERE m.show_id = $1 AND m.user_id = u.id) AS muted
         FROM users u WHERE u.id = $2`,
        [showId, u.id, u.tokenVersion],
      );
      if (!rows[0] || !rows[0].valid) {
        revoked = true;
        verified = false;
        socket.disconnect(true);
        throw new BidError('UNAUTHENTICATED', 'Your session has ended. Log in again.');
      }
      if (rows[0].banned) {
        u.banned = true;
        throw new BidError('BANNED', 'Your account is suspended');
      }
      u.handle = rows[0].handle;
      if (rows[0].muted) throw new BidError('MUTED', 'The host has muted you in this show');
      const msg = await postChatMessage(ctx, showId, u, text);
      if (!msg) throw new BidError('EMPTY', 'Type a message');
      reply({ ok: true, data: msg });
    });

    // Live reactions (H): one per person per second, only in a show this socket has joined. Counted and
    // broadcast in aggregate ('reactions' {showId, counts}), so a hundred taps cost one event per 500 ms.
    on('reaction', schemas.reaction, async ({ showId, emoji }, reply) => {
      if (user) await requireUser(); // a guest may react; a signed-in socket only while its identity is valid (B6)
      if (!joined.has(showId)) throw new BidError('NOT_JOINED', 'Join the show first');
      const who = user ? `u:${user.id}` : `s:${socket.id}`;
      const now = Date.now();
      if (now - (lastReactionAt.get(who) ?? 0) < REACTION_INTERVAL_MS) throw new BidError('TOO_FAST', 'Slow down');
      lastReactionAt.set(who, now);
      addReaction(showId, emoji);
      reply({ ok: true });
    }, 1, reactionBucket);

    socket.on('disconnect', () => {
      for (const showId of joined) broadcastViewers(showId);
      joined.clear();
    });
  });

  return {
    drain() {
      draining = true;
    },
    stop() {
      clearInterval(sweeper);
      for (const t of viewerTimers.values()) clearTimeout(t);
      viewerTimers.clear();
      for (const t of reactionTimers.values()) clearTimeout(t);
      reactionTimers.clear();
      reactionCounts.clear();
      audience.stop();
    },
    viewerCount,
    roomOccupied,
    lotClosed(showId: string, lotId: string) {
      audience.lotClosed(lotId, ctx.viewerCount(showId));
    },
    showClosed(showId: string) {
      audience.showClosed(showId);
    },
    flushAudience: () => audience.close(),
  };
}
