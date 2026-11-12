// A scripted stand-in for socket.io-client's Socket: tests decide how the "server" answers.
import type { SocketFactory, SocketLike } from '../src/lib/socket';

type Listener = (...args: any[]) => void;
export type ServerHandler = (payload: any, ack: (res: unknown) => void, sock: ScriptedSocket) => void;

export class ScriptedSocket implements SocketLike {
  connected = false;
  active = true;
  sent: { event: string; payload: any }[] = [];
  connects = 0;
  disconnects = 0;
  /** Server side: event -> handler. Missing handler = the ack never comes. */
  handlers: Record<string, ServerHandler>;
  private listeners = new Map<string, Set<Listener>>();

  constructor(
    public getToken: () => string | null,
    handlers: Record<string, ServerHandler> = {},
    autoConnect = true,
  ) {
    this.handlers = handlers;
    if (autoConnect) queueMicrotask(() => this.connect());
  }

  connect() {
    if (this.connected) return this;
    this.connects += 1;
    this.getToken(); // like socket.io's auth callback: read at handshake
    this.connected = true;
    this.active = true;
    this.fire('connect');
    return this;
  }

  disconnect() {
    this.disconnects += 1;
    const was = this.connected;
    this.connected = false;
    if (was) this.fire('disconnect', 'io client disconnect');
    return this;
  }

  /** Network drop seen by the client. */
  drop() {
    const was = this.connected;
    this.connected = false;
    if (was) this.fire('disconnect', 'transport close');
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
    this.sent.push({ event, payload: args[0] });
    const h = this.handlers[event];
    if (this.connected && h) queueMicrotask(() => h(args[0], ack ?? (() => undefined), this));
    return this;
  }

  timeout(ms: number) {
    return {
      emit: (event: string, ...args: any[]) => {
        const cb: Listener | undefined = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
        let done = false;
        const t = setTimeout(() => {
          if (done) return;
          done = true;
          cb?.(new Error('operation has timed out'));
        }, ms);
        this.emit(event, ...args, (res: unknown) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          cb?.(null, res);
        });
        return this;
      },
    };
  }

  /** Server -> client event. */
  fire(event: string, ...args: unknown[]) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
  }

  of(event: string) {
    return this.sent.filter((s) => s.event === event).map((s) => s.payload);
  }

  listenerCount(event: string) {
    return this.listeners.get(event)?.size ?? 0;
  }
}

export const ok = (data?: unknown) => ({ ok: true, data });
export const fail = (code: string, error = code, extra?: unknown) => ({ ok: false, code, error, extra });

export function scriptedFactory(handlers: Record<string, ServerHandler> = {}, made: ScriptedSocket[] = []): SocketFactory {
  return (getToken) => {
    const s = new ScriptedSocket(getToken, handlers);
    made.push(s);
    return s;
  };
}
