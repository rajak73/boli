// In-memory stand-in for a Socket.IO server so the real-time handlers in
// src/realtime/socket.ts can be tested without opening a network port,
// plus makeApp(): the whole HTTP app with requests injected (light-my-request).
import inject from 'light-my-request';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type BuildAppOptions } from '../src/app.ts';
import { loadConfig, type AppConfig } from '../src/config.ts';
import type { Ctx } from '../src/context.ts';
import { createTestDb, migrate, type Db } from '../src/db/index.ts';
import { seedDemo } from '../src/db/seed.ts';
import { signToken } from '../src/lib/auth.ts';
import { attachRealtime } from '../src/realtime/socket.ts';
import { AuctionEngine } from '../src/services/auction.ts';
import { showRoom, userRoom, type Emitter } from '../src/services/emitter.ts';

type Handler = (...args: any[]) => unknown;

export class FakeSocket {
  /** Like socket.io's per-connection id. */
  id = randomUUID();
  handshake: { auth: { token?: string; [k: string]: unknown } };
  data: Record<string, any> = {};
  handlers = new Map<string, Handler>();
  received: { event: string; payload: any }[] = [];
  connected = true;
  constructor(
    private io: FakeIo,
    token?: string,
    auth: Record<string, unknown> = {},
  ) {
    this.handshake = { auth: { ...auth, token } };
  }
  on(event: string, fn: Handler) {
    this.handlers.set(event, fn);
    return this;
  }
  join(room: string) {
    this.io.join(this, room);
  }
  leave(room: string) {
    this.io.leave(this, room);
  }
  emit(event: string, payload: unknown) {
    this.received.push({ event, payload });
  }
  /** Simulates the client emitting an event and waits for the ack (every v2 handler acks). */
  send<T = any>(event: string, payload: unknown): Promise<T> {
    const h = this.handlers.get(event);
    if (!h) throw new Error(`No handler for ${event}`);
    return new Promise((resolve) => {
      h(payload, resolve);
    });
  }
  /** Calls a handler with arbitrary arguments, exactly as a hostile client could (no ack, a number as ack...). */
  sendRaw(event: string, ...args: unknown[]): unknown {
    const h = this.handlers.get(event);
    if (!h) throw new Error(`No handler for ${event}`);
    return h(...args);
  }
  disconnect(_close?: boolean) {
    if (!this.connected) return;
    this.connected = false;
    this.io.dropSocket(this);
    this.handlers.get('disconnect')?.('server namespace disconnect');
  }
  of(event: string) {
    return this.received.filter((r) => r.event === event).map((r) => r.payload);
  }
}

export class FakeIo {
  private middlewares: ((s: FakeSocket, next: (err?: Error) => void) => unknown)[] = [];
  private onConnection?: (s: FakeSocket) => void;
  roomsMap = new Map<string, Set<FakeSocket>>();
  sockets = { adapter: { rooms: this.roomsMap } };

  use(fn: (s: FakeSocket, next: (err?: Error) => void) => unknown) {
    this.middlewares.push(fn);
  }
  on(event: string, fn: (s: FakeSocket) => void) {
    if (event === 'connection') this.onConnection = fn;
  }
  to(room: string) {
    return {
      emit: (event: string, payload: unknown) => {
        for (const s of this.roomsMap.get(room) ?? []) s.emit(event, payload);
      },
    };
  }
  in(room: string) {
    return {
      disconnectSockets: (_close?: boolean) => {
        for (const s of [...(this.roomsMap.get(room) ?? [])]) s.disconnect(true);
      },
    };
  }
  join(s: FakeSocket, room: string) {
    if (!this.roomsMap.has(room)) this.roomsMap.set(room, new Set());
    this.roomsMap.get(room)!.add(s);
  }
  leave(s: FakeSocket, room: string) {
    this.roomsMap.get(room)?.delete(s);
    if (this.roomsMap.get(room)?.size === 0) this.roomsMap.delete(room);
  }
  dropSocket(s: FakeSocket) {
    for (const room of [...this.roomsMap.keys()]) this.leave(s, room);
  }
  /** Runs the middlewares like socket.io: a middleware error rejects (the client gets connect_error). */
  /** `auth` adds handshake auth fields next to the token (e.g. {deviceId}). */
  async connect(token?: string, auth: Record<string, unknown> = {}): Promise<FakeSocket> {
    const s = new FakeSocket(this, token, auth);
    for (const mw of this.middlewares) {
      await new Promise<void>((resolve, reject) => {
        const r = mw(s, (err) => (err ? reject(err) : resolve()));
        Promise.resolve(r).catch(reject);
      });
    }
    this.onConnection?.(s);
    return s;
  }
}

