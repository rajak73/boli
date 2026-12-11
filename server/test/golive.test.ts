// Go-live kit (G1): the SMS gateway for login codes, the admin CLI, the preflight CLI, robots.txt and sitemap.xml.
// No network anywhere: the SMS transport and the preflight's fetch are injected, and the real HTTP API is injected
// in-process (no ports). The CLI entry points are also run once as real processes (on an embedded database).
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import webpush from 'web-push';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminCli, NO_ACCOUNT_MESSAGE, parseAdminArgs, pgliteInUse, type CliIo } from '../src/cli/admin.ts';
import { formatReport, parsePreflightArgs, PREFLIGHT_TIMEOUT_MS, preflightExitCode, runPreflight, type Check } from '../src/cli/preflight.ts';
import { ConfigError, describeConfig, inspectConfig, loadConfig, POLICIES_UPDATED_AT, SERVER_ROOT } from '../src/config.ts';
import { createDb, createTestDb, listMigrations, migrate, type Db, type TxQueryable } from '../src/db/index.ts';
import { decryptField, otpContext } from '../src/lib/crypto.ts';
import { uid } from '../src/lib/util.ts';
import {
  createSmsSender,
  MSG91_OTP_URL,
  DLT_SMS_TEMPLATE, OTP_SMS_TEMPLATE,
  OTP_TTL_MINUTES,
  SMS_REQUIRED_PROBLEM,
  SMS_TIMEOUT_MS,
  SmsError,
  smsFromEnv,
  TWOFACTOR_API_URL,
  type FetchLike,
  type SmsConfig,
  type SmsHttpRequest,
  type SmsTransport,
} from '../src/services/sms.ts';
import { ROBOTS_DISALLOW, SITEMAP_CACHE_MS, SITEMAP_MAX_SELLERS, SITEMAP_MAX_SHOWS, SITEMAP_PAGES } from '../src/web.ts';
import { makeApp } from './realtime-harness.ts';

type App = Awaited<ReturnType<typeof makeApp>>;

const MSG91: SmsConfig = { provider: 'msg91', authKey: 'MSG91AUTHKEY0123456789', templateId: '64c8f2a1d6fc0567e1234567' };
const TWOFACTOR: SmsConfig = { provider: 'twofactor', apiKey: '3fa85f64-5717-4562-b3fc-2c963f66afa6', template: 'BOLI_LOGIN' };

const UPLOADS = mkdtempSync(join(tmpdir(), 'boli-golive-uploads-'));
/** A complete production environment (API only, local uploads), SMS included. */
const PROD: Record<string, string | undefined> = {
  NODE_ENV: 'production',
  JWT_SECRET: 'f3b0c4a1d2e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b',
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
  DATABASE_URL: 'postgres://boli:pw@db.internal:5432/boli',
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

/** A fake SMS gateway: records every request and answers with `reply` (MSG91 success by default). */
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
    lastCode: () => new URL(calls[calls.length - 1].url).searchParams.get('otp'),
  };
}

