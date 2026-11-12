// A fake push-capable browser for jsdom (which has no service worker, PushManager or Notification).
import { vi } from 'vitest';

export interface FakeSub {
  endpoint: string;
  toJSON(): { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: () => Promise<boolean>;
}

let n = 0;

export function installPushEnv(opts: { permission?: NotificationPermission; answer?: NotificationPermission; subscribed?: boolean } = {}) {
  const env = {
    permission: opts.permission ?? ('default' as NotificationPermission),
    sub: null as FakeSub | null,
    subscribeCalls: [] as PushSubscriptionOptionsInit[],
    failNextSubscribe: false,
    makeSub(): FakeSub {
      const endpoint = `https://fcm.googleapis.com/fcm/send/device-${++n}`;
      const s: FakeSub = {
        endpoint,
        toJSON: () => ({ endpoint, keys: { p256dh: 'BKey', auth: 'AuthKey' } }),
        unsubscribe: vi.fn(async () => {
          if (env.sub === s) env.sub = null;
          return true;
        }),
      };
      return s;
    },
    notification: null as unknown as { permission: NotificationPermission; requestPermission: ReturnType<typeof vi.fn> },
  };
  if (opts.subscribed) env.sub = env.makeSub();
  const pushManager = {
    getSubscription: async () => env.sub,
    subscribe: async (o: PushSubscriptionOptionsInit) => {
      env.subscribeCalls.push(o);
      if (env.failNextSubscribe) {
        env.failNextSubscribe = false;
        throw new DOMException('A subscription with a different applicationServerKey already exists', 'InvalidStateError');
      }
      env.sub = env.makeSub();
      return env.sub;
    },
  };
  const reg = { pushManager };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => reg, register: vi.fn(async () => reg), ready: Promise.resolve(reg) },
  });
  (window as any).PushManager = function PushManager() {};
  env.notification = {
    get permission() {
      return env.permission;
    },
    requestPermission: vi.fn(async () => {
      env.permission = opts.answer ?? env.permission;
      return env.permission;
    }),
  } as any;
  (globalThis as any).Notification = env.notification;
  return env;
}

export function removePushEnv() {
  delete (navigator as any).serviceWorker;
  delete (window as any).PushManager;
  delete (globalThis as any).Notification;
}
