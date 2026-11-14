// Pre-launch audit fixes, server side (docs/prelaunch-audit.md, F1 items; work log docs/prelaunch-fixes-server.md).
// Each describe is named after the finding it covers. The real HTTP app is injected in-process (no ports); the
// database TLS tests drive the real pg client against an in-memory fake Postgres over TLS (no ports, no network).
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import tls from 'node:tls';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { runPreflight, preflightExitCode, type Check } from '../src/cli/preflight.ts';
import { ConfigError, inspectConfig, loadConfig, SERVER_ROOT } from '../src/config.ts';
import { createDb, createTestDb, DatabaseUrlError, explainDbError, migrate, SESSION_LIMITS_SQL } from '../src/db/index.ts';
import { pgConnection } from '../src/db/tls.ts';
import { uid } from '../src/lib/util.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import { testMoneyProblem } from '../src/services/payments.ts';
import { goLive } from '../src/services/shows.ts';
import { DLT_SMS_TEMPLATE, OTP_SMS_TEMPLATE, type FetchLike, type SmsConfig, type SmsHttpRequest, type SmsTransport } from '../src/services/sms.ts';
import { makeApp, makeRealtime } from './realtime-harness.ts';

const MSG91: SmsConfig = { provider: 'msg91', authKey: 'MSG91AUTHKEY0123456789', templateId: '64c8f2a1d6fc0567e1234567' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until fn() returns true (up to ~5 s). */
async function until(fn: () => Promise<boolean>) {
  for (let i = 0; i < 250 && !(await fn()); i++) await sleep(20);
}

/** A fake SMS gateway (MSG91 success by default): records every request; `answer` changes the reply. */
function gateway() {
  const ok = () => ({ status: 200, body: { type: 'success', request_id: 'req-1' } as unknown });
  let reply: (req: SmsHttpRequest) => { status: number; body: unknown } = ok;
  const calls: SmsHttpRequest[] = [];
  const transport: SmsTransport = async (req) => {
    calls.push(req);
    const r = reply(req);
    return { status: r.status, body: typeof r.body === 'string' ? r.body : JSON.stringify(r.body) };
  };
  return {
    calls,
    transport,
    answer(fn: typeof reply) {
      reply = fn;
    },
    reset() {
      reply = ok;
    },
    /** The code in the last MSG91 request. */
    lastCode: () => new URL(calls[calls.length - 1].url).searchParams.get('otp')!,
  };
}

/** The production login path (no dev code, limits on, MSG91 through a fake gateway) on a clock the test moves. */
async function smsApp(overrides: Parameters<typeof makeApp>[0] = {}) {
  const gw = gateway();
  const a = await makeApp({ devOtp: undefined, rateLimit: true, sms: MSG91, ...overrides }, { smsTransport: gw.transport });
  let now = Date.now();
  a.ctx.clock = () => now; // the rate limiter and the SMS volume alert run on ctx.clock
  const request = (phone: string, ip: string) => a.call('POST', '/api/auth/otp/request', null, { phone }, { remoteAddress: ip });
  const verify = (phone: string, code: string, ip: string) => a.call('POST', '/api/auth/otp/verify', null, { phone, code }, { remoteAddress: ip });
  return { a, gw, request, verify, advance: (ms: number) => (now += ms) };
}

// ------------------------------------------------------------------ login-2
describe('login-2: nobody can lock a phone out of login from their own network', () => {
  let t: Awaited<ReturnType<typeof smsApp>>;
  beforeAll(async () => {
    t = await smsApp();
  });
  afterAll(async () => {
    await t?.a.close();
  });
  const ATTACKER = '198.51.100.7';
  const OWNER = '203.0.113.20';

  it("an attacker's code requests use up only their own (phone, network) cooldown and hourly quota", async () => {
    const phone = '9822200001';
    expect((await t.request(phone, ATTACKER)).status).toBe(200);
    const again = await t.request(phone, ATTACKER);
    expect(again.status).toBe(429);
    expect(again.body.error).toBe('Please wait 30 seconds before asking for another code.');
    // The owner, on their own network, is not held by the attacker's cooldown...
    expect((await t.request(phone, OWNER)).status).toBe(200);
    // ...nor by the attacker's hourly quota: 5 requests 31 s apart use up the attacker's (phone, network) quota only.
    for (let i = 0; i < 4; i++) {
      t.advance(31_000);
      expect((await t.request(phone, ATTACKER)).status).toBe(200);
    }
    t.advance(31_000);
    const sixth = await t.request(phone, ATTACKER);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error).toBe('Too many codes for this number. Try again in an hour.');
    expect((await t.request(phone, OWNER)).status).toBe(200);
  });

  it("wrong guesses from another network never make the owner's correct code fail", async () => {
    const phone = '9822200002';
    // The audit's attack: two codes locked by 5 wrong guesses each, from one network.
    for (let round = 0; round < 2; round++) {
      t.advance(31_000);
      expect((await t.request(phone, ATTACKER)).status).toBe(200);
      for (let i = 0; i < 5; i++) expect((await t.verify(phone, '000000', ATTACKER)).status).toBe(400);
    }
    // The owner asks for a code (a fresh one: the last was locked) and signs in with it.
    t.advance(31_000);
    expect((await t.request(phone, OWNER)).status).toBe(200);
    const ok = await t.verify(phone, t.gw.lastCode(), OWNER);
    expect(ok.status).toBe(200);
    expect(typeof ok.body.token).toBe('string');
  });

  it('still caps texts to one number from all networks together (15 an hour: SMS bombing)', async () => {
    const phone = '9822200003';
    for (let i = 0; i < 15; i++) expect((await t.request(phone, `192.0.2.${i + 1}`)).status).toBe(200);
    const over = await t.request(phone, '192.0.2.99');
    expect(over.status).toBe(429);
    expect(over.body.error).toBe('Too many codes were sent to this number. Try again in an hour.');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(3500);
    t.advance(3_600_000);
    expect((await t.request(phone, '192.0.2.99')).status).toBe(200);
  });
});

