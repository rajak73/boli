// Unit tests for the shared realtime client (src/lib/socket.ts).
import { io, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, tokenStore } from '../src/lib/api';
import {
  clockOffset,
  emitAck,
  emitMoney,
  ensureSocketToken,
  getSocket,
  latencyMs,
  newRequestId,
  noteServerTime,
  reconnectSocket,
  serverNow,
  setSocketFactory,
  SOCKET_REFUSED_EVENT,
  subscribe,
  syncClockNow,
  syncFromAck,
} from '../src/lib/socket';
import { fail, ok, scriptedFactory, type ScriptedSocket, type ServerHandler } from './fake-socket';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const flush = () => new Promise((r) => setTimeout(r, 0));

let made: ScriptedSocket[];
function useScripted(handlers: Record<string, ServerHandler> = {}) {
  made = [];
  setSocketFactory(scriptedFactory(handlers, made));
  getSocket();
  return () => made[made.length - 1];
}

afterEach(() => {
  vi.useRealTimers();
  setSocketFactory(null);
  localStorage.clear();
});

describe('emitAck (REALTIME-2 / PROD-7)', () => {
  it('rejects at once while offline and never hands the packet to socket.io (nothing is buffered)', async () => {
    // The real socket.io-client, never connected: emit() would push into sendBuffer.
    let real: Socket | null = null;
    setSocketFactory(() => {
      real = io('http://127.0.0.1:9', { autoConnect: false, transports: ['websocket'] });
      return real;
    });
    const err = await emitAck('bid:place', { lotId: 'x', amount: 100 }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('OFFLINE');
    expect((real as unknown as { sendBuffer: unknown[] }).sendBuffer).toHaveLength(0);
  });

  it('resolves with the ack data and maps server errors to ApiError with extra as data', async () => {
    useScripted({
      good: (_p, ack) => ack(ok({ a: 1 })),
      bad: (_p, ack) => ack(fail('TOO_LOW', 'Minimum bid is ₹21', { minNextBid: 2100 })),
    });
    await flush();
    await expect(emitAck('good', {})).resolves.toEqual({ a: 1 });
    const err = await emitAck('bad', {}).catch((e) => e);
    expect(err).toMatchObject({ code: 'TOO_LOW', message: 'Minimum bid is ₹21', data: { minNextBid: 2100 } });
  });

  it('times out through socket.timeout() with a TIMEOUT error', async () => {
    useScripted({}); // no handler: the ack never comes
    await flush();
    vi.useFakeTimers();
    const p = emitAck('slow', {}, 5000).catch((e) => e);
    await vi.advanceTimersByTimeAsync(5001);
    expect((await p).code).toBe('TIMEOUT');
  });
});

describe('money requests carry a requestId', () => {
  it('reuses the id when retrying after a timeout, and makes a new one after an answer', async () => {
    let answer: 'none' | 'ok' | 'low' = 'none';
    const current = useScripted({
      'bid:place': (_p, ack) => {
        if (answer === 'ok') ack(ok({ lotId: 'L' }));
        if (answer === 'low') ack(fail('TOO_LOW'));
      },
    });
    await flush();
    vi.useFakeTimers();
    const first = emitMoney('bid:place', 'bid:L:100', { lotId: 'L', amount: 100 }, 1000).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1001);
    expect((await first).code).toBe('TIMEOUT');
    answer = 'ok';
    await emitMoney('bid:place', 'bid:L:100', { lotId: 'L', amount: 100 }, 1000);
    const [a, b] = current().of('bid:place');
    expect(a.requestId).toMatch(UUID);
    expect(b.requestId).toBe(a.requestId);
    expect(b).toMatchObject({ lotId: 'L', amount: 100 });

    // answered: the next identical action is a new request
    answer = 'low';
    await emitMoney('bid:place', 'bid:L:100', { lotId: 'L', amount: 100 }, 1000).catch(() => undefined);
    const c = current().of('bid:place')[2];
    expect(c.requestId).not.toBe(a.requestId);
    // a definite rejection also forgets the id
    await emitMoney('bid:place', 'bid:L:100', { lotId: 'L', amount: 100 }, 1000).catch(() => undefined);
    expect(current().of('bid:place')[3].requestId).not.toBe(c.requestId);
  });

  it('BUSY is an unknown outcome: the retry keeps the requestId (the abandoned commit may have landed)', async () => {
    let busy = true;
    const current = useScripted({
      'buynow:purchase': (_p, ack) => ack(busy ? fail('BUSY', 'The server is busy. Please try again.') : ok({ left: 3 })),
    });
    await flush();
    const first = await emitMoney('buynow:purchase', 'buy:L:1:100:sheet-1', { lotId: 'L', qty: 1 }, 1000).catch((e) => e);
    expect(first.code).toBe('BUSY');
    busy = false;
    await emitMoney('buynow:purchase', 'buy:L:1:100:sheet-1', { lotId: 'L', qty: 1 }, 1000);
    const [a, b] = current().of('buynow:purchase');
    expect(b.requestId).toBe(a.requestId);
    // a new confirm sheet (another attempt key) is a new purchase with a new id
    await emitMoney('buynow:purchase', 'buy:L:1:100:sheet-2', { lotId: 'L', qty: 1 }, 1000);
    expect(current().of('buynow:purchase')[2].requestId).not.toBe(a.requestId);
  });

  it('newRequestId is a v4 UUID even without crypto.randomUUID (plain-http LAN testing)', () => {
    expect(newRequestId()).toMatch(UUID);
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
    try {
      const ids = new Set(Array.from({ length: 50 }, () => newRequestId()));
      expect(ids.size).toBe(50);
      for (const id of ids) expect(id).toMatch(UUID);
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true });
    }
  });
});

