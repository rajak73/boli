// Security fixes owned by the platform layer: fail-closed config, OTP brute force and abuse limits,
// account creation races, token revocation, response headers, rate limiting, moderation, uploads
// and video tokens.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_WEB_DIST_DIR, loadConfig, parseTrustProxy } from '../src/config.ts';
import { signToken, verifyToken } from '../src/lib/auth.ts';
import { containsContactInfo, handleLooksLikePhone, moderateChat } from '../src/lib/moderation.ts';
import { clientIp, RateLimiter, TokenBucket } from '../src/lib/ratelimit.ts';
import { isUploadUrl, rupees } from '../src/lib/util.ts';
import { stripJpegMetadata } from '../src/routes/uploads.ts';
import { verifyCheckoutSignature } from '../src/services/payments.ts';
import { makeApp } from './realtime-harness.ts';

type App = Awaited<ReturnType<typeof makeApp>>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ configuration
describe('configuration fails closed (PROD-2, SECURITY-3, FLOWS-17, MONEY-6, PROD-5)', () => {
  const prod = {
    NODE_ENV: 'production',
    JWT_SECRET: 'f3b0c4a1d2e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b',
    DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
    DATABASE_URL: 'postgres://boli:pw@db.internal:5432/boli',
    UPLOADS_DIR: '/var/lib/boli/uploads',
    API_ONLY: '1', // the web-build checks have their own test below
    // Round 3: the operator's details are required in production (r3-legal.test.ts covers the checks).
    COMPANY_LEGAL_NAME: 'Boli Marketplace Private Limited',
    COMPANY_ADDRESS: '2nd Floor, 14 Residency Road, Bengaluru, Karnataka 560025',
    SUPPORT_EMAIL: 'support@boli.in',
    GRIEVANCE_OFFICER_NAME: 'Meera Rao',
    GRIEVANCE_OFFICER_EMAIL: 'grievance@boli.in',
    // Go-live kit: production also needs an SMS gateway for login codes (golive.test.ts covers the checks).
    SMS_PROVIDER: 'msg91',
    MSG91_AUTH_KEY: 'test-msg91-auth-key',
    MSG91_OTP_TEMPLATE_ID: 'test-otp-template',
  };
  const problems = (env: Record<string, string | undefined>) => {
    try {
      loadConfig({}, env);
      return [];
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      return (err as ConfigError).problems;
    }
  };

  it('boots a complete production config with every dev convenience off', () => {
    const c = loadConfig({}, prod);
    expect(c).toMatchObject({ devMode: false, isProd: true, devOtp: undefined, seedDemo: false, devTopups: false, corsOrigin: false });
  });

  it('treats an unset or unknown NODE_ENV as production', () => {
    expect(problems({ ...prod, NODE_ENV: undefined, JWT_SECRET: undefined })).toContain('JWT_SECRET is required: openssl rand -hex 32');
    expect(loadConfig({}, { ...prod, NODE_ENV: 'staging' }).devMode).toBe(false);
    expect(loadConfig({}, { ...prod, NODE_ENV: undefined }).devOtp).toBeUndefined();
  });

  it('rejects short and placeholder JWT secrets', () => {
    expect(problems({ ...prod, JWT_SECRET: 'short-secret' }).join()).toMatch(/at least 32/);
    for (const s of ['change-me-to-a-long-random-string-of-32-plus-chars', 'dev-only-secret-change-me', 'please-change-me-before-launch-0123456789']) {
      expect(problems({ ...prod, JWT_SECRET: s }).join()).toMatch(/JWT_SECRET/);
    }
  });

  it('requires consistent Razorpay settings, an encryption key, a database and persistent uploads', () => {
    expect(problems({ ...prod, RAZORPAY_KEY_ID: 'rzp_live_x' }).join()).toMatch(/both RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET/);
    expect(problems({ ...prod, RAZORPAY_KEY_ID: 'rzp_live_x', RAZORPAY_KEY_SECRET: 's' }).join()).toMatch(/RAZORPAY_WEBHOOK_SECRET/);
    expect(problems({ ...prod, RAZORPAY_KEY_ID: 'rzp_live_x', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w' })).toEqual([]);
    expect(problems({ ...prod, DATA_ENCRYPTION_KEY: undefined }).join()).toMatch(/DATA_ENCRYPTION_KEY is required/);
    expect(problems({ ...prod, DATA_ENCRYPTION_KEY: 'not-hex' }).join()).toMatch(/64 hex/);
    expect(problems({ ...prod, DATABASE_URL: undefined }).join()).toMatch(/DATABASE_URL is required/);
    // deploy-2 / login-4: the embedded database only with an absolute PGLITE_DIR (never the in-app default).
    expect(problems({ ...prod, DATABASE_URL: undefined, ALLOW_PGLITE: '1' }).join()).toMatch(/ALLOW_PGLITE=1 needs PGLITE_DIR/);
    expect(problems({ ...prod, DATABASE_URL: undefined, ALLOW_PGLITE: '1', PGLITE_DIR: '/var/lib/boli/pglite' })).toEqual([]);
    expect(problems({ ...prod, UPLOADS_DIR: undefined }).join()).toMatch(/image storage/);
    expect(problems({ ...prod, UPLOADS_DIR: undefined, S3_BUCKET: 'b' }).join()).toMatch(/half configured/);
    const s3 = { S3_BUCKET: 'boli', S3_REGION: 'auto', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's', S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com' };
    expect(loadConfig({}, { ...prod, UPLOADS_DIR: undefined, ...s3 }).s3).toMatchObject({ bucket: 'boli', prefix: 'uploads/' });
    expect(problems({ ...prod, API_ONLY: undefined, WEB_DIST_DIR: '/definitely/not/here' }).join()).toMatch(/WEB_DIST_DIR/);
  });

  it('serves ../web/dist by default in production, or refuses to boot without a web build (PROD-5)', () => {
    const web = { ...prod, API_ONLY: undefined };
    // API_ONLY=1 always turns the web app off, even with WEB_DIST_DIR set.
    expect(loadConfig({}, { ...prod, WEB_DIST_DIR: '/definitely/not/here' }).webDistDir).toBeUndefined();
    // An explicit WEB_DIST_DIR needs an index.html in it.
    const dist = mkdtempSync(join(tmpdir(), 'boli-dist-'));
    expect(problems({ ...web, WEB_DIST_DIR: dist }).join()).toMatch(/has no index\.html/);
    writeFileSync(join(dist, 'index.html'), '<!doctype html>');
    expect(loadConfig({}, { ...web, WEB_DIST_DIR: dist }).webDistDir).toBe(dist);
    // No setting: ../web/dist when it was built, otherwise a clear refusal instead of a silent "Cannot GET /".
    if (existsSync(join(DEFAULT_WEB_DIST_DIR, 'index.html'))) {
      expect(loadConfig({}, web).webDistDir).toBe(DEFAULT_WEB_DIST_DIR);
    } else {
      expect(problems(web).join()).toMatch(/No web build at .*API_ONLY=1/);
    }
    // Dev mode never defaults it (Vite serves the web app on :5173).
    expect(loadConfig({}, { NODE_ENV: 'development' }).webDistDir).toBeUndefined();
  });

  it('lists every problem at once', () => {
    expect(problems({ NODE_ENV: 'production' }).length).toBeGreaterThanOrEqual(4);
  });

  it('ignores SEED_DEMO=1 outside dev mode', () => {
    expect(loadConfig({}, { ...prod, SEED_DEMO: '1' }).seedDemo).toBe(false);
  });

  it('keeps dev conveniences in dev/test mode with a deterministic dev encryption key', () => {
    const dev = loadConfig({}, { NODE_ENV: 'development' });
    expect(dev).toMatchObject({ devMode: true, devOtp: '123456', seedDemo: true, devTopups: true, rateLimit: true });
    expect(dev.dataEncryptionKey).toMatch(/^[0-9a-f]{64}$/);
    expect(loadConfig({}, { NODE_ENV: 'test' }).dataEncryptionKey).toBe(dev.dataEncryptionKey);
    expect(loadConfig({}, { NODE_ENV: 'test' }).rateLimit).toBe(false);
    expect(loadConfig({}, { NODE_ENV: 'development', SEED_DEMO: '0' }).seedDemo).toBe(false);
  });

  it('parses TRUST_PROXY and defaults to private-network proxies only', () => {
    expect(parseTrustProxy(undefined)).toBe('loopback, linklocal, uniquelocal');
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('173.245.48.0/20, loopback')).toBe('173.245.48.0/20, loopback');
  });

  it('never accepts a Razorpay checkout signature made with an empty key (SECURITY-13)', () => {
    const c = loadConfig({ razorpay: { keyId: undefined, keySecret: undefined } });
    const forged = createHmac('sha256', '').update('order_1|pay_1').digest('hex');
    expect(verifyCheckoutSignature(c, 'order_1', 'pay_1', forged)).toBe(false);
  });
});

// ------------------------------------------------------------------ tokens
describe('tokens (SECURITY-18)', () => {
  it('carries the token version and rejects tampered or foreign tokens', () => {
    const t = verifyToken('s'.repeat(40), signToken('s'.repeat(40), 'u1', 3));
    expect(t).toEqual({ userId: 'u1', tokenVersion: 3 });
    expect(verifyToken('x'.repeat(40), signToken('s'.repeat(40), 'u1'))).toBeNull();
    expect(verifyToken('s'.repeat(40), 'not.a.token')).toBeNull();
  });
});

// ------------------------------------------------------------------ OTP + accounts (dev OTP, limits off)
describe('OTP verification and sign-up (SECURITY-2, SECURITY-11)', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp();
  });
  afterAll(async () => {
    await a.close();
  });

  it('counts every guess atomically, even when a burst of guesses arrives in parallel over a slow database', async () => {
    const phone = '9811111111';
    expect((await a.call('POST', '/api/auth/otp/request', null, { phone })).status).toBe(200);
    const query = a.db.query;
    a.db.query = (async (text: string, params?: unknown[]) => {
      await sleep(2); // network latency between the API and Postgres widens any read-then-write race
      return query(text, params);
    }) as typeof query;
    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, () => a.call('POST', '/api/auth/otp/verify', null, { phone, code: '000000' })),
      );
      const codes = results.map((r) => r.body.code);
      expect(codes.filter((c) => c === 'OTP_WRONG')).toHaveLength(5);
      expect(codes.filter((c) => c === 'OTP_LOCKED')).toHaveLength(35);
      // The right code no longer works once the budget is spent.
      expect((await a.call('POST', '/api/auth/otp/verify', null, { phone, code: '123456' })).body.code).toBe('OTP_LOCKED');
    } finally {
      a.db.query = query;
    }
    const { rows } = await a.db.query('SELECT attempts FROM otp_codes WHERE phone=$1', [phone]);
    expect(rows[0].attempts).toBe(5);
    // A new code (issued because the old one is locked) works.
    expect((await a.call('POST', '/api/auth/otp/request', null, { phone })).status).toBe(200);
    expect((await a.call('POST', '/api/auth/otp/verify', null, { phone, code: '123456' })).status).toBe(200);
  });

  it('lets exactly one of two simultaneous correct verifies use the code', async () => {
    const phone = '9822222222';
    await a.call('POST', '/api/auth/otp/request', null, { phone });
    const [x, y] = await Promise.all([
      a.call('POST', '/api/auth/otp/verify', null, { phone, code: '123456' }),
      a.call('POST', '/api/auth/otp/verify', null, { phone, code: '123456' }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 400]);
    expect([x, y].find((r) => r.status === 400)!.body.code).toBe('OTP_EXPIRED');
    const { rows } = await a.db.query('SELECT COUNT(*)::int AS n FROM users WHERE phone=$1', [phone]);
    expect(rows[0].n).toBe(1);
  });

  it('keeps the code and its attempt count when the user asks for a resend', async () => {
    const phone = '9833333333';
    await a.call('POST', '/api/auth/otp/request', null, { phone });
    await a.call('POST', '/api/auth/otp/verify', null, { phone, code: '111111' });
    await a.call('POST', '/api/auth/otp/request', null, { phone });
    const { rows } = await a.db.query('SELECT attempts FROM otp_codes WHERE phone=$1', [phone]);
    expect(rows[0].attempts).toBe(1);
  });

  it('signs up many new users at once without handle collisions or leaking phone digits', async () => {
    const phones = Array.from({ length: 25 }, (_, i) => `97000${String(i).padStart(5, '0')}`);
    await Promise.all(phones.map((phone) => a.call('POST', '/api/auth/otp/request', null, { phone })));
    const results = await Promise.all(phones.map((phone) => a.call('POST', '/api/auth/otp/verify', null, { phone, code: '123456' })));
    expect(results.map((r) => r.status)).toEqual(phones.map(() => 200));
    expect(results.every((r) => r.body.isNew)).toBe(true);
    const { rows } = await a.db.query('SELECT phone, handle FROM users WHERE phone = ANY($1::text[])', [phones]);
    expect(new Set(rows.map((r) => r.handle)).size).toBe(25);
    for (const r of rows) {
      expect(r.handle).toMatch(/^collector_[a-z2-9]{8}$/);
      expect(r.handle.includes(r.phone.slice(-4))).toBe(false);
    }
  });

  it('accepts autofilled phone formats', async () => {
    expect((await a.call('POST', '/api/auth/otp/request', null, { phone: '+91 98444-55555' })).status).toBe(200);
    expect((await a.call('POST', '/api/auth/otp/verify', null, { phone: '09844455555', code: '123456' })).status).toBe(200);
  });

  it('revokes every older token on "log out everywhere"', async () => {
    const token = await a.login('9855555555');
    expect((await a.call('GET', '/api/me', token)).status).toBe(200);
    expect((await a.call('POST', '/api/auth/logout-all', token)).status).toBe(200);
    expect((await a.call('GET', '/api/me', token)).status).toBe(401);
    const fresh = await a.login('9855555555');
    expect((await a.call('GET', '/api/me', fresh)).status).toBe(200);
  });

  it('rejects public handles that hide a phone number (SECURITY-10)', async () => {
    const token = await a.login('9866666666');
    const r = await a.call('PATCH', '/api/me', token, { handle: 'deals9876543210' });
    expect(r.status).toBe(400);
    expect((await a.call('PATCH', '/api/me', token, { handle: 'rohan_2024' })).status).toBe(200);
  });

  it('sends security headers and request ids, without CSP noise on API responses', async () => {
    const r = await a.call('GET', '/api/health');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(r.headers['x-powered-by']).toBeUndefined();
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.headers['content-security-policy']).toBeUndefined();
    const ready = await a.call('GET', '/api/ready');
    expect(ready).toMatchObject({ status: 200, body: { ok: true } });
  });
});

