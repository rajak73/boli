// Round 3 (S3a): legal, consent and paperwork. Migration 005, the operator's details from the environment and the
// production checks, GET /api/platform, seller business details, the seller application, consent at sign-in,
// order receipts, monthly seller statements, and push payloads keeping `kind` (contracts 1-6 and 11).
// Real HTTP API injected in-process (no ports); every test builds its own sellers and buyers.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import webpush from 'web-push';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, DEV_PLATFORM, loadConfig, POLICIES_UPDATED_AT, TERMS_VERSION, type PlatformInfo } from '../src/config.ts';
import { createTestDb, migrate, MIGRATIONS_DIR } from '../src/db/index.ts';
import { signToken } from '../src/lib/auth.ts';
import { settleOrder } from '../src/lib/money.ts';
import { uid } from '../src/lib/util.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import { buildPayload, pushForNotification, pushForOutbid, type PushTransport } from '../src/services/push.ts';
import { creditTopup } from '../src/services/wallet.ts';
import { makeApp } from './realtime-harness.ts';

type App = Awaited<ReturnType<typeof makeApp>>;

const CONFIGURED: PlatformInfo = {
  companyLegalName: 'Boli Marketplace Private Limited',
  companyAddress: '2nd Floor, 14 Residency Road, Bengaluru, Karnataka 560025',
  cin: 'U74999KA2026PTC123456',
  gstin: '29AAJCB1234F1Z5',
  supportEmail: 'support@boli.in',
  supportPhone: '+91 80 4567 8900',
  grievanceOfficer: { name: 'Meera Rao', email: 'grievance@boli.in', phone: '+91 80 4567 8901' },
};

