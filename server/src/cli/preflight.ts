// Checks a production environment before going live, without starting the server, and prints a checklist.
//
//   npm run preflight -w server                        check everything (read-only)
//   npm run preflight -w server -- --sms-to <phone>    ...and text ONE real test code to that phone
//
// It checks: every configuration problem the server would refuse to boot with (all at once); the database
// (reachable, Postgres version, pending migrations, whether an admin exists); the SMS gateway; Razorpay's keys (a
// read-only API call); LiveKit (well-formed, and the keys accepted by a read-only room list); the S3 bucket when S3
// is configured (a listing of at most 1 object), or the uploads folder; the web push keys (a matching P-256 pair).
//
//   ✓ fine   ✗ must be fixed (exit code 1)   ⚠ worth knowing, not blocking   · information
//
// Launching in phases is fine: Razorpay, LiveKit, S3 and web push that are not set up yet are ⚠ notes, and so are
// pending migrations (the server applies them when it starts). An integration that IS set up but whose keys are
// rejected or malformed is ✗. Nothing is written to the database (the checks run in a READ ONLY transaction), and
// every network call gives up after 10 s.
import { createECDH, createHash, randomInt } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname } from 'node:path';
import { AccessToken } from 'livekit-server-sdk';
import { inspectConfig, loadDotEnv, type AppConfig, type Env } from '../config.ts';
import { createDb, explainDbError, listMigrations, type Db, type DbTls } from '../db/index.ts';
import { pgConnection } from '../db/tls.ts';
import { phoneSchema } from '../routes/auth.ts';
import { RAZORPAY_WEBHOOK_EVENTS, razorpayKeyMode, testMoneyProblem } from '../services/payments.ts';
import { checkCaptchaSecret } from '../services/captcha.ts';
import { createSmsSender, describeSms, DLT_SMS_TEMPLATE, OTP_SMS_TEMPLATE, SmsError, transportFromFetch, type FetchLike } from '../services/sms.ts';
import { signV4 } from '../services/storage.ts';
import { exitWhenFlushed, formatPhone, isEntryPoint } from './entry.ts';

export const PREFLIGHT_TIMEOUT_MS = 10_000;

export const PREFLIGHT_USAGE = `Usage:
  npm run preflight -w server                        check the production environment (read-only)
  npm run preflight -w server -- --sms-to <phone>    ...and text one real test code to <phone>
Exit code 1 when anything must be fixed (✗); ⚠ notes don't fail.`;

export type CheckStatus = 'ok' | 'fail' | 'warn' | 'info';
export interface Check {
  section: string;
  status: CheckStatus;
  text: string;
}

export interface PreflightOptions {
  /** The environment to check (the CLI passes process.env after loading server/.env, like the server). */
  env: Env;
  /** Text one real test code to this phone through the configured gateway. */
  smsTo?: string;
  /** Every network call goes through this (tests inject a fake: no network). Default: fetch. */
  fetch?: FetchLike;
  /** Opens the database to check (tests pass a test database). Preflight closes what this returns. */
  openDb?: (config: AppConfig) => Promise<Db>;
  /** Per network call or database step. Default 10 s. */
  timeoutMs?: number;
  /** The --sms-to test code (default: random). */
  smsCode?: string;
}

const SECTIONS = {
  config: 'Configuration',
  db: 'Database',
  sms: 'SMS login codes',
  razorpay: 'Payments (Razorpay)',
  livekit: 'Live video (LiveKit)',
  storage: 'Image storage',
  push: 'Web push',
} as const;

type Add = (status: CheckStatus, text: string) => void;

