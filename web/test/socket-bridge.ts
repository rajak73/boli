// In-process transport for src/lib/socket.ts: behaves like a socket.io-client Socket (connect,
// disconnect, emit with ack, timeout().emit, reserved events) but talks to the real server handlers
// in server/src/realtime/socket.ts through the FakeIo harness. No network ports needed.
import type { FakeIo, FakeSocket } from '../../server/test/realtime-harness.ts';
import type { SocketFactory, SocketLike } from '../src/lib/socket';

type Listener = (...args: any[]) => void;

export class BridgeTransport implements SocketLike {
  connected = false;
  active = true;
  /** Every packet the app tried to send, in order (for assertions). */
  sent: { event: string; payload: any }[] = [];
  /** Events whose server handler is skipped, so their ack never comes (simulates a hung request). */
  blackhole = new Set<string>();
  private listeners = new Map<string, Set<Listener>>();
  private server: FakeSocket | null = null;
  private gen = 0;
  private connecting = false;
  private offline = false;

  constructor(
    private io: FakeIo,
    private getToken: () => string | null,
  ) {
    this.connect();
  }

  connect() {
    if (this.connected || this.connecting) return this;
    this.active = true;
    if (this.offline) return this;
    this.connecting = true;
    const gen = ++this.gen;
    this.io.connect(this.getToken() ?? undefined).then(
      (s) => {
        if (gen !== this.gen) return s.disconnect();
        this.connecting = false;
        this.server = s;
        const original = s.emit.bind(s);
        s.emit = (event: string, payload: unknown) => {
          original(event, payload);
          queueMicrotask(() => {
            if (this.server === s) this.dispatch(event, payload);
          });
        };
        // The server dropped us (e.g. a ban): socket.io doesn't reconnect after that by itself.
        const originalDisconnect = s.disconnect.bind(s);
        s.disconnect = (close?: boolean) => {
          originalDisconnect(close);
          if (this.server !== s) return;
          this.server = null;
          this.connected = false;
          this.active = false;
          this.dispatch('disconnect', 'io server disconnect');
        };
        this.connected = true;
        this.dispatch('connect');
      },
      (err: unknown) => {
        if (gen !== this.gen) return;
        this.connecting = false;
        this.active = false;
        this.dispatch('connect_error', err);
      },
    );
    return this;
  }

  disconnect() {
    this.cut('io client disconnect');
    this.active = false;
    return this;
  }

  /** The network goes away: the server sees the disconnect, the client waits for restore(). */
  drop() {
    this.offline = true;
    this.cut('transport close');
  }

  /** The network is back: reconnect like socket.io's manager would. */
  restore() {
    this.offline = false;
    this.connect();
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

  emit(event: string, ...args: any[]) {
    const ack: Listener | undefined = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    const payload = args[0];
    this.sent.push({ event, payload });
    const s = this.server;
    if (!s || !this.connected || this.blackhole.has(event)) return this;
    const handler = s.handlers.get(event);
    if (handler) queueMicrotask(() => void handler(payload, ack ?? (() => undefined)));
    return this;
  }

  timeout(ms: number) {
    return {
      emit: (event: string, ...args: any[]) => {
        const cb: Listener | undefined = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          cb?.(new Error('operation has timed out'));
        }, ms);
        this.emit(event, ...args, (res: unknown) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          cb?.(null, res);
        });
        return this;
      },
    };
  }

  /** Server-to-client event, as if the server had sent it. */
  serverEvent(event: string, payload?: unknown) {
    this.dispatch(event, payload);
  }

  of(event: string) {
    return this.sent.filter((p) => p.event === event).map((p) => p.payload);
  }

  private cut(reason: string) {
    this.gen++;
    this.connecting = false;
    const s = this.server;
    this.server = null;
    const was = this.connected;
    this.connected = false;
    s?.disconnect();
    if (was) this.dispatch('disconnect', reason);
  }

  private dispatch(event: string, ...args: unknown[]) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
  }
}

/** Every transport the factory made, newest last. */
export const bridges: BridgeTransport[] = [];

export function bridgeFactory(io?: FakeIo): SocketFactory {
  return (getToken) => {
    const t = new BridgeTransport(io ?? (globalThis as { __boliFakeIo?: FakeIo }).__boliFakeIo!, getToken);
    bridges.push(t);
    return t;
  };
}

export const currentBridge = () => bridges[bridges.length - 1];