// ------------------------------------------------------------------ abuse limits (production-like auth)
describe('OTP abuse limits (SECURITY-9, PROD-18)', () => {
  let a: App;
  beforeAll(async () => {
    // No dev OTP: the production path (limits on, no SMS provider yet so requests end in 503).
    a = await makeApp({ devOtp: undefined, rateLimit: true });
  });
  afterAll(async () => {
    await a.close();
  });
  const req = (phone: string, ip: string) => a.call('POST', '/api/auth/otp/request', null, { phone }, { remoteAddress: ip });

  it('refuses before storing a code when no SMS provider is configured', async () => {
    const r = await req('9811100001', '203.0.113.1');
    expect(r.status).toBe(503);
    const { rows } = await a.db.query('SELECT 1 FROM otp_codes WHERE phone=$1', ['9811100001']);
    expect(rows).toHaveLength(0);
  });

  it('enforces the cooldown per phone and network with Retry-After; another network is not held by it (login-2)', async () => {
    expect((await req('9811100002', '203.0.113.2')).status).toBe(503);
    const again = await req('9811100002', '203.0.113.2');
    expect(again.status).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    expect((await req('9811100002', '203.0.113.3')).status).toBe(503);
  });

  it("doesn't let an IP that is over its limit burn a victim's phone quota", async () => {
    const attacker = '198.51.100.7';
    // The per-IP ceiling is high (CGNAT: many real users share one address), but it exists.
    for (let i = 0; i < 300; i++) await req(`96${String(i).padStart(8, '0')}`, attacker);
    expect((await req('9811100003', attacker)).status).toBe(429);
    // The victim, from their own network, is unaffected: their number's cooldown was never recorded.
    expect((await req('9811100003', '192.0.2.44')).status).toBe(503);
  });

  it("locks a code after 5 wrong guesses from anywhere, but other networks' guesses never block the owner's next code (login-2)", async () => {
    const phone = '9811100004';
    const fresh = () =>
      a.db.query(
        `INSERT INTO otp_codes (phone, code, expires_at, attempts) VALUES ($1, '654321', now() + interval '5 minutes', 0)
         ON CONFLICT (phone) DO UPDATE SET attempts = 0, expires_at = EXCLUDED.expires_at`,
        [phone],
      );
    for (let round = 0; round < 3; round++) {
      await fresh();
      for (let i = 0; i < 5; i++) await a.call('POST', '/api/auth/otp/verify', null, { phone, code: '000000' }, { remoteAddress: `192.0.2.${round * 10 + i}` });
    }
    const locked = await a.call('POST', '/api/auth/otp/verify', null, { phone, code: '654321' }, { remoteAddress: '192.0.2.200' });
    expect(locked).toMatchObject({ status: 400, body: { code: 'OTP_LOCKED' } });
    // 15 wrong guesses from other networks used to refuse the owner's correct code for 10 minutes (429).
    await fresh();
    const ok = await a.call('POST', '/api/auth/otp/verify', null, { phone, code: '654321' }, { remoteAddress: '192.0.2.200' });
    expect(ok.status).toBe(200);
  });

  it("can't lock the owner of a number out of login (SECURITY-9)", async () => {
    const phone = '9811100005';
    const verify = (code: string, ip: string) => a.call('POST', '/api/auth/otp/verify', null, { phone, code }, { remoteAddress: ip });
    // No code is pending: an attacker hammering the number only throttles their own (phone, ip) pair...
    const attacker: number[] = [];
    for (let i = 0; i < 12; i++) attacker.push((await verify('000000', '198.51.100.99')).status);
    expect(attacker.slice(0, 10)).toEqual(Array(10).fill(400));
    expect(attacker.slice(10)).toEqual([429, 429]);
    // ...and a botnet on other networks counts nothing against the number while no code is live.
    for (let i = 0; i < 20; i++) expect((await verify('000000', `198.51.101.${i}`)).status).toBe(400);
    // The owner requests a code and signs in from their own network.
    await a.db.query(
      `INSERT INTO otp_codes (phone, code, expires_at, attempts) VALUES ($1, '246810', now() + interval '5 minutes', 0)
       ON CONFLICT (phone) DO UPDATE SET code = EXCLUDED.code, attempts = 0, expires_at = EXCLUDED.expires_at`,
      [phone],
    );
    const ok = await verify('246810', '192.0.2.77');
    expect(ok.status).toBe(200);
    expect(typeof ok.body.token).toBe('string');
  });
});