class Timeout extends Error {
  constructor(ms: number) {
    super(`no answer within ${ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`}`);
    this.name = 'Timeout';
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(new Timeout(ms));
      }, ms);
    }),
  ]);
}

/**
 * An error as one line: the message plus the system error code (ENOTFOUND, ECONNREFUSED...) when there is one.
 * Node's AggregateError (a refused connection to every address of a host) has no message of its own.
 */
function reason(err: unknown): string {
  const e = err as { message?: unknown; code?: unknown; cause?: { code?: unknown }; errors?: unknown } | null;
  let message = typeof e?.message === 'string' ? e.message : '';
  if (!message && Array.isArray(e?.errors) && e.errors[0] instanceof Error) message = e.errors[0].message;
  if (!message) message = String(err);
  const code = [e?.cause?.code, e?.code].find((c): c is string => typeof c === 'string' && c.length > 0);
  return code && !message.includes(code) ? `${message} (${code})` : message;
}

const clip = (s: string, n = 200) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Runs every check. Never throws for a failed check: each one becomes a ✗ line. */
export async function runPreflight(opts: PreflightOptions): Promise<Check[]> {
  const timeoutMs = opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  const fetchImpl: FetchLike = opts.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const http = (url: string, init: RequestInit) => {
    const ac = new AbortController();
    return withTimeout(
      (async () => {
        const res = await fetchImpl(url, { ...init, signal: ac.signal });
        return { status: res.status, headers: res.headers, body: await res.text() };
      })(),
      timeoutMs,
      () => ac.abort(),
    );
  };
  const { config, problems } = inspectConfig({}, opts.env);
  const ctx: CheckCtx = { config, problems, env: opts.env, opts, timeoutMs, fetchImpl, http };

  // The network checks run side by side; the report keeps a fixed order.
  const sections: [string, (add: Add, c: CheckCtx) => void | Promise<void>][] = [
    [SECTIONS.config, configurationChecks],
    [SECTIONS.db, databaseChecks],
    [SECTIONS.sms, smsChecks],
    [SECTIONS.razorpay, razorpayChecks],
    [SECTIONS.livekit, livekitChecks],
    [SECTIONS.storage, storageChecks],
    [SECTIONS.push, pushChecks],
  ];
  const results = await Promise.all(
    sections.map(async ([section, run]) => {
      const out: Check[] = [];
      const add: Add = (status, text) => out.push({ section, status, text });
      try {
        await run(add, ctx);
      } catch (err) {
        add('fail', `The check itself failed: ${reason(err)}`);
      }
      return out;
    }),
  );
  return results.flat();
}

interface CheckCtx {
  config: AppConfig;
  problems: string[];
  env: Env;
  opts: PreflightOptions;
  timeoutMs: number;
  fetchImpl: FetchLike;
  http: (url: string, init: RequestInit) => Promise<{ status: number; headers: Headers; body: string }>;
}

const SEE_CONFIG = 'Not checked: fix the problem listed under Configuration first';

// ---------------------------------------------------------------- configuration
function configurationChecks(add: Add, { config, problems }: CheckCtx) {
  if (config.devMode) {
    add('fail', `NODE_ENV=${config.mode} is development mode (fixed OTP ${config.devOtp ?? '123456'}, demo data, instant top-ups): production needs NODE_ENV=production`);
  } else {
    add('ok', `Production mode (NODE_ENV=${config.mode || 'unset, which counts as production'})`);
  }
  for (const p of problems) add('fail', p);
  if (!problems.length) add('ok', 'No configuration problems: the server will boot with these settings');
  if (!config.publicUrl) {
    add('warn', "PUBLIC_URL is not set: link previews, robots.txt and the sitemap fall back to the request's host. Set the site's address, e.g. https://boli.in");
  } else if (!config.publicUrl.startsWith('https://')) {
    add('warn', `PUBLIC_URL is ${config.publicUrl}: fine for a test, but the live site must be https:// (camera, web push and Razorpay need HTTPS)`);
  } else {
    add('ok', `Site address ${config.publicUrl}`);
  }
}