/** Everything written to console.log / console.error / console.warn while it runs. */
function captureConsole() {
  const lines: string[] = [];
  const push = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message}\n${a.stack}` : JSON.stringify(a))).join(' '));
  };
  const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')].map((s) => s.mockImplementation(push));
  return { text: () => lines.join('\n'), restore: () => spies.forEach((s) => s.mockRestore()) };
}

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err as SmsError;
  }
  throw new Error('expected a rejection');
};

// ------------------------------------------------------------------ 1. the SMS gateway
describe('SMS gateway for login codes (go-live 1: services/sms.ts)', () => {
  it('sends the code through MSG91 exactly as its OTP API expects', async () => {
    const gw = gateway();
    const sms = createSmsSender(MSG91, { transport: gw.transport })!;
    expect(sms).toMatchObject({ provider: 'msg91', label: 'MSG91' });
    await expect(sms.sendOtp('9876543210', '482913')).resolves.toEqual({ requestId: 'req-1' });
    expect(gw.calls).toHaveLength(1);
    expect(gw.calls[0]).toMatchObject({
      method: 'POST',
      url: `${MSG91_OTP_URL}?template_id=64c8f2a1d6fc0567e1234567&mobile=919876543210&otp=482913`,
      headers: { authkey: 'MSG91AUTHKEY0123456789' },
    });
    expect(MSG91_OTP_URL).toBe('https://control.msg91.com/api/v5/otp');
  });

  it('treats an MSG91 HTTP 200 with type "error" as a failure, and never repeats the code, the key or the number', async () => {
    const gw = gateway();
    gw.answer(() => ({ status: 200, body: { type: 'error', message: 'Template not approved for 919876543210 (otp 482913, authkey MSG91AUTHKEY0123456789)' } }));
    const err = await errorOf(createSmsSender(MSG91, { transport: gw.transport })!.sendOtp('9876543210', '482913'));
    expect(err).toBeInstanceOf(SmsError);
    expect(err).toMatchObject({ provider: 'msg91', status: 200 });
    expect(err.message).toBe('MSG91 did not send the SMS (HTTP 200): Template not approved for ******3210 (otp [redacted], authkey [redacted])');
    // Not JSON, not 2xx: still a failure with the status.
    gw.answer(() => ({ status: 401, body: '<html>Unauthorized</html>' }));
    const denied = await errorOf(createSmsSender(MSG91, { transport: gw.transport })!.sendOtp('9876543210', '482913'));
    expect(denied).toMatchObject({ status: 401 });
    expect(denied.message).toContain('MSG91 did not send the SMS (HTTP 401): <html>Unauthorized</html>');
  });

  it('sends through 2Factor with the +91 number, the code and the optional template; Status "Success" only', async () => {
    const gw = gateway();
    gw.answer(() => ({ status: 200, body: { Status: 'Success', Details: 'session-77' } }));
    const sms = createSmsSender(TWOFACTOR, { transport: gw.transport })!;
    await expect(sms.sendOtp('9876543210', '482913')).resolves.toEqual({ requestId: 'session-77' });
    expect(gw.calls[0]).toMatchObject({ method: 'GET', url: `${TWOFACTOR_API_URL}/3fa85f64-5717-4562-b3fc-2c963f66afa6/SMS/+919876543210/482913/BOLI_LOGIN` });
    expect(TWOFACTOR_API_URL).toBe('https://2factor.in/API/V1');
    await createSmsSender({ provider: 'twofactor', apiKey: 'k3y-1234' }, { transport: gw.transport })!.sendOtp('9876543210', '482913');
    expect(gw.calls[1].url).toBe(`${TWOFACTOR_API_URL}/k3y-1234/SMS/+919876543210/482913`);
    gw.answer(() => ({ status: 200, body: { Status: 'Error', Details: 'Invalid API Key 3fa85f64-5717-4562-b3fc-2c963f66afa6' } }));
    const err = await errorOf(sms.sendOtp('9876543210', '482913'));
    expect(err).toMatchObject({ provider: 'twofactor', status: 200, message: '2Factor did not send the SMS (HTTP 200): Invalid API Key [redacted]' });
  });

  it('gives up after 5 s by default and aborts the request', async () => {
    expect(SMS_TIMEOUT_MS).toBe(5000);
    let signal: AbortSignal | undefined;
    const hang: SmsTransport = (_req, s) => {
      signal = s;
      return new Promise(() => undefined);
    };
    vi.useFakeTimers();
    try {
      let settled = false;
      const p = errorOf(createSmsSender(MSG91, { transport: hang })!.sendOtp('9876543210', '482913')).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const err = await p;
      expect(err).toMatchObject({ provider: 'msg91', status: 0, message: 'MSG91 did not answer within 5 s' });
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a network failure by its code, never by its message (which may quote the URL with the code in it)', async () => {
    const boom: SmsTransport = async (req) => {
      throw Object.assign(new TypeError(`fetch failed for ${req.url}`), { cause: { code: 'ENOTFOUND' } });
    };
    const err = await errorOf(createSmsSender(TWOFACTOR, { transport: boom })!.sendOtp('9876543210', '482913'));
    expect(err).toMatchObject({ status: 0, message: '2Factor could not be reached (ENOTFOUND)' });
    // Nothing is sent for input that isn't a mobile number and a 6-digit code.
    const gw = gateway();
    const sms = createSmsSender(MSG91, { transport: gw.transport })!;
    await expect(sms.sendOtp('12345', '482913')).rejects.toBeInstanceOf(SmsError);
    await expect(sms.sendOtp('9876543210', '4829')).rejects.toBeInstanceOf(SmsError);
    expect(gw.calls).toHaveLength(0);
  });

  it('uses fetch by default, with the abort signal', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ type: 'success', request_id: 'f-1' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(createSmsSender(MSG91)!.sendOtp('9876543210', '482913')).resolves.toEqual({ requestId: 'f-1' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('control.msg91.com');
    expect(init).toMatchObject({ method: 'POST', headers: { authkey: 'MSG91AUTHKEY0123456789' } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps the DLT template text and the stored expiry in step', () => {
    expect(OTP_TTL_MINUTES).toBe(5);
    expect(OTP_SMS_TEMPLATE).toBe('##OTP## is your Boli login code. It expires in 5 minutes. Do not share it with anyone.');
  });
});

// ------------------------------------------------------------------ 1. configuration
describe('SMS configuration (go-live 1)', () => {
  it('reads SMS_PROVIDER and the provider keys, and refuses incomplete or unknown providers in any mode', () => {
    expect(smsFromEnv({})).toEqual({ problems: [] });
    expect(smsFromEnv({ SMS_PROVIDER: ' MSG91 ', MSG91_AUTH_KEY: ' key-1 ', MSG91_OTP_TEMPLATE_ID: 'tpl-1' })).toEqual({
      sms: { provider: 'msg91', authKey: 'key-1', templateId: 'tpl-1' },
      problems: [],
    });
    expect(smsFromEnv({ SMS_PROVIDER: 'twofactor', TWOFACTOR_API_KEY: 'k-1' }).sms).toEqual({ provider: 'twofactor', apiKey: 'k-1' });
    expect(smsFromEnv({ SMS_PROVIDER: 'twofactor', TWOFACTOR_API_KEY: 'k-1', TWOFACTOR_OTP_TEMPLATE: 'BOLI' }).sms).toEqual({
      provider: 'twofactor', apiKey: 'k-1', template: 'BOLI',
    });
    expect(smsFromEnv({ SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'k' }).problems.join()).toMatch(/^SMS_PROVIDER=msg91 needs MSG91_OTP_TEMPLATE_ID/);
    expect(smsFromEnv({ SMS_PROVIDER: 'msg91' }).problems.join()).toMatch(/needs MSG91_AUTH_KEY and MSG91_OTP_TEMPLATE_ID/);
    expect(smsFromEnv({ SMS_PROVIDER: 'twofactor' }).problems).toEqual(['SMS_PROVIDER=twofactor needs TWOFACTOR_API_KEY (2Factor.in dashboard)']);
    expect(smsFromEnv({ SMS_PROVIDER: 'twofactor', TWOFACTOR_API_KEY: 'abc def' }).problems.join()).toMatch(/TWOFACTOR_API_KEY has a space/);
    expect(smsFromEnv({ SMS_PROVIDER: 'textlocal' }).problems).toEqual(['SMS_PROVIDER must be msg91 or twofactor (it is "textlocal")']);
    expect(() => loadConfig({}, { NODE_ENV: 'development', SMS_PROVIDER: 'msg91' })).toThrow(ConfigError);
  });

  it('requires a provider in production (with every other problem, all at once), never in dev mode', () => {
    expect(inspectConfig({}, PROD).problems).toEqual([]);
    expect(loadConfig({}, PROD).sms).toEqual(MSG91);
    expect(inspectConfig({}, { ...PROD, SMS_PROVIDER: undefined }).problems).toEqual([SMS_REQUIRED_PROBLEM]);
    expect(SMS_REQUIRED_PROBLEM).toMatch(/^SMS_PROVIDER is required in production/);
    const bare = inspectConfig({}, { NODE_ENV: 'production' }).problems;
    expect(bare).toContain(SMS_REQUIRED_PROBLEM);
    expect(bare).toContain('JWT_SECRET is required: openssl rand -hex 32');
    try {
      loadConfig({}, { NODE_ENV: 'production' });
      throw new Error('expected a ConfigError');
    } catch (err) {
      expect((err as ConfigError).problems).toEqual(bare);
    }
    expect(loadConfig({}, { NODE_ENV: 'development' }).sms).toBeUndefined();
    expect(loadConfig({}, { NODE_ENV: 'test' }).sms).toBeUndefined();
  });

  it('names the gateway in the boot summary, never a key', () => {
    const lines = describeConfig(loadConfig({}, PROD));
    expect(lines).toContain('SMS      : MSG91 (OTP template 64c8f2a1d6fc0567e1234567)');
    expect(lines.join('\n')).not.toContain(PROD.MSG91_AUTH_KEY);
    expect(describeConfig(loadConfig({}, { NODE_ENV: 'development' }))).toContain('SMS      : off (dev mode: fixed OTP, no texts)');
  });
});

// ------------------------------------------------------------------ 1. the login API
describe('login codes by SMS through the API (go-live 1: routes/auth.ts)', () => {
  let a: App;
  const gw = gateway();
  beforeAll(async () => {
    a = await makeApp({ devOtp: undefined, rateLimit: true, sms: MSG91 }, { smsTransport: gw.transport });
  });
  afterAll(async () => {
    await a?.close();
  });
  const request = (phone: string, ip = '203.0.113.50') => a.call('POST', '/api/auth/otp/request', null, { phone }, { remoteAddress: ip });

  it('texts the stored code once, keeps it out of the answer and the logs, and the texted code logs in', async () => {
    const logs = captureConsole();
    let r: Awaited<ReturnType<typeof request>>;
    try {
      r = await request('+91 98111 22233');
    } finally {
      logs.restore();
    }
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(gw.calls).toHaveLength(1);
    const code = gw.lastCode()!;
    expect(code).toMatch(/^\d{6}$/);
    expect(new URL(gw.calls[0].url).searchParams.get('mobile')).toBe('919811122233');
    const { rows } = await a.db.query(
      `SELECT code, (expires_at > now() + interval '4 minutes' AND expires_at <= now() + interval '5 minutes') AS five_minutes
       FROM otp_codes WHERE phone = $1`,
      ['9811122233'],
    );
    // Stored sealed with DATA_ENCRYPTION_KEY and bound to the phone, never as the plain code.
    expect(rows[0].five_minutes).toBe(true);
    expect(rows[0].code).not.toContain(code);
    expect(rows[0].code).toMatch(/^v1\./);
    expect(decryptField(a.ctx.config.dataEncryptionKey, rows[0].code, otpContext('9811122233'))).toBe(code);
    expect(r.text).not.toContain(code);
    expect(logs.text()).not.toContain(code);
    const v = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9811122233', code }, { remoteAddress: '203.0.113.50' });
    expect(v.status).toBe(200);
    expect(typeof v.body.token).toBe('string');
  });

  it('a repeat request texts the code that is still live (a resend keeps it and its attempts)', async () => {
    const phone = '9811122244';
    await a.db.query(`INSERT INTO otp_codes (phone, code, expires_at, attempts) VALUES ($1, '135790', now() + interval '2 minutes', 1)`, [phone]);
    expect((await request(phone)).status).toBe(200);
    expect(gw.lastCode()).toBe('135790');
    const { rows } = await a.db.query(`SELECT attempts, expires_at > now() + interval '4 minutes' AS renewed FROM otp_codes WHERE phone = $1`, [phone]);
    expect(rows[0]).toEqual({ attempts: 1, renewed: true });
  });

  it('a resend only re-sends a code younger than its TTL: an older one is replaced, keeping its attempts', async () => {
    const phone = '9811122288';
    await a.db.query(
      `INSERT INTO otp_codes (phone, code, expires_at, attempts, issued_at) VALUES ($1, '246802', now() + interval '1 minute', 2, now() - interval '6 minutes')`,
      [phone],
    );
    expect((await request(phone)).status).toBe(200);
    const texted = gw.lastCode()!;
    expect(texted).toMatch(/^\d{6}$/);
    expect(texted).not.toBe('246802');
    const { rows } = await a.db.query(
      `SELECT code, attempts, issued_at > now() - interval '1 minute' AS reissued, expires_at > now() + interval '4 minutes' AS renewed FROM otp_codes WHERE phone = $1`,
      [phone],
    );
    expect(rows[0]).toMatchObject({ attempts: 2, reissued: true, renewed: true });
    expect(decryptField(a.ctx.config.dataEncryptionKey, rows[0].code, otpContext(phone))).toBe(texted);
    // The replaced code no longer logs in; the new one does.
    const old = await a.call('POST', '/api/auth/otp/verify', null, { phone, code: '246802' }, { remoteAddress: '203.0.113.50' });
    expect(old.body.code).toBe('OTP_WRONG');
    const ok = await a.call('POST', '/api/auth/otp/verify', null, { phone, code: texted }, { remoteAddress: '203.0.113.50' });
    expect(ok.status).toBe(200);
  });

  it('answers 502 SMS_FAILED when the gateway refuses, logging the provider and status but never the code', async () => {
    const phone = '9811122255';
    gw.answer(() => ({ status: 200, body: { type: 'error', message: 'Template ID is not approved' } }));
    const logs = captureConsole();
    let r: Awaited<ReturnType<typeof request>>;
    try {
      r = await request(phone);
    } finally {
      logs.restore();
      gw.reset();
    }
    expect(r.status).toBe(502);
    expect(r.body).toEqual({ code: 'SMS_FAILED', error: "We couldn't send the code. Try again in a minute.", retryAfterSeconds: 30 });
    const code = gw.lastCode()!;
    const log = logs.text();
    expect(log).toContain('"during":"otp sms"');
    expect(log).toContain('"provider":"msg91"');
    expect(log).toContain('"status":200');
    expect(log).toContain('Template ID is not approved');
    expect(log).toContain('******2255');
    expect(log).not.toContain(code);
    expect(log).not.toContain(phone);
    expect(log).not.toContain(PROD.MSG91_AUTH_KEY);
    expect(r.text).not.toContain(code);
    // The code stays (a slow text may still arrive; the retry resends the same code), behind the usual cooldown.
    const kept = (await a.db.query('SELECT code FROM otp_codes WHERE phone = $1', [phone])).rows[0].code;
    expect(decryptField(a.ctx.config.dataEncryptionKey, kept, otpContext(phone))).toBe(code);
    expect((await request(phone)).status).toBe(429);
  });

  it('a timeout or network failure is SMS_FAILED too', async () => {
    gw.answer(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    });
    const logs = captureConsole();
    let r: Awaited<ReturnType<typeof request>>;
    try {
      r = await request('9811122266');
    } finally {
      logs.restore();
      gw.reset();
    }
    expect(r.status).toBe(502);
    expect(r.body.code).toBe('SMS_FAILED');
    expect(logs.text()).toContain('MSG91 could not be reached (ECONNRESET)');
  });

  it('never texts in dev mode (the fixed code)', async () => {
    const dev = gateway();
    const d = await makeApp({ sms: MSG91 }, { smsTransport: dev.transport });
    const logs = captureConsole();
    try {
      const r = await d.call('POST', '/api/auth/otp/request', null, { phone: '9811122277' });
      expect(r.status).toBe(200);
      expect(r.body.devHint).toBe('Dev mode: use 123456');
      expect(dev.calls).toHaveLength(0);
    } finally {
      logs.restore();
      await d.close();
    }
  });
});

// ------------------------------------------------------------------ 2. admin CLI
describe('admin CLI (go-live 2: npm run admin -w server -- grant|revoke|list)', () => {
  let db: Db;
  let n = 0;
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l) };
    const code = await adminCli(db, args, io);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const addUser = async (phone: string, handle: string, extra: { banned?: boolean; deleted?: boolean } = {}) => {
    const id = uid();
    n += 1;
    await db.query(`INSERT INTO users (id, phone, handle, name, banned, deleted_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
      id, phone, handle, `User ${n}`, extra.banned ?? false, extra.deleted ? new Date() : null,
    ]);
    return id;
  };
  const isAdmin = async (id: string) => (await db.query('SELECT is_admin FROM users WHERE id = $1', [id])).rows[0].is_admin as boolean;
  const audits = async (id: string) =>
    (await db.query(`SELECT actor_id, action, target_type, details FROM admin_actions WHERE target_id = $1 ORDER BY created_at, id`, [id])).rows;

  beforeAll(async () => {
    db = await createTestDb();
    await migrate(db);
  });
  afterAll(async () => {
    await db?.close();
  });

  it('says so when there are no admins yet (exit 0)', async () => {
    const r = await run('list');
    expect(r.code).toBe(0);
    expect(r.out).toBe('No admins yet. Log in once on the site, then: npm run admin -w server -- grant <your phone>');
  });

  it('refuses a phone with no account, with the message from the spec', async () => {
    expect(await run('grant', '9876500001')).toEqual({ code: 1, out: '', err: NO_ACCOUNT_MESSAGE });
    expect(NO_ACCOUNT_MESSAGE).toBe('No account with that phone yet: log in once on the site, then run this again');
    expect((await run('revoke', '9876500001')).err).toBe(NO_ACCOUNT_MESSAGE);
  });

  it('grants admin to an existing account, in any phone format, and audits it with actor "cli"', async () => {
    const id = await addUser('9876500002', 'meera_r');
    const r = await run('grant', '+91', '98765', '00002'); // npm run admin -- grant +91 98765 00002 (unquoted)
    expect(r.code).toBe(0);
    expect(r.out).toBe('✓ @meera_r (User 1), +91 98765 00002 is now an admin. Reload the site and open Me → Admin console.');
    expect(await isAdmin(id)).toBe(true);
    const rows = await audits(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: 'cli', action: 'user.admin_grant', target_type: 'user' });
    expect(rows[0].details).toMatchObject({ handle: 'meera_r', via: 'cli' });
    // Again, in other formats: nothing to do, no second audit row.
    for (const phone of ['09876500002', '+91 98765 00002', '9876500002']) {
      const again = await run('grant', phone);
      expect(again.code).toBe(0);
      expect(again.out).toMatch(/is already an admin\. Nothing changed\.$/);
    }
    expect(await audits(id)).toHaveLength(1);
  });

  it('refuses to revoke the last admin, and revokes (audited) once another admin exists', async () => {
    const meera = (await db.query(`SELECT id FROM users WHERE phone = '9876500002'`)).rows[0].id as string;
    const last = await run('revoke', '9876500002');
    expect(last.code).toBe(1);
    expect(last.err).toMatch(/is the last admin\. Grant admin to someone else first, then revoke this one\.$/);
    expect(await isAdmin(meera)).toBe(true);

    const ravi = await addUser('9876500003', 'ravi_k');
    expect((await run('grant', '9876500003')).code).toBe(0);
    const r = await run('revoke', '98765 00002');
    expect(r).toMatchObject({ code: 0, out: '✓ @meera_r (User 1), +91 98765 00002 is no longer an admin.' });
    expect(await isAdmin(meera)).toBe(false);
    expect((await audits(meera)).map((x) => [x.actor_id, x.action])).toEqual([['cli', 'user.admin_grant'], ['cli', 'user.admin_revoke']]);
    // Ravi is the last one now; meera is no admin (nothing to do).
    expect((await run('revoke', '9876500003')).code).toBe(1);
    expect(await isAdmin(ravi)).toBe(true);
    expect(await run('revoke', '9876500002')).toMatchObject({ code: 0, out: '@meera_r (User 1), +91 98765 00002 is not an admin. Nothing changed.' });
  });

  it('lists the admins', async () => {
    const r = await run('list');
    expect(r.code).toBe(0);
    expect(r.out.split('\n')[0]).toBe('1 admin:');
    expect(r.out).toMatch(/^ {2}\+91 98765 00003 {2}@ravi_k {2}User \d+ {2}\(admin since \d{4}-\d{2}-\d{2}\)$/m);
  });

  it('two revokes at once can never remove the last admin', async () => {
    await addUser('9876500004', 'asha_p');
    expect((await run('grant', '9876500004')).code).toBe(0);
    const results = await Promise.all([run('revoke', '9876500003'), run('revoke', '9876500004')]);
    expect(results.map((x) => x.code).sort()).toEqual([0, 1]);
    expect((await db.query('SELECT COUNT(*)::int AS n FROM users WHERE is_admin')).rows[0].n).toBe(1);
  });

  it('refuses banned accounts, and deleted accounts count as no account', async () => {
    await addUser('9876500005', 'banned_b', { banned: true });
    const banned = await run('grant', '9876500005');
    expect(banned.code).toBe(1);
    expect(banned.err).toMatch(/is banned\. Unban the account first/);
    await addUser('9876500006', 'gone_g', { deleted: true });
    expect(await run('grant', '9876500006')).toMatchObject({ code: 1, err: NO_ACCOUNT_MESSAGE });
  });

  it('prints the usage for a missing, unknown or incomplete command (exit 2) and for help (exit 0)', async () => {
    for (const args of [[], ['promote', '9876500002'], ['grant'], ['grant', '12345'], ['list', 'extra']]) {
      const r = await run(...args);
      expect(r.code).toBe(2);
      expect(r.err).toContain('Usage:');
    }
    for (const h of ['help', '--help', '-h']) expect(await run(h)).toMatchObject({ code: 0, out: expect.stringContaining('Usage:') });
    expect(parseAdminArgs(['grant', '+91 98765-43210'])).toEqual({ command: 'grant', phone: '9876543210' });
  });

  it('explains a database that has no tables yet', async () => {
    const empty = await createTestDb();
    try {
      const err: string[] = [];
      const code = await adminCli(empty, ['list'], { out: () => undefined, err: (l) => err.push(l) });
      expect(code).toBe(1);
      expect(err.join()).toMatch(/The database has no Boli tables yet/);
    } finally {
      await empty.close();
    }
  });
});

