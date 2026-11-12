// Load test: N fake collectors join a live show and bid against each other.
// Usage (server must be running in dev mode, show must be live with an auction started):
//   npm run sim -w server -- <showId> [bidders=20] [baseUrl=http://localhost:4000]
import { io, type Socket } from 'socket.io-client';

const [showId, nArg, baseArg] = process.argv.slice(2);
if (!showId) {
  console.error('Usage: npm run sim -w server -- <showId> [bidders] [baseUrl]');
  process.exit(1);
}
const N = Number(nArg ?? 20);
const BASE = baseArg ?? 'http://localhost:4000';

async function api(path: string, body?: unknown, token?: string, method = body ? 'POST' : 'GET') {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`${path}: ${data.error}`);
  return data;
}

async function makeBidder(i: number) {
  const phone = `98${String(10_000_000 + i).slice(-8)}`;
  await api('/auth/otp/request', { phone });
  const { token } = await api('/auth/otp/verify', { phone, code: process.env.DEV_OTP ?? '123456' });
  await api('/me', {
    name: `Sim ${i}`, isAdult: true, onboarded: true,
    address: { name: `Sim ${i}`, phone, line1: '1 Test Street', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
  }, token, 'PATCH');
  const w = await api('/wallet', undefined, token);
  if (w.available < 5_000_00) await api('/wallet/topups', { amountPaise: 10_000_00 }, token);
  return { i, token };
}

const stats = { sent: 0, accepted: 0, rejected: {} as Record<string, number>, latencies: [] as number[] };

async function main() {
  console.log(`Creating ${N} bidders…`);
  const bidders = await Promise.all(Array.from({ length: N }, (_, i) => makeBidder(i)));
  const sockets: Socket[] = [];
  let current: any = null;

  for (const b of bidders) {
    const s = io(BASE, { auth: { token: b.token }, transports: ['websocket'] });
    sockets.push(s);
    s.on('connect', () => s.emit('show:join', { showId }, (r: any) => { if (r.ok && r.data.activeLot) current = r.data.activeLot; }));
    s.on('lot:started', (st: any) => (current = st));
    s.on('lot:bid', (st: any) => (current = st));
    s.on('lot:ended', (r: any) => {
      if (current?.lotId === r.lotId) current = null;
      if (b.i === 0) console.log(`Lot ended: ${r.result}${r.winner ? ` → @${r.winner.handle} ₹${r.price / 100}` : ''}`);
    });
    // Each bidder bids randomly every 0.5-3 seconds while a lot is running.
    const loop = () => {
      setTimeout(() => {
        if (current && Math.random() < 0.6) {
          const t0 = Date.now();
          stats.sent++;
          s.emit('bid:place', { lotId: current.lotId, amount: current.minNextBid }, (r: any) => {
            stats.latencies.push(Date.now() - t0);
            if (r.ok) stats.accepted++;
            else stats.rejected[r.code] = (stats.rejected[r.code] ?? 0) + 1;
          });
        }
        loop();
      }, 500 + Math.random() * 2500);
    };
    loop();
  }

  setInterval(() => {
    const l = [...stats.latencies].sort((a, b) => a - b);
    const p = (q: number) => l[Math.floor(l.length * q)] ?? 0;
    console.log(`bids sent=${stats.sent} accepted=${stats.accepted} rejected=${JSON.stringify(stats.rejected)} ack p50=${p(0.5)}ms p95=${p(0.95)}ms price=${current ? '₹' + current.price / 100 : '-'}`);
  }, 3000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