// ------------------------------------------------------------------ login-3
describe('login-3: a text the provider refused gives the hourly quota back', () => {
  let t: Awaited<ReturnType<typeof smsApp>>;
  beforeAll(async () => {
    t = await smsApp();
  });
  afterAll(async () => {
    await t?.a.close();
  });
  const IP = '203.0.113.30';

  it('MSG91 refusing (HTTP 200 type "error", or an HTTP error) five times does not lock the user out once it recovers', async () => {
    for (const [phone, refusal] of [
      ['9822200011', { status: 200, body: { type: 'error', message: 'Insufficient balance' } }],
      ['9822200012', { status: 503, body: 'Service Unavailable' }],
    ] as const) {
      t.gw.answer(() => refusal);
      for (let i = 0; i < 5; i++) {
        const r = await t.request(phone, IP);
        expect(r.status).toBe(502);
        expect(r.body).toEqual({ code: 'SMS_FAILED', error: "We couldn't send the code. Try again in a minute.", retryAfterSeconds: 30 });
        // The 30 s cooldown stays: retryAfterSeconds means what it says.
        const early = await t.request(phone, IP);
        expect(early.status).toBe(429);
        expect(early.body.error).toBe('Please wait 30 seconds before asking for another code.');
        t.advance(31_000);
      }
      t.gw.reset();
      expect((await t.request(phone, IP)).status).toBe(200);
    }
  });

  it('fix review login-1: during an outage, requests that store a NEW code keep their hits (no extra codes, so no extra guesses, at one phone)', async () => {
    const phone = '9822200014';
    t.gw.answer(() => ({ status: 503, body: 'Service Unavailable' }));
    try {
      let minted = 0;
      let stopped: Awaited<ReturnType<typeof t.request>> | null = null;
      for (let i = 0; i < 20 && !stopped; i++) {
        const r = await t.request(phone, `198.51.100.${i % 4}`); // four networks take turns
        if (r.status !== 502) {
          stopped = r;
          break;
        }
        minted++;
        // The code is used up (as 5 wrong guesses would leave it), so the next request stores a new one.
        await t.a.db.query('UPDATE otp_codes SET attempts = 5 WHERE phone = $1', [phone]);
        t.advance(31_000);
      }
      // Before this fix every refused request gave its hits back: 20 new codes (and 100 guesses) here, unlimited with more networks.
      expect(minted).toBe(15);
      expect(stopped).toMatchObject({ status: 429, body: { error: 'Too many codes were sent to this number. Try again in an hour.' } });
    } finally {
      t.gw.reset();
    }
  });

  it('a timeout or network error keeps counting (that text may still arrive)', async () => {
    const phone = '9822200013';
    t.gw.answer(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    });
    try {
      for (let i = 0; i < 5; i++) {
        expect((await t.request(phone, IP)).status).toBe(502);
        t.advance(31_000);
      }
    } finally {
      t.gw.reset();
    }
    const locked = await t.request(phone, IP);
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe('Too many codes for this number. Try again in an hour.');
  });
});

// ------------------------------------------------------------------ SMS volume alert (integrator's item 12)
describe('SMS volume alert: admins hear about an hour with too many login texts, logins are never refused for it', () => {
  let t: Awaited<ReturnType<typeof smsApp>>;
  beforeAll(async () => {
    t = await smsApp({ otpSmsAlertPerHour: 3 });
  });
  afterAll(async () => {
    await t?.a.close();
  });
  const alerts = async () =>
    (
      await t.a.db.query<{ body: string }>(
        `SELECT n.body FROM notifications n JOIN users u ON u.id = n.user_id
         WHERE u.handle = 'boli_admin' AND n.kind = 'ops_alert' AND n.title = 'Unusually many login texts' ORDER BY n.created_at`,
      )
    ).rows.map((r) => r.body);

  it('alerts once when the hourly count passes OTP_SMS_ALERT_PER_HOUR, then at most once an hour', async () => {
    let n = 0;
    const send = async () => {
      n += 1;
      const r = await t.request(`98333${String(n).padStart(5, '0')}`, `198.18.0.${n}`);
      expect(r.status).toBe(200); // never refused because of the alert
    };
    // A refused text was not sent: it doesn't count.
    t.gw.answer(() => ({ status: 200, body: { type: 'error', message: 'Insufficient balance' } }));
    expect((await t.request('9833399999', '198.18.1.1')).status).toBe(502);
    t.gw.reset();
    for (let i = 0; i < 3; i++) await send();
    await sleep(100);
    expect(await alerts()).toEqual([]);
    await send(); // the 4th text in the hour: more than 3
    await until(async () => (await alerts()).length > 0);
    expect(await alerts()).toEqual([expect.stringMatching(/^4 login codes were texted in the last hour \(the alert is set at 3, OTP_SMS_ALERT_PER_HOUR\)/)]);
    for (let i = 0; i < 3; i++) await send();
    await sleep(100);
    expect(await alerts()).toHaveLength(1);
    // An hour later the old texts have aged out; a new burst alerts again.
    t.advance(61 * 60_000);
    for (let i = 0; i < 3; i++) await send();
    await sleep(100);
    expect(await alerts()).toHaveLength(1);
    await send();
    await until(async () => (await alerts()).length > 1);
    expect((await alerts())[1]).toMatch(/^4 login codes were texted in the last hour/);
  });

  it('OTP_SMS_ALERT_PER_HOUR=0 turns it off; the setting must be a whole number', async () => {
    t.advance(2 * 3_600_000);
    t.a.ctx.config.otpSmsAlertPerHour = 0;
    for (let i = 0; i < 6; i++) expect((await t.request(`98444${String(i).padStart(5, '0')}`, `198.18.2.${i}`)).status).toBe(200);
    await sleep(100);
    expect(await alerts()).toHaveLength(2);
    const { inspectConfig } = await import('../src/config.ts');
    expect(inspectConfig({}, { NODE_ENV: 'test' }).config.otpSmsAlertPerHour).toBe(500);
    expect(inspectConfig({}, { NODE_ENV: 'test', OTP_SMS_ALERT_PER_HOUR: '-1' }).problems).toContain(
      'OTP_SMS_ALERT_PER_HOUR must be a whole number of texts per hour (0 turns the alert off)',
    );
    expect(inspectConfig({}, { NODE_ENV: 'test', OTP_SMS_ALERT_PER_HOUR: '0' }).problems).toEqual([]);
  });
});