// ------------------------------------------------------------------ CGNAT-friendly limits
describe('per-user limits with high per-IP ceilings for carrier NAT (NEW CGNAT, SECURITY-12)', () => {
  let a: App;
  let showId: string;
  const cgnat = '100.64.12.34';
  const users: string[] = [];

  beforeAll(async () => {
    a = await makeApp({ rateLimit: true, livekit: { url: 'wss://boli-test.livekit.cloud', apiKey: 'APIkey123', apiSecret: 'secret-secret-secret-secret-secret-1234' } });
    const sellerId = await a.userId('diecast_dada');
    showId = (await a.db.query('SELECT id FROM shows WHERE seller_id=$1', [sellerId])).rows[0].id;
    const { goLive } = await import('../src/services/shows.ts');
    await goLive(a.ctx, sellerId, showId);
    for (let i = 0; i < 45; i++) {
      const id = randomUUID();
      await a.db.query('INSERT INTO users (id, phone, handle) VALUES ($1, $2, $3)', [id, `70000${String(i).padStart(5, '0')}`, `cgnat_viewer_${i}`]);
      users.push(signToken(a.ctx.config.jwtSecret, id, 0));
    }
  });
  afterAll(async () => {
    await a.close();
  });

  it('gives every viewer behind one carrier IP a video token at go-live, but limits each user', async () => {
    const statuses: number[] = [];
    for (const t of users) statuses.push((await a.call('GET', `/api/shows/${showId}/video-token`, t, undefined, { remoteAddress: cgnat })).status);
    expect(statuses).toEqual(users.map(() => 200)); // 45 people on one IP: the old per-IP limit was 30/min
    for (let i = 0; i < 10; i++) {
      expect((await a.call('GET', `/api/shows/${showId}/video-token`, null, undefined, { remoteAddress: cgnat })).status).toBe(200);
    }
    // One logged-in user is still limited (30/min), wherever they connect from.
    const one = users[0];
    const mine: number[] = [];
    for (let i = 0; i < 30; i++) mine.push((await a.call('GET', `/api/shows/${showId}/video-token`, one, undefined, { remoteAddress: `203.0.113.${i}` })).status);
    expect(mine.slice(0, 29)).toEqual(Array(29).fill(200));
    expect(mine[29]).toBe(429);
    expect((await a.call('GET', `/api/shows/${showId}/video-token`, users[1], undefined, { remoteAddress: cgnat })).status).toBe(200);
  });

  it('keys search on the user when logged in', async () => {
    const searcher = users[40];
    for (let i = 0; i < 60; i++) expect((await a.call('GET', '/api/search?q=hot', searcher, undefined, { remoteAddress: cgnat })).status).toBe(200);
    expect((await a.call('GET', '/api/search?q=hot', searcher, undefined, { remoteAddress: cgnat })).status).toBe(429);
    expect((await a.call('GET', '/api/search?q=hot', users[41], undefined, { remoteAddress: cgnat })).status).toBe(200);
    expect((await a.call('GET', '/api/search?q=hot', null, undefined, { remoteAddress: cgnat })).status).toBe(200);
  });
});

