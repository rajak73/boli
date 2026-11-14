// Builds the whole backend: DB, auction engine, HTTP API, Socket.IO, background jobs.
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { ZodError } from 'zod';
import { loadConfig, type AppConfig } from './config.ts';
import type { Ctx } from './context.ts';
import { createDb, explainDbError, migrate, type Db } from './db/index.ts';
import { seedDemo } from './db/seed.ts';
import { authMiddleware } from './lib/auth.ts';
import { logError } from './lib/observability.ts';
import './lib/validation.ts'; // plain-sentence zod messages, process-wide
import { limitRequests, RateLimiter } from './lib/ratelimit.ts';
import { HttpError, rupees, uid } from './lib/util.ts';
import { attachRealtime, SOCKET_MAX_BUFFER, type Realtime } from './realtime/socket.ts';
import { adminRoutes } from './routes/admin.ts';
import { authRoutes } from './routes/auth.ts';
import { meRoutes } from './routes/me.ts';
import { orderRoutes } from './routes/orders.ts';
import { publicRoutes } from './routes/public.ts';
import { reportRoutes } from './routes/reports.ts';
import { sellerRoutes } from './routes/seller.ts';
import { uploadRoutes } from './routes/uploads.ts';
import { razorpayWebhook, walletRoutes } from './routes/wallet.ts';
import { adminWithdrawalRoutes, withdrawalRoutes } from './routes/withdrawals.ts';
import { AuctionEngine, BidError } from './services/auction.ts';
import { showRoom, userRoom, type Emitter } from './services/emitter.ts';
import { startJobs } from './services/jobs.ts';
import { countPaidTestTopups, razorpayEnabled, razorpayKeyMode, testMoneyProblem } from './services/payments.ts';
import { PushService, pushHook, type PushTransport } from './services/push.ts';
import { postSystemMessage } from './services/shows.ts';
import { createCaptchaVerifier, type CaptchaTransport } from './services/captcha.ts';
import { createSmsSender, type SmsTransport } from './services/sms.ts';
import { createStorage } from './services/storage.ts';
import { videoEnabled } from './services/video.ts';
import { securityHeaders, serveWebApp } from './web.ts';

/** Session-level advisory lock: exactly one process may run live auctions against a database. */
const ENGINE_LOCK = 424242;

/**
 * HTTP status of an engine error raised through a REST route (the seller's start / start-next / undo-start).
 * Same codes and bodies as before; only the status says what kind of refusal it is, like every HttpError:
 * 404 unknown lot or someone else's lot (round 4: strangers can't tell them apart), 409 the lot's state moved on.
 * Everything else stays 400.
 */
const BID_ERROR_STATUS: Record<string, number> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  HAS_BIDS: 409,
  LOT_ACTIVE: 409,
  BAD_STATE: 409,
  STATE_CHANGED: 409,
  NOT_LIVE: 409,
};

export interface BuildAppOptions {
  /** Use this database instead of opening one from the config (the caller closes it). */
  db?: Db;
  startJobs?: boolean;
  /** A Socket.IO server or stand-in (tests pass FakeIo from test/realtime-harness.ts). */
  io?: Server;
  /** false: lot timers are not scheduled (tests end lots with engine.finalizeNow). */
  autoTimers?: boolean;
  /** Called if the process can no longer run safely (the engine lock was lost). index.ts exits. */
  onFatal?: (err: Error) => void;
  /** Web push delivery (tests pass a fake; default: the web-push library). Only used when VAPID keys are set. */
  pushTransport?: PushTransport;
  /** HTTP to the SMS gateway (tests pass a fake; default: fetch). Only used when SMS_PROVIDER is set. */
  smsTransport?: SmsTransport;
  /** HTTP to Cloudflare Turnstile (tests pass a fake; default: fetch). Only used when TURNSTILE_* are set. */
  captchaTransport?: CaptchaTransport;
}

export interface BuiltApp {
  ctx: Ctx;
  app: express.Express;
  httpServer: ReturnType<typeof createServer>;
  io: Server;
  listen(port?: number): Promise<number>;
  /** Graceful and idempotent: stop new money-moving work, wind down live lots, close sockets, HTTP and the DB. */
  close(): Promise<void>;
  isDraining(): boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    }),
  ]);
}