// ------------------------------------------------------------------ shared: a production environment, preflight helpers
const UPLOADS = mkdtempSync(join(tmpdir(), 'boli-prelaunch-uploads-'));
/** A complete production environment (API only, local uploads, MSG91). */
const PROD: Record<string, string | undefined> = {
  NODE_ENV: 'production',
  JWT_SECRET: 'f3b0c4a1d2e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b',
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
  DATABASE_URL: 'postgres://boli:pw@db.internal:5432/boli?sslmode=require',
  UPLOADS_DIR: UPLOADS,
  API_ONLY: '1',
  PUBLIC_URL: 'https://boli.in',
  COMPANY_LEGAL_NAME: 'Boli Marketplace Private Limited',
  COMPANY_ADDRESS: '2nd Floor, 14 Residency Road, Bengaluru, Karnataka 560025',
  SUPPORT_EMAIL: 'support@boli.in',
  GRIEVANCE_OFFICER_NAME: 'Meera Rao',
  GRIEVANCE_OFFICER_EMAIL: 'grievance@boli.in',
  SMS_PROVIDER: 'msg91',
  MSG91_AUTH_KEY: 'MSG91AUTHKEY0123456789',
  MSG91_OTP_TEMPLATE_ID: '64c8f2a1d6fc0567e1234567',
};
/** No internet: every call fails like an unknown host. Razorpay answers when `razorpay` is set. */
const offline = (razorpay = false): FetchLike => async (url) => {
  if (razorpay && new URL(url).host === 'api.razorpay.com') return new Response('{"entity":"collection","count":0,"items":[]}', { status: 200 });
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
};
const section = (checks: Check[], name: string) => checks.filter((c) => c.section === name).map((c) => `${c.status} ${c.text}`);

// ------------------------------------------------------------------ database TLS
const FIXTURES = join(SERVER_ROOT, 'test', 'fixtures', 'db-tls');
const CA = join(FIXTURES, 'ca.pem');
const OTHER_CA = join(FIXTURES, 'other-ca.pem');
const SERVER_KEY = readFileSync(join(FIXTURES, 'server-key.pem'), 'utf8');
const SERVER_CERT = readFileSync(join(FIXTURES, 'server-cert.pem'), 'utf8');
const CA_PEM = readFileSync(CA, 'utf8');