// ------------------------------------------------------------------ banned users: restricted session
describe('restricted session for banned users (MONEY-11 auth part) and validation messages (BUYER_UX-17)', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp();
  });
  afterAll(async () => {
    await a.close();
  });

  it('lets a banned user see their profile, notifications and wallet, and nothing else', async () => {
    await a.db.query(`UPDATE users SET banned = TRUE WHERE handle = 'priya_cards'`);
    // A banned user can still sign in, and the client is told the session is restricted.
    expect((await a.call('POST', '/api/auth/otp/request', null, { phone: '9000000003' })).status).toBe(200);
    const login = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9000000003', code: '123456' });
    expect(login).toMatchObject({ status: 200, body: { banned: true, isNew: false } });
    const t = login.body.token as string;

    const me = await a.call('GET', '/api/me', t);
    expect(me).toMatchObject({ status: 200, body: { handle: 'priya_cards', banned: true } });
    expect((await a.call('GET', '/api/me/notifications', t)).status).toBe(200);
    expect((await a.call('POST', '/api/me/notifications/read', t)).status).toBe(200);
    const wallet = await a.call('GET', '/api/wallet', t);
    expect(wallet.status).toBe(200);
    expect(wallet.body.balance).toBe(5_000_00);

    // Everything else is refused with a clear code.
    for (const [method, url, body] of [
      ['PATCH', '/api/me', { name: 'Someone Else' }],
      ['GET', '/api/me/collection', undefined],
      ['POST', '/api/wallet/topups', { amountPaise: 500_00 }],
      ['POST', `/api/sellers/${await a.userId('diecast_dada')}/follow`, undefined],
      ['POST', '/api/seller/apply', { storeName: 'Nope' }],
    ] as const) {
      const r = await a.call(method, url, t, body);
      expect([r.status, r.body.code, url]).toEqual([403, 'BANNED', url]);
    }

    // "Log out of all devices" works for them too, and kills the token.
    expect((await a.call('POST', '/api/auth/logout-all', t)).status).toBe(200);
    expect((await a.call('GET', '/api/me', t)).status).toBe(401);
    expect((await a.call('GET', '/api/me')).status).toBe(401);
    await a.db.query(`UPDATE users SET banned = FALSE WHERE handle = 'priya_cards'`);
  });

  it('a non-banned login carries no banned flag', async () => {
    expect((await a.call('POST', '/api/auth/otp/request', null, { phone: '9000000002' })).status).toBe(200);
    const r = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9000000002', code: '123456' });
    expect(r.status).toBe(200);
    expect(r.body.banned).toBeUndefined();
  });

  it('validation errors name the field, or give just the message when the whole input is the value', async () => {
    const phone = await a.call('POST', '/api/auth/otp/request', null, { phone: '12345' });
    expect(phone).toMatchObject({ status: 400, body: { code: 'VALIDATION', error: 'Enter a valid 10-digit Indian mobile number' } });
    const token = await a.login('9000000002');
    const name = await a.call('PATCH', '/api/me', token, { name: 'x' });
    expect(name.status).toBe(400);
    expect(name.body.error).toMatch(/^name: /);
  });
});