// ------------------------------------------------------------------ 3. preflight CLI
describe('preflight CLI (go-live 3: npm run preflight -w server)', () => {
  type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;
  /** A fake internet: one handler per host, everything else is "not found". Records every call. */
  const net = (routes: Record<string, Route> = {}) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      const route = routes[new URL(url).host];
      if (!route) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
      return route(new URL(url), init);
    };
    return { calls, fetch };
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const s3Error = (status: number, code: string, message = '', headers: Record<string, string> = {}) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`, { status, headers });
  const happyRoutes = (): Record<string, Route> => ({
    'api.razorpay.com': () => json(200, { entity: 'collection', count: 0, items: [] }),
    'boli-x.livekit.cloud': () => json(200, { rooms: [{ name: 'show-1' }] }),
    'boli-uploads.s3.ap-south-1.amazonaws.com': () => new Response('<ListBucketResult></ListBucketResult>', { status: 200 }),
    'control.msg91.com': () => json(200, { type: 'success', request_id: 'r-42' }),
    // Round 6: a working secret with the preflight's dummy answer gets "invalid-input-response".
    'challenges.cloudflare.com': () => json(200, { success: false, 'error-codes': ['invalid-input-response'] }),
  });

  const vapid = webpush.generateVAPIDKeys();
  const other = webpush.generateVAPIDKeys();
  /** Everything set up. */
  const FULL: Record<string, string | undefined> = {
    ...PROD,
    UPLOADS_DIR: undefined,
    RAZORPAY_KEY_ID: 'rzp_live_ABCDEF123456',
    RAZORPAY_KEY_SECRET: 'rzp-secret',
    RAZORPAY_WEBHOOK_SECRET: 'whsec',
    LIVEKIT_URL: 'wss://boli-x.livekit.cloud',
    LIVEKIT_API_KEY: 'APIabc123',
    LIVEKIT_API_SECRET: 's'.repeat(40),
    S3_BUCKET: 'boli-uploads',
    S3_REGION: 'ap-south-1',
    S3_ACCESS_KEY: 'AKIAEXAMPLE',
    S3_SECRET_KEY: 'example/secret',
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: 'mailto:ops@boli.in',
    TURNSTILE_SITE_KEY: '0x4AAAAAAAboliSiteKey',
    TURNSTILE_SECRET_KEY: '0x4AAAAAAAboliSecretKey',
  };

  let migrated: Db;
  beforeAll(async () => {
    migrated = await createTestDb();
    await migrate(migrated);
    await migrated.query(`INSERT INTO users (id, phone, handle, is_admin) VALUES ($1, '9876511111', 'founder_f', TRUE)`, [uid()]);
  });
  afterAll(async () => {
    await migrated?.close();
  });

  /** The migrated test database behind a statement recorder (preflight's close is a no-op: the test owns it). */
  const recorded = (db: Db) => {
    const sql: string[] = [];
    const wrapped: Db = {
      ...db,
      query: (text, params) => {
        sql.push(text);
        return db.query(text, params);
      },
      tx: (fn) =>
        db.tx((q: TxQueryable) =>
          fn({
            query: (text, params) => {
              sql.push(text);
              return q.query(text, params);
            },
            exec: (text, o) => {
              sql.push(text);
              return q.exec(text, o);
            },
          }),
        ),
      exec: (text) => {
        sql.push(text);
        return db.exec(text);
      },
      close: async () => undefined,
    };
    return { sql, open: async () => wrapped };
  };
  const by = (checks: Check[], status: Check['status']) => checks.filter((c) => c.status === status).map((c) => c.text);
  const section = (checks: Check[], name: string) => checks.filter((c) => c.section === name).map((c) => `${c.status} ${c.text}`);

  it('passes a complete production setup: all ✓, one read-only call per service, nothing written', async () => {
    const internet = net(happyRoutes());
    const rec = recorded(migrated);
    const checks = await runPreflight({ env: FULL, fetch: internet.fetch, openDb: rec.open });
    expect(by(checks, 'fail')).toEqual([]);
    expect(by(checks, 'warn')).toEqual([]);
    expect(preflightExitCode(checks)).toBe(0);
    const ok = by(checks, 'ok');
    expect(ok).toEqual(
      expect.arrayContaining([
        'Production mode (NODE_ENV=production)',
        'No configuration problems: the server will boot with these settings',
        'Site address https://boli.in',
        `Schema up to date (${listMigrations().length} migrations applied)`,
        '1 admin account',
        'MSG91 (OTP template 64c8f2a1d6fc0567e1234567) is configured',
        'Keys accepted by Razorpay (live mode)',
        'boli-x.livekit.cloud: keys accepted (1 room open now)',
        'Bucket boli-uploads at s3.ap-south-1.amazonaws.com reachable with these keys (a listing of 1 object)',
        'Keys valid: a matching P-256 pair (contact mailto:ops@boli.in)',
        'Login challenge (Cloudflare Turnstile) is on, and Cloudflare accepts TURNSTILE_SECRET_KEY',
      ]),
    );
    expect(ok.some((t) => /^Reachable: PostgreSQL \d+/.test(t))).toBe(true);
    expect(by(checks, 'info')).toContain('No test SMS sent: add --sms-to <your phone> to text one real code');
    // login-5: the DLT portal's text has {#var#} where the code goes; MSG91's copy has ##OTP##.
    expect(by(checks, 'info')).toContain(
      `The OTP template registered on the DLT portal must read: ${DLT_SMS_TEMPLATE} (MSG91's own copy of the template writes ##OTP## where the code goes)`,
    );

    // Read-only: a READ ONLY transaction and SELECTs, nothing else.
    expect(rec.sql[0]).toBe('SET TRANSACTION READ ONLY');
    for (const s of rec.sql.slice(1)) expect(s.trim()).toMatch(/^SELECT\b/);

    // One call per service, none to the SMS gateway without --sms-to.
    expect(internet.calls.map((c) => `${c.init.method} ${new URL(c.url).host}`).sort()).toEqual([
      'GET api.razorpay.com',
      'GET boli-uploads.s3.ap-south-1.amazonaws.com',
      'POST boli-x.livekit.cloud',
      'POST challenges.cloudflare.com',
    ]);
    const call = (host: string) => internet.calls.find((c) => new URL(c.url).host === host)!;
    const headers = (host: string) => call(host).init.headers as Record<string, string>;
    expect(call('api.razorpay.com').url).toBe('https://api.razorpay.com/v1/payments?count=1');
    expect(headers('api.razorpay.com').authorization).toBe(`Basic ${Buffer.from('rzp_live_ABCDEF123456:rzp-secret').toString('base64')}`);
    expect(call('boli-x.livekit.cloud').url).toBe('https://boli-x.livekit.cloud/twirp/livekit.RoomService/ListRooms');
    const jwt = headers('boli-x.livekit.cloud').authorization.replace(/^Bearer /, '');
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    expect(claims).toMatchObject({ iss: 'APIabc123', video: { roomList: true } });
    expect(claims.video.roomJoin).toBeUndefined();
    expect(call('boli-uploads.s3.ap-south-1.amazonaws.com').url).toBe('https://boli-uploads.s3.ap-south-1.amazonaws.com/?list-type=2&max-keys=1&prefix=uploads%2F');
    expect(headers('boli-uploads.s3.ap-south-1.amazonaws.com').authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/ap-south-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    for (const c of internet.calls) expect(c.init.signal).toBeInstanceOf(AbortSignal);
    expect(formatReport(checks).split('\n').at(-1)).toBe('✓ Nothing blocks going live.');
  });

  it('checks the login challenge secret with Cloudflare: a refused one is ✗, no answer is ⚠, unset is ⚠ (round 6)', async () => {
    const run = async (env: Record<string, string | undefined>, cloudflare?: Route) => {
      const internet = net({ ...happyRoutes(), ...(cloudflare ? { 'challenges.cloudflare.com': cloudflare } : {}) });
      return { checks: await runPreflight({ env, fetch: internet.fetch, openDb: recorded(migrated).open }), internet };
    };
    const ok = await run(FULL);
    const sent = ok.internet.calls.find((c) => new URL(c.url).host === 'challenges.cloudflare.com')!;
    expect(sent.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(Object.fromEntries(new URLSearchParams(String(sent.init.body)))).toEqual({ secret: '0x4AAAAAAAboliSecretKey', response: 'boli-preflight-check' });

    const refused = await run(FULL, () => json(200, { success: false, 'error-codes': ['invalid-input-secret'] }));
    expect(by(refused.checks, 'fail')).toEqual(['Cloudflare refused TURNSTILE_SECRET_KEY: copy the secret key again from Cloudflare → Turnstile → your widget']);
    expect(preflightExitCode(refused.checks)).toBe(1);

    // A secret that accepts a made-up answer: Cloudflare's always-pass test key (fix review).
    const anything = await run(FULL, () => json(200, { success: true }));
    expect(by(anything.checks, 'fail')).toEqual(["TURNSTILE_SECRET_KEY accepts any answer (a Cloudflare test key?): use your widget's real secret key"]);

    const down = await run(FULL, () => json(503, {}));
    expect(by(down.checks, 'fail')).toEqual([]);
    expect(by(down.checks, 'warn')).toEqual(["Couldn't reach Cloudflare to check TURNSTILE_SECRET_KEY (HTTP 503). Logins still work while it's unreachable"]);

    const unset = await run({ ...FULL, TURNSTILE_SITE_KEY: undefined, TURNSTILE_SECRET_KEY: undefined });
    expect(by(unset.checks, 'warn')).toEqual([
      "No login challenge: someone on many networks could use up a phone's hourly login codes and lock its owner out for an hour. " +
        'Free fix: TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY from Cloudflare → Turnstile (docs/GO-LIVE.md step 2)',
    ]);
    expect(preflightExitCode(unset.checks)).toBe(0);
    expect(unset.internet.calls.some((c) => new URL(c.url).host === 'challenges.cloudflare.com')).toBe(false);
  });

  it('passes the container CI setup: a new database and no optional integrations are ⚠ notes, exit 0', async () => {
    const fresh = await createTestDb(); // not migrated; preflight closes it
    const internet = net();
    const checks = await runPreflight({ env: { ...PROD, PUBLIC_URL: 'http://localhost:8080' }, fetch: internet.fetch, openDb: async () => fresh });
    expect(by(checks, 'fail')).toEqual([]);
    expect(preflightExitCode(checks)).toBe(0);
    expect(internet.calls).toEqual([]);
    const warns = by(checks, 'warn');
    expect(warns).toEqual(
      expect.arrayContaining([
        `New database: all ${listMigrations().length} migrations are pending. The server applies them when it starts (or run npm run migrate -w server)`,
        'No accounts yet: after the first start, log in once on the site, then run npm run admin -w server -- grant <your phone>',
        'Not set up yet: wallet top-ups stay off until RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET are set',
        'Not set up yet: shows have no video until LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are set',
        `Images go to the local disk at ${UPLOADS} (writable): keep it on a persistent volume with backups (S3 or Cloudflare R2 is recommended)`,
        expect.stringMatching(/^Not set up yet: no browser notifications/),
        expect.stringMatching(/^PUBLIC_URL is http:\/\/localhost:8080: fine for a test/),
      ]),
    );
    const report = formatReport(checks);
    expect(report.split('\n').at(-1)).toMatch(/^✓ Nothing blocks going live\. \d+ notes \(⚠\) above are worth a look\.$/);
    for (const symbol of ['✓', '⚠', '·']) expect(report).toContain(`  ${symbol} `);
  });

  it('lists every configuration problem at once, and still checks what is configured', async () => {
    const env = {
      NODE_ENV: 'production',
      RAZORPAY_KEY_ID: 'rzp_test_ABC',
      RAZORPAY_KEY_SECRET: 'secret',
      LIVEKIT_URL: 'ws://localhost:7880',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'secret',
    };
    const { problems } = inspectConfig({}, env);
    expect(problems.length).toBeGreaterThanOrEqual(9);
    expect(problems).toContain(SMS_REQUIRED_PROBLEM);
    const internet = net(happyRoutes());
    const checks = await runPreflight({ env, fetch: internet.fetch });
    const fails = by(checks, 'fail');
    for (const p of problems) expect(fails).toContain(p);
    // Razorpay's keys are still tried (and they are test keys)...
    expect(by(checks, 'ok')).toContain('Keys accepted by Razorpay (test mode)');
    expect(by(checks, 'warn')).toContain('These are TEST keys: no real money moves. Switch to live keys (rzp_live_...) before the public launch');
    // ...LiveKit's dev values are malformed for production, and nothing configured is looked at twice.
    expect(fails).toEqual(
      expect.arrayContaining([
        'LIVEKIT_URL must start with wss:// (browsers block ws:// from an https page)',
        "LIVEKIT_URL points at this machine: viewers' phones can't reach it",
        'LIVEKIT_API_SECRET is shorter than 32 characters: copy the whole secret',
      ]),
    );
    expect(section(checks, 'Database')).toEqual(['info Not checked: fix the problem listed under Configuration first']);
    expect(section(checks, 'SMS login codes')).toEqual(['info Not checked: fix the problem listed under Configuration first']);
    expect(internet.calls.map((c) => new URL(c.url).host)).toEqual(['api.razorpay.com']);
    expect(preflightExitCode(checks)).toBe(1);
    expect(formatReport(checks).split('\n').at(-1)).toMatch(/^✗ \d+ problems to fix before going live\./);
  });

  it('fails rejected or malformed keys of an integration that is set up', async () => {
    const rec = recorded(migrated);
    const routes = happyRoutes();
    routes['api.razorpay.com'] = () => json(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'The api key provided is invalid' } });
    routes['boli-x.livekit.cloud'] = () => new Response('unauthorized', { status: 401 });
    routes['boli-uploads.s3.ap-south-1.amazonaws.com'] = () => s3Error(403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match');
    const checks = await runPreflight({
      env: { ...FULL, VAPID_PUBLIC_KEY: other.publicKey },
      fetch: net(routes).fetch,
      openDb: rec.open,
    });
    expect(by(checks, 'fail')).toEqual([
      'Razorpay rejected the keys (401: The api key provided is invalid): check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (whole, and from the same mode)',
      'LiveKit rejected LIVEKIT_API_KEY / LIVEKIT_API_SECRET (401): copy both again from the same project',
      'S3_SECRET_KEY does not match S3_ACCESS_KEY (SignatureDoesNotMatch)',
      'VAPID_PUBLIC_KEY does not belong to VAPID_PRIVATE_KEY: copy both from the same npx web-push generate-vapid-keys run',
    ]);
    expect(preflightExitCode(checks)).toBe(1);
  });

  it('explains each S3 answer (a key limited to objects is a ⚠, not a ✗)', async () => {
    const rec = recorded(migrated);
    const storage = async (answer: Route, env: Record<string, string | undefined> = FULL) => {
      const routes = happyRoutes();
      routes['boli-uploads.s3.ap-south-1.amazonaws.com'] = answer;
      routes['acc.r2.cloudflarestorage.com'] = answer;
      return section(await runPreflight({ env, fetch: net(routes).fetch, openDb: rec.open }), 'Image storage');
    };
    expect((await storage(() => s3Error(403, 'AccessDenied')))[0]).toBe(
      'warn The keys work but may not list boli-uploads at s3.ap-south-1.amazonaws.com (AccessDenied). Fine if they may only read and write objects: upload a photo after deploying to confirm',
    );
    expect((await storage(() => s3Error(403, 'InvalidAccessKeyId')))[0]).toBe('fail s3.ap-south-1.amazonaws.com does not know S3_ACCESS_KEY (InvalidAccessKeyId)');
    expect((await storage(() => s3Error(404, 'NoSuchBucket')))[0]).toBe(
      'fail There is no bucket boli-uploads at s3.ap-south-1.amazonaws.com (NoSuchBucket): check S3_BUCKET and S3_ENDPOINT',
    );
    expect((await storage(() => s3Error(301, 'PermanentRedirect', 'use the right endpoint', { 'x-amz-bucket-region': 'us-east-1' })))[0]).toBe(
      'fail Wrong S3_REGION or S3_ENDPOINT for boli-uploads (PermanentRedirect: the bucket is in us-east-1)',
    );
    // Cloudflare R2: path-style addressing, region "auto".
    const r2 = { ...FULL, S3_REGION: 'auto', S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com', S3_PUBLIC_URL: 'https://img.boli.in' };
    let r2Url = '';
    const r2Lines = await storage((url) => {
      r2Url = url.toString();
      return new Response('<ListBucketResult/>', { status: 200 });
    }, r2);
    expect(r2Lines).toEqual(['ok Bucket boli-uploads at acc.r2.cloudflarestorage.com reachable with these keys (a listing of 1 object)']);
    expect(r2Url).toBe('https://acc.r2.cloudflarestorage.com/boli-uploads?list-type=2&max-keys=1&prefix=uploads%2F');
  });

  it('checks the uploads folder without writing to it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boli-golive-ro-'));
    const rec = recorded(migrated);
    const disk = async (uploads: string) => section(await runPreflight({ env: { ...PROD, UPLOADS_DIR: uploads }, fetch: net().fetch, openDb: rec.open }), 'Image storage');
    expect((await disk(join(dir, 'new', 'uploads')))[0]).toMatch(/^warn Images go to the local disk at .*, which the server creates when it starts/);
    if (process.getuid?.() !== 0) {
      chmodSync(dir, 0o555);
      try {
        expect(await disk(dir)).toEqual([`fail UPLOADS_DIR ${dir} is not writable by this user: uploads would fail`]);
        expect((await disk(join(dir, 'uploads')))[0]).toMatch(/^fail UPLOADS_DIR .* does not exist and can't be created/);
      } finally {
        chmodSync(dir, 0o755);
      }
    }
  });

  it('fails a web push private key that is not a P-256 key', async () => {
    const zero = Buffer.alloc(32).toString('base64url');
    const checks = await runPreflight({ env: { ...PROD, VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: zero }, fetch: net().fetch, openDb: recorded(migrated).open });
    expect(section(checks, 'Web push')).toEqual([
      'fail VAPID_PRIVATE_KEY is not a valid P-256 private key: generate a pair with npx web-push generate-vapid-keys',
    ]);
  });

  it('a half set up LiveKit is a ✗', async () => {
    const checks = await runPreflight({ env: { ...PROD, LIVEKIT_URL: 'wss://boli-x.livekit.cloud' }, fetch: net().fetch, openDb: recorded(migrated).open });
    expect(section(checks, 'Live video (LiveKit)')).toEqual(['fail Half set up: also set LIVEKIT_API_KEY and LIVEKIT_API_SECRET (or none of the three)']);
  });

  it('gives up on a service that does not answer (10 s by default)', async () => {
    expect(PREFLIGHT_TIMEOUT_MS).toBe(10_000);
    const hang: FetchLike = (_url, init) =>
      new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError'))));
    const checks = await runPreflight({
      env: { ...PROD, RAZORPAY_KEY_ID: 'rzp_live_X1', RAZORPAY_KEY_SECRET: 'y', RAZORPAY_WEBHOOK_SECRET: 'z' },
      fetch: hang,
      openDb: recorded(migrated).open,
      timeoutMs: 50,
    });
    expect(by(checks, 'fail')).toEqual(["Couldn't reach Razorpay: no answer within 50 ms"]);
  });

  it('a database it cannot reach is a ✗; an embedded one is never opened', async () => {
    const down = await runPreflight({
      env: PROD,
      fetch: net().fetch,
      openDb: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' });
      },
    });
    expect(section(down, 'Database')).toEqual(["fail Can't use the database: connect ECONNREFUSED 10.0.0.5:5432"]);
    expect(preflightExitCode(down)).toBe(1);
    const pglite = await runPreflight({ env: { ...PROD, DATABASE_URL: undefined, ALLOW_PGLITE: '1', PGLITE_DIR: '/var/lib/boli/pglite' }, fetch: net().fetch });
    expect(section(pglite, 'Database')).toEqual([
      'warn Embedded PGlite at /var/lib/boli/pglite: not opened here (only one process may open it, and that is the server). Production should use Postgres (DATABASE_URL)',
    ]);
    expect(preflightExitCode(pglite)).toBe(0);
  });

  it('--sms-to texts ONE real test code through the gateway and says what should arrive', async () => {
    const internet = net(happyRoutes());
    const checks = await runPreflight({ env: PROD, fetch: internet.fetch, openDb: recorded(migrated).open, smsTo: '+91 98765 43210', smsCode: '482913' });
    const sent = internet.calls.filter((c) => c.url.startsWith(MSG91_OTP_URL));
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`${MSG91_OTP_URL}?template_id=64c8f2a1d6fc0567e1234567&mobile=919876543210&otp=482913`);
    expect(by(checks, 'ok')).toContain(
      'MSG91 accepted a test code for +91 98765 43210 (request r-42). Check that it arrives within a minute and reads: ' +
        '482913 is your Boli login code. It expires in 5 minutes. Do not share it with anyone.',
    );
    // MSG91 "accepts" even a wrong key (it checks later), so the founder is told only the phone proves delivery.
    expect(by(checks, 'info')).toContainEqual(expect.stringContaining('only the phone proves it works'));
    // A refusal is a ✗ with the gateway's reason; a bad number sends nothing.
    const routes = happyRoutes();
    routes['control.msg91.com'] = () => json(200, { type: 'error', message: 'Insufficient balance' });
    const refused = await runPreflight({ env: PROD, fetch: net(routes).fetch, openDb: recorded(migrated).open, smsTo: '9876543210', smsCode: '482913' });
    expect(section(refused, 'SMS login codes')).toContain('fail MSG91 did not send the SMS (HTTP 200): Insufficient balance');
    const bad = net(happyRoutes());
    const wrong = await runPreflight({ env: PROD, fetch: bad.fetch, openDb: recorded(migrated).open, smsTo: '12345' });
    expect(section(wrong, 'SMS login codes')).toContain('fail --sms-to 12345: not an Indian mobile number (use 9876543210 or +91 98765 43210)');
    expect(bad.calls).toEqual([]);
  });

  it('reads its arguments', () => {
    expect(parsePreflightArgs([])).toEqual({});
    expect(parsePreflightArgs(['--sms-to', '9876543210'])).toEqual({ smsTo: '9876543210' });
    expect(parsePreflightArgs(['--sms-to', '+91', '98765', '43210'])).toEqual({ smsTo: '+91 98765 43210' });
    expect(parsePreflightArgs(['--sms-to=+919876543210'])).toEqual({ smsTo: '+919876543210' });
    expect(parsePreflightArgs(['--help'])).toEqual({ help: true });
    expect(parsePreflightArgs(['--sms-to'])).toEqual({ error: '--sms-to needs a phone number, e.g. --sms-to 9876543210' });
    expect(parsePreflightArgs(['--fix'])).toEqual({ error: 'Unknown option "--fix"' });
  });
});

