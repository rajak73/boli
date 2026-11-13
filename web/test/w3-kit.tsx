// Test kit for the seller & admin screens (W3): a scripted fake API behind the app's real fetch
// client (lib/api.ts), and a renderer that mounts pages inside the real Toast + Auth providers.
import { render } from '@testing-library/react';
import { Outlet, createMemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider, type Me } from '../src/lib/auth';
import { setSocketFactory, type SocketLike } from '../src/lib/socket';

export interface ApiCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
}
export interface ApiReq extends ApiCall {
  params: Record<string, string>;
}
type Handler = (req: ApiReq) => unknown;

/** Return this from a handler to answer with an HTTP error. */
export class Fail {
  constructor(
    public status: number,
    public code: string,
    public error: string,
    /** Extra top-level fields, like the server's HttpError extras (e.g. {withdrawable}). */
    public extra: Record<string, unknown> = {},
  ) {}
}

/** Lets a test hold a request open (to check busy states / double taps). */
export function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

export class FakeApi {
  calls: ApiCall[] = [];
  private routes: { method: string; re: RegExp; keys: string[]; fn: Handler }[] = [];

  /** Registers METHOD /path/:param. Later registrations win, so tests can override defaults. */
  on(method: string, pattern: string, reply: Handler | Record<string, unknown> | unknown[] | null) {
    const keys: string[] = [];
    const re = new RegExp(`^${pattern.replace(/\//g, '\\/').replace(/:(\w+)/g, (_, k: string) => (keys.push(k), '([^/]+)'))}$`);
    const fn: Handler = typeof reply === 'function' ? (reply as Handler) : () => reply;
    this.routes.unshift({ method: method.toUpperCase(), re, keys, fn });
    return this;
  }

  sent(method: string, path: string | RegExp) {
    return this.calls.filter((c) => c.method === method.toUpperCase() && (typeof path === 'string' ? c.path === path : path.test(c.path)));
  }

  install() {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(raw, 'http://localhost');
      const path = url.pathname.replace(/^\/api/, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      let body: any;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      } else body = init?.body;
      const call: ApiCall = { method, path, query: url.searchParams, body };
      this.calls.push(call);
      const route = this.routes.find((r) => r.method === method && r.re.test(path));
      if (!route) return json(404, { code: 'NOT_FOUND', error: `No fake for ${method} ${path}` });
      const m = route.re.exec(path)!;
      const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      try {
        const out = await route.fn({ ...call, params });
        if (out instanceof Fail) return json(out.status, { code: out.code, error: out.error, ...out.extra });
        return json(200, out ?? { ok: true });
      } catch (e) {
        return json(500, { code: 'SERVER_ERROR', error: String(e) });
      }
    }) as typeof fetch;
    return this;
  }
}

/** A socket that never connects: pages render their offline/REST paths, no network is touched. */
export function installDeadSocket() {
  const dead: SocketLike = {
    connected: false,
    active: true,
    on() {},
    off() {},
    emit() {},
    timeout() {
      return { emit() {} };
    },
    connect() {},
    disconnect() {},
  };
  setSocketFactory(() => dead);
}

export function meAs(over: Partial<Me> = {}): Me {
  return {
    id: 'seller-1',
    phone: '9000000001',
    handle: 'diecast_dada',
    name: 'Arjun Mehta',
    interests: [],
    isAdult: true,
    onboarded: true,
    address: null,
    isAdmin: false,
    strikes: 0,
    sellerStatus: 'approved',
    storeName: 'Diecast Dada',
    ...over,
  };
}

/** Auth endpoints every page calls through AuthProvider. */
export function stubSession(api: FakeApi, me: Me | (() => Me) = meAs()) {
  api.on('GET', '/me', () => (typeof me === 'function' ? me() : me));
  api.on('GET', '/me/notifications', { unread: 0, items: [] });
  api.on('GET', '/wallet', { balance: 0, held: 0, available: 0 });
}

/** Mounts routes under the real providers at `path`, logged in. */
export function renderAt(routes: RouteObject[], path: string) {
  localStorage.setItem('boli.token', 'test-token');
  const router = createMemoryRouter(
    [
      {
        element: (
          <ToastProvider>
            <AuthProvider>
              <Outlet />
            </AuthProvider>
          </ToastProvider>
        ),
        children: [...routes, { path: '*', element: <div>elsewhere</div> }],
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

// ---------------------------------------------------------------- fixtures
let seq = 0;
export const id = (prefix: string) => `${prefix}-${String(++seq).padStart(4, '0')}-0000-4000-8000-000000000000`;

export function lotFx(over: Record<string, unknown> = {}) {
  return {
    id: id('lot'),
    showId: 'show-1',
    position: 1,
    title: 'Item',
    description: '',
    condition: 'Mint',
    imageUrl: null,
    type: 'auction',
    startPricePaise: 100,
    buyNowPricePaise: null,
    quantity: 1,
    quantitySold: 0,
    timerSeconds: 20,
    status: 'pending',
    finalPricePaise: null,
    winnerHandle: null,
    bidCount: 0,
    ...over,
  };
}

export function orderFx(over: Record<string, unknown> = {}) {
  return {
    id: id('ord'),
    showId: 'show-1',
    status: 'paid',
    itemsTotalPaise: 10_000_00,
    shippingPaise: 79_00,
    totalPaise: 10_079_00,
    refundedPaise: 0,
    commissionBps: 800,
    commissionPaise: null,
    gstPaise: null,
    tdsPaise: null,
    sellerNetPaise: null,
    shippingAddress: { name: 'Rohan Iyer', phone: '9000000002', line1: '12, 4th Cross', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
    carrier: null,
    trackingNumber: null,
    slaFlagged: false,
    shipBy: new Date(Date.now() + 86_400_000).toISOString(),
    createdAt: new Date().toISOString(),
    buyerHandle: 'rohan_hw',
    showTitle: 'Treasure Hunt Tuesday',
    showStatus: 'ended',
    items: [{ id: id('item'), lotId: id('lot'), title: "'67 Camaro", imageUrl: null, pricePaise: 10_000_00, kind: 'auction' }],
    ...over,
  };
}