// ------------------------------------------------------------------ rate limiter
describe('rate limiter', () => {
  it('checks without recording, and records only on take', () => {
    let now = 0;
    const l = new RateLimiter(() => now);
    const rule = { name: 't', max: 2, windowMs: 1000 };
    expect(l.check(rule, 'k')).toBe(0);
    expect(l.check(rule, 'k')).toBe(0);
    expect(l.take(rule, 'k')).toBe(0);
    expect(l.take(rule, 'k')).toBe(0);
    expect(l.take(rule, 'k')).toBe(1000);
    now = 600;
    expect(l.check(rule, 'k')).toBe(400);
    now = 1000;
    expect(l.take(rule, 'k')).toBe(0);
  });

  it('supports weighted quotas (bytes) and forgets idle keys', () => {
    let now = 0;
    const l = new RateLimiter(() => now);
    const bytes = { name: 'b', max: 100, windowMs: 10_000 };
    expect(l.take(bytes, 'u', 60)).toBe(0);
    expect(l.take(bytes, 'u', 60)).toBeGreaterThan(0);
    expect(l.take(bytes, 'u', 40)).toBe(0);
    now = 100_000;
    l.sweep(10_000);
    expect(l.size).toBe(0);
  });

  it('bounds memory under key rotation', () => {
    const l = new RateLimiter(Date.now, 1000);
    for (let i = 0; i < 5000; i++) l.take({ name: 'x', max: 5, windowMs: 60_000 }, `ip${i}`);
    expect(l.size).toBeLessThanOrEqual(1000);
  });

  it('token bucket refills over time', () => {
    let now = 0;
    const b = new TokenBucket(2, 1 / 1000, () => now);
    expect([b.take(), b.take(), b.take()]).toEqual([true, true, false]);
    now = 1000;
    expect(b.take()).toBe(true);
  });

  it('resolves socket client IPs like Express (spoofed X-Forwarded-For is ignored from untrusted peers)', () => {
    const trustPrivate = (addr: string) => addr.startsWith('10.') || addr === '127.0.0.1';
    const viaProxy = { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' } } as any;
    expect(clientIp(viaProxy, trustPrivate)).toBe('203.0.113.9');
    const direct = { socket: { remoteAddress: '198.51.100.1' }, headers: { 'x-forwarded-for': '6.6.6.6' } } as any;
    expect(clientIp(direct, trustPrivate)).toBe('198.51.100.1');
    expect(clientIp(direct)).toBe('198.51.100.1');
  });
});

// ------------------------------------------------------------------ moderation + small helpers
describe('moderation (SECURITY-10) and URL checks (SECURITY-17)', () => {
  it('hides contact details in all the formats the audit found', () => {
    for (const t of ['+919876543210', '919876543210', '09876543210', '98765.43210', 'bit.ly/x1', 'example.com/deal', 'rohan @ ybl', 'rohan(at)ybl', '९८७६५४३२१०', 'wa.me/919876543210']) {
      expect(moderateChat(t).flagged).toBe(true);
      expect(moderateChat(t).text).not.toMatch(/\d{5}|ybl|bit\.ly|example\.com/);
    }
  });

  it('leaves ordinary collector chat alone', () => {
    for (const t of ['Mint. In box', 'bid ₹1,000 now', '1.5 inch scale', 'nice @rohan_hw', 'PSA 9 graded 2019', 'price 2000 2500 3000']) {
      expect(moderateChat(t)).toEqual({ text: t, flagged: false });
    }
    expect(containsContactInfo('DM +91 98765 43210 for 20% off')).toBe(true);
    expect(containsContactInfo('Graded slabs, all authenticity checked')).toBe(false);
    expect(handleLooksLikePhone('rohan9876543')).toBe(true);
  });

  it('accepts only our own upload URLs', () => {
    expect(isUploadUrl('/uploads/0b8e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b.jpg')).toBe(true);
    for (const u of ['https://tracker.example/p.gif', '/uploads/../../etc/passwd', '/uploads/x.jpg', '/uploads/0b8e1c2a-3f4d-4e5f-8a9b-0c1d2e3f4a5b.svg', 'javascript:alert(1)']) {
      expect(isUploadUrl(u)).toBe(false);
    }
  });

  it('formats rupees with paise and a leading minus', () => {
    expect(rupees(123450)).toBe('₹1,234.50');
    expect(rupees(100)).toBe('₹1');
    expect(rupees(-5000)).toBe('−₹50');
  });
});

// ------------------------------------------------------------------ uploads
function jpegWithGps(orientation: number): Buffer {
  const tiff = Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x02,
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // orientation
    0x88, 0x25, 0x00, 0x04, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x26, // GPS IFD pointer
    0x00, 0x00, 0x00, 0x00,
  ]);
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from('GPS 18.5204N 73.8567E', 'latin1')]);
  const seg = (marker: number, body: Buffer) => {
    const h = Buffer.alloc(4);
    h.writeUInt16BE(marker, 0);
    h.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([h, body]);
  };
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xffe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    seg(0xffe1, exif),
    seg(0xfffe, Buffer.from('shot at home', 'latin1')),
    Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0x33, 0xff, 0xd9]),
  ]);
}

