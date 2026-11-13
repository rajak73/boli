// One shared Socket.IO connection for the whole app.
//
//  - The socket lives for the whole session. On login/logout (or a token change in another tab)
//    reconnectSocket() re-handshakes; the token is read at connect time, so no page is ever left
//    listening on a dead socket (REALTIME-14).
//  - Pages listen with subscribe(event, handler). Handlers live in a registry and are re-attached
//    if the socket is ever re-created, and subscribe() returns the unsubscribe function.
//  - emitAck() never queues a packet while offline: it rejects at once, and on timeout socket.io
//    drops the buffered packet, so a "failed" bid can't land later (REALTIME-2, PROD-7).
//  - Money actions carry a requestId. A retry after an unknown outcome (timeout, offline, BUSY)
//    reuses it, so the server answers with the first result instead of placing a second bid or
//    buying twice. A definitive answer (success or a real refusal) retires the id.
//  - Clock sync: time:sync round trips, offset taken from the lowest-RTT sample (REALTIME-8).
//  - Every handshake carries this browser's device id (auth.deviceId, wave 2 F) for the trust signals.
import { io } from 'socket.io-client';
import { ApiError, tokenStore } from './api';
import { getDeviceId } from './device';

type Handler = (...args: any[]) => void;

/** The parts of a socket.io-client Socket used here (tests plug in an in-process bridge). */
export interface SocketLike {
  readonly connected: boolean;
  /** false once the server refused the connection (it then needs a manual connect()). */
  readonly active?: boolean;
  on(event: string, fn: Handler): unknown;
  off(event: string, fn: Handler): unknown;
  emit(event: string, ...args: any[]): unknown;
  timeout(ms: number): { emit(event: string, ...args: any[]): unknown };
  connect(): unknown;
  disconnect(): unknown;
}

/** What the client sends in the Socket.IO handshake (`auth`), read fresh on every (re)connect. */
export interface HandshakeAuth {
  token: string | null;
  deviceId: string;
}

/**
 * Makes the transport. `getToken` is read at every handshake; `getAuth` gives the whole handshake
 * payload (token + device id) for transports that send more than the token.
 */
export type SocketFactory = (getToken: () => string | null, getAuth: () => HandshakeAuth) => SocketLike;

/** Window event fired when the server refuses the socket handshake (e.g. a revoked token). */
export const SOCKET_REFUSED_EVENT = 'boli:socket-refused';
/**
 * Window event fired when the server says over the socket that this session has ended: an UNAUTHENTICATED answer to
 * a bid, Buy Now, max bid, chat or reaction while a token is stored, or the server closing the socket (account
 * deleted, banned, logged out everywhere: round 4). AuthProvider checks the session over HTTP, as for a 401.
 */
export const SESSION_CHECK_EVENT = 'boli:session-check';

let lastServerClose = 0;

// ---------------------------------------------------------------- rate-limit penalty (round 5)
// After a socket floods the server (MAX_RATE_STRIKES), the server closes it and then refuses that user's or IP's
// handshakes for a penalty period with a RATE_LIMITED connect error carrying the wait. The client waits exactly that
// long (instead of its usual 2-30 s refused-retry backoff) and the live screens say so.

/** Used when a RATE_LIMITED refusal doesn't say how long to wait. */
export const RATE_LIMIT_FALLBACK_SECONDS = 30;
/** A wait longer than this is treated as this (a bad value must not leave the app offline for hours). */
const RATE_LIMIT_MAX_SECONDS = 15 * 60;

export interface SocketPenalty {
  /** Epoch ms when the server will accept this user / IP again. */
  until: number;
  /** The whole wait the server gave, in seconds. */
  seconds: number;
}
let penalty: SocketPenalty | null = null;
const penaltyListeners = new Set<() => void>();

function setPenalty(next: SocketPenalty | null) {
  if (penalty === next) return;
  penalty = next;
  for (const fn of [...penaltyListeners]) fn();
}

/** The current reconnect penalty, or null (none, or it has run out). */
export function socketPenalty(): SocketPenalty | null {
  return penalty && penalty.until > Date.now() ? penalty : null;
}

/** Calls `fn` whenever a penalty starts or ends. Returns the unsubscribe function. */
export function onSocketPenalty(fn: () => void): () => void {
  penaltyListeners.add(fn);
  return () => {
    penaltyListeners.delete(fn);
  };
}

/**
 * The wait (whole seconds) of a RATE_LIMITED handshake refusal, or null for any other connect error. The server's
 * error is `{ message: 'RATE_LIMITED', data: { code: 'RATE_LIMITED', retryAfterSeconds } }`; other spellings of the
 * wait are accepted, and a refusal without one waits RATE_LIMIT_FALLBACK_SECONDS.
 */