// ---------------------------------------------------------------- database
async function databaseChecks(add: Add, { config, env, opts, timeoutMs }: CheckCtx) {
  if (!config.databaseUrl && !opts.openDb) {
    if (config.devMode || env.ALLOW_PGLITE === '1') {
      add('warn', `Embedded PGlite at ${config.pgliteDir}: not opened here (only one process may open it, and that is the server). Production should use Postgres (DATABASE_URL)`);
    } else {
      add('info', SEE_CONFIG);
    }
    return;
  }
  // An sslmode / sslrootcert the server can't use is listed under Configuration (the check the server boots with).
  if (config.databaseUrl && !opts.openDb) {
    try {
      pgConnection(config.databaseUrl);
    } catch {
      add('info', SEE_CONFIG);
      return;
    }
  }
  const open = opts.openDb ?? ((c: AppConfig) => createDb({ databaseUrl: c.databaseUrl, pgliteDir: c.pgliteDir, poolMax: 1 }));
  const liveKeys = razorpayKeyMode(config.razorpay.keyId) === 'live';
  let db: Db | undefined;
  try {
    db = await withTimeout(open(config), timeoutMs);
    const opened = db;
    const facts = await withTimeout(
      opened.tx(async (q) => {
        // Belt and braces: a read-only transaction can't write, whatever runs in it.
        await q.query('SET TRANSACTION READ ONLY');
        const { rows } = await q.query<{
          version: string;
          num: number;
          has_migrations: boolean;
          has_users: boolean;
          has_topups: boolean;
          has_key_mode: boolean;
        }>(
          `SELECT current_setting('server_version') AS version, current_setting('server_version_num')::int AS num,
                  to_regclass('schema_migrations') IS NOT NULL AS has_migrations, to_regclass('users') IS NOT NULL AS has_users,
                  to_regclass('topups') IS NOT NULL AS has_topups,
                  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('topups') AND attname = 'key_mode' AND NOT attisdropped) AS has_key_mode`,
        );
        const v = rows[0];
        const applied = v.has_migrations ? (await q.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version) : [];
        const admins = v.has_users ? (await q.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM users WHERE is_admin')).rows[0].n : null;
        // Is this very session encrypted, as the database sees it? (Behind a pooler it sees the pooler's own link.)
        const ssl = opened.tls
          ? ((await q.query<{ ssl: boolean }>('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0]?.ssl ?? null)
          : null;
        // Live keys: the dry run's test money must not be on this database (firstlaunch-1). Before migration 008 no
        // top-up records its key mode.
        let topups: { test: number; live: number; unknown: number } | null = null;
        if (liveKeys && v.has_topups) {
          topups = (
            await q.query<{ test: number; live: number; unknown: number }>(
              v.has_key_mode
                ? `SELECT COUNT(*) FILTER (WHERE key_mode = 'test')::int AS test, COUNT(*) FILTER (WHERE key_mode = 'live')::int AS live,
                          COUNT(*) FILTER (WHERE key_mode IS NULL)::int AS unknown
                   FROM topups WHERE provider = 'razorpay' AND status = 'paid'`
                : `SELECT 0 AS test, 0 AS live, COUNT(*)::int AS unknown FROM topups WHERE provider = 'razorpay' AND status = 'paid'`,
            )
          ).rows[0];
        }
        return { version: v.version, num: Number(v.num), applied, admins, ssl, topups };
      }),
      timeoutMs,
    );
    let host: string | null = null;
    try {
      host = config.databaseUrl ? new URL(config.databaseUrl).host : null;
    } catch {
      host = null;
    }
    add('ok', `Reachable: PostgreSQL ${facts.version}${host ? ` at ${host}` : ''}`);
    if (facts.num < 130000) add('fail', `PostgreSQL ${facts.version} is too old: Boli needs 13 or newer (16 recommended)`);
    const known = listMigrations().map((f) => f.replace(/\.sql$/, ''));
    const pending = known.filter((v) => !facts.applied.includes(v));
    const unknown = facts.applied.filter((v) => !known.includes(v));
    if (!pending.length) add('ok', `Schema up to date (${known.length} migrations applied)`);
    else if (pending.length === known.length) {
      add('warn', `New database: all ${known.length} migrations are pending. The server applies them when it starts (or run npm run migrate -w server)`);
    } else {
      add('warn', `${pending.length} migration${pending.length === 1 ? '' : 's'} pending (${pending.join(', ')}): the server applies them when it starts (or run npm run migrate -w server)`);
    }
    if (unknown.length) add('warn', `The database has migrations this build doesn't have (${unknown.join(', ')}): a newer build migrated it`);
    if (facts.admins === null) add('warn', 'No accounts yet: after the first start, log in once on the site, then run npm run admin -w server -- grant <your phone>');
    else if (facts.admins === 0) add('warn', 'No admin yet: log in once on the site, then run npm run admin -w server -- grant <your phone>');
    else add('ok', `${facts.admins} admin account${facts.admins === 1 ? '' : 's'}`);
    if (opened.tls) encryptionChecks(add, opened.tls, facts.ssl);
    if (facts.topups?.test) add('fail', testMoneyProblem(facts.topups.test));
    else if (facts.topups?.unknown && !facts.topups.live) {
      add(
        'warn',
        `This database holds ${facts.topups.unknown} Razorpay top-up${facts.topups.unknown === 1 ? '' : 's'} from before the key mode was recorded, ` +
          "and none made with live keys yet. If they were the dry run on TEST keys, going live on this database turns that test money into real " +
          'wallet balances: point DATABASE_URL at a fresh, empty database (docs/GO-LIVE.md step 6).',
      );
    }
  } catch (err) {
    add('fail', `Can't use the database: ${reason(err instanceof Timeout ? err : explainDbError(err, { databaseUrl: config.databaseUrl }))}`);
  } finally {
    await db?.close().catch(() => undefined);
  }
}

const GET_THE_CA = "Save your provider's CA certificate as deploy/db-ca.pem and end DATABASE_URL with ?sslmode=verify-full&sslrootcert=/app/deploy/db-ca.pem";

/**
 * Is the database connection encrypted and verified? From DATABASE_URL's sslmode / sslrootcert (what this server's own
 * link does: with TLS asked for, the connection is encrypted or fails), checked against pg_stat_ssl (what the database
 * sees; behind a pooler that is the pooler's own link to it, so it is only a cross-check).
 */
function encryptionChecks(add: Add, tls: DbTls, serverSsl: boolean | null) {
  if (!tls.encrypted) {
    if (tls.local) {
      add('info', `Not encrypted, which is fine here: the database is on this machine (${tls.host})`);
      return;
    }
    add(
      'fail',
      `NOT encrypted: login codes, phone numbers and addresses cross the network to ${tls.host} in plain text. ${GET_THE_CA} ` +
        '(encrypted and verified), or at least with ?sslmode=require (encrypted). See docs/GO-LIVE.md step 2',
    );
    if (serverSsl === true) {
      add('info', "The database itself sees an encrypted session, so a pooler or proxy sits in between: only its own link to the database is encrypted, not this server's link to it");
    }
    return;
  }
  const mode = tls.sslmode ?? 'none';
  if (tls.verify === 'none') {
    add('warn', `Encrypted, but the database's certificate isn't checked (sslmode=${mode}), so a machine in between could pose as the database. ${GET_THE_CA} (docs/GO-LIVE.md step 2)`);
  } else {
    const roots =
      tls.roots?.kind === 'file'
        ? `the CA file ${tls.roots.path} (${tls.roots.certificates} certificate${tls.roots.certificates === 1 ? '' : 's'})`
        : tls.roots?.kind === 'system'
          ? "the system's trusted roots (sslrootcert=system)"
          : "Node's built-in trusted roots";
    const how =
      tls.sslmode === 'verify-full' || tls.sslmode === 'verify-ca'
        ? `sslmode=${tls.sslmode}`
        : tls.sslmode
          ? `sslmode=${tls.sslmode} with sslrootcert, which works like verify-ca`
          : tls.verify === 'full'
            ? 'sslrootcert=system, which means verify-full'
            : 'sslrootcert without sslmode, which works like verify-ca';
    add(
      'ok',
      tls.verify === 'full'
        ? `Encrypted and verified (${how}): the database's certificate chains to ${roots} and names ${tls.host}`
        : `Encrypted and verified (${how}): the database's certificate chains to ${roots}; its host name isn't checked`,
    );
    if (tls.roots?.kind === 'default' || tls.roots?.kind === 'system') {
      // pg_dump runs in the postgres image, which has no CA store and only gets deploy/db-ca.pem mounted (fix review dbtls-2).
      add(
        'warn',
        `pg_dump in deploy/backup.sh can't verify this database: ${tls.roots.kind === 'system' ? 'sslrootcert=system' : 'without sslrootcert'} it ` +
          "needs a CA store its container doesn't have, so the nightly backup fails. Save your provider's root CA certificate as " +
          'deploy/db-ca.pem and use &sslrootcert=/app/deploy/db-ca.pem (backup.sh mounts that file)',
      );
    }
  }
  if (serverSsl === false) {
    add('info', "The database itself sees this session unencrypted, so a pooler or proxy sits in between: this server's link to it is encrypted, its link to the database is your provider's");
  }
}

// ---------------------------------------------------------------- SMS
async function smsChecks(add: Add, { config, opts, timeoutMs, fetchImpl }: CheckCtx) {
  if (!config.sms) {
    add('info', config.devMode && !opts.env.SMS_PROVIDER?.trim() ? 'Not configured (dev mode logs in with the fixed code)' : SEE_CONFIG);
    return;
  }
  const sender = createSmsSender(config.sms, { transport: transportFromFetch(fetchImpl), timeoutMs })!;
  add('ok', `${describeSms(config.sms)} is configured`);
  await challengeChecks(add, { config, timeoutMs, fetchImpl });
  // login-5: the DLT portal's copy has {#var#} where the code goes; MSG91's copy has ##OTP## there.
  add(
    'info',
    `The OTP template registered on the DLT portal must read: ${DLT_SMS_TEMPLATE}` +
      (sender.provider === 'msg91' ? " (MSG91's own copy of the template writes ##OTP## where the code goes)" : ''),
  );
  if (opts.smsTo === undefined) {
    add('info', 'No test SMS sent: add --sms-to <your phone> to text one real code');
    return;
  }
  const phone = phoneSchema.safeParse(opts.smsTo);
  if (!phone.success) {
    add('fail', `--sms-to ${clip(opts.smsTo, 40)}: not an Indian mobile number (use 9876543210 or +91 98765 43210)`);
    return;
  }
  // A throwaway code: it is not stored anywhere, so it can't be used to log in.
  const code = opts.smsCode ?? String(randomInt(100000, 1000000));
  try {
    const r = await sender.sendOtp(phone.data, code);
    add(
      'ok',
      `${sender.label} accepted a test code for ${formatPhone(phone.data)}${r.requestId ? ` (request ${clip(r.requestId, 60)})` : ''}. ` +
        `Check that it arrives within a minute and reads: ${OTP_SMS_TEMPLATE.replace('##OTP##', code)}`,
    );
    if (sender.provider === 'msg91') {
      // Seen live (2026-11-13): MSG91 answers {"type":"success"} even for a made-up authkey and template id, and only
      // then checks them (and the balance and the DLT template), so "accepted" proves the request format, not delivery.
      add(
        'info',
        'MSG91 checks the authkey, the template and your balance only after accepting a request (even a wrong key is accepted), ' +
          'so only the phone proves it works: if no code arrives, the delivery logs in your MSG91 dashboard say why',
      );
    }
  } catch (err) {
    add('fail', err instanceof SmsError ? err.message : `${sender.label}: the test code was not sent (${reason(err)})`);
  }
}

/** Round 6: the optional login challenge (Cloudflare Turnstile). */
async function challengeChecks(add: Add, { config, timeoutMs, fetchImpl }: Pick<CheckCtx, 'config' | 'timeoutMs' | 'fetchImpl'>) {
  if (!config.captcha) {
    add(
      'warn',
      "No login challenge: someone on many networks could use up a phone's hourly login codes and lock its owner out for an hour. " +
        'Free fix: TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY from Cloudflare → Turnstile (docs/GO-LIVE.md step 2)',
    );
    return;
  }
  const r = await checkCaptchaSecret(config.captcha, (url, init) => fetchImpl(url, init), timeoutMs);
  if (r === 'ok') add('ok', 'Login challenge (Cloudflare Turnstile) is on, and Cloudflare accepts TURNSTILE_SECRET_KEY');
  else if (r === 'bad-secret') add('fail', 'Cloudflare refused TURNSTILE_SECRET_KEY: copy the secret key again from Cloudflare → Turnstile → your widget');
  else if (r === 'test-key') add('fail', "TURNSTILE_SECRET_KEY accepts any answer (a Cloudflare test key?): use your widget's real secret key");
  else add('warn', `Couldn't reach Cloudflare to check TURNSTILE_SECRET_KEY (${r.unreachable}). Logins still work while it's unreachable`);
}

// ---------------------------------------------------------------- Razorpay
async function razorpayChecks(add: Add, { config, http }: CheckCtx) {
  const { keyId, keySecret, webhookSecret } = config.razorpay;
  if (!keyId && !keySecret) {
    add('warn', 'Not set up yet: wallet top-ups stay off until RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET are set');
    return;
  }
  if (!keyId || !keySecret) {
    add('info', SEE_CONFIG);
    return;
  }
  const mode = keyId.startsWith('rzp_live_') ? 'live' : keyId.startsWith('rzp_test_') ? 'test' : null;
  try {
    const res = await http('https://api.razorpay.com/v1/payments?count=1', {
      method: 'GET',
      headers: { authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`, accept: 'application/json' },
    });
    let said = '';
    try {
      const d = (JSON.parse(res.body) as { error?: { description?: unknown } })?.error?.description;
      said = typeof d === 'string' ? clip(d) : '';
    } catch {
      said = '';
    }
    if (res.status === 200) add('ok', `Keys accepted by Razorpay${mode ? ` (${mode} mode)` : ''}`);
    else if (res.status === 401) {
      add('fail', `Razorpay rejected the keys (401${said ? `: ${said}` : ''}): check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (whole, and from the same mode)`);
    } else add('fail', `Razorpay answered ${res.status}${said ? `: ${said}` : ''}`);
  } catch (err) {
    add('fail', `Couldn't reach Razorpay: ${reason(err)}`);
  }
  if (mode === 'test') add('warn', 'These are TEST keys: no real money moves. Switch to live keys (rzp_live_...) before the public launch');
  if (webhookSecret) {
    add('info', `Razorpay webhook: ${config.publicUrl ?? 'https://<your domain>'}/api/webhooks/razorpay, subscribed to ${RAZORPAY_WEBHOOK_EVENTS.join(', ')}`);
  }
}

// ---------------------------------------------------------------- LiveKit
async function livekitChecks(add: Add, { config, http }: CheckCtx) {
  const { url, apiKey, apiSecret } = config.livekit;
  if (!url && !apiKey && !apiSecret) {
    add('warn', 'Not set up yet: shows have no video until LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are set');
    return;
  }
  const missing = [url ? null : 'LIVEKIT_URL', apiKey ? null : 'LIVEKIT_API_KEY', apiSecret ? null : 'LIVEKIT_API_SECRET'].filter(Boolean);
  if (missing.length) {
    add('fail', `Half set up: also set ${missing.join(' and ')} (or none of the three)`);
    return;
  }
  const malformed: string[] = [];
  let u: URL | null = null;
  try {
    u = new URL(url!);
  } catch {
    malformed.push(`LIVEKIT_URL "${clip(url!, 80)}" is not a URL: it looks like wss://your-project.livekit.cloud`);
  }
  if (u && u.protocol !== 'wss:' && u.protocol !== 'https:') {
    malformed.push(`LIVEKIT_URL must start with wss:// (browsers block ${u.protocol}// from an https page)`);
  }
  if (u && /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])$/i.test(u.hostname)) malformed.push("LIVEKIT_URL points at this machine: viewers' phones can't reach it");
  if (/\s/.test(apiKey!)) malformed.push('LIVEKIT_API_KEY has a space in it');
  if (/\s/.test(apiSecret!)) malformed.push('LIVEKIT_API_SECRET has a space in it');
  else if (apiSecret!.length < 32) malformed.push('LIVEKIT_API_SECRET is shorter than 32 characters: copy the whole secret');
  if (malformed.length || !u) {
    for (const m of malformed) add('fail', m);
    return;
  }
  // The keys, checked with a read-only call: list the open rooms (what the SDK's RoomServiceClient.listRooms sends).
  const base = `${u.protocol === 'wss:' ? 'https:' : u.protocol}//${u.host}`;
  try {
    const at = new AccessToken(apiKey, apiSecret, { ttl: '1m' });
    at.addGrant({ roomList: true });
    const res = await http(`${base}/twirp/livekit.RoomService/ListRooms`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await at.toJwt()}`, 'content-type': 'application/json' },
      body: '{"names":[]}',
    });
    if (res.status === 200) {
      let rooms: number | null = null;
      try {
        const r = (JSON.parse(res.body) as { rooms?: unknown }).rooms;
        rooms = Array.isArray(r) ? r.length : 0;
      } catch {
        rooms = null;
      }
      add('ok', `${u.host}: keys accepted${rooms === null ? '' : ` (${rooms} room${rooms === 1 ? '' : 's'} open now)`}`);
    } else if (res.status === 401 || res.status === 403) {
      add('fail', `LiveKit rejected LIVEKIT_API_KEY / LIVEKIT_API_SECRET (${res.status}): copy both again from the same project`);
    } else {
      add('fail', `LiveKit answered ${res.status}${res.body ? `: ${clip(res.body)}` : ''}`);
    }
  } catch (err) {
    add('fail', `Couldn't reach LiveKit at ${base}: ${reason(err)}`);
  }
}

// ---------------------------------------------------------------- image storage
async function storageChecks(add: Add, { config, env, http }: CheckCtx) {
  const s3 = config.s3;
  if (s3) {
    const endpoint = new URL(s3.endpoint);
    // Same addressing as services/storage.ts: virtual-hosted on AWS, path style elsewhere (R2, MinIO).
    const aws = /\.amazonaws\.com$/.test(endpoint.host);
    const url = new URL(aws ? `https://${s3.bucket}.${endpoint.host}/` : `${s3.endpoint}/${s3.bucket}`);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('max-keys', '1');
    if (s3.prefix) url.searchParams.set('prefix', s3.prefix);
    const payloadHash = createHash('sha256').update('').digest('hex');
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const headers: Record<string, string> = { host: url.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
    const authorization = signV4({
      method: 'GET', url, headers, payloadHash, region: s3.region, service: 's3', accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey,
    });
    const { host: _host, ...send } = headers; // fetch sets Host itself
    try {
      const res = await http(url.toString(), { method: 'GET', headers: { ...send, authorization } });
      const code = /<Code>([^<]+)<\/Code>/.exec(res.body)?.[1];
      const message = /<Message>([^<]+)<\/Message>/.exec(res.body)?.[1];
      const where = `${s3.bucket} at ${endpoint.host}`;
      if (res.status === 200) add('ok', `Bucket ${where} reachable with these keys (a listing of 1 object)`);
      else if (code === 'AccessDenied') {
        add('warn', `The keys work but may not list ${where} (AccessDenied). Fine if they may only read and write objects: upload a photo after deploying to confirm`);
      } else if (code === 'InvalidAccessKeyId') add('fail', `${endpoint.host} does not know S3_ACCESS_KEY (InvalidAccessKeyId)`);
      else if (code === 'SignatureDoesNotMatch') add('fail', 'S3_SECRET_KEY does not match S3_ACCESS_KEY (SignatureDoesNotMatch)');
      else if (code === 'NoSuchBucket') add('fail', `There is no bucket ${where} (NoSuchBucket): check S3_BUCKET and S3_ENDPOINT`);
      else if (code === 'AuthorizationHeaderMalformed' || code === 'PermanentRedirect' || code === 'IllegalLocationConstraintException') {
        const region = res.headers.get('x-amz-bucket-region');
        add('fail', `Wrong S3_REGION or S3_ENDPOINT for ${s3.bucket} (${code}${region ? `: the bucket is in ${region}` : message ? `: ${clip(message)}` : ''})`);
      } else add('fail', `S3 answered ${res.status}${code ? ` ${code}` : ''}${message ? `: ${clip(message)}` : ''}`);
    } catch (err) {
      add('fail', `Couldn't reach ${endpoint.host}: ${reason(err)}`);
    }
    if (!s3.publicUrl) add('info', 'S3_PUBLIC_URL is not set: images are streamed through the server (fine to start; a CDN URL is faster)');
    return;
  }
  if (['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'].some((k) => env[k]?.trim())) {
    add('info', SEE_CONFIG);
    return;
  }
  if (!env.UPLOADS_DIR?.trim() && !config.devMode) {
    add('info', SEE_CONFIG);
    return;
  }
  // Local disk (UPLOADS_DIR): checked without writing anything.
  const dir = config.uploadsDir;
  const writable = (p: string) => access(p, constants.W_OK).then(() => true, () => false);
  const note = 'keep it on a persistent volume with backups (S3 or Cloudflare R2 is recommended)';
  if (existsSync(dir)) {
    if (await writable(dir)) add('warn', `Images go to the local disk at ${dir} (writable): ${note}`);
    else add('fail', `UPLOADS_DIR ${dir} is not writable by this user: uploads would fail`);
    return;
  }
  let parent = dirname(dir);
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
  if (await writable(parent)) add('warn', `Images go to the local disk at ${dir}, which the server creates when it starts: ${note}`);
  else add('fail', `UPLOADS_DIR ${dir} does not exist and can't be created (${parent} is not writable)`);
}

// ---------------------------------------------------------------- web push
function pushChecks(add: Add, { config, env }: CheckCtx) {
  if (!env.VAPID_PUBLIC_KEY?.trim() && !env.VAPID_PRIVATE_KEY?.trim()) {
    add('warn', 'Not set up yet: no browser notifications until VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are set (generate once: npx web-push generate-vapid-keys)');
    return;
  }
  if (!config.webPush) {
    add('info', SEE_CONFIG);
    return;
  }
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(config.webPush.privateKey, 'base64url'));
    if (ecdh.getPublicKey().equals(Buffer.from(config.webPush.publicKey, 'base64url'))) {
      add('ok', `Keys valid: a matching P-256 pair (contact ${config.webPush.subject})`);
    } else {
      add('fail', 'VAPID_PUBLIC_KEY does not belong to VAPID_PRIVATE_KEY: copy both from the same npx web-push generate-vapid-keys run');
    }
  } catch {
    add('fail', 'VAPID_PRIVATE_KEY is not a valid P-256 private key: generate a pair with npx web-push generate-vapid-keys');
  }
}

// ---------------------------------------------------------------- report
const SYMBOL: Record<CheckStatus, string> = { ok: '✓', fail: '✗', warn: '⚠', info: '·' };

export function formatReport(checks: Check[]): string {
  const lines = ['Boli preflight'];
  let section = '';
  for (const c of checks) {
    if (c.section !== section) {
      section = c.section;
      lines.push('', section);
    }
    lines.push(`  ${SYMBOL[c.status]} ${c.text}`);
  }
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  const notes = warns ? ` ${warns} note${warns === 1 ? '' : 's'} (⚠) above ${warns === 1 ? 'is' : 'are'} worth a look.` : '';
  lines.push(
    '',
    fails
      ? `✗ ${fails} problem${fails === 1 ? '' : 's'} to fix before going live.${notes}`
      : `✓ Nothing blocks going live.${notes}`,
  );
  return lines.join('\n');
}

export function preflightExitCode(checks: Check[]): number {
  return checks.some((c) => c.status === 'fail') ? 1 : 0;
}

/** --sms-to <phone> (the phone may be split over several arguments: --sms-to +91 98765 43210), --help. */
export function parsePreflightArgs(argv: string[]): { smsTo?: string; help?: true; error?: string } {
  let smsTo: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a.startsWith('--sms-to=')) {
      smsTo = a.slice('--sms-to='.length);
      continue;
    }
    if (a === '--sms-to') {
      const parts: string[] = [];
      while (i + 1 < argv.length && /^\+?[\d() -]+$/.test(argv[i + 1])) parts.push(argv[++i]);
      if (!parts.length) return { error: '--sms-to needs a phone number, e.g. --sms-to 9876543210' };
      smsTo = parts.join(' ');
      continue;
    }
    return { error: `Unknown option "${a}"` };
  }
  return smsTo === undefined ? {} : { smsTo };
}

async function main(argv: string[]): Promise<number> {
  const args = parsePreflightArgs(argv);
  if (args.help) {
    console.log(PREFLIGHT_USAGE);
    return 0;
  }
  if (args.error) {
    console.error(`${args.error}\n\n${PREFLIGHT_USAGE}`);
    return 2;
  }
  loadDotEnv();
  const checks = await runPreflight({ env: process.env, smsTo: args.smsTo });
  console.log(formatReport(checks));
  return preflightExitCode(checks);
}

if (isEntryPoint(import.meta.url)) await exitWhenFlushed(await main(process.argv.slice(2)));