/** A Postgres protocol ErrorResponse (FATAL) with this message. */
function pgError(message: string, code = '28000') {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${message}\0\0`, 'utf8');
  const head = Buffer.alloc(5);
  head.write('E', 0);
  head.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([head, fields]);
}

/**
 * An in-memory "database server" for pg's `stream` option: it answers the SSLRequest with S (and then speaks TLS with a
 * certificate for db.boli.test signed by the test CA, which no public root trusts, like RDS's) or with N (no TLS), and
 * refuses every login with a marker error once it got that far. No port is opened.
 */
function fakePostgres(opts: { tls: boolean; sendChain?: boolean; requireTls?: boolean }) {
  const [client, server] = duplexPair();
  const c = client as typeof client & Record<string, unknown>;
  c.setNoDelay = () => client;
  c.setKeepAlive = () => client;
  c.connect = () => {
    process.nextTick(() => client.emit('connect'));
    return client;
  };
  // A real socket closes asynchronously after a TLS failure: let the TLS error reach pg first, as it does on TCP.
  const emit = client.emit.bind(client);
  c.emit = (event: string, ...args: unknown[]) => (event === 'close' ? (setTimeout(() => emit(event, ...args), 20), true) : emit(event, ...args));
  let buf = Buffer.alloc(0);
  const onData = (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length < 8) return;
    server.off('data', onData);
    if (buf.readInt32BE(0) === 8 && buf.readInt32BE(4) === 80877103) {
      server.write(opts.tls ? 'S' : 'N');
      if (!opts.tls) return;
      const secure = new tls.TLSSocket(server, {
        isServer: true,
        secureContext: tls.createSecureContext({ key: SERVER_KEY, cert: opts.sendChain ? SERVER_CERT + CA_PEM : SERVER_CERT }),
      });
      secure.on('error', () => undefined);
      secure.once('data', () => secure.write(pgError('fake server: TLS handshake ok')));
    } else {
      server.write(pgError(opts.requireTls ? 'no pg_hba.conf entry for host "203.0.113.9", user "boli", database "boli", no encryption' : 'fake server: plain login'));
    }
  };
  server.on('data', onData);
  return () => client;
}

/** Connects the real pg client the way createPgDb does for `url`, to a fake server. Resolves with the error pg reports. */
async function connectWith(url: string, server: Parameters<typeof fakePostgres>[0]): Promise<Error & { code?: string }> {
  const conn = pgConnection(url);
  const client = new pg.Client({ connectionString: conn.connectionString, ssl: conn.ssl, stream: fakePostgres(server), connectionTimeoutMillis: 5000 } as pg.ClientConfig);
  try {
    await client.connect();
    throw new Error('expected the fake server to refuse the login');
  } catch (err) {
    return err as Error & { code?: string };
  } finally {
    client.end().catch(() => undefined);
  }
}

describe('deploy-1 / runtime-1 / login-1 / firstlaunch-2: DATABASE_URL sslmode follows libpq (one URL for the server and pg_dump)', () => {
  const at = (query: string, host = 'db.boli.test') => `postgres://boli:p%40ss@${host}:5432/boli${query}`;

  it('maps every sslmode to an explicit ssl option and takes the TLS parameters out of the URL pg gets', () => {
    const none = pgConnection(at(''));
    expect(none).toMatchObject({ connectionString: at(''), ssl: false, tls: { sslmode: null, encrypted: false, verify: 'none', local: false } });
    expect(pgConnection(at('?sslmode=disable'))).toMatchObject({ connectionString: at(''), ssl: false, tls: { sslmode: 'disable', encrypted: false } });
    for (const mode of ['require']) {
      const c = pgConnection(at(`?application_name=x&sslmode=${mode}&connect_timeout=10`));
      // Other parameters and the URL-encoded password stay exactly as written.
      expect(c.connectionString).toBe(at('?application_name=x&connect_timeout=10'));
      expect(c.ssl).toEqual({ rejectUnauthorized: false });
      expect(c.tls).toMatchObject({ sslmode: mode, encrypted: true, verify: 'none', roots: null });
    }
    const full = pgConnection(at(`?sslmode=verify-full&sslrootcert=${CA}`));
    expect(full.connectionString).toBe(at(''));
    expect(full.ssl).toEqual({ ca: [CA_PEM.trim()] });
    expect(full.tls).toMatchObject({ verify: 'full', roots: { kind: 'file', path: CA, certificates: 1 }, host: 'db.boli.test' });
    for (const query of [`?sslmode=verify-ca&sslrootcert=${CA}`, `?sslmode=require&sslrootcert=${CA}`]) {
      const chain = pgConnection(at(query));
      expect(chain.ssl).toMatchObject({ ca: [CA_PEM.trim()] });
      expect((chain.ssl as tls.ConnectionOptions).rejectUnauthorized).toBeUndefined();
      expect(typeof (chain.ssl as tls.ConnectionOptions).checkServerIdentity).toBe('function');
      expect(chain.tls).toMatchObject({ encrypted: true, verify: 'chain' });
    }
    expect(pgConnection(at('?sslmode=verify-full')).ssl).toEqual({});
    expect(pgConnection(at('?sslmode=verify-full')).tls.roots).toEqual({ kind: 'default' });
    for (const query of ['?sslrootcert=system&sslmode=verify-full', '?sslrootcert=system']) {
      expect(pgConnection(at(query))).toMatchObject({ ssl: {}, tls: { verify: 'full', roots: { kind: 'system' } } });
    }
    // A bundle (AWS's global-bundle.pem holds over a hundred) is read whole.
    const dir = mkdtempSync(join(tmpdir(), 'boli-ca-'));
    const bundle = join(dir, 'bundle.pem');
    writeFileSync(bundle, `${CA_PEM}\n${readFileSync(OTHER_CA, 'utf8')}`);
    expect(pgConnection(at(`?sslmode=verify-full&sslrootcert=${bundle}`)).tls.roots).toEqual({ kind: 'file', path: bundle, certificates: 2 });
  });

  it('never uses TLS on a Unix socket; knows which hosts are this machine', () => {
    expect(pgConnection('postgres://boli:pw@/boli?host=/var/run/postgresql&sslmode=require')).toMatchObject({
      connectionString: 'postgres://boli:pw@/boli?host=/var/run/postgresql',
      ssl: false,
      tls: { encrypted: false, host: '/var/run/postgresql', local: true },
    });
    expect(pgConnection('/var/run/postgresql boli').tls.local).toBe(true);
    for (const host of ['localhost', '127.0.0.1', '127.8.9.10', '[::1]']) expect(pgConnection(at('', host)).tls.local).toBe(true);
    for (const host of ['db.boli.test', '10.0.0.5', '[2406:da18::1]', 'localhost.example.com']) expect(pgConnection(at('', host)).tls.local).toBe(false);
  });

  it('refuses what libpq (pg_dump) would refuse, and names an unreadable CA file, never the password', () => {
    const refusal = (query: string) => {
      try {
        pgConnection(at(query));
      } catch (err) {
        expect(err).toBeInstanceOf(DatabaseUrlError);
        expect((err as Error).message).not.toContain('p%40ss');
        return (err as Error).message;
      }
      throw new Error(`expected ${query} to be refused`);
    };
    expect(refusal('?sslmode=no-verify')).toBe(
      'DATABASE_URL: sslmode must be disable, allow, prefer, require, verify-ca or verify-full (libpq\'s values, which pg_dump also reads), ' +
        'not "no-verify". For an encrypted connection without the certificate check, use sslmode=require.',
    );
    expect(refusal('?ssl=true')).toMatch(/^DATABASE_URL: "ssl=" is a node-postgres-only setting that pg_dump \(deploy\/backup\.sh\) rejects/);
    expect(refusal('?uselibpqcompat=true&sslmode=require')).toMatch(/"uselibpqcompat=" is a node-postgres-only setting/);
    expect(refusal('?SSLMODE=require')).toMatch(/write sslmode in lower case/);
    expect(refusal('?sslrootcert=system&sslmode=require')).toMatch(/^DATABASE_URL: sslrootcert=system needs sslmode=verify-full/);
    expect(refusal('?sslmode=verify-full&sslrootcert=/app/deploy/db-ca.pem')).toBe(
      "DATABASE_URL: can't read the sslrootcert file /app/deploy/db-ca.pem (ENOENT): save your database provider's CA certificate there " +
        '(docs/GO-LIVE.md step 2), or fix the path',
    );
    const notPem = join(mkdtempSync(join(tmpdir(), 'boli-ca-')), 'db-ca.pem');
    writeFileSync(notPem, '<html>Download</html>');
    expect(refusal(`?sslmode=verify-full&sslrootcert=${notPem}`)).toMatch(/has no certificate in it \(a PEM file has -----BEGIN CERTIFICATE----- lines\)/);
    expect(refusal('?sslnegotiation=fast')).toMatch(/sslnegotiation must be postgres or direct/);
    // Fix review dbtls-4 / dbtls-6: modes the server and pg_dump would treat differently.
    for (const mode of ['allow', 'prefer']) expect(refusal(`?sslmode=${mode}`)).toMatch(new RegExp(`not sslmode=${mode}: with ${mode}, pg_dump in deploy/backup\\.sh may connect without TLS`));
    expect(refusal('?sslmode=verify-ca')).toMatch(/^DATABASE_URL: sslmode=verify-ca needs sslrootcert=/);
    expect(refusal(`?sslrootcert=${CA}`)).toMatch(/^DATABASE_URL: add sslmode=verify-full \(or sslmode=require\) next to its certificate file/);
  });

  it("an explicit ssl option can't be overridden by the URL any more (pg merges the parsed URL over its options)", () => {
    /** pg's resolved settings (not in its type definitions). */
    const params = (c: pg.Client) => (c as unknown as { connectionParameters: { ssl: unknown } }).connectionParameters;
    const url = at('?sslmode=require');
    // Before: the URL went to pg as it was, and its sslmode=require became ssl = {} (verify-full against Node's roots).
    expect(params(new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } })).ssl).toEqual({});
    const conn = pgConnection(url);
    expect(params(new pg.Client({ connectionString: conn.connectionString, ssl: conn.ssl })).ssl).toEqual({ rejectUnauthorized: false });
    // No sslmode: no TLS, whatever PGSSLMODE says (the URL alone decides, as for pg_dump in backup.sh).
    process.env.PGSSLMODE = 'no-verify';
    try {
      const plain = pgConnection(at(''));
      expect(params(new pg.Client({ connectionString: plain.connectionString, ssl: plain.ssl })).ssl).toBe(false);
    } finally {
      delete process.env.PGSSLMODE;
    }
  });

  it('connects through the real pg client: require to a private-CA server, verify-full / verify-ca against the CA file', async () => {
    expect((await connectWith(at('?sslmode=require'), { tls: true })).message).toBe('fake server: TLS handshake ok');
    expect((await connectWith(at(`?sslmode=verify-full&sslrootcert=${CA}`), { tls: true })).message).toBe('fake server: TLS handshake ok');
    expect((await connectWith(at(`?sslmode=verify-ca&sslrootcert=${CA}`, 'other.boli.test'), { tls: true })).message).toBe('fake server: TLS handshake ok');
    expect((await connectWith(at(`?sslmode=require&sslrootcert=${CA}`, 'other.boli.test'), { tls: true })).message).toBe('fake server: TLS handshake ok');
    // No sslmode: no TLS at all (unchanged default).
    expect((await connectWith(at(''), { tls: true })).message).toBe('fake server: plain login');
  });

  it('explains each TLS failure in plain words (boot, preflight and the CLIs share explainDbError)', async () => {
    const CERT_HINT =
      "save your provider's CA certificate as deploy/db-ca.pem and end DATABASE_URL with ?sslmode=verify-full&sslrootcert=/app/deploy/db-ca.pem " +
      '(docs/GO-LIVE.md step 2 says where to get it), or use ?sslmode=require for an encrypted connection without the certificate check';
    // RDS with the old advice (?sslmode=require read as verify-full against Node's roots): the audit's error.
    const chain = await connectWith(at('?sslmode=verify-full'), { tls: true, sendChain: true });
    expect(chain.code).toBe('SELF_SIGNED_CERT_IN_CHAIN');
    expect(explainDbError(chain).message).toBe(
      `self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN). The database's certificate couldn't be verified: ${CERT_HINT}`,
    );
    const leaf = await connectWith(at(`?sslmode=verify-full&sslrootcert=${OTHER_CA}`), { tls: true });
    expect(leaf.code).toMatch(/^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/);
    expect(explainDbError(leaf).message).toContain(`The database's certificate couldn't be verified: ${CERT_HINT}`);
    const altname = await connectWith(at(`?sslmode=verify-full&sslrootcert=${CA}`, 'other.boli.test'), { tls: true });
    expect(altname.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    expect(explainDbError(altname).message).toContain(
      'The certificate is for another host name: use the host name your provider shows (not an IP address). Otherwise: save your provider',
    );
    const plain = await connectWith(at(''), { tls: true, requireTls: true });
    expect(explainDbError(plain).message).toBe(
      'no pg_hba.conf entry for host "203.0.113.9", user "boli", database "boli", no encryption. The database only accepts encrypted connections: ' +
        "end DATABASE_URL with ?sslmode=require (encrypted), or better with ?sslmode=verify-full&sslrootcert=/app/deploy/db-ca.pem and your provider's " +
        'CA certificate saved as deploy/db-ca.pem (encrypted and verified; docs/GO-LIVE.md step 2)',
    );
    const noTls = await connectWith(at('?sslmode=require'), { tls: false });
    expect(explainDbError(noTls).message).toBe(
      "The server does not support SSL connections. This database doesn't offer TLS at all. Remove sslmode from DATABASE_URL only if its host is " +
        'localhost (the database runs on this machine); any other host, a private address included, needs TLS (every managed provider has it)',
    );
    expect(explainDbError(new Error('no pg_hba.conf entry for host "203.0.113.9", user "boli", database "boli", SSL encryption')).message).toMatch(
      /allow the server's IP address in your provider's firewall/,
    );
    const bad = new DatabaseUrlError('DATABASE_URL: x');
    expect(explainDbError(bad)).toBe(bad);
  });

  it("runtime-2: Supabase's IPv6-only direct host gets the Session pooler hint, even when the error names only an address", () => {
    const SUPABASE = 'postgres://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=require';
    const HINT =
      "db.<ref>.supabase.co is Supabase's direct connection, which is IPv6-only, and the app's Docker network is IPv4: use the Session pooler " +
      "string from Supabase's Connect dialog instead (host …pooler.supabase.com, port 5432; docs/GO-LIVE.md step 2)";
    const notFound = Object.assign(new Error('getaddrinfo ENOTFOUND db.abcdefghijklmnopqrst.supabase.co'), { code: 'ENOTFOUND', hostname: 'db.abcdefghijklmnopqrst.supabase.co' });
    expect(explainDbError(notFound).message).toBe(`getaddrinfo ENOTFOUND db.abcdefghijklmnopqrst.supabase.co. ${HINT}`);
    const unreachable = Object.assign(new Error('connect ENETUNREACH 2406:da18:243:7412::1:5432 - Local (:::0)'), { code: 'ENETUNREACH' });
    expect(explainDbError(unreachable, { databaseUrl: SUPABASE }).message).toBe(`connect ENETUNREACH 2406:da18:243:7412::1:5432 - Local (:::0). ${HINT}`);
    const all = new AggregateError([Object.assign(new Error('connect EADDRNOTAVAIL 2406:da18::1:5432'), { code: 'EADDRNOTAVAIL' })], '');
    expect(explainDbError(all, { databaseUrl: SUPABASE }).message).toContain(HINT);
    // Another host that doesn't resolve is just that.
    const typo = Object.assign(new Error('getaddrinfo ENOTFOUND db.boli.tset'), { code: 'ENOTFOUND', hostname: 'db.boli.tset' });
    expect(explainDbError(typo, { databaseUrl: 'postgres://b:p@db.boli.tset/boli' })).toBe(typo);
  });

  it('a missing CA file is a clear startup error and a preflight ✗ naming the path; every opener uses the same rules', async () => {
    const env = { ...PROD, DATABASE_URL: 'postgres://boli:pw@db.boli.test:5432/boli?sslmode=verify-full&sslrootcert=/app/deploy/db-ca.pem' };
    const problem =
      "DATABASE_URL: can't read the sslrootcert file /app/deploy/db-ca.pem (ENOENT): save your database provider's CA certificate there (docs/GO-LIVE.md step 2), or fix the path";
    expect(() => loadConfig({}, env)).toThrow(ConfigError);
    expect(inspectConfig({}, env).problems).toContain(problem);
    await expect(createDb({ databaseUrl: env.DATABASE_URL, pgliteDir: 'memory://' })).rejects.toThrow(problem);
    const checks = await runPreflight({ env, fetch: offline() });
    expect(section(checks, 'Configuration')).toContain(`fail ${problem}`);
    expect(section(checks, 'Database')).toEqual(['info Not checked: fix the problem listed under Configuration first']);
    expect(preflightExitCode(checks)).toBe(1);
    // The server, migrate.ts, the admin CLI and preflight all open Postgres through createDb, and createDb through pgConnection.
    for (const file of ['app.ts', 'migrate.ts', 'cli/admin.ts', 'cli/preflight.ts']) {
      const src = readFileSync(join(SERVER_ROOT, 'src', file), 'utf8');
      expect(src).toMatch(/createDb\(/);
      expect(src).not.toMatch(/new pg\.(Pool|Client)/);
    }
    const db = readFileSync(join(SERVER_ROOT, 'src', 'db', 'index.ts'), 'utf8');
    expect(db.match(/new pg\.(Pool|Client)\(\{ connectionString: conn\.connectionString, ssl: conn\.ssl/g)).toHaveLength(1);
    expect(db).toMatch(/new pg\.Pool\(\{\s+connectionString: conn\.connectionString,\s+ssl: conn\.ssl,/);
  });
});

// ------------------------------------------------------------------ firstlaunch-1 / deploy-3: Razorpay test-mode money
describe('firstlaunch-1 / deploy-3: the dry run’s Razorpay TEST money can’t go live by accident', () => {
  const LIVE = { RAZORPAY_KEY_ID: 'rzp_live_ABCDEFGH123456', RAZORPAY_KEY_SECRET: 'livesecret0123456789abcd', RAZORPAY_WEBHOOK_SECRET: 'whsec0123456789abcdef' };

  it('each Razorpay top-up records the key mode it was made with (migration 008)', async () => {
    const a = await makeApp({ razorpay: { keyId: 'rzp_test_ABCDEFGH123456', keySecret: 'testsecret', webhookSecret: 'whsec' } });
    try {
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ id: 'order_TEST000001', amount: 500_00 }), { status: 200 }));
      const token = await a.login('9000000003');
      const r = await a.call('POST', '/api/wallet/topups', token, { amountPaise: 500_00 });
      expect(r.status).toBe(200);
      expect((await a.db.query('SELECT key_mode FROM topups WHERE id = $1', [r.body.topupId])).rows[0].key_mode).toBe('test');
      await expect(a.db.query(`UPDATE topups SET key_mode = 'staging' WHERE id = $1`, [r.body.topupId])).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
      await a.close();
    }
  });

  it('live keys on a database holding paid test top-ups: preflight ✗ (deploy.sh stops), the server only warns at boot', async () => {
    const db = await createTestDb();
    await migrate(db);
    try {
      const buyer = uid();
      await db.query(`INSERT INTO users (id, phone, handle) VALUES ($1, '9876522222', 'dryrun_buyer')`, [buyer]);
      const topup = (mode: string | null, status: string) =>
        db.query(`INSERT INTO topups (id, user_id, amount_paise, provider, provider_order_id, status, key_mode) VALUES ($1,$2,50000,'razorpay',$3,$4,$5)`, [
          uid(), buyer, `order_${uid().slice(0, 8)}`, status, mode,
        ]);
      await topup('test', 'paid');
      await topup('test', 'created'); // never paid: not money
      const openDb = async () => ({ ...db, close: async () => undefined });
      const env = { ...PROD, ...LIVE };
      const checks = await runPreflight({ env, fetch: offline(true), openDb });
      expect(section(checks, 'Database')).toContain(`fail ${testMoneyProblem(1)}`);
      expect(testMoneyProblem(1)).toMatch(/point DATABASE_URL at a fresh, empty database \(docs\/GO-LIVE\.md step 6\)/);
      expect(preflightExitCode(checks)).toBe(1);
      // Test keys (the dry run itself) are fine.
      const dry = await runPreflight({ env: { ...env, RAZORPAY_KEY_ID: 'rzp_test_ABCDEFGH123456' }, fetch: offline(true), openDb });
      expect(section(dry, 'Database').some((l) => l.includes('TEST keys'))).toBe(false);
      // Booting with live keys anyway (deploy.sh --skip-preflight): one loud warning, no refusal.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const built = await buildApp(
          { pgliteDir: 'memory://', seedDemo: false, uploadsDir: UPLOADS, razorpay: { keyId: LIVE.RAZORPAY_KEY_ID, keySecret: LIVE.RAZORPAY_KEY_SECRET, webhookSecret: LIVE.RAZORPAY_WEBHOOK_SECRET } },
          { db, startJobs: false },
        );
        await built.close();
        expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('[boot] WARNING: RAZORPAY_KEY_ID is a LIVE key'))).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    } finally {
      await db.close();
    }
  });
});