export function rateLimitWait(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { message?: unknown; data?: unknown };
  const data = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>;
  if (data.code !== 'RATE_LIMITED' && e.message !== 'RATE_LIMITED') return null;
  const ms = typeof data.retryAfterMs === 'number' ? data.retryAfterMs / 1000 : undefined;
  const raw = [data.retryAfterSeconds, data.retryAfter, ms].find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  return Math.min(RATE_LIMIT_MAX_SECONDS, Math.max(1, Math.ceil(raw ?? RATE_LIMIT_FALLBACK_SECONDS)));
}

/** "Too many requests. Reconnecting in 25 s" (null when there is no penalty). */
export function penaltyText(p: SocketPenalty | null = socketPenalty(), now = Date.now()): string | null {
  if (!p) return null;
  return `Too many requests. Reconnecting in ${Math.max(1, Math.ceil((p.until - now) / 1000))} s`;
}

function askSessionCheck() {
  try {
    window.dispatchEvent(new Event(SESSION_CHECK_EVENT));
  } catch {
    /* non-browser */
  }
}

const defaultFactory: SocketFactory = (_getToken, getAuth) =>
  io({
    // A function, so every (re)connect sends the token (and device id) current at that moment.
    auth: (cb) => cb({ ...getAuth() }),
    transports: ['websocket', 'polling'],
    // Without this, a network that blocks WebSockets never falls back to polling (REALTIME-15).
    tryAllTransports: true,
  });

let factory: SocketFactory = defaultFactory;
let socket: SocketLike | null = null;
/** The token the socket is (or is about to be) connected with. */
let handshakeToken: string | null = null;
const registry = new Map<string, Set<Handler>>();
const dispatchers = new Map<string, Handler>();

const tokenForHandshake = () => {
  handshakeToken = tokenStore.get();
  return handshakeToken;
};

/** The handshake payload: the current token and this browser's device id (never throws). */
export const handshakeAuth = (): HandshakeAuth => ({ token: tokenForHandshake(), deviceId: getDeviceId() });

const REFUSED_RETRY_MS = [2_000, 5_000, 10_000, 30_000];
let refusedAttempt = 0;
let refusedTimer: ReturnType<typeof setTimeout> | null = null;

function attach(event: string) {
  if (!socket || dispatchers.has(event)) return;
  const dispatch: Handler = (...args) => {
    for (const fn of [...(registry.get(event) ?? [])]) {
      try {
        fn(...args);
      } catch (err) {
        console.error(`[socket] "${event}" handler failed`, err);
      }
    }
  };
  dispatchers.set(event, dispatch);
  socket.on(event, dispatch);
}

function create(): SocketLike {
  handshakeToken = tokenStore.get();
  const s = factory(tokenForHandshake, handshakeAuth);
  socket = s;
  dispatchers.clear();
  s.on('connect', () => {
    refusedAttempt = 0;
    if (refusedTimer) clearTimeout(refusedTimer);
    refusedTimer = null;
    setPenalty(null);
    if (clockUsers > 0) scheduleConnectSyncs();
  });
  // The server closed this socket itself (a revoked session): socket.io won't reconnect by itself, so check the
  // session; AuthProvider then re-handshakes, as a guest if the session is gone.
  // (The server also closes a socket that floods it with events: a second close within 10 s waits 5 s first.)
  s.on('disconnect', (reason: unknown) => {
    if (socket !== s || reason !== 'io server disconnect') return;
    const now = Date.now();
    const soon = now - lastServerClose < 10_000;
    lastServerClose = now;
    if (soon) setTimeout(() => socket === s && !s.connected && askSessionCheck(), 5_000);
    else askSessionCheck();
  });
  // The server refused the handshake (middleware error): socket.io won't retry by itself.
  s.on('connect_error', (err: unknown) => {
    if (socket !== s || s.active !== false) return;
    // Flooding penalty (round 5): the session is fine, so no /me check; reconnect once the server allows it.
    const wait = rateLimitWait(err);
    if (wait !== null) {
      if (refusedTimer) clearTimeout(refusedTimer);
      setPenalty({ until: Date.now() + wait * 1000, seconds: wait });
      refusedTimer = setTimeout(() => {
        refusedTimer = null;
        if (socket === s && !s.connected) s.connect();
        else setPenalty(null);
      }, wait * 1000);
      return;
    }
    setPenalty(null);
    if (refusedTimer) return;
    try {
      window.dispatchEvent(new Event(SOCKET_REFUSED_EVENT));
    } catch {
      /* non-browser */
    }
    const delay = REFUSED_RETRY_MS[Math.min(refusedAttempt++, REFUSED_RETRY_MS.length - 1)];
    refusedTimer = setTimeout(() => {
      refusedTimer = null;
      if (socket === s && !s.connected) s.connect();
    }, delay);
  });
  for (const event of registry.keys()) attach(event);
  return s;
}