describe('uploads (PROD-11, SECURITY-12)', () => {
  it('strips GPS/EXIF and comments from JPEGs but keeps the orientation', () => {
    const out = stripJpegMetadata(jpegWithGps(6));
    const text = out.toString('latin1');
    expect(text).not.toContain('GPS 18.5204N');
    expect(text).not.toContain('shot at home');
    expect(text).toContain('JFIF');
    const app1 = out.indexOf(Buffer.from([0xff, 0xe1]));
    expect(app1).toBeGreaterThan(0);
    expect(out[app1 + 4 + 6 + 19]).toBe(6); // orientation value in the rebuilt EXIF
    expect(out.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    expect(stripJpegMetadata(Buffer.from('not a jpeg'))).toEqual(Buffer.from('not a jpeg'));
  });

  describe('quotas', () => {
    let a: App;
    beforeAll(async () => {
      a = await makeApp({ rateLimit: true });
    });
    afterAll(async () => {
      await a.close();
    });
    it('limits uploads per user (buyers less than sellers) and serves the files back', async () => {
      const buyer = await a.login('9000000002');
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(64)]);
      const up = () => a.call('POST', '/api/uploads', buyer, png, { headers: { 'content-type': 'image/png' } });
      const first = await up();
      expect(first.status).toBe(200);
      expect(isUploadUrl(first.body.url)).toBe(true);
      const served = await a.call('GET', first.body.url);
      expect(served.status).toBe(200);
      expect(served.headers['cache-control']).toContain('immutable');
      for (let i = 1; i < 15; i++) expect((await up()).status).toBe(200);
      const over = await up();
      expect(over.status).toBe(429);
      const jpeg = await a.call('POST', '/api/uploads', await a.login('9000000001'), jpegWithGps(1), { headers: { 'content-type': 'image/jpeg' } });
      expect(jpeg.status).toBe(200); // the seller still has quota
      const stored = await a.call('GET', jpeg.body.url);
      expect(stored.raw.toString('latin1')).not.toContain('GPS 18.5204N');
    });
  });
});