async function acquireEngineLock(db: Db, config: AppConfig, onLost: (err: Error) => void) {
  // In production give a stopping predecessor a little time to let go (stop-then-start deploys).
  const deadline = Date.now() + (config.devMode ? 0 : 30_000);
  let warned = false;
  for (;;) {
    if (await db.tryLock(ENGINE_LOCK, onLost)) return;
    if (!warned && !config.devMode) {
      warned = true;
      console.warn('[boot] Another instance holds the engine lock; waiting up to 30 s for it to stop (stop-then-start deploy)...');
    }
    if (Date.now() >= deadline) {
      throw new Error(
        'Another Boli server is already running against this database. Live auctions must be run by exactly one ' +
          'instance: stop the old instance before starting a new one (stop-then-start deploys; see README).',
      );
    }
    await sleep(2_000);
  }
}

export async function buildApp(overrides: Partial<AppConfig> = {}, opts: BuildAppOptions = {}): Promise<BuiltApp> {
  const config = loadConfig(overrides);
  const db = opts.db ?? (await createDb({ databaseUrl: config.databaseUrl, pgliteDir: config.pgliteDir, poolMax: config.pgPoolMax }));
  try {
    await migrate(db);
    await acquireEngineLock(db, config, (err) => {
      const fatal = new Error(`Lost the engine lock (${err.message}); another instance may take over live auctions`);
      if (opts.onFatal) opts.onFatal(fatal);
      else console.error('[boot]', fatal.message);
    });
  } catch (err) {
    if (!opts.db) await db.close().catch(() => undefined);
    throw explainDbError(err, { databaseUrl: config.databaseUrl });
  }
  // Live Razorpay keys on a database that still holds the dry run's test money (firstlaunch-1). deploy.sh's preflight
  // blocks that deploy; past --skip-preflight the server still starts (no self-inflicted outage) but says so loudly.
  if (razorpayKeyMode(config.razorpay.keyId) === 'live') {
    const testTopups = await countPaidTestTopups(db).catch((err: unknown) => {
      console.error('[boot] could not check for test-mode top-ups:', (err as Error).message);
      return 0;
    });
    if (testTopups > 0) console.warn(`[boot] WARNING: RAZORPAY_KEY_ID is a LIVE key. ${testMoneyProblem(testTopups)}`);
  }

  const app = express();
  app.disable('x-powered-by');
  try {
    app.set('trust proxy', config.trustProxy);
  } catch (err) {
    throw new Error(`Invalid TRUST_PROXY ${JSON.stringify(config.trustProxy)}: ${(err as Error).message}`);
  }
  const httpServer = createServer(app);
  const io =
    opts.io ??
    new Server(httpServer, {
      cors: config.corsOrigin ? { origin: config.corsOrigin, credentials: true } : undefined,
      maxHttpBufferSize: SOCKET_MAX_BUFFER,
      serveClient: false,
    });

  // Web push rides on the user channel: every in-app notification and 'outbid' event reaches pushHook, which
  // decides what also goes out as a browser push (show live, won, shipped; outbid only with no open socket).
  const push = new PushService({ db, config, transport: opts.pushTransport });
  const isOnline = (userId: string) => ((io.sockets.adapter.rooms.get(userRoom(userId)) as Set<unknown> | undefined)?.size ?? 0) > 0;
  const toPush = pushHook(push, isOnline);
  const emit: Emitter = {
    toShow: (showId, event, payload) => {
      io.to(showRoom(showId)).emit(event, payload);
      // Round 6: every way a show ends or is cancelled announces it here; its audience numbers are then final.
      if (event === 'show:status') {
        const status = (payload as { status?: unknown } | null)?.status;
        if (status === 'ended' || status === 'cancelled') realtime?.showClosed(showId);
      }
    },
    toUser: (userId, event, payload) => {
      io.to(userRoom(userId)).emit(event, payload);
      toPush(userId, event, payload);
    },
  };

  // ctx is filled in right below; the engine's onSold hook only runs later, after it is complete.
  const ctx = {} as Ctx;
  // Attached once the HTTP app exists (it needs ctx); viewer counts are only read after that.
  let realtime: Realtime | undefined;
  const engine = new AuctionEngine({
    db,
    config,
    emit,
    autoTimers: opts.autoTimers,
    // Round 6: how many were watching when a lot sold or passed (the seller's show recap).
    onEnded: (e) => {
      if (e.result === 'sold' || e.result === 'unsold') realtime?.lotClosed(e.showId, e.lotId);
    },
    onSold: (r) => {
      postSystemMessage(ctx, r.showId, `🎉 @${r.winner.handle} won ${r.title} for ${rupees(r.price)}`).catch((err) =>
        logError('chat', err, { during: 'win announcement', showId: r.showId }),
      );
    },
  });
  Object.assign(ctx, {
    db,
    config,
    emit,
    engine,
    clock: Date.now,
    push,
    // Distinct people (a user's tabs count once, the host not at all), not raw sockets.
    viewerCount: (showId: string) => realtime?.viewerCount(showId) ?? 0,
    roomOccupied: (showId: string) => realtime?.roomOccupied(showId) ?? false,
    disconnectUser: (userId: string) => {
      io.in(userRoom(userId)).disconnectSockets(true);
    },
    audit: async (actorId, action, targetType, targetId, details = {}, q) => {
      const sql = `INSERT INTO admin_actions (id, actor_id, action, target_type, target_id, details) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`;
      const params = [uid(), actorId, action, targetType, targetId, JSON.stringify(details)];
      if (q) {
        await q.query(sql, params);
        return;
      }
      try {
        await db.query(sql, params);
      } catch (err) {
        // The action already happened: keep everything needed to reconstruct the audit row.
        console.error('[audit] FAILED to record admin action', JSON.stringify({ actorId, action, targetType, targetId, details }), err);
      }
    },
  } satisfies Ctx);

  const recovered = await engine.recoverOnBoot();
  if (recovered) console.log(`[boot] ${recovered} interrupted lot(s) reset to pending`);
  if (config.seedDemo) await seedDemo(db);

  const storage = createStorage(config);
  // On the app's clock (Date.now; tests move it to cross rate-limit windows).
  const limiter = new RateLimiter(() => ctx.clock());
  limiter.startSweeping();
  let draining = false;

  // ---------------------------------------------------------------- HTTP
  app.use((req, res, next) => {
    const incoming = req.get('x-request-id');
    const requestId = incoming && /^[\w.:-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    if (config.logRequests && !/^\/(?:assets\/|api\/(?:health|ready)$)/.test(req.path)) {
      const start = process.hrtime.bigint();
      res.on('finish', () => {
        console.log(
          JSON.stringify({
            t: new Date().toISOString(),
            rid: requestId,
            method: req.method,
            path: req.originalUrl.split('?')[0],
            status: res.statusCode,
            ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6),
            user: req.user?.id,
            ip: req.ip,
          }),
        );
      });
    }
    next();
  });
  app.use(securityHeaders(config, storage));
  if (config.corsOrigin) app.use(cors({ origin: config.corsOrigin, credentials: true }));
  // While shutting down, refuse new writes (bids and purchases are refused on the socket side).
  app.use('/api', (req, _res, next) => {
    if (draining && req.method !== 'GET' && req.method !== 'HEAD' && !req.path.startsWith('/webhooks/')) {
      return next(new HttpError(503, 'UPDATING', 'Boli is updating. Try again in a minute.'));
    }
    next();
  });
  app.use('/api/webhooks/razorpay', razorpayWebhook(ctx)); // raw body, before json parser
  app.use(express.json({ limit: '200kb' }));

  /** Liveness: the process is up. */
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      video: videoEnabled(config),
      ...(config.devMode ? { payments: razorpayEnabled(config) ? 'razorpay' : 'dev' } : {}),
    });
  });
  /** Readiness: the database answers and we're not draining (point the load balancer here). */
  app.get('/api/ready', async (_req, res) => {
    if (draining) return res.status(503).json({ ok: false, reason: 'draining' });
    try {
      await withTimeout(db.query('SELECT 1'), 2_000);
      res.json({ ok: true, db: db.stats() });
    } catch {
      res.status(503).json({ ok: false, reason: 'database' });
    }
  });

  const auth = authMiddleware(ctx);
  app.use(
    '/api/auth',
    authRoutes(ctx, {
      limiter,
      sms: createSmsSender(config.sms, { transport: opts.smsTransport }),
      captcha: createCaptchaVerifier(config.captcha, { transport: opts.captchaTransport }),
    }),
  );
  // Withdrawal routers check auth themselves; the guards here keep them fail-closed regardless.
  // Banned users may withdraw their balance (restricted session, MONEY-11), so this guard lets them through.
  app.use(
    '/api/wallet/withdrawals',
    auth.requiredAllowBanned,
    limitRequests(
      limiter,
      [{ name: 'withdrawal-user', max: 10, windowMs: 3_600_000, key: (req) => (req.method === 'POST' ? req.user?.id : null) }],
      { enabled: () => config.rateLimit },
    ),
    withdrawalRoutes(ctx),
  );
  app.use('/api/admin/withdrawals', auth.admin, adminWithdrawalRoutes(ctx));
  app.use('/api/me', meRoutes(ctx));
  app.use('/api/wallet', walletRoutes(ctx, { limiter }));
  app.use('/api/orders', orderRoutes(ctx));
  app.use('/api/seller', sellerRoutes(ctx));
  app.use('/api/admin', adminRoutes(ctx));
  app.use('/api/uploads', uploadRoutes(ctx, { storage, limiter }));
  app.use('/api', reportRoutes(ctx));
  app.use('/api', publicRoutes(ctx, { limiter }));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'No such endpoint')));
  app.use('/uploads', storage.handler());

  // Production: serve the built web app from the same server.
  if (config.webDistDir) serveWebApp(app, ctx, storage, config.webDistDir);

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return res.end();
    if (err instanceof ZodError) {
      const first = err.issues[0];
      // "phone: Enter a valid ..." for a field; just the message when the whole input is the value (empty path).
      const error = first ? (first.path.length ? `${first.path.join('.')}: ${first.message}` : first.message) : 'Invalid input';
      return res.status(400).json({ code: 'VALIDATION', error });
    }
    if (err instanceof HttpError) {
      const retry = err.extra?.retryAfterSeconds;
      if (err.status === 429 && typeof retry === 'number') res.setHeader('Retry-After', String(retry));
      return res.status(err.status).json({ code: err.code, error: err.message, ...err.extra });
    }
    if (err instanceof BidError) {
      return res.status(BID_ERROR_STATUS[err.code] ?? 400).json({ code: err.code, error: err.message, ...err.extra });
    }
    const status = (err as { status?: number })?.status;
    if (status === 413) return res.status(413).json({ code: 'TOO_LARGE', error: 'That is too large to upload' });
    if (status && status >= 400 && status < 500) return res.status(status).json({ code: 'BAD_REQUEST', error: 'Bad request' });
    const requestId = res.locals.requestId as string | undefined;
    logError('http', err, { rid: requestId, method: req.method, path: req.path, user: req.user?.id });
    res.status(500).json({ code: 'SERVER_ERROR', error: 'Something went wrong', requestId });
  });

  const rt = attachRealtime(io, ctx, { trustProxy: app.get('trust proxy fn') });
  realtime = rt;
  const stopJobs = opts.startJobs === false ? async () => undefined : startJobs(ctx);

  let closing: Promise<void> | null = null;
  const close = () =>
    (closing ??= (async () => {
      draining = true;
      rt.drain();
      // No new job run starts; one already running (refunds, escrow releases...) finishes before the DB closes.
      const jobsDone = stopJobs().catch((err: unknown) => console.error('[shutdown] jobs', err));
      limiter.stop();
      // Wind down live lots (settle or cancel and release holds) before connections go away.
      await engine.shutdown().catch((err: unknown) => console.error('[shutdown] engine', err));
      await withTimeout(jobsDone, 15_000).catch(() => console.error('[shutdown] a background job run did not finish in time'));
      // Let pushes already on their way (e.g. "You won" from the lots just settled) finish, briefly.
      await withTimeout(push.idle(), 3_000).catch(() => undefined);
      push.stop();
      // Audience numbers still waiting for their next write (round 6), before the database closes.
      await withTimeout(rt.flushAudience(), 3_000).catch(() => console.error('[shutdown] audience numbers were not written in time'));
      rt.stop();
      if (!opts.io) await new Promise<void>((resolve) => io.close(() => resolve()));
      if (httpServer.listening) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (!opts.db) await db.close();
    })());

  return {
    ctx,
    app,
    httpServer,
    io,
    listen: (port = config.port) =>
      new Promise((res, rej) => {
        httpServer.once('error', rej);
        httpServer.listen(port, () => {
          const addr = httpServer.address();
          res(typeof addr === 'object' && addr ? addr.port : port);
        });
      }),
    close,
    isDraining: () => draining,
  };
}