export async function makeRealtime(overrides: Partial<AppConfig> = {}, opts: { db?: Db } = {}) {
  const config = loadConfig({ pgliteDir: 'memory://', seedDemo: false, ...overrides });
  const db = opts.db ?? (await createTestDb());
  await migrate(db);
  await seedDemo(db);
  const io = new FakeIo();
  const emit: Emitter = {
    toShow: (showId, event, payload) => io.to(showRoom(showId)).emit(event, payload),
    toUser: (userId, event, payload) => io.to(userRoom(userId)).emit(event, payload),
  };
  const engine = new AuctionEngine({ db, config, emit, autoTimers: false });
  const audits: unknown[][] = [];
  const ctx: Ctx = {
    db,
    config,
    emit,
    engine,
    clock: Date.now,
    viewerCount: (showId) => io.roomsMap.get(showRoom(showId))?.size ?? 0,
    disconnectUser: (userId) => io.in(userRoom(userId)).disconnectSockets(true),
    audit: async (...args) => {
      audits.push(args);
    },
  };
  const realtime = attachRealtime(io as any, ctx);
  const userId = async (handle: string) => (await db.query('SELECT id FROM users WHERE handle=$1', [handle])).rows[0].id as string;
  const tokenFor = async (handle: string) => {
    const { rows } = await db.query('SELECT id, token_version FROM users WHERE handle=$1', [handle]);
    return signToken(config.jwtSecret, rows[0].id, rows[0].token_version);
  };
  const close = async () => {
    realtime.stop();
    await db.close();
  };
  return { ctx, io, db, engine, realtime, audits, userId, tokenFor, close };
}


/**
 * The full app on a throwaway database (Postgres schema when TEST_DATABASE_URL is set, else PGlite),
 * seeded with the demo data. Requests are injected, no port is opened.
 */
export async function makeApp(overrides: Partial<AppConfig> = {}, opts: Omit<BuildAppOptions, 'db'> = {}) {
  const db = await createTestDb();
  await migrate(db);
  const built = await buildApp(
    { pgliteDir: 'memory://', seedDemo: true, uploadsDir: mkdtempSync(join(tmpdir(), 'boli-sec-')), ...overrides },
    { startJobs: false, ...opts, db },
  );
  const call = async (
    method: string,
    url: string,
    token?: string | null,
    payload?: unknown,
    extra: { headers?: Record<string, string>; remoteAddress?: string } = {},
  ) => {
    const res = await inject(built.app as any, {
      method: method as any,
      url,
      payload: payload as any,
      remoteAddress: extra.remoteAddress,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra.headers },
    });
    let body: any = null;
    try {
      body = res.body ? JSON.parse(res.body) : null;
    } catch {
      body = res.body;
    }
    return { status: res.statusCode, body, headers: res.headers, text: res.body, raw: res.rawPayload };
  };
  const login = async (phone: string) => {
    expect200(await call('POST', '/api/auth/otp/request', null, { phone }));
    const r = expect200(await call('POST', '/api/auth/otp/verify', null, { phone, code: built.ctx.config.devOtp ?? '123456' }));
    return r.body.token as string;
  };
  const userId = async (handle: string) => (await db.query('SELECT id FROM users WHERE handle=$1', [handle])).rows[0].id as string;
  const close = async () => {
    await built.close();
    await db.close();
  };
  return { built, ctx: built.ctx, db, call, login, userId, close };
}

function expect200<T extends { status: number; body: any }>(r: T): T {
  if (r.status !== 200) throw new Error(`Expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r;
}