/** The shared connection (created on first use). Prefer subscribe() over getSocket().on(). */
export function getSocket(): SocketLike {
  return socket ?? create();
}

/**
 * Listens for a server event for as long as the caller wants, across reconnects and token
 * changes. Returns the unsubscribe function.
 */
export function subscribe<A extends any[] = any[]>(event: string, handler: (...args: A) => void): () => void {
  let set = registry.get(event);
  if (!set) registry.set(event, (set = new Set()));
  const fn = handler as Handler;
  set.add(fn);
  getSocket();
  attach(event);
  return () => {
    set.delete(fn);
  };
}

/** Re-handshakes with the token stored now (after login, logout, a 401 or a token change in another tab). */
export function reconnectSocket() {
  if (!socket) return; // the first getSocket() will use the current token anyway
  if (socketPenalty() && refusedTimer && tokenStore.get() === handshakeToken) {
    // Same identity: the server refuses this user / IP for now anyway; the penalty timer connects when it ends.
    // A NEW identity (a login or logout) re-handshakes at once below: the server keys guests by IP and signed-in
    // users by user, so a guest's IP penalty doesn't apply to the user who just logged in (pre-launch audit
    // round5-3). If it still applies, connect_error re-arms the penalty with the server's remaining seconds.
    handshakeToken = tokenStore.get();
    if (socket.connected) socket.disconnect();
    return;
  }
  if (refusedTimer) clearTimeout(refusedTimer);
  refusedTimer = null;
  refusedAttempt = 0;
  handshakeToken = tokenStore.get();
  socket.disconnect();
  socket.connect();
}

/** Re-handshakes only if the stored token is no longer the one the socket connected with. */
export function ensureSocketToken() {
  if (socket && tokenStore.get() !== handshakeToken) reconnectSocket();
}

export const isSocketConnected = () => !!socket?.connected;

/** Tests: replace the transport. The current socket is dropped; handlers move to the next one. */
export function setSocketFactory(next: SocketFactory | null) {
  if (refusedTimer) clearTimeout(refusedTimer);
  refusedTimer = null;
  refusedAttempt = 0;
  lastServerClose = 0;
  setPenalty(null);
  socket?.disconnect();
  socket = null;
  handshakeToken = null;
  dispatchers.clear();
  factory = next ?? defaultFactory;
  resetClock();
  pendingRequests.clear();
}

// ---------------------------------------------------------------- acknowledged requests
type Ack<T> = { ok: true; data: T } | { ok: false; code: string; error: string; extra?: any };

export function emitAck<T = any>(event: string, payload: unknown, timeoutMs = 8000): Promise<T> {
  const s = getSocket();
  // Not sent at all (OFFLINE keeps a money action's requestId for the retry); during a flooding penalty, say why.
  if (!s.connected) return Promise.reject(new ApiError(penaltyText() ?? 'You’re offline. Reconnecting…', 'OFFLINE', 0));
  return new Promise<T>((resolve, reject) => {
    // socket.timeout() also removes the packet from the send buffer when it fires.
    s.timeout(timeoutMs).emit(event, payload, (err: Error | null, res?: Ack<T>) => {
      if (err) return reject(new ApiError('The connection is slow. Please try again.', 'TIMEOUT', 0));
      if (res && res.ok) return resolve(res.data);
      // "Your session has ended": treated like an HTTP 401 (AuthProvider re-checks and signs out if it's gone).
      if (res?.code === 'UNAUTHENTICATED' && tokenStore.get()) askSessionCheck();
      reject(new ApiError(res?.error ?? 'Something went wrong', res?.code ?? 'ERROR', 400, res?.extra));
    });
  });
}

/** RFC 4122 v4 id; crypto.randomUUID isn't available on plain-http LAN testing. */
export function newRequestId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const REQUEST_REUSE_MS = 2 * 60_000;
const pendingRequests = new Map<string, { id: string; at: number }>();

/** Errors after which a money action may or may not have happened on the server. */
export const isUnknownOutcome = (err: unknown) =>
  err instanceof ApiError && (err.code === 'TIMEOUT' || err.code === 'OFFLINE' || err.code === 'BUSY');

/**
 * Sends a money action (bid, Buy Now) with a requestId. `key` names the exact action
 * (e.g. "bid:<lot>:<amount>", or a Buy Now confirm-sheet session): while its outcome is unknown
 * (timeout, offline, BUSY: the server gave up waiting but its commit may still land) a repeat of the
 * same action reuses the same id, so the server can recognise the retry.
 */