// ------------------------------------------------------------------ video tokens
describe('video tokens (SECURITY-5, REALTIME-4, REALTIME-9)', () => {
  let a: App;
  let showId: string;
  let seller: string, buyer: string;
  const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

  beforeAll(async () => {
    a = await makeApp({ livekit: { url: 'wss://boli-test.livekit.cloud', apiKey: 'APIkey123', apiSecret: 'secret-secret-secret-secret-secret-1234' } });
    seller = await a.login('9000000001');
    buyer = await a.login('9000000002');
    showId = (await a.db.query(`SELECT sh.id FROM shows sh JOIN users u ON u.id = sh.seller_id WHERE u.handle = 'diecast_dada'`)).rows[0].id;
  });
  afterAll(async () => {
    await a.close();
  });

  it("gives nobody the seller's camera before the show is live", async () => {
    expect((await a.call('GET', `/api/shows/${showId}/video-token`)).body).toEqual({ enabled: false, reason: 'NOT_LIVE' });
    expect((await a.call('GET', `/api/shows/${showId}/video-token`, buyer)).body.enabled).toBe(false);
    expect((await a.call('GET', `/api/shows/${showId}/video-token?publish=1`, seller)).status).toBe(409);
  });

  it('issues hidden, anonymous, subscribe-only viewer tokens and a publish token only to the live host', async () => {
    expect((await a.call('POST', `/api/seller/shows/${showId}/go-live`, seller)).status).toBe(200);
    const guest = await a.call('GET', `/api/shows/${showId}/video-token`);
    expect(guest.body.enabled).toBe(true);
    const g = claims(guest.body.token);
    expect(g.video).toMatchObject({ room: `show-${showId}`, roomJoin: true, canPublish: false, hidden: true });
    expect(g.sub).toMatch(/^viewer-[0-9a-f]{12}$/);
    const b1 = claims((await a.call('GET', `/api/shows/${showId}/video-token`, buyer)).body.token);
    const b2 = claims((await a.call('GET', `/api/shows/${showId}/video-token`, buyer)).body.token);
    expect(b1.sub).not.toBe(b2.sub); // a second tab never kicks the first
    expect(JSON.stringify(b1)).not.toContain(await a.userId('rohan_hw'));
    expect((await a.call('GET', `/api/shows/${showId}/video-token?publish=1`, buyer)).status).toBe(403);
    const asViewer = claims((await a.call('GET', `/api/shows/${showId}/video-token`, seller)).body.token);
    expect(asViewer.video.canPublish).toBe(false); // "View as buyer" can't kick the Studio's broadcast
    const host = claims((await a.call('GET', `/api/shows/${showId}/video-token?publish=1`, seller)).body.token);
    expect(host.video).toMatchObject({ canPublish: true });
    expect(host.sub).toMatch(/^host-/);
  });

  it('refuses banned users', async () => {
    await a.db.query(`UPDATE users SET banned = TRUE WHERE handle = 'priya_cards'`);
    const priya = await a.call('POST', '/api/auth/otp/request', null, { phone: '9000000003' });
    expect(priya.status).toBe(200);
    // A banned user signs in only to a restricted session (MONEY-11): it never gets a video token.
    const login = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9000000003', code: '123456' });
    expect(login).toMatchObject({ status: 200, body: { banned: true } });
    expect((await a.call('GET', `/api/shows/${showId}/video-token`, login.body.token)).status).toBe(403);
    const { rows } = await a.db.query(`SELECT id, token_version FROM users WHERE handle = 'priya_cards'`);
    const stale = signToken(a.ctx.config.jwtSecret, rows[0].id, rows[0].token_version);
    expect((await a.call('GET', `/api/shows/${showId}/video-token`, stale)).status).toBe(403);
  });
});

it('hashes are stable for the dev data key (sanity)', () => {
  expect(createHash('sha256').update('boli-dev-data-encryption-key').digest('hex')).toBe(loadConfig({}).dataEncryptionKey);
});