/** A complete production environment (API only, so the web build check is out of the way). */
const PROD = {
  NODE_ENV: 'production',
  JWT_SECRET: 'f3b0c4a1d2e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b',
  DATA_ENCRYPTION_KEY: 'ab'.repeat(32),
  DATABASE_URL: 'postgres://boli:pw@db.internal:5432/boli',
  UPLOADS_DIR: '/var/lib/boli/uploads',
  API_ONLY: '1',
  COMPANY_LEGAL_NAME: CONFIGURED.companyLegalName,
  COMPANY_ADDRESS: CONFIGURED.companyAddress,
  SUPPORT_EMAIL: CONFIGURED.supportEmail,
  GRIEVANCE_OFFICER_NAME: CONFIGURED.grievanceOfficer.name,
  GRIEVANCE_OFFICER_EMAIL: CONFIGURED.grievanceOfficer.email,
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

// ------------------------------------------------------------------ migration
describe('005_round_3 migration', () => {
  it('adds the consent, deletion and seller business columns, is idempotent, and is mirrored in schema.sql', async () => {
    const db = await createTestDb();
    try {
      await migrate(db);
      const cols = async (table: string) =>
        (await db.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = $1`, [table])).rows.map(
          (r) => r.column_name,
        );
      expect(await cols('users')).toEqual(expect.arrayContaining(['deleted_at', 'terms_accepted_at', 'terms_version']));
      expect(await cols('sellers')).toEqual(expect.arrayContaining(['legal_name', 'seller_terms_version', 'seller_terms_accepted_at']));
      // (Postgres CI runs every suite in its own schema of one database: look in this one only.)
      const { rows: idx } = await db.query(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'orders_seller_completed_idx'`,
      );
      expect(idx).toHaveLength(1);
      expect(idx[0].indexdef).toMatch(/\(seller_id, completed_at\) WHERE \(status = 'completed'::text\)/);
      // Legacy rows: the new columns are nullable.
      const id = randomUUID();
      await db.query(`INSERT INTO users (id, phone, handle) VALUES ($1, '9123400001', 'legacy_user')`, [id]);
      await db.query(
        `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status)
         VALUES ($1, 'Legacy Store', 'diecast', 'ABCDE1234F', '1234', 'HDFC0001234', '{}'::jsonb, 'closed')`,
        [id],
      );
      expect((await db.query('SELECT legal_name, deleted_at, terms_version FROM users u JOIN sellers s ON s.user_id = u.id')).rows[0]).toEqual({
        legal_name: null, deleted_at: null, terms_version: null,
      });
      // Re-running the file is harmless.
      const sql = readFileSync(join(MIGRATIONS_DIR, '005_round_3.sql'), 'utf8');
      await db.tx((q) => q.exec(sql));
      expect(readFileSync(join(MIGRATIONS_DIR, '..', 'schema.sql'), 'utf8')).toContain(sql.trim());
    } finally {
      await db.close();
    }
  });
});

// ------------------------------------------------------------------ config
describe('operator details from the environment (round 3)', () => {
  it('uses obviously unconfigured defaults in dev and test', () => {
    const c = loadConfig({}, { NODE_ENV: 'development' });
    expect(c.platform).toEqual({
      companyLegalName: 'Boli Marketplace',
      companyAddress: 'Registered address not configured',
      cin: null,
      gstin: null,
      supportEmail: 'support@boli.example',
      supportPhone: null,
      grievanceOfficer: { name: DEV_PLATFORM.grievanceOfficerName, email: 'support@boli.example', phone: null },
    });
  });

  it('reads every variable', () => {
    const c = loadConfig({}, {
      ...PROD,
      COMPANY_CIN: 'u74999ka2026ptc123456',
      COMPANY_GSTIN: CONFIGURED.gstin!,
      SUPPORT_PHONE: CONFIGURED.supportPhone!,
      GRIEVANCE_OFFICER_PHONE: CONFIGURED.grievanceOfficer.phone!,
    });
    expect(c.platform).toEqual(CONFIGURED); // CIN upper-cased
    expect(loadConfig({}, { ...PROD, COMPANY_CIN: 'ABC-1234' }).platform.cin).toBe('ABC-1234'); // an LLP's LLPIN
  });

  it('refuses to boot in production without the five required values, naming each one', () => {
    expect(problems(PROD)).toEqual([]);
    for (const name of ['COMPANY_LEGAL_NAME', 'COMPANY_ADDRESS', 'SUPPORT_EMAIL', 'GRIEVANCE_OFFICER_NAME', 'GRIEVANCE_OFFICER_EMAIL']) {
      expect(problems({ ...PROD, [name]: undefined })).toEqual([
        `${name} is required in production (shown on the legal pages, receipts and seller statements)`,
      ]);
      expect(problems({ ...PROD, [name]: '   ' })).toHaveLength(1);
    }
    // An unset NODE_ENV is production too.
    expect(problems({ ...PROD, NODE_ENV: undefined, SUPPORT_EMAIL: undefined }).join()).toMatch(/SUPPORT_EMAIL is required/);
    // Dev mode never needs them.
    expect(problems({ NODE_ENV: 'test' })).toEqual([]);
  });

  it('refuses the dev placeholders and example domains in production', () => {
    expect(problems({ ...PROD, COMPANY_ADDRESS: DEV_PLATFORM.companyAddress }).join()).toMatch(/COMPANY_ADDRESS is still the "not configured" placeholder/);
    expect(problems({ ...PROD, GRIEVANCE_OFFICER_NAME: DEV_PLATFORM.grievanceOfficerName }).join()).toMatch(/GRIEVANCE_OFFICER_NAME is still a placeholder/);
    expect(problems({ ...PROD, SUPPORT_EMAIL: DEV_PLATFORM.supportEmail }).join()).toMatch(/SUPPORT_EMAIL uses an example domain/);
    expect(problems({ ...PROD, GRIEVANCE_OFFICER_EMAIL: 'officer@example.com' }).join()).toMatch(/GRIEVANCE_OFFICER_EMAIL uses an example domain/);
    expect(problems({ ...PROD, SUPPORT_EMAIL: 'help@boli.test' }).join()).toMatch(/SUPPORT_EMAIL uses an example domain/);
    // Real domains that merely contain those words are fine.
    expect(problems({ ...PROD, SUPPORT_EMAIL: 'help@contest.in', GRIEVANCE_OFFICER_EMAIL: 'go@test.boli.in' })).toEqual([]);
  });

  it('checks the format of every value that is set, in any mode', () => {
    const dev = (extra: Record<string, string>) => problems({ NODE_ENV: 'test', ...extra }).join('\n');
    expect(dev({ SUPPORT_EMAIL: 'support at boli' })).toMatch(/SUPPORT_EMAIL must be an email address/);
    expect(dev({ GRIEVANCE_OFFICER_EMAIL: 'meera' })).toMatch(/GRIEVANCE_OFFICER_EMAIL must be an email address/);
    expect(dev({ COMPANY_GSTIN: '29AAJCB1234F1Y5' })).toMatch(/COMPANY_GSTIN must be a 15-character GSTIN/);
    expect(dev({ COMPANY_CIN: 'U123' })).toMatch(/COMPANY_CIN must be a 21-character CIN/);
    expect(dev({ SUPPORT_PHONE: 'call us' })).toMatch(/SUPPORT_PHONE must be a phone number/);
    expect(dev({ GRIEVANCE_OFFICER_PHONE: '12' })).toMatch(/GRIEVANCE_OFFICER_PHONE must be a phone number/);
    expect(dev({ COMPANY_LEGAL_NAME: 'x'.repeat(201) })).toMatch(/COMPANY_LEGAL_NAME must be at most 200/);
    expect(dev({ COMPANY_GSTIN: '29aajcb1234f1z5', SUPPORT_PHONE: '1800-123-4567', GRIEVANCE_OFFICER_PHONE: '080-12345678' })).toBe('');
  });

  it('lists the operator in the boot summary', async () => {
    const { describeConfig } = await import('../src/config.ts');
    const lines = describeConfig(loadConfig({}, { ...PROD, COMPANY_GSTIN: CONFIGURED.gstin! }));
    expect(lines).toContain(`Operator : ${CONFIGURED.companyLegalName} (GSTIN ${CONFIGURED.gstin}); grievance officer Meera Rao`);
  });
});

// ------------------------------------------------------------------ HTTP: contracts 1-6
describe('legal and paperwork API (round 3 contracts 1-6)', () => {
  let a: App;
  let admin: string;
  let n = 0;

  const one = async (sql: string, params: unknown[] = []) => (await a.db.query(sql, params)).rows[0];
  const tokenFor = async (userId: string) =>
    signToken(a.ctx.config.jwtSecret, userId, (await one('SELECT token_version FROM users WHERE id = $1', [userId])).token_version);
  const phoneOf = () => `97${String(20_000_000 + ++n)}`;

  interface Who {
    id: string;
    token: string;
    phone: string;
  }
  const topup = async (userId: string, paise: number) => {
    const id = uid();
    await a.db.query(`INSERT INTO topups (id, user_id, amount_paise, provider) VALUES ($1,$2,$3,'dev')`, [id, userId, paise]);
    await a.db.tx((q) => creditTopup(q, id, `pay_${id.slice(0, 8)}`));
  };
  const addUser = async (handle: string, opts: { walletPaise?: number; line2?: string } = {}): Promise<Who> => {
    const id = uid();
    const phone = phoneOf();
    const address = { name: `${handle} Kumar`, phone, line1: '7 Lake View Road', line2: opts.line2 ?? '', city: 'Pune', state: 'Maharashtra', pincode: '411001' };
    await a.db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address) VALUES ($1,$2,$3,$4,TRUE,TRUE,$5::jsonb)`,
      [id, phone, handle, `${handle} profile name`, JSON.stringify(address)],
    );
    if (opts.walletPaise) await topup(id, opts.walletPaise);
    return { id, token: await tokenFor(id), phone };
  };
  /** An approved seller. legalName/gstin undefined = a seller who applied before round 3. */
  const addSeller = async (handle: string, opts: { legalName?: string; gstin?: string; pan?: string } = {}) => {
    const u = await addUser(handle);
    const pickupPhone = phoneOf();
    const pickup = { name: `${handle} Pickup`, phone: pickupPhone, line1: '12, 4th Cross, 2nd Main', line2: 'HSR Layout', city: 'Bengaluru', state: 'Karnataka', pincode: '560102' };
    await a.db.query(
      `INSERT INTO sellers (user_id, store_name, category, pan, gstin, legal_name, bank_account_last4, bank_ifsc, pickup_address, status, commission_bps, approved_at)
       VALUES ($1,$2,'diecast',$3,$4,$5,'1234','HDFC0001234',$6::jsonb,'approved',800,now())`,
      [u.id, `${handle} store`, opts.pan ?? 'ABCDE1234F', opts.gstin ?? null, opts.legalName ?? null, JSON.stringify(pickup)],
    );
    return { ...u, pickupPhone };
  };
  const addShow = async (sellerId: string, status: 'live' | 'ended' = 'ended') => {
    const id = uid();
    await a.db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, ended_at, shipping_fee_paise)
       VALUES ($1,$2,'R3 show','diecast', now() - interval '1 day', $3, now() - interval '1 day', CASE WHEN $3 = 'ended' THEN now() END, 7900)`,
      [id, sellerId, status],
    );
    return id;
  };
  const addLot = async (showId: string, title: string, type: 'auction' | 'buy_now' = 'auction') => {
    const id = uid();
    await a.db.query(
      `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, buy_now_price_paise, timer_seconds, status)
       VALUES ($1,$2,1,$3,$4,$5,$6,20,'sold')`,
      [id, showId, title, type, type === 'auction' ? 100 : 0, type === 'buy_now' ? 349_00 : null],
    );
    return id;
  };
  interface OrderSpec {
    status?: string;
    items?: { title: string; price: number; kind: 'auction' | 'buy_now' }[];
    shipping?: number;
    refunded?: number;
    completedAt?: string | null;
    shippingAddress?: object | null;
  }
  /** An order written straight to the database, with the settlement completeOrder would store when completed. */
  const addOrder = async (seller: { id: string }, buyer: { id: string }, spec: OrderSpec = {}) => {
    const showId = await addShow(seller.id);
    const items = spec.items ?? [{ title: "'67 Camaro STH", price: 500_00, kind: 'auction' as const }];
    const itemsTotal = items.reduce((s, i) => s + i.price, 0);
    const shipping = spec.shipping ?? 79_00;
    const refunded = spec.refunded ?? 0;
    const status = spec.status ?? 'completed';
    const s = settleOrder({ itemsTotal, shipping, refunded }, 800, 1800, 10);
    const completed = status === 'completed';
    const id = uid();
    const buyerRow = await one('SELECT address FROM users WHERE id = $1', [buyer.id]);
    await a.db.query(
      `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, refunded_paise,
                           commission_bps, commission_paise, gst_paise, tds_paise, seller_net_paise, shipping_address,
                           paid_at, completed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,800,$10,$11,$12,$13,$14::jsonb, '2025-01-15T10:00:00Z'::timestamptz, $15::timestamptz)`,
      [id, showId, buyer.id, seller.id, status, itemsTotal, shipping, itemsTotal + shipping, refunded,
        completed ? s.commission : null, completed ? s.gst : null, completed ? s.tds : null, completed ? s.sellerNet : null,
        spec.shippingAddress === undefined ? JSON.stringify(buyerRow.address) : spec.shippingAddress === null ? null : JSON.stringify(spec.shippingAddress),
        completed ? (spec.completedAt ?? new Date().toISOString()) : null],
    );
    let k = 0;
    for (const it of items) {
      k += 1;
      await a.db.query(
        `INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind, created_at)
         VALUES ($1,$2,$3,$4,$5,$6, now() + ($7::int * interval '1 second'))`,
        [uid(), id, await addLot(showId, it.title, it.kind), it.title, it.price, it.kind, k],
      );
    }
    return { id, settlement: s, itemsTotal, shipping, refunded };
  };

  beforeAll(async () => {
    a = await makeApp({ platform: CONFIGURED });
    admin = await tokenFor(await a.userId('boli_admin'));
  });
  afterAll(async () => {
    await a?.close();
  });

  // ---------------------------------------------------------------- 1. platform
  it('GET /api/platform: the operator, customer care, grievance officer and policy version, cacheable for 5 minutes', async () => {
    const r = await a.call('GET', '/api/platform');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      companyLegalName: CONFIGURED.companyLegalName,
      companyAddress: CONFIGURED.companyAddress,
      cin: CONFIGURED.cin,
      gstin: CONFIGURED.gstin,
      supportEmail: CONFIGURED.supportEmail,
      supportPhone: CONFIGURED.supportPhone,
      grievanceOfficer: CONFIGURED.grievanceOfficer,
      termsVersion: '2026-11-13',
      policiesUpdatedAt: '2026-11-13',
      rules: expect.any(Object), // round 4 B1 (checked in r4-server.test.ts)
    });
    expect([TERMS_VERSION, POLICIES_UPDATED_AT]).toEqual(['2026-11-13', '2026-11-13']);
    expect(r.headers['cache-control']).toBe('public, max-age=300');
    // Same answer with a token; and the dev defaults come through as null / placeholders.
    const saved = a.ctx.config.platform;
    try {
      a.ctx.config.platform = loadConfig({}, { NODE_ENV: 'test' }).platform;
      const dev = await a.call('GET', '/api/platform', admin);
      expect(dev.body).toMatchObject({
        companyLegalName: 'Boli Marketplace', companyAddress: 'Registered address not configured', cin: null, gstin: null,
        supportEmail: 'support@boli.example', supportPhone: null,
        grievanceOfficer: { name: DEV_PLATFORM.grievanceOfficerName, email: 'support@boli.example', phone: null },
      });
    } finally {
      a.ctx.config.platform = saved;
    }
  });

  // ---------------------------------------------------------------- 2. seller business details
  it('GET /api/sellers/:id: legal name, GSTIN and pickup city/state/pincode, never the street or a phone number', async () => {
    const registered = await addSeller('r3_gst_seller', { legalName: 'Mehta & Sons Collectibles LLP', gstin: '29ABCDE1234F1Z5' });
    const r = await a.call('GET', `/api/sellers/${registered.id}`);
    expect(r.status).toBe(200);
    expect(r.body.business).toEqual({ legalName: 'Mehta & Sons Collectibles LLP', gstin: '29ABCDE1234F1Z5', city: 'Bengaluru', state: 'Karnataka', pincode: '560102' });
    expect(r.body.storeName).toBe('r3_gst_seller store');
    for (const leak of [registered.pickupPhone, registered.phone, '4th Cross', 'HSR Layout', 'legal_name', 'pickupAddress', 'pickupCity', 'ABCDE1234F"']) {
      expect(r.text).not.toContain(leak);
    }
    // A seller from before round 3: the store name stands in for the legal name, no GSTIN.
    const legacy = await addSeller('r3_legacy_seller');
    expect((await a.call('GET', `/api/sellers/${legacy.id}`)).body.business).toEqual({
      legalName: 'r3_legacy_seller store', gstin: null, city: 'Bengaluru', state: 'Karnataka', pincode: '560102',
    });
    // A closed (deleted) seller is hidden like a suspended one.
    await a.db.query(`UPDATE sellers SET status = 'closed' WHERE user_id = $1`, [legacy.id]);
    expect((await a.call('GET', `/api/sellers/${legacy.id}`)).status).toBe(404);
  });

  // ---------------------------------------------------------------- 3. seller application
  it('POST /api/seller/apply requires the legal name and the current Seller Terms, and records both', async () => {
    const u = await addUser('r3_applicant');
    const base = {
      storeName: 'Stamp Corner', category: 'coins_notes', pan: 'ABCDE1234F', bankAccount: '123456789012',
      bankAccountName: 'Ravi Kumar', bankIfsc: 'SBIN0001234',
      pickupAddress: { name: 'Ravi Kumar', phone: u.phone, line1: '1 MG Road', city: 'Delhi', state: 'Delhi', pincode: '110001' },
    };
    const refused = async (body: object, re: RegExp) => {
      const r = await a.call('POST', '/api/seller/apply', u.token, body);
      expect([r.status, r.body.code]).toEqual([400, 'VALIDATION']);
      expect(r.body.error).toMatch(re);
    };
    await refused({ ...base, acceptedSellerTermsVersion: TERMS_VERSION }, /legal name/i);
    await refused({ ...base, legalName: 'R', acceptedSellerTermsVersion: TERMS_VERSION }, /legal name/i);
    await refused({ ...base, legalName: 'x'.repeat(121), acceptedSellerTermsVersion: TERMS_VERSION }, /120/);
    await refused({ ...base, legalName: 'Ravi <script>', acceptedSellerTermsVersion: TERMS_VERSION }, /letters, digits/);
    await refused({ ...base, legalName: 'Ravi Kumar' }, /Accept the Seller Terms/);
    await refused({ ...base, legalName: 'Ravi Kumar', acceptedSellerTermsVersion: '2026-01-01' }, /Seller Terms were updated/);
    await refused({ ...base, legalName: 'Ravi Kumar', acceptedSellerTermsVersion: true }, /Seller Terms were updated/);
    // The legal name is public: no phone numbers in it.
    const phoneInName = await a.call('POST', '/api/seller/apply', u.token, { ...base, legalName: 'Ravi 98765 43210', acceptedSellerTermsVersion: TERMS_VERSION });
    expect(phoneInName.status).toBe(400);
    expect(await one('SELECT 1 AS x FROM sellers WHERE user_id = $1', [u.id])).toBeUndefined();

    const ok = await a.call('POST', '/api/seller/apply', u.token, { ...base, legalName: '  Ravi   Kumar  ', acceptedSellerTermsVersion: TERMS_VERSION });
    expect(ok.status).toBe(200);
    const row = await one(`SELECT legal_name, seller_terms_version, seller_terms_accepted_at > now() - interval '1 minute' AS fresh FROM sellers WHERE user_id = $1`, [u.id]);
    expect(row).toEqual({ legal_name: 'Ravi Kumar', seller_terms_version: '2026-11-13', fresh: true });
    expect((await a.call('GET', '/api/seller/me', u.token)).body).toMatchObject({ status: 'pending', legalName: 'Ravi Kumar', storeName: 'Stamp Corner' });
    const pending = (await a.call('GET', '/api/admin/sellers?status=pending', admin)).body.find((s: any) => s.userId === u.id);
    expect(pending).toMatchObject({ legalName: 'Ravi Kumar', sellerTermsVersion: '2026-11-13' });

    // Rejected, then applying again under a business name replaces it.
    expect((await a.call('POST', `/api/admin/sellers/${u.id}/reject`, admin, { note: 'PAN name does not match' })).status).toBe(200);
    const again = await a.call('POST', '/api/seller/apply', u.token, { ...base, legalName: 'Ravi Stamps (OPC) Pvt. Ltd.', acceptedSellerTermsVersion: TERMS_VERSION });
    expect(again.status).toBe(200);
    expect((await one('SELECT legal_name, status FROM sellers WHERE user_id = $1', [u.id]))).toEqual({ legal_name: 'Ravi Stamps (OPC) Pvt. Ltd.', status: 'pending' });

    // Closed sellers can be listed by admins; legacy sellers have no legal name on record.
    const legacy = await addSeller('r3_admin_closed');
    await a.db.query(`UPDATE sellers SET status = 'closed' WHERE user_id = $1`, [legacy.id]);
    const closed = (await a.call('GET', '/api/admin/sellers?status=closed', admin)).body;
    expect(closed.find((s: any) => s.userId === legacy.id)).toMatchObject({ status: 'closed', legalName: null });
  });

  // ---------------------------------------------------------------- 4. consent at sign-in
  it('POST /api/auth/otp/verify records the accepted Terms version once, and GET /api/me shows it', async () => {
    const otp = a.ctx.config.devOtp!;
    const request = async (phone: string) => expect((await a.call('POST', '/api/auth/otp/request', null, { phone })).status).toBe(200);
    const meOf = async (token: string) => (await a.call('GET', '/api/me', token)).body;

    // No acceptedTermsVersion (older clients): nothing recorded.
    await request('9123411111');
    const plain = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9123411111', code: otp });
    expect(plain.status).toBe(200);
    expect(await meOf(plain.body.token)).toMatchObject({ termsAcceptedAt: null, termsVersion: null });

    // A stale version is refused before the code is used: the same code still works afterwards.
    await request('9123422222');
    const stale = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9123422222', code: otp, acceptedTermsVersion: '2026-01-01' });
    expect([stale.status, stale.body.code]).toEqual([400, 'VALIDATION']);
    expect(stale.body.error).toMatch(/updated: reload the page/);
    expect((await one(`SELECT attempts FROM otp_codes WHERE phone = '9123422222'`)).attempts).toBe(0);

    const ok = await a.call('POST', '/api/auth/otp/verify', null, { phone: '9123422222', code: otp, acceptedTermsVersion: TERMS_VERSION });
    expect(ok.status).toBe(200);
    expect(ok.body.isNew).toBe(true);
    const me = await meOf(ok.body.token);
    expect(me.termsVersion).toBe('2026-11-13');
    expect(Date.now() - Date.parse(me.termsAcceptedAt)).toBeLessThan(60_000);

    // Signing in again with the same version keeps the original acceptance time; null means "not sent".
    await a.db.query(`UPDATE users SET terms_accepted_at = '2026-11-13T05:00:00Z' WHERE phone = '9123422222'`);
    await request('9123422222');
    expect((await a.call('POST', '/api/auth/otp/verify', null, { phone: '9123422222', code: otp, acceptedTermsVersion: TERMS_VERSION })).status).toBe(200);
    await request('9123422222');
    expect((await a.call('POST', '/api/auth/otp/verify', null, { phone: '9123422222', code: otp, acceptedTermsVersion: null })).status).toBe(200);
    const row = await one(`SELECT terms_version, terms_accepted_at FROM users WHERE phone = '9123422222'`);
    expect(row.terms_version).toBe('2026-11-13');
    expect(new Date(row.terms_accepted_at).toISOString()).toBe('2026-11-13T05:00:00.000Z');

    // An existing account that accepts for the first time gets it recorded.
    await request('9123411111');
    expect((await a.call('POST', '/api/auth/otp/verify', null, { phone: '9123411111', code: otp, acceptedTermsVersion: TERMS_VERSION })).status).toBe(200);
    expect(await meOf(plain.body.token)).toMatchObject({ termsVersion: '2026-11-13' });
  });

  // ---------------------------------------------------------------- 5. order receipts
  it('GET /api/orders/:id/receipt: the contract shape for the buyer, the seller and admins; 404 for anyone else; no phone numbers', async () => {
    const seller = await addSeller('r3_rcpt_seller', { legalName: 'Arjun Mehta', gstin: '29ABCDE1234F1Z5' });
    const buyer = await addUser('r3_rcpt_buyer', { line2: 'Flat 4B' });
    const stranger = await addUser('r3_rcpt_stranger');
    const order = await addOrder(seller, buyer, {
      status: 'delivered',
      items: [
        { title: "'67 Camaro Super Treasure Hunt", price: 1_250_00, kind: 'auction' },
        { title: 'Hot Wheels Mainline 5-pack', price: 349_00, kind: 'buy_now' },
      ],
      refunded: 100_00,
    });
    // Round 5 B1: the receipt number is the order's serial (receipt_no), at least 6 digits.
    const { receipt_no: receiptNo } = await one('SELECT receipt_no FROM orders WHERE id = $1', [order.id]);
    const expected = {
      orderId: order.id,
      receiptNumber: `BOLI-R-${String(receiptNo).padStart(6, '0')}`,
      issuedAt: '2025-01-15T10:00:00.000Z',
      status: 'delivered',
      platform: { companyLegalName: CONFIGURED.companyLegalName, companyAddress: CONFIGURED.companyAddress, gstin: CONFIGURED.gstin },
      seller: {
        legalName: 'Arjun Mehta',
        storeName: 'r3_rcpt_seller store',
        gstin: '29ABCDE1234F1Z5',
        address: { line1: '12, 4th Cross, 2nd Main', line2: 'HSR Layout', city: 'Bengaluru', state: 'Karnataka', pincode: '560102' },
      },
      buyer: { name: 'r3_rcpt_buyer Kumar', address: { line1: '7 Lake View Road', line2: 'Flat 4B', city: 'Pune', state: 'Maharashtra', pincode: '411001' } },
      items: [
        { title: "'67 Camaro Super Treasure Hunt", pricePaise: 1_250_00, kind: 'auction' },
        { title: 'Hot Wheels Mainline 5-pack', pricePaise: 349_00, kind: 'buy_now' },
      ],
      itemsTotalPaise: 1_599_00,
      shippingPaise: 79_00,
      totalPaise: 1_678_00,
      refundedPaise: 100_00,
      paidVia: 'wallet',
    };
    for (const token of [buyer.token, seller.token, admin]) {
      const r = await a.call('GET', `/api/orders/${order.id}/receipt`, token);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(expected);
      for (const phone of [buyer.phone, seller.phone, seller.pickupPhone]) expect(r.text).not.toContain(phone);
      expect(r.text).not.toMatch(/phone/i);
    }
    // Anyone else (and an unknown id) gets the same 404; no token is a 401.
    const other = await a.call('GET', `/api/orders/${order.id}/receipt`, stranger.token);
    expect([other.status, other.body.code]).toEqual([404, 'NOT_FOUND']);
    expect((await a.call('GET', `/api/orders/${randomUUID()}/receipt`, buyer.token)).body).toEqual(other.body);
    expect((await a.call('GET', `/api/orders/${order.id}/receipt`)).status).toBe(401);
    // Another seller's order is not "the order's seller".
    const otherSeller = await addSeller('r3_rcpt_other_seller');
    expect((await a.call('GET', `/api/orders/${order.id}/receipt`, otherSeller.token)).status).toBe(404);
  });

  it('receipt: legacy seller and empty line2, a fully refunded order, no platform GSTIN, and a real auction order', async () => {
    const seller = await addSeller('r3_rcpt_legacy');
    const buyer = await addUser('r3_rcpt_buyer2', { walletPaise: 2_000_00 });
    const refundedOrder = await addOrder(seller, buyer, { status: 'refunded', refunded: 579_00 });
    const saved = a.ctx.config.platform;
    try {
      a.ctx.config.platform = { ...CONFIGURED, gstin: null };
      const r = await a.call('GET', `/api/orders/${refundedOrder.id}/receipt`, buyer.token);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: 'refunded', totalPaise: 579_00, refundedPaise: 579_00, platform: { gstin: null } });
      expect(r.body.seller).toMatchObject({ legalName: 'r3_rcpt_legacy store', gstin: null });
      expect(r.body.buyer.address).toEqual({ line1: '7 Lake View Road', city: 'Pune', state: 'Maharashtra', pincode: '411001' }); // no empty line2
    } finally {
      a.ctx.config.platform = saved;
    }
    // An old order without an address snapshot falls back to the profile address (still without the phone).
    const noSnapshot = await addOrder(seller, buyer, { status: 'paid', shippingAddress: null });
    const fallback = await a.call('GET', `/api/orders/${noSnapshot.id}/receipt`, seller.token);
    expect(fallback.body.buyer).toEqual({ name: 'r3_rcpt_buyer2 Kumar', address: { line1: '7 Lake View Road', city: 'Pune', state: 'Maharashtra', pincode: '411001' } });

    // End to end: a win in a live show makes an order whose receipt carries the item and the shipping once.
    const showId = await addShow(seller.id, 'live');
    const lotId = uid();
    await a.db.query(
      `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, timer_seconds) VALUES ($1,$2,1,'Skyline R34 (RLC)','auction',300_00,20)`,
      [lotId, showId],
    );
    await a.ctx.engine.startLot(seller.id, lotId);
    await a.ctx.engine.placeBid(buyer.id, lotId, 300_00);
    const won = (await a.ctx.engine.finalizeNow(lotId)) as { orderId: string };
    const real = await a.call('GET', `/api/orders/${won.orderId}/receipt`, buyer.token);
    expect(real.status).toBe(200);
    expect(real.body).toMatchObject({
      status: 'paid',
      items: [{ title: 'Skyline R34 (RLC)', pricePaise: 300_00, kind: 'auction' }],
      itemsTotalPaise: 300_00,
      shippingPaise: 79_00,
      totalPaise: 379_00,
      refundedPaise: 0,
      buyer: { name: 'r3_rcpt_buyer2 Kumar' },
    });
    expect(real.text).not.toContain(buyer.phone);
  });

  // ---------------------------------------------------------------- 6. monthly statements
  it('GET /api/seller/statements: orders released in the IST month, fee totals, masked PAN and the platform block', async () => {
    const seller = await addSeller('r3_stmt_seller', { legalName: 'Sana Shaikh', gstin: '27ABCDE1234F1Z5', pan: 'BQRPS6789K' });
    const buyer = await addUser('r3_stmt_buyer');
    // March 2025 in India time: 1 Mar 00:00 IST (= 28 Feb 18:30 UTC) up to 31 Mar 23:59:59 IST (= 31 Mar 18:29:59 UTC).
    const first = await addOrder(seller, buyer, { completedAt: '2025-02-28T18:30:00Z', items: [{ title: 'A', price: 500_00, kind: 'auction' }] });
    const last = await addOrder(seller, buyer, {
      completedAt: '2025-03-31T18:29:59Z', items: [{ title: 'B', price: 1_000_00, kind: 'auction' }], refunded: 200_00,
    });
    await addOrder(seller, buyer, { completedAt: '2025-02-28T18:29:59Z' }); // 28 Feb 23:59:59 IST
    await addOrder(seller, buyer, { completedAt: '2025-03-31T18:30:00Z' }); // 1 Apr 00:00 IST
    await addOrder(seller, buyer, { status: 'delivered' }); // escrow not released yet
    const otherSeller = await addSeller('r3_stmt_other');
    await addOrder(otherSeller, buyer, { completedAt: '2025-03-15T10:00:00Z' });

    const r = await a.call('GET', '/api/seller/statements?month=2025-03', seller.token);
    expect(r.status).toBe(200);
    const line = (o: Awaited<ReturnType<typeof addOrder>>, completedAt: string) => ({
      orderId: o.id,
      completedAt,
      itemsTotalPaise: o.itemsTotal,
      shippingPaise: o.shipping,
      refundedPaise: o.refunded,
      commissionPaise: o.settlement.commission,
      gstPaise: o.settlement.gst,
      tdsPaise: o.settlement.tds,
      sellerNetPaise: o.settlement.sellerNet,
    });
    const orders = [line(first, '2025-02-28T18:30:00.000Z'), line(last, '2025-03-31T18:29:59.000Z')];
    expect(r.body.orders).toEqual(orders);
    const total = (k: keyof (typeof orders)[number]) => orders.reduce((s, o) => s + (o[k] as number), 0);
    expect(r.body).toMatchObject({
      month: '2025-03',
      // Round 5 B1: the seller's serial (seller_no), at least 5 digits.
      statementNumber: `BOLI-S-202503-${String((await one('SELECT seller_no FROM sellers WHERE user_id = $1', [seller.id])).seller_no).padStart(5, '0')}`,
      seller: { legalName: 'Sana Shaikh', storeName: 'r3_stmt_seller store', gstin: '27ABCDE1234F1Z5', panMasked: 'BQRPS****K' },
      platform: { companyLegalName: CONFIGURED.companyLegalName, companyAddress: CONFIGURED.companyAddress, gstin: CONFIGURED.gstin },
      rates: { gstOnCommissionBps: 1800, tdsBps: 10 },
      totals: {
        itemsTotalPaise: 1_500_00,
        shippingPaise: 158_00,
        refundedPaise: 200_00,
        commissionPaise: total('commissionPaise'),
        gstPaise: total('gstPaise'),
        tdsPaise: total('tdsPaise'),
        sellerNetPaise: total('sellerNetPaise'),
        orderCount: 2,
      },
    });
    // Commission is 8% of the item value left after refunds, GST 18% of it, TDS 0.1% of the gross.
    expect(orders[1]).toMatchObject({ commissionPaise: 64_00, gstPaise: 11_52, tdsPaise: 88, sellerNetPaise: 879_00 - 64_00 - 11_52 - 88 });
    expect(r.text).not.toContain('BQRPS6789K');
    // The neighbouring months get the boundary orders.
    expect((await a.call('GET', '/api/seller/statements?month=2025-02', seller.token)).body.totals.orderCount).toBe(1);
    expect((await a.call('GET', '/api/seller/statements?month=2025-04', seller.token)).body.totals.orderCount).toBe(1);
  });

  it('statements: up to the current IST month only, sellers only, legacy seller fallbacks, round-2 fields dropped (round 4)', async () => {
    const seller = await addSeller('r3_stmt_legacy');
    const istMonth = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 7);
    const now = new Date();
    const thisMonth = istMonth(now);
    const [y, m] = thisMonth.split('-').map(Number);
    const nextMonth = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}`;

    const current = await a.call('GET', `/api/seller/statements?month=${thisMonth}`, seller.token);
    expect(current.status).toBe(200);
    expect(current.body).toMatchObject({
      month: thisMonth,
      seller: { legalName: 'r3_stmt_legacy store', gstin: null, panMasked: 'ABCDE****F' },
      orders: [],
      totals: { orderCount: 0, sellerNetPaise: 0 },
    });
    expect((await a.call('GET', '/api/seller/statements', seller.token)).body.month).toBe(thisMonth); // default
    for (const bad of [nextMonth, '2099-01', '2026-13', '26-01', 'now']) {
      const r = await a.call('GET', `/api/seller/statements?month=${bad}`, seller.token);
      expect([bad, r.status, r.body.code]).toEqual([bad, 400, 'VALIDATION']);
    }
    expect((await a.call('GET', `/api/seller/statements?month=${nextMonth}`, seller.token)).body.error).toMatch(/up to the current month/);
    // Not a seller: refused.
    const buyer = await addUser('r3_stmt_not_seller');
    expect((await a.call('GET', `/api/seller/statements?month=${thisMonth}`, buyer.token)).status).toBe(403);

    // Round 4 B3: the deprecated round-2 keys are gone; payoutsPaise / refundedOrdersPaise (dashboard) stay.
    await addOrder(seller, buyer, { completedAt: now.toISOString() });
    const r = (await a.call('GET', `/api/seller/statements?month=${thisMonth}`, seller.token)).body;
    expect(r.totals).toMatchObject({ orderCount: 1, itemsTotalPaise: 500_00, payoutsPaise: 0, refundedOrdersPaise: 0 });
    for (const k of ['orders', 'itemsPaise', 'grossPaise', 'netPaise']) expect(r.totals).not.toHaveProperty(k);
    for (const k of ['lines', 'from', 'to']) expect(r).not.toHaveProperty(k);
    expect(r).toHaveProperty('payouts');
    // The CSV download is unchanged.
    const csv = await a.call('GET', `/api/seller/statements?month=${thisMonth}&format=csv`, seller.token);
    expect(csv.status).toBe(200);
    expect(csv.text.split('\r\n')[0]).toMatch(/^Order,Completed \(IST\),Show,Items \(INR\)/);
    expect(csv.text).toContain('TOTAL,,1 orders,500.00,79.00,0.00,579.00,');
  });
});

// ------------------------------------------------------------------ 11. push payloads keep `kind`
describe('push payloads keep kind for the service worker (contract 11)', () => {
  it('every pushed message carries its kind into the payload', () => {
    const base = { id: randomUUID(), title: 'T', body: 'B', link: '/x', showId: 's1', lotId: 'l1' };
    for (const kind of ['show_live', 'won', 'shipped']) {
      const msg = pushForNotification({ ...base, kind })!;
      expect(buildPayload(msg, 1).kind).toBe(kind);
    }
    expect(buildPayload(pushForOutbid({ lotId: 'l1', showId: 's1', title: 'Camaro', price: 500_00 })!, 1).kind).toBe('outbid');
    expect(buildPayload({ title: 'x', kind: 'show_starting' }, 1).kind).toBe('show_starting');
  });

  it('the 15-minute reminder job delivers kind "show_starting" over the wire', async () => {
    const sent: { endpoint: string; payload: any }[] = [];
    const transport: PushTransport = async (sub, payload) => {
      sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      return { statusCode: 201 };
    };
    const k = webpush.generateVAPIDKeys();
    const app = await makeApp(
      { webPush: { publicKey: k.publicKey, privateKey: k.privateKey, subject: 'mailto:ops@boli.test' } },
      { autoTimers: false, pushTransport: transport },
    );
    try {
      const rohan = await app.login('9000000002'); // follows diecast_dada, whose seeded show starts in 10 minutes
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      const sub = {
        endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
        keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
      };
      expect((await app.call('POST', '/api/me/push-subscriptions', rohan, sub)).status).toBe(200);
      const showId = (await app.db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled'`, [await app.userId('diecast_dada')])).rows[0].id;
      await runJobsOnce(app.ctx);
      await app.ctx.push!.idle();
      const mine = sent.filter((d) => d.endpoint === sub.endpoint && d.payload.link === `/show/${showId}`);
      expect(mine).toHaveLength(1); // one reminder per (show, user), even with the in-app twin of contract 10
      for (const d of mine) expect(d.payload).toMatchObject({ kind: 'show_starting', url: `/show/${showId}`, tag: `show:${showId}` });
    } finally {
      await app.close();
    }
  });
});
