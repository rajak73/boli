// Platform features and fixes: migrations, serving the web build (link previews, assets, CSP),
// discovery queries, watchlist and bid history, Razorpay confirmation and reversals, S3 storage
// and the Ctx additions other modules rely on.
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, SERVER_ROOT } from '../src/config.ts';
import { createTestDb, explainDbError, migrate } from '../src/db/index.ts';
import { errorLine, JOB_ALERT_INTERVAL_MS, logError, reportJobFailure, setErrorReporter } from '../src/lib/observability.ts';
import { loadMe } from '../src/routes/me.ts';
import { RAZORPAY_WEBHOOK_EVENTS } from '../src/services/payments.ts';
import { goLive } from '../src/services/shows.ts';
import { createStorage } from '../src/services/storage.ts';
import { escapeHtml } from '../src/lib/util.ts';
import { injectMeta } from '../src/web.ts';
import { FakeIo, makeApp, makeRealtime } from './realtime-harness.ts';

type App = Awaited<ReturnType<typeof makeApp>>;

// ------------------------------------------------------------------ migrations
describe('migration runner (PROD-10)', () => {
  it('applies numbered files in order, once, and stops at a failing file without recording it', async () => {
    const db = await createTestDb();
    const dir = mkdtempSync(join(tmpdir(), 'boli-mig-'));
    writeFileSync(join(dir, '002_add_col.sql'), 'ALTER TABLE things ADD COLUMN IF NOT EXISTS size INT NOT NULL DEFAULT 0;');
    writeFileSync(join(dir, '001_init.sql'), 'CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY);\nINSERT INTO things VALUES (\'a\');');
    writeFileSync(join(dir, 'README.md'), 'not a migration');
    try {
      expect(await migrate(db, dir)).toEqual(['001_init', '002_add_col']);
      expect(await migrate(db, dir)).toEqual([]);
      const { rows } = await db.query('SELECT version FROM schema_migrations ORDER BY version');
      expect(rows.map((r) => r.version)).toEqual(['001_init', '002_add_col']);
      expect((await db.query('SELECT size FROM things')).rows).toEqual([{ size: 0 }]);

      writeFileSync(join(dir, '003_broken.sql'), "INSERT INTO things VALUES ('b');\nTHIS IS NOT SQL;");
      await expect(migrate(db, dir)).rejects.toThrow(/003_broken/);
      expect((await db.query('SELECT COUNT(*)::int AS n FROM things')).rows[0].n).toBe(1); // rolled back
      expect((await db.query(`SELECT 1 FROM schema_migrations WHERE version = '003_broken'`)).rows).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)('a second migrator waits for the migration lock instead of failing after 5 s (Postgres)', async () => {
    const db = await createTestDb();
    const dir = mkdtempSync(join(tmpdir(), 'boli-mig-'));
    writeFileSync(join(dir, '001_init.sql'), 'CREATE TABLE IF NOT EXISTS waited (id TEXT PRIMARY KEY);');
    // Another instance holds the migration lock for longer than the pool's 5 s lock_timeout.
    const other = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await other.connect();
    try {
      await other.query('SELECT pg_advisory_lock(727274001)');
      const started = Date.now();
      const release = setTimeout(() => void other.query('SELECT pg_advisory_unlock(727274001)'), 6_500);
      try {
        expect(await migrate(db, dir)).toEqual(['001_init']);
      } finally {
        clearTimeout(release);
      }
      expect(Date.now() - started).toBeGreaterThanOrEqual(6_000);
    } finally {
      await other.end();
      await db.close();
    }
  }, 30_000);

  it('explains a transaction-mode pooler URL instead of failing with a bare driver error', () => {
    const e = explainDbError(new Error('unsupported startup parameter: statement_timeout'));
    expect(e.message).toMatch(/direct \(session-mode\) Postgres connection/);
    expect(e.message).toMatch(/unsupported startup parameter/);
    const other = new Error('connection refused');
    expect(explainDbError(other)).toBe(other);
  });

  it('ships the documented release command (npm run migrate -w server)', () => {
    const pkg = JSON.parse(readFileSync(join(SERVER_ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts.migrate).toMatch(/node --import tsx src\/migrate\.ts$/);
  });

  it('falls back to schema.sql while there are no numbered migrations', async () => {
    const db = await createTestDb();
    try {
      await migrate(db, mkdtempSync(join(tmpdir(), 'boli-empty-')));
      expect((await db.query(`SELECT to_regclass('users') IS NOT NULL AS ok`)).rows[0].ok).toBe(true);
    } finally {
      await db.close();
    }
  });
});

// ------------------------------------------------------------------ web build
describe('serving the web build (F3 link previews, PROD-6, PROD-18)', () => {
  let a: App;
  let showId: string;
  let sellerId: string;
  const html = { accept: 'text/html,application/xhtml+xml', host: 'boli.example' };

  beforeAll(async () => {
    const dist = mkdtempSync(join(tmpdir(), 'boli-dist-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(
      join(dist, 'index.html'),
      `<!doctype html><html><head><meta charset="UTF-8" />
<meta name="description" content="Default description" />
<meta property="og:title" content="Boli" /><meta content="x" name="twitter:card" />
<title>Boli · Live Auctions</title>
<script type="module" crossorigin src="/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>`,
    );
    writeFileSync(join(dist, 'assets', 'index-abc123.js'), `console.log(${JSON.stringify('x'.repeat(5000))});`);
    writeFileSync(join(dist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    a = await makeApp({ webDistDir: dist, livekit: { url: 'wss://boli-x.livekit.cloud', apiKey: 'k', apiSecret: 's'.repeat(32) } });
    sellerId = await a.userId('diecast_dada');
    showId = (await a.db.query('SELECT id FROM shows WHERE seller_id=$1', [sellerId])).rows[0].id;
  });
  afterAll(async () => {
    await a.close();
  });

  it('injects show-specific Open Graph and Twitter tags for /show/:id', async () => {
    const r = await a.call('GET', `/show/${showId}`, null, undefined, { headers: html });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.text).toContain('<meta property="og:title" content="Treasure Hunt Tuesday: Rare Hot Wheels · Diecast Dada" />');
    expect(r.text).toContain(`<meta property="og:url" content="http://boli.example/show/${showId}" />`);
    expect(r.text).toContain('<meta property="og:image" content="http://boli.example/og-default.png" />');
    expect(r.text).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(r.text.match(/og:title/g)).toHaveLength(1); // the template's defaults were replaced
    expect(r.text.match(/twitter:card/g)).toHaveLength(1);
    expect(r.text.match(/<title>/g)).toHaveLength(1);
    expect(r.text).toContain('/assets/index-abc123.js');
  });

  it('escapes seller-controlled text and marks live shows', async () => {
    await a.db.query(`UPDATE shows SET title = $2, status = 'live', thumbnail_url = $3 WHERE id = $1`, [
      showId, '"><script>alert(1)</script>', '/uploads/0b8e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b.jpg',
    ]);
    // A different path (trailing slash), so the 60 s preview cache doesn't hide the change.
    const r = await a.call('GET', `/show/${showId}/`, null, undefined, { headers: html });
    expect(r.text).not.toContain('<script>alert(1)</script>');
    expect(r.text).toContain('&quot;&gt;&lt;script&gt;');
    expect(r.text).toContain('🔴 LIVE');
    expect(r.text).toContain('content="http://boli.example/uploads/0b8e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b.jpg"');
  });

  it('injects seller tags for /s/:id and 404s unknown pages while still serving the app shell', async () => {
    const s = await a.call('GET', `/s/${sellerId}`, null, undefined, { headers: html });
    expect(s.text).toContain('<meta property="og:title" content="Diecast Dada on Boli" />');
    const missing = await a.call('GET', `/show/${randomUUID()}`, null, undefined, { headers: html });
    expect(missing.status).toBe(404);
    expect(missing.text).toContain('<div id="root">');
    const junk = await a.call('GET', '/show/not-an-id', null, undefined, { headers: html });
    expect(junk.status).toBe(404);
    const home = await a.call('GET', '/orders/abc', null, undefined, { headers: html });
    expect(home.status).toBe(200);
    expect(home.text).toContain('Default description');
  });

  it('never answers a missing hashed chunk with HTML, and serves assets immutable and compressed', async () => {
    const missing = await a.call('GET', '/assets/VideoStage-oldhash.js', null, undefined, { headers: { accept: '*/*' } });
    expect(missing.status).toBe(404);
    expect(String(missing.headers['content-type'] ?? '')).not.toContain('text/html');
    // (Not /robots.txt: the server generates that one now, go-live kit G1.)
    expect((await a.call('GET', '/no-such-file.txt', null, undefined, { headers: html })).status).toBe(404);
    const br = await a.call('GET', '/assets/index-abc123.js', null, undefined, { headers: { 'accept-encoding': 'gzip, deflate, br' } });
    expect(br.status).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['cache-control']).toContain('immutable');
    expect(Number(br.headers['content-length'])).toBeLessThan(1000);
    const plain = await a.call('GET', '/assets/index-abc123.js');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.text).toContain('console.log');
    expect((await a.call('GET', '/favicon.svg')).status).toBe(200);
  });

  it('sends a CSP that allows Razorpay Checkout, LiveKit and our own sockets but no framing', async () => {
    const r = await a.call('GET', '/', null, undefined, { headers: html });
    const csp = String(r.headers['content-security-policy']);
    expect(csp).toContain("script-src 'self' https://checkout.razorpay.com");
    expect(csp).toContain('frame-src https://api.razorpay.com https://checkout.razorpay.com');
    expect(csp).toContain('wss://boli-x.livekit.cloud');
    expect(csp).toContain('wss://*.livekit.cloud');
    expect(csp).toContain('ws://boli.example');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
  });

  it('injectMeta keeps the rest of the head intact', () => {
    const out = injectMeta('<html><head><meta charset="UTF-8"><title>x</title></head></html>', {
      title: 'A & B', description: 'd', image: 'https://i/x.png', url: 'https://u/',
    });
    expect(out).toContain('<meta charset="UTF-8">');
    expect(out).toContain('<title>A &amp; B</title>');
  });

  it('injectMeta keeps $ patterns in seller text literal', () => {
    const template = '<!doctype html><html><head><meta charset="UTF-8" /><title>x</title></head><body></body></html>';
    const out = injectMeta(template, { title: "Cars $` sale $& $' $1", description: 'd $$', image: 'https://i/x.png', url: 'https://u/' });
    expect(out).toContain(`<title>${escapeHtml("Cars $` sale $& $' $1")}</title>`);
    expect(out).toContain('<title>Cars $` sale $&amp; $');
    expect(out).toContain('content="d $$"');
    expect(out.match(/<!doctype html>/g)).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ discovery + watchlist + bids
describe('discovery, watchlist and bid history (BUYER_UX-9, FLOWS-6, FLOWS-7, SECURITY-7, F2, F5)', () => {
  let a: App;
  let rohan: string;
  let dadaShow: string;
  let lots: any[];
  beforeAll(async () => {
    a = await makeApp();
    rohan = await a.login('9000000002');
    const dada = await a.userId('diecast_dada');
    dadaShow = (await a.db.query('SELECT id FROM shows WHERE seller_id=$1', [dada])).rows[0].id;
    lots = (await a.db.query('SELECT id, title, type, start_price_paise FROM lots WHERE show_id=$1 ORDER BY position', [dadaShow])).rows;
  });
  afterAll(async () => {
    await a.close();
  });

  it('shows real "from" prices and counts only available items on cards', async () => {
    const home = await a.call('GET', '/api/home', rohan);
    const card = home.body.upcoming.find((s: any) => s.id === dadaShow);
    expect(card.minPricePaise).toBe(100); // not ₹0 from the Buy Now lots
    expect(card.lotCount).toBe(6);
    await a.db.query(`UPDATE lots SET status='cancelled' WHERE id=$1`, [lots[0].id]);
    const after = (await a.call('GET', '/api/home', rohan)).body.upcoming.find((s: any) => s.id === dadaShow);
    expect(after.lotCount).toBe(5);
    const show = await a.call('GET', `/api/shows/${dadaShow}`, rohan);
    expect(show.body.lots.map((l: any) => l.id)).not.toContain(lots[0].id); // removed lots aren't public
    await a.db.query(`UPDATE lots SET status='pending' WHERE id=$1`, [lots[0].id]);
  });

  it('drops stale scheduled shows from the feeds', async () => {
    const pk = (await a.db.query(`SELECT id FROM shows WHERE title LIKE 'Pokémon%'`)).rows[0].id;
    await a.db.query(`UPDATE shows SET scheduled_at = now() - interval '1 day' WHERE id = $1`, [pk]);
    const home = await a.call('GET', '/api/home');
    expect(home.body.upcoming.map((s: any) => s.id)).not.toContain(pk);
    const search = await a.call('GET', '/api/search?q=Pok');
    expect(search.body.shows).toHaveLength(0);
    await a.db.query(`UPDATE shows SET scheduled_at = now() + interval '1 day' WHERE id = $1`, [pk]);
  });

  it('home: "Starting at ₹1" holds only ₹1 starts', async () => {
    const camaro = lots.find((l) => l.start_price_paise === 100 && l.type === 'auction');
    const cheap = async () => (await a.call('GET', '/api/home', rohan)).body.startingAtOne.map((l: any) => l.id);
    expect(await cheap()).toContain(camaro.id);
    await a.db.query('UPDATE lots SET start_price_paise = 500 WHERE id = $1', [camaro.id]); // ₹5
    expect(await cheap()).not.toContain(camaro.id);
    await a.db.query('UPDATE lots SET start_price_paise = 100 WHERE id = $1', [camaro.id]);
  });

  it('home: shows from followed sellers, and the reminders set', async () => {
    const home = (await a.call('GET', '/api/home', rohan)).body;
    expect(home.following.map((s: any) => s.id)).toEqual([dadaShow]); // rohan follows Diecast Dada only
    expect(home.following[0]).toMatchObject({ storeName: 'Diecast Dada', viewers: 0 });
    expect((await a.call('GET', '/api/home?category=trading_cards', rohan)).body.following).toEqual([]);
    expect((await a.call('GET', '/api/home')).body.following).toEqual([]);

    await a.call('POST', `/api/shows/${dadaShow}/remind`, rohan);
    expect((await a.call('GET', '/api/home', rohan)).body.reminded).toEqual([dadaShow]);
    await a.call('DELETE', `/api/shows/${dadaShow}/remind`, rohan);
  });

  it('hides suspended and banned sellers, and never exposes the instagram field', async () => {
    const cardWali = await a.userId('card_wali');
    expect((await a.call('GET', `/api/sellers/${cardWali}`)).body.instagram).toBeUndefined();
    await a.db.query(`UPDATE sellers SET status='suspended' WHERE user_id=$1`, [cardWali]);
    expect((await a.call('GET', '/api/home')).body.upcoming.some((s: any) => s.sellerId === cardWali)).toBe(false);
    expect((await a.call('GET', `/api/sellers/${cardWali}`)).status).toBe(404);
    await a.db.query(`UPDATE sellers SET status='approved' WHERE user_id=$1`, [cardWali]);
    await a.db.query(`UPDATE users SET banned=TRUE WHERE id=$1`, [cardWali]);
    expect((await a.call('GET', '/api/search?q=Card')).body.sellers).toHaveLength(0);
    await a.db.query(`UPDATE users SET banned=FALSE WHERE id=$1`, [cardWali]);
  });

  it('survives LIKE metacharacters in search', async () => {
    for (const q of ['\\', '50%', 'a_b', "'; DROP TABLE users; --"]) {
      expect((await a.call('GET', `/api/search?q=${encodeURIComponent(q)}`)).status).toBe(200);
    }
  });

  it('saves lots, flags them on the show page and lists them under the watchlist', async () => {
    const lot = lots.find((l) => l.title.includes('Datsun'));
    expect((await a.call('POST', `/api/lots/${lot.id}/watch`)).status).toBe(401);
    expect((await a.call('POST', `/api/lots/${lot.id}/watch`, rohan)).body).toEqual({ watching: true });
    expect((await a.call('POST', `/api/lots/${lot.id}/watch`, rohan)).body).toEqual({ watching: true }); // idempotent
    const show = await a.call('GET', `/api/shows/${dadaShow}`, rohan);
    expect(show.body.lots.find((l: any) => l.id === lot.id).isWatching).toBe(true);
    expect(show.body.lots.filter((l: any) => l.isWatching)).toHaveLength(1);
    const list = await a.call('GET', '/api/me/watchlist', rohan);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ lotId: lot.id, title: lot.title, showId: dadaShow, storeName: 'Diecast Dada', pricePaise: 100 });
    expect((await a.call('DELETE', `/api/lots/${lot.id}/watch`, rohan)).body).toEqual({ watching: false });
    expect((await a.call('GET', '/api/me/watchlist', rohan)).body).toHaveLength(0);
    await a.db.query(`UPDATE lots SET status='sold' WHERE id=$1`, [lot.id]);
    expect((await a.call('POST', `/api/lots/${lot.id}/watch`, rohan)).body.code).toBe('NOT_AVAILABLE');
    expect((await a.call('POST', `/api/lots/${randomUUID()}/watch`, rohan)).status).toBe(404);
  });

  it('returns the last bids as handles and amounts only, newest first', async () => {
    const lot = lots.find((l) => l.title.includes('Camaro'));
    const [r, p] = [await a.userId('rohan_hw'), await a.userId('priya_cards')];
    await a.db.query(
      `INSERT INTO bids (id, lot_id, user_id, amount_paise, created_at, auto) VALUES
       ($1,$3,$4,100, now() - interval '2 seconds', FALSE), ($2,$3,$5,1100, now() - interval '1 second', TRUE)`,
      [randomUUID(), randomUUID(), lot.id, r, p],
    );
    const bids = await a.call('GET', `/api/lots/${lot.id}/bids`);
    expect(bids.status).toBe(200);
    expect(bids.body.map((b: any) => [b.handle, b.amount, b.auto])).toEqual([
      ['priya_cards', 1100, true],
      ['rohan_hw', 100, false],
    ]);
    expect(typeof bids.body[0].at).toBe('number');
    expect(JSON.stringify(bids.body)).not.toContain(r);
    expect((await a.call('GET', '/api/lots/nope/bids')).status).toBe(404);
  });

  it("refuses reminders for shows that aren't upcoming", async () => {
    await a.db.query(`UPDATE shows SET status='ended' WHERE id=$1`, [dadaShow]);
    expect((await a.call('POST', `/api/shows/${dadaShow}/remind`, rohan)).status).toBe(400);
    expect((await a.call('POST', `/api/shows/${randomUUID()}/remind`, rohan)).status).toBe(404);
    await a.db.query(`UPDATE shows SET status='scheduled' WHERE id=$1`, [dadaShow]);
  });
});

// ------------------------------------------------------------------ payments
describe('wallet top-ups through Razorpay (MONEY-4, MONEY-6, SECURITY-13)', () => {
  let a: App;
  let rohan: string;
  const keySecret = 'rzp_secret_for_tests';
  const webhookSecret = 'whsec_for_tests';
  let payment: Record<string, unknown> = {};
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/orders')) {
      const body = JSON.parse(String(init?.body));
      return Response.json({ id: `order_${randomUUID().slice(0, 8)}`, amount: body.amount });
    }
    if (/\/v1\/payments\/[^/]+\/capture$/.test(url)) {
      payment = { ...payment, status: 'captured' };
      return Response.json(payment);
    }
    if (/\/v1\/payments\/[^/]+$/.test(url)) return Response.json(payment);
    return new Response('not found', { status: 404 });
  });
  const sign = (orderId: string, paymentId: string) => createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  const balance = async () => (await a.call('GET', '/api/wallet', rohan)).body.balance as number;
  const webhook = (event: unknown, secret = webhookSecret) => {
    const body = JSON.stringify(event);
    return a.call('POST', '/api/webhooks/razorpay', null, body, {
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': createHmac('sha256', secret).update(body).digest('hex') },
    });
  };
  const newTopup = async (amountPaise: number) => {
    const r = await a.call('POST', '/api/wallet/topups', rohan, { amountPaise });
    expect(r.body).toMatchObject({ provider: 'razorpay', amountPaise });
    return r.body as { topupId: string; orderId: string };
  };

  beforeAll(async () => {
    vi.stubGlobal('fetch', fetchMock);
    a = await makeApp({ razorpay: { keyId: 'rzp_test_key', keySecret, webhookSecret } });
    rohan = await a.login('9000000002');
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await a.close();
  });
  afterEach(() => fetchMock.mockClear());

  it('credits only after Razorpay confirms the payment, capturing an authorized one', async () => {
    const start = await balance();
    const t = await newTopup(500_00);
    const verify = (paymentId: string, signature = sign(t.orderId, paymentId)) =>
      a.call('POST', `/api/wallet/topups/${t.topupId}/verify`, rohan, { razorpay_order_id: t.orderId, razorpay_payment_id: paymentId, razorpay_signature: signature });

    expect((await verify('pay_AAAAAAAA', 'f'.repeat(64))).body.code).toBe('BAD_SIGNATURE');
    payment = { id: 'pay_AAAAAAAA', order_id: t.orderId, amount: 1_00, currency: 'INR', status: 'captured' };
    expect((await verify('pay_AAAAAAAA')).body.code).toBe('PAYMENT_MISMATCH');
    payment = { id: 'pay_AAAAAAAA', order_id: 'order_someone_else', amount: 500_00, currency: 'INR', status: 'captured' };
    expect((await verify('pay_AAAAAAAA')).body.code).toBe('PAYMENT_MISMATCH');
    payment = { id: 'pay_AAAAAAAA', order_id: t.orderId, amount: 500_00, currency: 'INR', status: 'failed' };
    expect((await verify('pay_AAAAAAAA')).body.code).toBe('PAYMENT_FAILED');
    expect(await balance()).toBe(start);

    payment = { id: 'pay_AAAAAAAA', order_id: t.orderId, amount: 500_00, currency: 'INR', status: 'authorized' };
    const ok = await verify('pay_AAAAAAAA');
    expect(ok.body.credited).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/capture'))).toBe(true);
    expect(await balance()).toBe(start + 500_00);
    expect((await verify('pay_AAAAAAAA')).body.credited).toBe(true); // retry: no double credit
    expect(await balance()).toBe(start + 500_00);
  });

  it('reports a still-pending capture as 409 so the client waits for the webhook', async () => {
    const t = await newTopup(200_00);
    payment = { id: 'pay_BBBBBBBB', order_id: t.orderId, amount: 200_00, currency: 'INR', status: 'authorized' };
    fetchMock.mockImplementationOnce(async () => Response.json(payment)); // GET payment
    fetchMock.mockImplementationOnce(async () => new Response('{"error":"BAD_REQUEST_ERROR"}', { status: 400 })); // capture fails
    fetchMock.mockImplementationOnce(async () => Response.json(payment)); // re-check: still authorized
    const r = await a.call('POST', `/api/wallet/topups/${t.topupId}/verify`, rohan, {
      razorpay_order_id: t.orderId, razorpay_payment_id: 'pay_BBBBBBBB', razorpay_signature: sign(t.orderId, 'pay_BBBBBBBB'),
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('PAYMENT_PENDING');
    // The webhook then credits it, once, and only for the exact amount.
    const before = await balance();
    expect((await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_BBBBBBBB', order_id: t.orderId, amount: 1, currency: 'INR' } } } })).status).toBe(200);
    expect(await balance()).toBe(before);
    const captured = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_BBBBBBBB', order_id: t.orderId, amount: 200_00, currency: 'INR' } } } };
    await webhook(captured);
    await webhook(captured);
    expect(await balance()).toBe(before + 200_00);
  });

  it('takes refunded and charged-back top-ups back out of the wallet, once', async () => {
    const t = await newTopup(300_00);
    await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_CCCCCCCC', order_id: t.orderId, amount: 300_00, currency: 'INR' } } } });
    const credited = await balance();
    const refund = {
      event: 'refund.processed',
      payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_CCCCCCCC', amount: 100_00 } }, payment: { entity: { id: 'pay_CCCCCCCC', order_id: t.orderId } } },
    };
    expect((await webhook(refund)).status).toBe(200);
    await webhook({ ...refund, event: 'refund.created' });
    expect(await balance()).toBe(credited - 100_00);
    const dispute = {
      event: 'payment.dispute.created',
      payload: { dispute: { entity: { id: 'disp_1', payment_id: 'pay_CCCCCCCC', amount: 900_00 } }, payment: { entity: { id: 'pay_CCCCCCCC', order_id: t.orderId } } },
    };
    await webhook(dispute);
    expect(await balance()).toBe(credited - 300_00); // never more than was credited
    await webhook({ ...dispute, event: 'payment.dispute.won' });
    expect(await balance()).toBe(credited - 100_00);
    expect((await webhook(refund, 'wrong-secret')).status).toBe(400);
    const notes = await a.db.query(`SELECT 1 FROM notifications WHERE kind = 'ops_alert'`);
    expect(notes.rows.length).toBeGreaterThan(0);
  });

  it('only the instant dev provider skips the gateway, and only in dev mode', async () => {
    const b = await makeApp({ devTopups: false });
    try {
      const token = await b.login('9000000003');
      const r = await b.call('POST', '/api/wallet/topups', token, { amountPaise: 100_00 });
      expect(r.status).toBe(503);
      expect((await b.call('GET', '/api/wallet', token)).body.provider).toBe('none');
      expect((await b.call('POST', `/api/wallet/topups/${randomUUID()}/verify`, token, {})).body.code).toBe('PAYMENTS_NOT_CONFIGURED');
    } finally {
      await b.close();
    }
  });
});

// ------------------------------------------------------------------ refund.failed
describe('Razorpay refund that fails puts the money back (SECURITY-13)', () => {
  it('reverses on refund.created and reinstates on refund.failed, once; the webhook event list is documented', async () => {
    const a = await makeApp({ razorpay: { keyId: 'rzp_test_key', keySecret: 'k', webhookSecret: 'whsec' } });
    try {
      const rohan = await a.login('9000000002');
      const rohanId = await a.userId('rohan_hw');
      const topupId = randomUUID();
      await a.db.query(
        `INSERT INTO topups (id, user_id, amount_paise, provider, provider_order_id) VALUES ($1,$2,30000,'razorpay','order_RF1')`,
        [topupId, rohanId],
      );
      const webhook = (event: unknown) => {
        const body = JSON.stringify(event);
        return a.call('POST', '/api/webhooks/razorpay', null, body, {
          headers: { 'content-type': 'application/json', 'x-razorpay-signature': createHmac('sha256', 'whsec').update(body).digest('hex') },
        });
      };
      const balance = async () => (await a.call('GET', '/api/wallet', rohan)).body.balance as number;
      await webhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_RF1', order_id: 'order_RF1', amount: 30000, currency: 'INR' } } } });
      const credited = await balance();
      const refund = (event: string) => ({
        event,
        payload: { refund: { entity: { id: 'rfnd_RF1', payment_id: 'pay_RF1', amount: 10000 } }, payment: { entity: { id: 'pay_RF1', order_id: 'order_RF1' } } },
      });
      await webhook(refund('refund.created'));
      expect(await balance()).toBe(credited - 10000);
      await webhook(refund('refund.failed'));
      await webhook(refund('refund.failed'));
      expect(await balance()).toBe(credited);
      await webhook(refund('refund.processed')); // a late replay of the same refund does nothing more
      expect(await balance()).toBe(credited);
    } finally {
      await a.close();
    }
    const example = readFileSync(join(SERVER_ROOT, '..', '.env.example'), 'utf8');
    for (const e of RAZORPAY_WEBHOOK_EVENTS) expect(example).toContain(e);
  });
});

// ------------------------------------------------------------------ wallet context
describe('wallet holds and history carry context (BUYER_UX-15)', () => {
  it('splits a hold into bid and shipping, and names the show on order rows', async () => {
    const io = new FakeIo();
    const a = await makeApp({}, { io: io as any, autoTimers: false });
    try {
      const rohan = await a.login('9000000002');
      const rohanId = await a.userId('rohan_hw');
      const sellerId = await a.userId('diecast_dada');
      const show = (await a.db.query('SELECT id, title, shipping_fee_paise FROM shows WHERE seller_id=$1', [sellerId])).rows[0];
      const lots = (await a.db.query('SELECT id, type, title, buy_now_price_paise FROM lots WHERE show_id=$1 ORDER BY position', [show.id])).rows;
      await goLive(a.ctx, sellerId, show.id);
      const auction = lots.find((l) => l.type !== 'buy_now');
      await a.ctx.engine.startLot(sellerId, auction.id);
      await a.ctx.engine.placeBid(rohanId, auction.id, 150_00, { requestId: randomUUID() });

      let w = (await a.call('GET', '/api/wallet', rohan)).body;
      const hold = w.holds.find((h: any) => h.lotId === auction.id);
      expect(hold).toMatchObject({ bidPaise: 150_00, shippingPaise: show.shipping_fee_paise, amountPaise: 150_00 + show.shipping_fee_paise, showTitle: show.title });

      const pack = lots.find((l) => l.type === 'buy_now');
      await a.ctx.engine.buyNow(rohanId, pack.id, 1, pack.buy_now_price_paise, { requestId: randomUUID() });
      w = (await a.call('GET', '/api/wallet', rohan)).body;
      const sale = w.history.find((h: any) => h.refType === 'order');
      expect(sale).toMatchObject({ showId: show.id, showTitle: show.title, storeName: expect.any(String) });
      const topup = w.history.find((h: any) => h.kind === 'topup');
      expect(topup.showTitle).toBeNull();
    } finally {
      await a.close();
    }
  });
});

// ------------------------------------------------------------------ exposure limit on /me (wave 2 A)
describe('GET /me reports the exposure limit with the engine\'s rule (wave 2 A)', () => {
  it('is the new-account limit, then the trusted one once qualifying orders are delivered; an admin override wins', async () => {
    const rt = await makeRealtime();
    try {
      const { defaultBidLimitPaise, trustedBidLimitPaise } = rt.ctx.config.rules;
      expect(defaultBidLimitPaise).toBe(25_000_00);
      expect(trustedBidLimitPaise).toBe(1_00_000_00);
      const rohanId = await rt.userId('rohan_hw');
      const dada = await rt.userId('diecast_dada');
      const me = async () => {
        const m = (await loadMe(rt.ctx, rohanId))!;
        // The old new-account cap fields are gone.
        expect(m).not.toHaveProperty('bidCapPaise');
        expect(m).not.toHaveProperty('newAccountLimits');
        return { bidLimitPaise: m.bidLimitPaise, exposurePaise: m.exposurePaise };
      };
      expect(await me()).toEqual({ bidLimitPaise: defaultBidLimitPaise, exposurePaise: 0 });

      const other = (await rt.db.query(`SELECT user_id FROM sellers WHERE user_id <> $1 ORDER BY created_at LIMIT 1`, [dada])).rows[0].user_id;
      // One past show per order (a buyer has one open order per show).
      const order = async (sellerId: string, items: number, shippedDaysAgo: number, deliveredDaysAgo: number, status = 'delivered') => {
        const showId = randomUUID();
        await rt.db.query(
          `INSERT INTO shows (id, seller_id, title, category, scheduled_at, shipping_fee_paise, status) VALUES ($1,$2,'Past show','diecast', now() - interval '20 days', 7900, 'ended')`,
          [showId, sellerId],
        );
        await rt.db.query(
          `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, total_paise, commission_bps, shipped_at, delivered_at)
           VALUES ($1,$2,$3,$4,$5,$6,$6,800, now() - ($7::int * interval '1 day'), now() - ($8::int * interval '1 day'))`,
          [randomUUID(), showId, rohanId, sellerId, status, items, shippedDaysAgo, deliveredDaysAgo],
        );
      };
      // Orders not delivered yet count toward exposure; delivered ones don't.
      await order(dada, 1_200_00, 1, 0, 'shipped');
      expect(await me()).toEqual({ bidLimitPaise: defaultBidLimitPaise, exposurePaise: 1_200_00 });

      // Orders that don't qualify (too small, or "delivered" the day they shipped) keep the new-account limit.
      await order(dada, 100_00, 5, 3);
      await order(other, 300_00, 5, 5);
      await order(dada, 300_00, 5, 3);
      await order(other, 300_00, 6, 3);
      expect((await me()).bidLimitPaise).toBe(defaultBidLimitPaise); // only 2 qualifying so far
      await order(dada, 250_00, 9, 2);
      expect(await me()).toEqual({ bidLimitPaise: trustedBidLimitPaise, exposurePaise: 1_200_00 });

      // An admin override applies to this account whatever the rule says (lower or higher).
      await rt.db.query('UPDATE users SET bid_limit_paise = $2 WHERE id = $1', [rohanId, 5_000_00]);
      expect((await me()).bidLimitPaise).toBe(5_000_00);
      await rt.db.query('UPDATE users SET bid_limit_paise = NULL WHERE id = $1', [rohanId]);
      expect((await me()).bidLimitPaise).toBe(trustedBidLimitPaise);
    } finally {
      await rt.close();
    }
  });

  it('counts active bid holds in the exposure (the same number the engine checks bids against)', async () => {
    const a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
    try {
      const rohan = await a.login('9000000002');
      const rohanId = await a.userId('rohan_hw');
      const sellerId = await a.userId('diecast_dada');
      const show = (await a.db.query('SELECT id, title, shipping_fee_paise FROM shows WHERE seller_id=$1', [sellerId])).rows[0];
      const lot = (await a.db.query(`SELECT * FROM lots WHERE show_id = $1 AND type <> 'buy_now' ORDER BY position LIMIT 1`, [show.id])).rows[0];
      await goLive(a.ctx, sellerId, show.id);
      await a.ctx.engine.startLot(sellerId, lot.id);
      await a.ctx.engine.placeBid(rohanId, lot.id, 150_00, { requestId: randomUUID() });
      const me = (await a.call('GET', '/api/me', rohan)).body;
      expect(me).toMatchObject({ bidLimitPaise: 25_000_00, exposurePaise: 150_00 + show.shipping_fee_paise });
    } finally {
      await a.close();
    }
  });
});

// ------------------------------------------------------------------ error reporting
describe('error reporting (PROD-17)', () => {
  afterEach(() => setErrorReporter(null));

  it('writes one JSON line with the request context and forwards it to the tracker', () => {
    const seen: unknown[] = [];
    setErrorReporter((err, scope, context) => seen.push([err.message, scope, context.rid]));
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(String(args[0])));
    try {
      logError('http', Object.assign(new Error('boom'), { code: '23505' }), { rid: 'req-1', user: 'u1', socket: undefined });
    } finally {
      spy.mockRestore();
    }
    const line = JSON.parse(lines[0]);
    expect(line).toMatchObject({ level: 'error', scope: 'http', rid: 'req-1', user: 'u1', error: 'boom', code: '23505' });
    expect('socket' in line).toBe(false);
    expect(seen).toEqual([['boom', 'http', 'req-1']]);
    expect(errorLine('x', 'plain string').error).toBe('plain string');
  });

  it('500s carry the request id in the response and in the error log', async () => {
    const a = await makeApp();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(String(args[0])));
    const realQuery = a.ctx.db.query;
    try {
      const token = await a.login('9000000002');
      (a.ctx.db as any).query = async (text: string, params?: unknown[]) => {
        if (/FROM notifications/.test(text)) throw new Error('notifications table on fire');
        return realQuery.call(a.ctx.db, text, params);
      };
      const r = await a.call('GET', '/api/me/notifications', token, undefined, { headers: { 'x-request-id': 'trace-12345678' } });
      expect(r).toMatchObject({ status: 500, body: { code: 'SERVER_ERROR', requestId: 'trace-12345678' } });
    } finally {
      (a.ctx.db as any).query = realQuery;
      spy.mockRestore();
      await a.close();
    }
    const entry = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x?.error === 'notifications table on fire');
    expect(entry).toMatchObject({ scope: 'http', rid: 'trace-12345678', method: 'GET', user: expect.any(String) });
  });

  it('alerts admins when a job step fails, at most once per step per hour', async () => {
    const a = await makeApp();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let now = Date.now();
      a.ctx.clock = () => now;
      const alerts = async () => (await a.db.query(`SELECT title FROM notifications WHERE kind = 'ops_alert' AND title LIKE 'Background job failing%'`)).rows;
      await reportJobFailure(a.ctx, 'escrow release', new Error('deadlock detected'));
      await reportJobFailure(a.ctx, 'escrow release', new Error('deadlock detected'));
      const admins = (await a.db.query('SELECT COUNT(*)::int AS n FROM users WHERE is_admin AND NOT banned')).rows[0].n;
      expect(admins).toBeGreaterThan(0);
      expect(await alerts()).toHaveLength(admins);
      await reportJobFailure(a.ctx, 'auto-refund', new Error('x')); // another step alerts on its own
      expect(await alerts()).toHaveLength(admins * 2);
      now += JOB_ALERT_INTERVAL_MS;
      await reportJobFailure(a.ctx, 'escrow release', new Error('still failing'));
      expect(await alerts()).toHaveLength(admins * 3);
    } finally {
      spy.mockRestore();
      await a.close();
    }
  });
});

// ------------------------------------------------------------------ storage
describe('S3-compatible storage driver (PROD-11)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const s3 = { bucket: 'boli-img', region: 'auto', endpoint: 'https://acct.r2.cloudflarestorage.com', accessKeyId: 'AKID', secretAccessKey: 'SECRET', prefix: 'uploads/' };

  it('uploads with a SigV4-signed PUT and redirects reads to the public bucket URL', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(null, { status: 200 });
    });
    const storage = createStorage(loadConfig({ s3: { ...s3, publicUrl: 'https://img.boli.in' } }));
    const name = `${randomUUID()}.jpg`;
    await storage.put(name, Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg');
    expect(calls[0].url).toBe(`https://acct.r2.cloudflarestorage.com/boli-img/uploads/${name}`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(calls[0].init.method).toBe('PUT');
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(storage.publicUrl(name)).toBe(`https://img.boli.in/uploads/${name}`);
    expect(storage.imageOrigin()).toBe('https://img.boli.in');
    await expect(storage.put('../../evil.jpg', Buffer.from('x'), 'image/jpeg')).rejects.toThrow();
  });

  it('uses virtual-hosted URLs on AWS', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL) => {
      calls.push(String(url));
      return new Response(null, { status: 200 });
    });
    const storage = createStorage(loadConfig({ s3: { ...s3, region: 'ap-south-1', endpoint: 'https://s3.ap-south-1.amazonaws.com' } }));
    const name = `${randomUUID()}.png`;
    await storage.put(name, Buffer.from('x'), 'image/png');
    expect(calls[0]).toBe(`https://boli-img.s3.ap-south-1.amazonaws.com/uploads/${name}`);
  });
});

