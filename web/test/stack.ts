// Full-stack test harness: the real React app talks to the real Express app and the real
// Socket.IO handlers, all in one process (no network ports needed).
//  - fetch('/api/...')      -> injected into the Express app (light-my-request)
//  - socket.io-client calls -> bridged into server/src/realtime/socket.ts via FakeIo
import inject from 'light-my-request';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type BuiltApp } from '../../server/src/app.ts';
import { signToken } from '../../server/src/lib/auth.ts';
import { FakeIo, type FakeSocket } from '../../server/test/realtime-harness.ts';

type Listener = (payload?: any) => void;

/** Client-side socket that behaves like socket.io-client's Socket for the app's purposes. */
export class BridgeSocket {
  connected = false;
  private listeners = new Map<string, Set<Listener>>();
  private server?: FakeSocket;
  private ready: Promise<void>;

  constructor(io: FakeIo, token: string | null) {
    this.ready = io.connect(token ?? undefined).then((s) => {
      this.server = s;
      const original = s.emit.bind(s);
      s.emit = (event: string, payload: unknown) => {
        original(event, payload);
        queueMicrotask(() => this.dispatch(event, payload));
      };
      this.connected = true;
      this.dispatch('connect');
    });
  }
  on(event: string, fn: Listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
    return this;
  }
  off(event: string, fn: Listener) {
    this.listeners.get(event)?.delete(fn);
    return this;
  }
  emit(event: string, payload?: unknown, ack?: (res: any) => void) {
    this.ready.then(() => this.server!.handlers.get(event)?.(payload, ack ?? (() => undefined)));
    return this;
  }
  disconnect() {
    this.server?.disconnect();
    this.connected = false;
    this.dispatch('disconnect');
  }
  private dispatch(event: string, payload?: unknown) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(payload);
  }
}

export interface Stack {
  built: BuiltApp;
  io: FakeIo;
  tokenFor(handle: string): Promise<string>;
  userId(handle: string): Promise<string>;
  close(): Promise<void>;
}

export async function startStack(): Promise<Stack> {
  const io = new FakeIo();
  const built = await buildApp(
    { pgliteDir: 'memory://', seedDemo: true, uploadsDir: mkdtempSync(join(tmpdir(), 'boli-web-up-')) },
    { startJobs: false, io: io as any },
  );
  (globalThis as any).__boliFakeIo = io;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    let payload: any = init?.body;
    if (payload instanceof Blob) payload = Buffer.from(await payload.arrayBuffer());
    const res = await inject(built.app as any, {
      method: (init?.method ?? 'GET') as any,
      url: path,
      headers: (init?.headers as Record<string, string>) ?? {},
      payload,
    });
    return new Response(res.statusCode === 204 ? null : res.rawPayload, {
      status: res.statusCode,
      headers: { 'content-type': String(res.headers['content-type'] ?? 'application/json') },
    });
  }) as typeof fetch;

  const userId = async (handle: string) =>
    (await built.ctx.db.query('SELECT id FROM users WHERE handle=$1', [handle])).rows[0].id as string;
  return {
    built,
    io,
    userId,
    tokenFor: async (handle) => signToken(built.ctx.config.jwtSecret, await userId(handle)),
    close: () => built.close(),
  };
}
