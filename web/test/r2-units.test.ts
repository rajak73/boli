// Review round 2 (web): pure helpers.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dateTimeIst, when } from '../src/lib/format';
import { api, validationMessage } from '../src/lib/api';
import { safeHref, safeInternalPath } from '../src/lib/links';
import { evidenceOf } from '../src/pages/OrderDetail';

describe('safe links from untrusted input', () => {
  it('keeps same-origin paths with their query and hash', () => {
    expect(safeInternalPath('/orders/abc')).toBe('/orders/abc');
    expect(safeInternalPath('/show/1?x=1#lot')).toBe('/show/1?x=1#lot');
    expect(safeInternalPath(' /me ')).toBe('/me');
  });

  it('rejects anything that can leave the site', () => {
    for (const bad of ['//evil.com', '/\\evil.com', '/\\/evil.com', '/\t/evil.com', '/\n/evil.com', 'javascript:alert(1)', 'https://evil.com/x', 'orders', '', null, undefined, 42, {}]) {
      expect(safeInternalPath(bad)).toBeNull();
    }
  });

  it('safeHref also allows https URLs (uploaded photos on a CDN) but never javascript: or http:', () => {
    expect(safeHref('/uploads/a.jpg')).toBe('/uploads/a.jpg');
    expect(safeHref('https://cdn.example.com/a.jpg')).toBe('https://cdn.example.com/a.jpg');
    expect(safeHref('javascript:alert(document.cookie)')).toBeNull();
    expect(safeHref('JaVaScRiPt:alert(1)')).toBeNull();
    expect(safeHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeHref('http://evil.com/a.jpg')).toBeNull();
    expect(safeHref('/\\evil.com')).toBeNull();
  });

  it('dispute evidence drops links that are not safe', () => {
    expect(evidenceOf({ dispute: { evidenceUrls: ['/uploads/a.jpg', 'javascript:alert(1)', '//evil.com/x.jpg', 7] } })).toEqual(['/uploads/a.jpg']);
    expect(evidenceOf({ disputeEvidenceUrl: 'javascript:alert(1)' })).toEqual([]);
  });
});

describe('dates are India time on every phone', () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    vi.useRealTimers();
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });
  // 10:00 am IST on Thu 12 Nov 2026, and a show at 9:00 pm IST the same day.
  const NOW = Date.parse('2026-11-12T10:00:00+05:30');
  const SHOW = '2026-11-12T21:00:00+05:30';

  it('a phone on IST sees plain times', () => {
    process.env.TZ = 'Asia/Kolkata';
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    expect(when(SHOW)).toBe('Today 9:00 pm');
    expect(when('2026-11-13T19:30:00+05:30')).toBe('Tomorrow 7:30 pm');
    expect(when('2026-11-12T10:20:00+05:30')).toBe('in 20 min');
  });

  it('a phone in New York still sees the IST day and time, labelled IST (it used to say "Tomorrow 10:30 am")', () => {
    process.env.TZ = 'America/New_York';
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    expect(when(SHOW)).toBe('Today 9:00 pm IST');
    expect(dateTimeIst(SHOW)).toBe('12 Nov 2026, 9:00 pm IST');
  });

  it('a missing or broken date renders nothing instead of "Invalid Date"', () => {
    expect(when(undefined)).toBe('');
    expect(when('not a date')).toBe('');
    expect(dateTimeIst('nope')).toBe('');
  });
});

describe('server validation errors in plain words', () => {
  it('drops the zod path when the message is a sentence, and names the field otherwise', () => {
    expect(validationMessage('address.pincode: Pincode must be 6 digits')).toBe('Pincode must be 6 digits');
    expect(validationMessage('startPricePaise: Required')).toBe('Start price is required');
    expect(validationMessage('upiId: Invalid')).toBe('Please check the UPI ID');
    expect(validationMessage('lots.0.title: too short')).toBe('Title: too short');
    expect(validationMessage('The limit can be at most ₹1,00,00,000')).toBe('The limit can be at most ₹1,00,00,000');
    expect(validationMessage('')).toBe('Please check the details and try again.');
  });

  it('api() throws the cleaned message (every toast that shows e.message benefits)', async () => {
    const saved = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'VALIDATION', error: 'address.pincode: Pincode must be 6 digits' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      await expect(api('PATCH', '/me', {})).rejects.toMatchObject({ code: 'VALIDATION', message: 'Pincode must be 6 digits' });
    } finally {
      globalThis.fetch = saved;
    }
  });
});

describe('service worker: no double alert while Boli is on screen', () => {
  function loadSw(windows: { url: string; focused?: boolean; visibilityState?: string }[]) {
    const listeners: Record<string, (e: any) => void> = {};
    const shown: string[] = [];
    const self = {
      location: { origin: 'https://boli.in' },
      addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] = fn),
      skipWaiting: () => undefined,
      registration: { showNotification: async (title: string) => void shown.push(title) },
      clients: { claim: async () => undefined, matchAll: async () => windows, openWindow: async () => undefined },
    };
    new Function('self', readFileSync(`${process.cwd()}/public/sw.js`, 'utf8'))(self);
    const push = async (payload: Record<string, unknown>) => {
      let wait: Promise<unknown> = Promise.resolve();
      listeners.push({ data: { json: () => payload, text: () => '' }, waitUntil: (p: Promise<unknown>) => (wait = p) });
      await wait;
    };
    return { push, shown };
  }

  it('a focused, visible Boli tab gets won/shipped/live/starting-soon in the app only; outbid still shows', async () => {
    const sw = loadSw([{ url: 'https://boli.in/show/s1', focused: true, visibilityState: 'visible' }]);
    await sw.push({ kind: 'won', title: 'You won!', url: '/orders/o1' });
    await sw.push({ kind: 'shipped', title: 'Shipped', url: '/orders/o1' });
    await sw.push({ kind: 'show_live', title: 'Live now', url: '/show/s2' });
    await sw.push({ kind: 'outbid', title: 'You’ve been outbid', url: '/show/s1' });
    await sw.push({ kind: 'show_starting', title: 'Live in 15 min', url: '/show/s3' });
    // Round 3 (contract 10): the 15-minute reminder now has an in-app twin (a notification row + live toast).
    expect(sw.shown).toEqual(['You’ve been outbid']);
  });

  it('a background or hidden tab (or none) still gets every notification', async () => {
    for (const wins of [[], [{ url: 'https://boli.in/', focused: false, visibilityState: 'visible' }], [{ url: 'https://boli.in/', focused: true, visibilityState: 'hidden' }]]) {
      const sw = loadSw(wins);
      await sw.push({ kind: 'won', title: 'You won!', url: '/orders/o1' });
      expect(sw.shown).toEqual(['You won!']);
    }
  });
});