// ------------------------------------------------------------------ Ctx additions
describe('Ctx additions (spec 1.7)', () => {
  it('buildApp takes a FakeIo; disconnectUser drops the user\'s sockets; audit writes admin_actions', async () => {
    const io = new FakeIo();
    const a = await makeApp({}, { io: io as any, autoTimers: false });
    try {
      const rohanId = await a.userId('rohan_hw');
      const { rows } = await a.db.query('SELECT token_version FROM users WHERE id=$1', [rohanId]);
      const { signToken } = await import('../src/lib/auth.ts');
      const s = await io.connect(signToken(a.ctx.config.jwtSecret, rohanId, rows[0].token_version));
      expect(io.roomsMap.get(`user:${rohanId}`)?.size).toBe(1);
      a.ctx.disconnectUser(rohanId);
      expect(s.connected).toBe(false);

      const admin = await a.userId('boli_admin');
      await a.ctx.audit(admin, 'seller.suspend', 'seller', rohanId, { reason: 'test' });
      await a.ctx.db.tx((q) => a.ctx.audit(admin, 'user.ban', 'user', rohanId, { banned: true }, q));
      const log = await a.db.query('SELECT actor_id, action, target_type, target_id, details FROM admin_actions ORDER BY created_at');
      expect(log.rows).toEqual([
        { actor_id: admin, action: 'seller.suspend', target_type: 'seller', target_id: rohanId, details: { reason: 'test' } },
        { actor_id: admin, action: 'user.ban', target_type: 'user', target_id: rohanId, details: { banned: true } },
      ]);
      expect(a.built.isDraining()).toBe(false);
    } finally {
      await a.close();
    }
  });
});