export function emitMoney<T = any>(event: string, key: string, payload: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
  const now = Date.now();
  let entry = pendingRequests.get(key);
  if (!entry || now - entry.at > REQUEST_REUSE_MS) {
    entry = { id: newRequestId(), at: now };
    pendingRequests.set(key, entry);
  }
  const requestId = entry.id;
  return emitAck<T>(event, { ...payload, requestId }, timeoutMs).then(
    (value) => {
      pendingRequests.delete(key);
      return value;
    },
    (err) => {
      if (!isUnknownOutcome(err)) pendingRequests.delete(key);
      throw err;
    },
  );
}

// ---------------------------------------------------------------- server clock
// Countdowns follow the server, not the phone. Each time:sync gives
//   offset = serverNow - (t0 + rtt/2)
// and the sample with the lowest round trip is the most accurate. Server times carried by
// broadcasts can only be a lower bound (they spent time on the wire), so they may raise the
// estimate but never lower it.
interface ClockSample {
  offset: number;
  rtt: number;
  at: number;
}
const MAX_SAMPLES = 8;
const SAMPLE_TTL_MS = 5 * 60_000;
const FLOOR_TTL_MS = 60_000;
const MAX_RTT_MS = 10_000;
let samples: ClockSample[] = [];
let floor: { offset: number; at: number } | null = null;

function resetClock() {
  samples = [];
  floor = null;
}

function bestSample(): ClockSample | null {
  const now = Date.now();
  let best: ClockSample | null = null;
  for (const s of samples) if (now - s.at <= SAMPLE_TTL_MS && (!best || s.rtt < best.rtt)) best = s;
  return best ?? samples[samples.length - 1] ?? null;
}

/** Records a round trip: t0 = just before sending, t1 = when the ack arrived. */
export function syncFromAck(serverNowMs: unknown, t0: number, t1: number) {
  if (typeof serverNowMs !== 'number' || !Number.isFinite(serverNowMs)) return;
  const rtt = t1 - t0;
  if (rtt < 0 || rtt > MAX_RTT_MS) return;
  samples.push({ offset: serverNowMs - (t0 + t1) / 2, rtt, at: t1 });
  if (samples.length > MAX_SAMPLES) samples.shift();
}

/** A server timestamp seen in a broadcast: the true offset is at least serverNow - now. */
export function noteServerTime(serverNowMs: unknown) {
  if (typeof serverNowMs !== 'number' || !Number.isFinite(serverNowMs)) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const now = Date.now();
  const lowerBound = serverNowMs - now;
  if (!floor || now - floor.at > FLOOR_TTL_MS || lowerBound > floor.offset) floor = { offset: lowerBound, at: now };
}

export function clockOffset(): number {
  const best = bestSample();
  const f = floor && Date.now() - floor.at <= FLOOR_TTL_MS ? floor.offset : null;
  if (!best) return f ?? 0;
  return f !== null && f > best.offset ? f : best.offset;
}

export const serverNow = () => Date.now() + clockOffset();

/** One-way network delay estimate (half the best round trip), capped at 1 s. */
export function latencyMs(): number {
  const best = bestSample();
  return best ? Math.min(best.rtt / 2, 1000) : 0;
}

let syncing = false;
/** One time:sync round trip. Silently does nothing if offline or the server doesn't answer. */
export function syncClockNow(timeoutMs = 3000): Promise<void> {
  const s = socket;
  if (!s?.connected || syncing) return Promise.resolve();
  syncing = true;
  const t0 = Date.now();
  return new Promise<void>((resolve) => {
    s.timeout(timeoutMs).emit('time:sync', { t0 }, (err: Error | null, res?: any) => {
      syncing = false;
      if (!err) syncFromAck(res?.data?.serverNow ?? res?.serverNow, t0, Date.now());
      resolve();
    });
  });
}

const RESYNC_EVERY_MS = 30_000;
let clockUsers = 0;
let resyncTimer: ReturnType<typeof setInterval> | null = null;
let connectSyncTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleConnectSyncs() {
  void syncClockNow();
  if (connectSyncTimer) clearTimeout(connectSyncTimer);
  connectSyncTimer = setTimeout(() => {
    connectSyncTimer = null;
    void syncClockNow();
  }, 1500);
}

const onVisible = () => {
  if (document.visibilityState === 'visible') void syncClockNow();
};

/** Keeps the clock in sync while something time-critical is on screen. Returns the stop function. */
export function startClockSync(): () => void {
  getSocket();
  if (clockUsers++ === 0) {
    if (socket?.connected) scheduleConnectSyncs();
    resyncTimer = setInterval(() => void syncClockNow(), RESYNC_EVERY_MS);
    document.addEventListener('visibilitychange', onVisible);
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--clockUsers > 0) return;
    if (resyncTimer) clearInterval(resyncTimer);
    if (connectSyncTimer) clearTimeout(connectSyncTimer);
    resyncTimer = null;
    connectSyncTimer = null;
    document.removeEventListener('visibilitychange', onVisible);
  };
}