describe('subscribe (REALTIME-14)', () => {
  it('keeps listeners across a re-created socket and a reconnect, until unsubscribed', async () => {
    const seen: unknown[] = [];
    const current = useScripted();
    await flush();
    const off = subscribe('wallet:changed', (p) => seen.push(p));
    current().fire('wallet:changed', 1);

    // e.g. the transport is replaced
    setSocketFactory(scriptedFactory({}, made));
    getSocket();
    await flush();
    current().fire('wallet:changed', 2);

    reconnectSocket();
    current().fire('wallet:changed', 3);
    expect(seen).toEqual([1, 2, 3]);

    off();
    current().fire('wallet:changed', 4);
    expect(seen).toEqual([1, 2, 3]);
  });

  it('a throwing handler does not stop the others', async () => {
    const current = useScripted();
    await flush();
    const seen: number[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    subscribe('notify', () => {
      throw new Error('boom');
    });
    subscribe('notify', () => seen.push(1));
    current().fire('notify', {});
    expect(seen).toEqual([1]);
    spy.mockRestore();
  });

  it('re-handshakes when the stored token is not the one the socket connected with', async () => {
    tokenStore.set('token-a');
    const current = useScripted();
    await flush();
    ensureSocketToken();
    expect(current().disconnects).toBe(0);
    tokenStore.set('token-b');
    ensureSocketToken();
    expect(current().disconnects).toBe(1);
    expect(current().connected).toBe(true);
  });

  it('retries a refused handshake and tells the app to re-check the session', async () => {
    const current = useScripted();
    await flush();
    vi.useFakeTimers();
    const refused = vi.fn();
    window.addEventListener(SOCKET_REFUSED_EVENT, refused);
    const s = current();
    s.connected = false;
    s.active = false; // socket.io stops retrying after a middleware error
    s.fire('connect_error', new Error('UNAUTHENTICATED'));
    expect(refused).toHaveBeenCalledTimes(1);
    const before = s.connects;
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.connects).toBe(before + 1);
    window.removeEventListener(SOCKET_REFUSED_EVENT, refused);
  });
});

describe('server clock (REALTIME-8 / BUYER_UX-6)', () => {
  beforeEach(() => {
    setSocketFactory(null); // also resets the clock
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  it('takes the offset from the lowest-RTT sample and reports half of it as latency', () => {
    // true server clock = client + 5000
    syncFromAck(1_000_000 + 5000 + 400, 1_000_000, 1_000_800); // rtt 800, slow sample, symmetric
    syncFromAck(1_002_000 + 5000 + 50, 1_002_000, 1_002_100); // rtt 100
    syncFromAck(1_004_000 + 5000 + 900, 1_004_000, 1_004_300); // rtt 300 but asymmetric
    expect(clockOffset()).toBe(5000);
    expect(latencyMs()).toBe(50);
    vi.setSystemTime(1_010_000);
    expect(serverNow()).toBe(1_015_000);
  });

  it('ignores garbage samples', () => {
    syncFromAck(Number.NaN, 0, 10);
    syncFromAck('soon', 0, 10);
    syncFromAck(5, 100, 50); // negative rtt
    syncFromAck(5, 0, 60_000); // a minute-long round trip is useless
    expect(clockOffset()).toBe(0);
    expect(latencyMs()).toBe(0);
  });

  it('server times from broadcasts only ever raise the estimate (they arrive late)', () => {
    syncFromAck(1_000_000 + 2000 + 50, 1_000_000, 1_000_100); // offset 2000
    noteServerTime(1_000_000 + 1500); // stale frame: lower bound 1500, ignored
    expect(clockOffset()).toBe(2000);
    noteServerTime(1_000_000 + 2600); // proves the server is at least 2600 ahead
    expect(clockOffset()).toBe(2600);
  });

  it('syncs over time:sync with t0 and reads serverNow from the ack', async () => {
    vi.useRealTimers();
    const current = useScripted({ 'time:sync': (p, ack) => ack(ok({ serverNow: p.t0 + 7000 })) });
    await flush();
    await syncClockNow();
    expect(current().of('time:sync')[0]).toEqual({ t0: expect.any(Number) });
    expect(Math.abs(clockOffset() - 7000)).toBeLessThan(50);
  });

  it('does nothing (and never hangs) when the server has no time:sync', async () => {
    useScripted({});
    await vi.advanceTimersByTimeAsync(0);
    const p = syncClockNow(3000);
    await vi.advanceTimersByTimeAsync(3001);
    await p;
    expect(clockOffset()).toBe(0);
  });
});