// ------------------------------------------------------------------ deploy-2 / login-4: ALLOW_PGLITE; runtime-5: config values used at boot
describe('deploy-2 / login-4 / runtime-5: configuration that would lose data or crash-loop the server is refused up front', () => {
  it('a missing DATABASE_URL points at managed Postgres, and ALLOW_PGLITE needs an absolute PGLITE_DIR', () => {
    const noDb = inspectConfig({}, { ...PROD, DATABASE_URL: undefined }).problems;
    expect(noDb).toContain('DATABASE_URL is required in production: a managed Postgres 16 database (docs/GO-LIVE.md step 2)');
    expect(noDb.join(' ')).not.toMatch(/ALLOW_PGLITE/);
    const pglite = (dir?: string) => inspectConfig({}, { ...PROD, DATABASE_URL: undefined, ALLOW_PGLITE: '1', PGLITE_DIR: dir }).problems;
    for (const dir of [undefined, './data/pglite', 'data']) expect(pglite(dir).join(' '), String(dir)).toMatch(/ALLOW_PGLITE=1 needs PGLITE_DIR set to an absolute path/);
    expect(pglite('/var/lib/boli/pglite').join(' ')).not.toMatch(/ALLOW_PGLITE|PGLITE_DIR|DATABASE_URL/);
  });

  it('S3_PUBLIC_URL and S3_ENDPOINT must be absolute URLs, and TRUST_PROXY must compile', () => {
    const S3 = { S3_BUCKET: 'boli-photos', S3_REGION: 'auto', S3_ACCESS_KEY: 'AKID', S3_SECRET_KEY: 'SECRET', S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com' };
    const problems = (extra: Record<string, string>) => inspectConfig({}, { ...PROD, ...S3, ...extra }).problems;
    expect(problems({ S3_PUBLIC_URL: 'photos.boli.in' })).toContain(
      'S3_PUBLIC_URL must be an absolute URL starting with https:// (e.g. https://photos.boli.in), not "photos.boli.in"',
    );
    expect(problems({ S3_PUBLIC_URL: 'https://photos.boli.in' })).toEqual([]);
    expect(problems({ S3_ENDPOINT: 'acct.r2.cloudflarestorage.com' }).join(' ')).toMatch(/^S3_ENDPOINT must be an absolute URL/);
    expect(problems({ TRUST_PROXY: 'caddy' }).join(' ')).toMatch(/^TRUST_PROXY "caddy" is not valid/);
    for (const ok of ['1', 'loopback, linklocal, uniquelocal', '10.0.0.0/8', 'true']) expect(problems({ TRUST_PROXY: ok }), ok).toEqual([]);
  });
});

// ------------------------------------------------------------------ firstlaunch-3: a host alone in the room
describe('firstlaunch-3: a live show with only the host’s Studio connected gets the longer idle limit', () => {
  it('stays live after 31 idle minutes while the host is in the room; ends once nobody is', async () => {
    const rt = await makeRealtime({ rules: { ...loadConfig({ pgliteDir: 'memory://' }).rules, idleLiveShowMinutes: 30 } });
    try {
      // The production wiring (app.ts): viewers leave the host out; presence counts everyone in the room.
      rt.ctx.viewerCount = (id) => rt.realtime.viewerCount(id);
      rt.ctx.roomOccupied = (id) => rt.realtime.roomOccupied(id);
      const sellerId = await rt.userId('diecast_dada');
      const showId = (await rt.db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status IN ('scheduled','live') ORDER BY created_at LIMIT 1`, [sellerId])).rows[0].id as string;
      await goLive(rt.ctx, sellerId, showId).catch(() => undefined);
      const host = await rt.io.connect(await rt.tokenFor('diecast_dada'));
      expect((await host.send('show:join', { showId })).ok).toBe(true);
      const idle31 = async () => {
        await rt.db.query(`UPDATE shows SET status = 'live', started_at = now() - interval '31 minutes' WHERE id = $1`, [showId]);
        await rt.db.query(`UPDATE chat_messages SET created_at = now() - interval '31 minutes' WHERE show_id = $1`, [showId]);
        await rt.db.query(`UPDATE lots SET started_at = NULL, ended_at = NULL WHERE show_id = $1 AND status = 'pending'`, [showId]);
      };
      await idle31();
      expect(rt.realtime.viewerCount(showId)).toBe(0); // the host isn't a viewer...
      expect(rt.realtime.roomOccupied(showId)).toBe(true); // ...but is in the room
      await runJobsOnce(rt.ctx);
      expect((await rt.db.query('SELECT status FROM shows WHERE id = $1', [showId])).rows[0].status).toBe('live');
      host.disconnect();
      expect(rt.realtime.roomOccupied(showId)).toBe(false);
      await idle31();
      await runJobsOnce(rt.ctx);
      expect((await rt.db.query('SELECT status FROM shows WHERE id = $1', [showId])).rows[0].status).toBe('ended');
    } finally {
      await rt.close();
    }
  });
});

// ------------------------------------------------------------------ firstlaunch-6 / firstlaunch-9 / login-5: admin and SMS details
describe('firstlaunch-6 / firstlaunch-9 / login-5: admin overview, the last admin, the DLT text', () => {
  it('firstlaunch-6: the admin overview counts open reports (the Reports tab badge)', async () => {
    const a = await makeApp();
    try {
      const admin = await a.login('9999999999');
      expect((await a.call('GET', '/api/admin/overview', admin)).body.openReports).toBe(0);
      const show = (await a.db.query('SELECT id FROM shows LIMIT 1')).rows[0].id;
      const reporter = await a.userId('rohan_hw');
      for (const status of ['open', 'open', 'reviewed']) {
        await a.db.query(`INSERT INTO reports (id, show_id, reporter_id, reason, status) VALUES ($1,$2,$3,'other',$4)`, [uid(), show, reporter, status]);
      }
      expect((await a.call('GET', '/api/admin/overview', admin)).body.openReports).toBe(2);
    } finally {
      await a.close();
    }
  });

  it('firstlaunch-9: the only admin can’t delete their account (LAST_ADMIN); with a second admin they can', async () => {
    const a = await makeApp();
    try {
      const admin = await a.login('9999999999');
      const refused = await a.call('DELETE', '/api/me', admin, { confirm: 'DELETE' });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('ACCOUNT_BUSY');
      expect(refused.body.reasons).toEqual([
        { code: 'LAST_ADMIN', message: 'You’re the only admin. Make someone else an admin first: on the server, npm run admin -- grant <their phone>.' },
      ]);
      // A banned second admin doesn't count; an active one does.
      await a.db.query(`UPDATE users SET is_admin = TRUE, banned = TRUE WHERE phone = '9000000002'`);
      expect((await a.call('DELETE', '/api/me', admin, { confirm: 'DELETE' })).status).toBe(409);
      await a.db.query(`UPDATE users SET is_admin = TRUE, banned = FALSE WHERE phone = '9000000003'`);
      expect((await a.call('DELETE', '/api/me', admin, { confirm: 'DELETE' })).status).toBe(200);
      expect((await a.db.query(`SELECT is_admin, deleted_at FROM users WHERE phone LIKE 'deleted:%' AND handle LIKE 'deleted_%' AND name = 'Deleted user'`)).rows.length).toBeGreaterThan(0);
    } finally {
      await a.close();
    }
  });

  it('login-5: preflight shows the DLT portal’s text with {#var#}, and says MSG91’s copy uses ##OTP##', async () => {
    expect(DLT_SMS_TEMPLATE).toBe(OTP_SMS_TEMPLATE.replace('##OTP##', '{#var#}'));
    expect(DLT_SMS_TEMPLATE).toBe('{#var#} is your Boli login code. It expires in 5 minutes. Do not share it with anyone.');
    const checks = await runPreflight({ env: PROD, fetch: offline() });
    expect(section(checks, 'SMS login codes')).toContain(
      `info The OTP template registered on the DLT portal must read: ${DLT_SMS_TEMPLATE} (MSG91's own copy of the template writes ##OTP## where the code goes)`,
    );
  });
});

// ------------------------------------------------------------------ fix review dbtls-3: limits survive a session pooler
describe('fix review dbtls-3: the session limits are SET on every connection (a session pooler drops startup parameters)', () => {
  it('the SET statement carries the same limits as the startup parameters', () => {
    expect(SESSION_LIMITS_SQL).toBe('SET statement_timeout = 10000; SET lock_timeout = 5000; SET idle_in_transaction_session_timeout = 15000');
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)('a Postgres connection runs with them (Postgres)', async () => {
    const db = await createDb({ databaseUrl: process.env.TEST_DATABASE_URL, pgliteDir: 'memory://', poolMax: 1 });
    try {
      const { rows } = await db.query(
        `SELECT current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l, current_setting('idle_in_transaction_session_timeout') AS i`,
      );
      expect(rows[0]).toEqual({ s: '10s', l: '5s', i: '15s' });
    } finally {
      await db.close();
    }
  });
});