// ------------------------------------------------------------------ 4. robots.txt and sitemap.xml
describe('robots.txt and sitemap.xml (go-live 4: web.ts)', () => {
  let a: App;
  let n = 0;
  const ids: Record<string, string> = {};
  const address = JSON.stringify({ name: 'T', phone: '9100000001', line1: 'x', city: 'Pune', state: 'MH', pincode: '411001' });
  const addSeller = async (status: string, banned = false) => {
    const id = uid();
    n += 1;
    await a.db.query('INSERT INTO users (id, phone, handle, banned) VALUES ($1, $2, $3, $4)', [id, `95${String(10000000 + n)}`, `seo_seller_${n}`, banned]);
    await a.db.query(
      `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status, commission_bps, approved_at)
       VALUES ($1, $2, 'diecast', 'ABCDE1234F', '1234', 'HDFC0001234', $3::jsonb, $4, 800, $5)`,
      [id, `SEO Store ${n}`, address, status, status === 'approved' ? new Date() : null],
    );
    return id;
  };
  const addShow = async (sellerId: string, status: string, offsetHours: number) => {
    const id = uid();
    await a.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise, started_at)
       VALUES ($1, $2, 'SEO show', 'diecast', $3, $4, 7900, $5)`,
      [id, sellerId, new Date(Date.now() + offsetHours * 3_600_000), status, status === 'live' ? new Date() : null],
    );
    return id;
  };

  beforeAll(async () => {
    const dist = mkdtempSync(join(tmpdir(), 'boli-golive-dist-'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><title>Boli</title></head><body><div id="root"></div></body></html>');
    writeFileSync(join(dist, 'robots.txt'), 'User-agent: *\nDisallow: /the-static-file-must-not-win\n');
    a = await makeApp({ webDistDir: dist, publicUrl: 'https://boli.in' });
    ids.seller = await addSeller('approved');
    ids.live = await addShow(ids.seller, 'live', -1);
    ids.scheduled = await addShow(ids.seller, 'scheduled', 24);
    ids.stale = await addShow(ids.seller, 'scheduled', -3);
    ids.ended = await addShow(ids.seller, 'ended', -24);
    ids.cancelled = await addShow(ids.seller, 'cancelled', 24);
    ids.bannedSeller = await addSeller('approved', true);
    ids.bannedShow = await addShow(ids.bannedSeller, 'scheduled', 24);
    ids.suspendedSeller = await addSeller('suspended');
    ids.suspendedShow = await addShow(ids.suspendedSeller, 'scheduled', 24);
    ids.pendingSeller = await addSeller('pending');
  });
  afterAll(async () => {
    await a?.close();
  });

  const entries = (xml: string) => [...xml.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod><\/url>/g)].map((m) => ({ loc: m[1], lastmod: m[2] }));

  it('serves robots.txt from the server, ahead of the static file, with a Sitemap line', async () => {
    const r = await a.call('GET', '/robots.txt');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(r.text).toContain('\nUser-agent: *\nAllow: /\n');
    for (const p of ['/api/', '/admin', '/seller/', '/wallet', '/orders', '/me', '/notifications', '/onboarding']) {
      expect(ROBOTS_DISALLOW).toContain(p);
      expect(r.text).toContain(`\nDisallow: ${p}\n`);
    }
    expect(r.text).toContain('\nSitemap: https://boli.in/sitemap.xml\n');
    expect(r.text).not.toContain('the-static-file-must-not-win');
    expect((await a.call('HEAD', '/robots.txt')).status).toBe(200);
  });

  it('lists the public pages, live and scheduled shows of visible sellers, and approved sellers, each with lastmod', async () => {
    const r = await a.call('GET', '/sitemap.xml');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(r.headers['cache-control']).toBe('public, max-age=600');
    expect(r.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n')).toBe(true);
    expect(r.text.trimEnd().endsWith('</urlset>')).toBe(true);
    const list = entries(r.text);
    expect(list).toHaveLength(r.text.match(/<url>/g)!.length);
    for (const { loc, lastmod } of list) {
      expect(loc.startsWith('https://boli.in/')).toBe(true);
      expect(lastmod).toMatch(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/);
    }
    const paths = list.map((e) => e.loc.slice('https://boli.in'.length));
    for (const p of SITEMAP_PAGES) expect(paths).toContain(p);
    expect(SITEMAP_PAGES).toEqual(expect.arrayContaining(['/', '/search', '/legal/terms', '/legal/privacy', '/contact']));
    expect(list.find((e) => e.loc === 'https://boli.in/legal/privacy')!.lastmod).toBe(POLICIES_UPDATED_AT);
    expect(paths).toContain(`/show/${ids.live}`);
    expect(paths).toContain(`/show/${ids.scheduled}`);
    for (const k of ['stale', 'ended', 'cancelled', 'bannedShow', 'suspendedShow']) expect(paths).not.toContain(`/show/${ids[k]}`);
    expect(paths).toContain(`/s/${ids.seller}`);
    for (const k of ['bannedSeller', 'suspendedSeller', 'pendingSeller']) expect(paths).not.toContain(`/s/${ids[k]}`);
    expect([SITEMAP_MAX_SHOWS, SITEMAP_MAX_SELLERS]).toEqual([1000, 1000]);
  });

  it('caches the sitemap for 10 minutes', async () => {
    const first = (await a.call('GET', '/sitemap.xml')).text;
    const added = await addShow(ids.seller, 'scheduled', 48);
    expect((await a.call('GET', '/sitemap.xml')).text).toBe(first);
    const clock = a.ctx.clock;
    a.ctx.clock = () => clock() + SITEMAP_CACHE_MS + 1000;
    try {
      expect((await a.call('GET', '/sitemap.xml')).text).toContain(`/show/${added}`);
    } finally {
      a.ctx.clock = clock;
    }
    expect(SITEMAP_CACHE_MS).toBe(600_000);
  });

  it("uses the request's host when PUBLIC_URL is unset", async () => {
    const publicUrl = a.ctx.config.publicUrl;
    a.ctx.config.publicUrl = undefined;
    try {
      const robots = await a.call('GET', '/robots.txt', null, undefined, { headers: { host: 'boli.example' } });
      expect(robots.text).toContain('\nSitemap: http://boli.example/sitemap.xml\n');
      const sitemap = await a.call('GET', '/sitemap.xml', null, undefined, { headers: { host: 'boli.example' } });
      expect(entries(sitemap.text).every((e) => e.loc.startsWith('http://boli.example/'))).toBe(true);
    } finally {
      a.ctx.config.publicUrl = publicUrl;
    }
  });
});

// ------------------------------------------------------------------ the real entry points
describe('CLI entry points as processes (npm run admin / npm run preflight)', () => {
  /** Every variable a local server/.env could set, blanked (a set variable wins over the file), then `env`. */
  const BLANK = Object.fromEntries(
    [
      'DATABASE_URL', 'JWT_SECRET', 'DATA_ENCRYPTION_KEY', 'PUBLIC_URL', 'COMPANY_LEGAL_NAME', 'COMPANY_ADDRESS', 'COMPANY_CIN', 'COMPANY_GSTIN',
      'SUPPORT_EMAIL', 'SUPPORT_PHONE', 'GRIEVANCE_OFFICER_NAME', 'GRIEVANCE_OFFICER_EMAIL', 'GRIEVANCE_OFFICER_PHONE', 'SMS_PROVIDER',
      'MSG91_AUTH_KEY', 'MSG91_OTP_TEMPLATE_ID', 'TWOFACTOR_API_KEY', 'TWOFACTOR_OTP_TEMPLATE', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY',
      'S3_SECRET_KEY', 'S3_ENDPOINT', 'S3_PUBLIC_URL', 'UPLOADS_DIR', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
      'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT', 'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'WEB_DIST_DIR',
      'API_ONLY', 'ALLOW_PGLITE', 'PGLITE_DIR', 'DEV_OTP', 'SEED_DEMO', 'SENTRY_DSN', 'TEST_DATABASE_URL',
    ].map((k) => [k, '']),
  );
  const cli = (script: string, args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
      cwd: SERVER_ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), ...BLANK, ...env },
      encoding: 'utf8',
      timeout: 90_000,
    });

  it('admin: grant and list on the configured database, usage errors exit 2', { timeout: 180_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boli-golive-cli-'));
    const db = await createDb({ pgliteDir: dir });
    try {
      await migrate(db);
      await db.query(`INSERT INTO users (id, phone, handle) VALUES ($1, '9876522222', 'cli_founder')`, [uid()]);
    } finally {
      await db.close();
    }
    const env = { NODE_ENV: 'test', PGLITE_DIR: dir };
    const grant = cli('src/cli/admin.ts', ['grant', '+91', '98765', '22222'], env);
    expect(grant.status, grant.stderr).toBe(0);
    expect(grant.stdout).toContain('✓ @cli_founder, +91 98765 22222 is now an admin.');
    const list = cli('src/cli/admin.ts', ['list'], env);
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain('1 admin:');
    const usage = cli('src/cli/admin.ts', [], env);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('Usage:');
    // An embedded database that a running server holds (postmaster.pid) is never opened next to it.
    writeFileSync(join(dir, 'postmaster.pid'), '-42\n/pglite/data\n');
    const busy = cli('src/cli/admin.ts', ['list'], env);
    expect(busy.status).toBe(1);
    expect(busy.stderr).toContain(`The embedded database at ${dir} is in use: stop the server`);
    expect(pgliteInUse(dir)).toMatch(/is in use/);
    rmSync(join(dir, 'postmaster.pid'));
    expect(pgliteInUse(dir)).toBeNull();
    expect(pgliteInUse('memory://')).toBeNull();
  });

  it('preflight: exit 1 with ✗ lines for a broken environment, exit 0 for one that only lacks optional parts', { timeout: 180_000 }, () => {
    const broken = cli('src/cli/preflight.ts', [], { NODE_ENV: 'production' });
    expect(broken.status, broken.stderr).toBe(1);
    expect(broken.stdout).toContain('✗ JWT_SECRET is required: openssl rand -hex 32');
    expect(broken.stdout).toContain(`✗ ${SMS_REQUIRED_PROBLEM}`);
    const pilot = cli('src/cli/preflight.ts', [], {
      ...(Object.fromEntries(Object.entries(PROD).filter(([, v]) => v !== undefined)) as Record<string, string>),
      DATABASE_URL: '',
      ALLOW_PGLITE: '1',
      PGLITE_DIR: join(UPLOADS, 'pglite-not-opened'),
      PUBLIC_URL: 'http://localhost:8080',
    });
    expect(pilot.stdout).toContain('Boli preflight');
    expect(pilot.stdout).not.toContain('✗');
    expect(pilot.status, pilot.stderr).toBe(0);
    expect(pilot.stdout.trimEnd().split('\n').at(-1)).toMatch(/^✓ Nothing blocks going live\./);
    const help = cli('src/cli/preflight.ts', ['--help'], { NODE_ENV: 'production' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--sms-to <phone>');
    expect(cli('src/cli/preflight.ts', ['--bogus'], { NODE_ENV: 'production' }).status).toBe(2);
  });
});
