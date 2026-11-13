// Round 5 (R5s): fixes from the fresh-eyes review of the round-4 server code (Part A) and the server items B1-B6
// (docs/round-5.md, docs/round-5-server.md). Real HTTP app or the realtime harness, injected in-process.
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, TERMS_VERSION } from '../src/config.ts';
import { createTestDb, listMigrations, migrate, MIGRATIONS_DIR, type Db } from '../src/db/index.ts';
import { uid } from '../src/lib/util.ts';
import { RATE_PENALTY_MS } from '../src/realtime/socket.ts';
import { trimLegalName } from '../src/routes/seller.ts';
import { deleteAccount, EXPORTS_PER_DAY } from '../src/services/account.ts';
import { ADDRESS_PHONE_CHANGES_PER_DAY } from '../src/services/risk.ts';
import { goLive } from '../src/services/shows.ts';
import { FakeIo, FakeSocket, makeApp, makeRealtime } from './realtime-harness.ts';

type App = Awaited<ReturnType<typeof makeApp>>;
type RT = Awaited<ReturnType<typeof makeRealtime>>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until fn() returns true (up to ~5 s). */
async function until(fn: () => Promise<boolean>) {
  for (let i = 0; i < 250 && !(await fn()); i++) await sleep(20);
}

/** Runs `after` right after the first query whose SQL contains `marker` returns (before its caller goes on). */
function afterQuery(db: unknown, marker: string, after: () => Promise<unknown>) {
  const d = db as { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
  const original = d.query;
  let fired = false;
  d.query = async (text, params) => {
    const out = await original(text, params);
    if (!fired && text.includes(marker)) {
      fired = true;
      await after();
    }
    return out;
  };
  return { restore: () => (d.query = original), fired: () => fired };
}

/** An order of an ended show, shipping to the buyer's profile address (inserted directly, like a won lot). */
async function addOrder(db: Db, sellerId: string, buyerId: string) {
  const showId = uid();
  const orderId = uid();
  await db.query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, ended_at, shipping_fee_paise)
     VALUES ($1,$2,'Ended show','diecast',now() - interval '2 days','ended',now() - interval '2 days',now() - interval '2 days',7900)`,
    [showId, sellerId],
  );
  await db.query(
    `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, shipping_paise, total_paise, commission_bps, shipping_address)
     VALUES ($1,$2,$3,$4,'delivered',1000_00,7900,1079_00,800,(SELECT address FROM users WHERE id = $3))`,
    [orderId, showId, buyerId, sellerId],
  );
  const lotId = uid();
  await db.query(
    `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, status, winner_id, final_price_paise)
     VALUES ($1,$2,1,'Skyline R34','auction',100,'sold',$3,1000_00)`,
    [lotId, showId, buyerId],
  );
  await db.query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,'Skyline R34',1000_00,'auction')`, [
    uid(), orderId, lotId,
  ]);
  return orderId;
}

const applyBody = (phone: string, legalName = 'Ravi Kumar') => ({
  storeName: 'Stamp Corner', legalName, acceptedSellerTermsVersion: TERMS_VERSION, category: 'coins_notes', pan: 'ABCDE1234F',
  bankAccount: '123456789012', bankAccountName: 'Ravi Kumar', bankIfsc: 'SBIN0001234',
  pickupAddress: { name: 'Ravi Kumar', phone, line1: '1 MG Road', city: 'Delhi', state: 'Delhi', pincode: '110001' },
});

// ------------------------------------------------------------------ review (Part A)
describe('review: a bid or Buy Now sent twice with one requestId is one linked-account refusal, not two', () => {
  let rt: RT;
  let liveLot: string;
  let buyNowLot: string;
  beforeAll(async () => {
    rt = await makeRealtime();
    const sellerId = await rt.userId('diecast_dada'); // account and pickup phone 9000000001
    const showId = (await rt.db.query(`SELECT id FROM shows WHERE seller_id = $1`, [sellerId])).rows[0].id;
    const lots = (await rt.db.query('SELECT id, title, type FROM lots WHERE show_id = $1 ORDER BY position', [showId])).rows;
    liveLot = lots.find((l) => l.title.includes('Camaro')).id;
    buyNowLot = lots.find((l) => l.type === 'buy_now').id;
    await goLive(rt.ctx, sellerId, showId);
    await rt.engine.startLot(sellerId, liveLot);
  });
  afterAll(async () => {
    await rt?.close();
  });
  const refusals = async (userId: string) =>
    (await rt.db.query(`SELECT COUNT(*)::int AS n FROM risk_events WHERE user_id = $1 AND kind = 'linked_account'`, [userId])).rows[0].n as number;
  /** Waits for the fire-and-forget recording, then a little longer so a second (duplicate) record would land too. */
  const settled = async (userId: string, atLeast: number) => {
    await until(async () => (await refusals(userId)) >= atLeast);
    await sleep(300);
    return refusals(userId);
  };

  it('the retry that joins the first attempt in flight is not counted again (no false admin alert from one tap)', async () => {
    const id = uid();
    await rt.db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, address) VALUES ($1,'9555500601','r5_retrier','Retrier',TRUE,TRUE,$2::jsonb)`,
      [id, JSON.stringify({ name: 'R', phone: '9000000001', line1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' })],
    );
    const s = await rt.io.connect(await rt.tokenFor('r5_retrier'));
    const bid = { lotId: liveLot, amount: 100, requestId: randomUUID() };
    const bids = await Promise.all([s.send('bid:place', bid), s.send('bid:place', bid)]);
    expect(bids.map((r) => r.code)).toEqual(['LINKED_ACCOUNT', 'LINKED_ACCOUNT']);
    expect(await settled(id, 1)).toBe(1);
    const buy = { lotId: buyNowLot, qty: 1, expectedPricePaise: 349_00, requestId: randomUUID() };
    const buys = await Promise.all([s.send('buynow:purchase', buy), s.send('buynow:purchase', buy)]);
    expect(buys.map((r) => r.code)).toEqual(['LINKED_ACCOUNT', 'LINKED_ACCOUNT']);
    expect(await settled(id, 2)).toBe(2);
    // Two real taps are two refusals, so 3 a day still alerts the admins.
    expect((await s.send('bid:place', { ...bid, requestId: randomUUID() })).code).toBe('LINKED_ACCOUNT');
    expect(await settled(id, 3)).toBe(3);
    const alerts = (await rt.db.query(`SELECT title FROM notifications WHERE kind = 'ops_alert' AND title LIKE '@r5_retrier:%'`)).rows;
    expect(alerts).toEqual([{ title: '@r5_retrier: 3 linked-account refusals in 24 hours' }]);
  });
});

// ------------------------------------------------------------------ B1: unique document numbers
describe('B1: receipt and statement numbers come from serials, not id prefixes', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });
  const receiptNo = async (orderId: string) => Number((await a.db.query('SELECT receipt_no FROM orders WHERE id = $1', [orderId])).rows[0].receipt_no);
  const sellerNo = async (userId: string) => Number((await a.db.query('SELECT seller_no FROM sellers WHERE user_id = $1', [userId])).rows[0].seller_no);

  it('receipts: "BOLI-R-" + receipt_no padded to 6 digits, the same on every copy; more digits past 999999', async () => {
    const dadaId = await a.userId('diecast_dada');
    const rohanId = await a.userId('rohan_hw');
    const [rohan, dada, admin] = [await a.login('9000000002'), await a.login('9000000001'), await a.login('9999999999')];
    const first = await addOrder(a.db, dadaId, rohanId);
    const second = await addOrder(a.db, dadaId, rohanId);
    const n = await receiptNo(first);
    expect(n).toBeGreaterThan(0);
    expect(await receiptNo(second)).toBe(n + 1);
    const expected = `BOLI-R-${String(n).padStart(6, '0')}`;
    expect(expected).toMatch(/^BOLI-R-\d{6}$/);
    for (const token of [rohan, dada, admin]) {
      const r = await a.call('GET', `/api/orders/${first}/receipt`, token);
      expect(r.status).toBe(200);
      expect(r.body.receiptNumber).toBe(expected);
    }
    expect((await a.call('GET', `/api/orders/${second}/receipt`, rohan)).body.receiptNumber).toBe(`BOLI-R-${String(n + 1).padStart(6, '0')}`);
    await a.db.query(`SELECT setval('orders_receipt_no_seq', 999999)`);
    const big = await addOrder(a.db, dadaId, rohanId);
    expect((await a.call('GET', `/api/orders/${big}/receipt`, rohan)).body.receiptNumber).toBe('BOLI-R-1000000');
    // Two orders can never share a number.
    await expect(a.db.query('UPDATE orders SET receipt_no = $2 WHERE id = $1', [second, n])).rejects.toMatchObject({ code: '23505' });
  });

  it('statements: "BOLI-S-<YYYYMM>-" + seller_no padded to 5 digits; a new seller gets the next number and keeps it', async () => {
    const dadaId = await a.userId('diecast_dada');
    const cardWaliId = await a.userId('card_wali');
    const dada = await a.login('9000000001');
    const cardWali = await a.login('9000000004');
    const [dn, cn] = [await sellerNo(dadaId), await sellerNo(cardWaliId)];
    expect(dn).not.toBe(cn);
    const r = await a.call('GET', '/api/seller/statements?month=2026-01', dada);
    expect(r.status).toBe(200);
    expect(r.body.statementNumber).toBe(`BOLI-S-202601-${String(dn).padStart(5, '0')}`);
    expect(r.body.statementNumber).toMatch(/^BOLI-S-202601-\d{5}$/);
    expect((await a.call('GET', '/api/seller/statements?month=2026-01', cardWali)).body.statementNumber).toBe(
      `BOLI-S-202601-${String(cn).padStart(5, '0')}`,
    );

    const max = Number((await a.db.query('SELECT MAX(seller_no) AS m FROM sellers')).rows[0].m);
    const token = await a.login('9555500301');
    const id = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500301'`)).rows[0].id as string;
    expect((await a.call('POST', '/api/seller/apply', token, applyBody('9555500301'))).status).toBe(200);
    expect(await sellerNo(id)).toBe(max + 1);
    // Rejected and applying again: same seller, same number.
    const admin = await a.login('9999999999');
    expect((await a.call('POST', `/api/admin/sellers/${id}/reject`, admin, { note: 'PAN name does not match' })).status).toBe(200);
    expect((await a.call('POST', '/api/seller/apply', token, applyBody('9555500301', 'Ravi Stamps'))).status).toBe(200);
    expect(await sellerNo(id)).toBe(max + 1);
    await a.db.query(`SELECT setval('sellers_seller_no_seq', 99999)`);
    const big = await a.login('9555500302');
    expect((await a.call('POST', '/api/seller/apply', big, applyBody('9555500302'))).status).toBe(200);
    const bigId = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500302'`)).rows[0].id as string;
    expect(await sellerNo(bigId)).toBe(100000);
  });
});

describe('007_round_5 migration', () => {
  it('numbers existing orders and sellers by (created_at, id) in byte order, is idempotent, continues the serials, is mirrored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boli-r5-mig-'));
    for (const f of listMigrations().filter((f) => f < '007')) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = await createTestDb();
    try {
      expect(await migrate(db, dir)).toContain('006_round_4');
      // A database from before round 5. 'B' sorts before 'a' in byte order (but after it in most locales).
      const user = (id: string, phone: string) =>
        db.query(`INSERT INTO users (id, phone, handle, address) VALUES ($1,$2,$1,'{"name":"N","phone":"9876500000","line1":"1 Road","city":"Pune","state":"MH","pincode":"411001"}'::jsonb)`, [id, phone]);
      const seller = async (id: string, phone: string, createdAt: string) => {
        await user(id, phone);
        await db.query(
          `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status, created_at)
           VALUES ($1,$1,'diecast','ABCDE1234F','1234','SBIN0001234','{}'::jsonb,'approved',$2)`,
          [id, createdAt],
        );
        await db.query(`INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise) VALUES ($1,$1,'S','diecast',now(),'ended',0)`, [id]);
      };
      await seller('sel-a', '9000000101', '2025-01-01T00:00:00Z');
      await seller('sel-B', '9000000102', '2025-01-01T00:00:00Z');
      await seller('sel-c', '9000000103', '2024-12-01T00:00:00Z');
      await user('buyer-1', '9000000201');
      await user('buyer-2', '9000000202');
      const order = (id: string, show: string, buyer: string, createdAt: string) =>
        db.query(
          `INSERT INTO orders (id, show_id, buyer_id, seller_id, commission_bps, created_at) VALUES ($1,$2,$3,$2,800,$4)`,
          [id, show, buyer, createdAt],
        );
      await order('ord-a', 'sel-a', 'buyer-1', '2025-02-01T00:00:00Z');
      await order('ord-B', 'sel-a', 'buyer-2', '2025-02-01T00:00:00Z');
      await order('ord-c', 'sel-B', 'buyer-1', '2025-01-15T00:00:00Z');

      copyFileSync(join(MIGRATIONS_DIR, '007_round_5.sql'), join(dir, '007_round_5.sql'));
      expect(await migrate(db, dir)).toEqual(['007_round_5']);
      const numbers = async () => ({
        orders: Object.fromEntries((await db.query('SELECT id, receipt_no FROM orders ORDER BY id')).rows.map((r) => [r.id, Number(r.receipt_no)])),
        sellers: Object.fromEntries((await db.query('SELECT user_id, seller_no FROM sellers ORDER BY user_id')).rows.map((r) => [r.user_id, Number(r.seller_no)])),
      });
      const expected = { orders: { 'ord-c': 1, 'ord-B': 2, 'ord-a': 3 }, sellers: { 'sel-c': 1, 'sel-B': 2, 'sel-a': 3 } };
      expect(await numbers()).toEqual(expected);

      // Re-running the file changes nothing; the serials continue after the backfill and never move backwards.
      const sql = readFileSync(join(MIGRATIONS_DIR, '007_round_5.sql'), 'utf8');
      await db.tx((q) => q.exec(sql));
      expect(await numbers()).toEqual(expected);
      await order('ord-new', 'sel-B', 'buyer-2', new Date().toISOString());
      await seller('sel-new', '9000000104', new Date().toISOString());
      await db.tx((q) => q.exec(sql));
      await order('ord-new2', 'sel-c', 'buyer-1', new Date().toISOString());
      const after = await numbers();
      expect([after.orders['ord-new'], after.orders['ord-new2'], after.sellers['sel-new']]).toEqual([4, 5, 4]);
      await expect(db.query('UPDATE orders SET receipt_no = 1 WHERE id = $1', ['ord-new'])).rejects.toMatchObject({ code: '23505' });
      await expect(db.query('UPDATE sellers SET seller_no = NULL WHERE user_id = $1', ['sel-new'])).rejects.toMatchObject({ code: '23502' });
      const { rows: idx } = await db.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN ('orders_receipt_no_key', 'sellers_seller_no_key') ORDER BY 1`,
      );
      expect(idx.map((r) => r.indexname)).toEqual(['orders_receipt_no_key', 'sellers_seller_no_key']);
      expect(readFileSync(join(MIGRATIONS_DIR, '..', 'schema.sql'), 'utf8')).toContain(sql.trim());
    } finally {
      await db.close();
    }
    // A fresh database starts both serials at 1.
    const fresh = await createTestDb();
    try {
      await migrate(fresh);
      await fresh.query(`INSERT INTO users (id, phone, handle) VALUES ('u1','9000000301','u1')`);
      await fresh.query(
        `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address) VALUES ('u1','S','diecast','ABCDE1234F','1234','SBIN0001234','{}'::jsonb)`,
      );
      expect(Number((await fresh.query(`SELECT seller_no FROM sellers WHERE user_id = 'u1'`)).rows[0].seller_no)).toBe(1);
    } finally {
      await fresh.close();
    }
  });
});

// ------------------------------------------------------------------ B2: legal names in Indian scripts
describe('B2: legal names typed with ZWJ / ZWNJ (Indian-language keyboards)', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });
  // Malayalam chillu letters (virama + ZWJ), Devanagari half form (virama + ZWJ), Kannada (virama + ZWNJ).
  const MALAYALAM = '\u0D05\u0D28\u0D4D\u200D\u0D35\u0D30\u0D4D\u200D \u0D38\u0D3E\u0D26\u0D24\u0D4D\u0D24\u0D4D';
  const HINDI = '\u0915\u094D\u200D\u0937\u092E\u093E \u091F\u094D\u0930\u0947\u0921\u0930\u094D\u0938';
  const KANNADA = '\u0CB6\u0CCD\u200C\u0CB0\u0CC0\u0CA8\u0CBF\u0CB5\u0CBE\u0CB8 \u0CB0\u0CBE\u0CB5\u0CCD';
  const legalNameOf = async (userId: string) => (await a.db.query('SELECT legal_name FROM sellers WHERE user_id = $1', [userId])).rows[0]?.legal_name;

  it('apply and PATCH accept them; joiners at the edges are dropped; joiners alone or other invisible characters are refused', async () => {
    const token = await a.login('9555500311');
    const id = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500311'`)).rows[0].id as string;
    const refused = async (name: string, re: RegExp) => {
      const r = await a.call('POST', '/api/seller/apply', token, applyBody('9555500311', name));
      expect([r.status, r.body.code], JSON.stringify(name)).toEqual([400, 'VALIDATION']);
      expect(r.body.error).toMatch(re);
    };
    await refused('\u200D\u200C', /Enter your legal name/);
    await refused('\u200D\u0915\u200C', /Enter your legal name/); // one letter once the edges go
    await refused('Arjun\u202EMehta', /letters, digits/); // right-to-left override: could reverse text on receipts
    await refused('Arjun\u200BMehta', /letters, digits/); // zero-width space
    await refused('Arjun\u2066Mehta', /letters, digits/); // directional isolate
    await refused('Arjun\u00ADMehta', /letters, digits/); // soft hyphen
    expect(await legalNameOf(id)).toBeUndefined();
    const ok = await a.call('POST', '/api/seller/apply', token, applyBody('9555500311', `\u200C ${MALAYALAM} \u200D`));
    expect(ok.status).toBe(200);
    expect(await legalNameOf(id)).toBe(MALAYALAM);

    const other = await a.login('9555500312');
    const otherId = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500312'`)).rows[0].id as string;
    expect((await a.call('POST', '/api/seller/apply', other, applyBody('9555500312', HINDI))).status).toBe(200);
    expect(await legalNameOf(otherId)).toBe(HINDI);

    // A legacy seller adds theirs with PATCH.
    const dada = await a.login('9000000001');
    const dadaId = await a.userId('diecast_dada');
    const bad = await a.call('PATCH', '/api/seller/me', dada, { legalName: '\u200C\u200C' });
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION']);
    const patched = await a.call('PATCH', '/api/seller/me', dada, { legalName: KANNADA });
    expect([patched.status, patched.body.legalName]).toEqual([200, KANNADA]);
    expect(await legalNameOf(dadaId)).toBe(KANNADA);
  });

  it('a name that ENDS in an old-style chillu (virama + ZWJ) keeps its final joiner: Arjun Menon in Malayalam round-trips unchanged', async () => {
    // Arjun Menon in Malayalam: both words end in consonant + virama + ZWJ (old-style chillu). Dropping that last ZWJ would
    // print a different spelling on receipts and statements.
    const ARJUN_MENON = '\u0D05\u0D30\u0D4D\u200D\u0D1C\u0D41\u0D28\u0D4D\u200D \u0D2E\u0D47\u0D28\u0D4B\u0D28\u0D4D\u200D';
    const token = await a.login('9555500313');
    const id = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500313'`)).rows[0].id as string;
    expect((await a.call('POST', '/api/seller/apply', token, applyBody('9555500313', ARJUN_MENON))).status).toBe(200);
    expect(await legalNameOf(id)).toBe(ARJUN_MENON);
    expect((await a.call('GET', '/api/seller/me', token)).body.legalName).toBe(ARJUN_MENON);
    // PATCH (a legacy seller), with whitespace around it: the spaces go, the chillu joiner stays.
    const cardWali = await a.login('9000000004');
    const cardWaliId = await a.userId('card_wali');
    const patched = await a.call('PATCH', '/api/seller/me', cardWali, { legalName: `  ${ARJUN_MENON}  ` });
    expect([patched.status, patched.body.legalName]).toEqual([200, ARJUN_MENON]);
    expect(await legalNameOf(cardWaliId)).toBe(ARJUN_MENON);
    // A joiner at the end that follows a letter (not a combining mark), or a space, still means nothing and goes.
    const plain = await a.login('9555500314');
    const plainId = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500314'`)).rows[0].id as string;
    expect((await a.call('POST', '/api/seller/apply', plain, applyBody('9555500314', 'Ravi Kumar\u200D \u200C'))).status).toBe(200);
    expect(await legalNameOf(plainId)).toBe('Ravi Kumar');
  });

  it('pre-launch audit: a huge legal name is refused at once, and the linear trim matches the old regex', async () => {
    // A long run of spaces followed by a letter made the old end-anchored regex quadratic (~3 min for 200 KB, all
    // auctions frozen). The raw text is now capped before trimming.
    const token = await a.login('9555500315');
    const t0 = performance.now();
    const r = await a.call('POST', '/api/seller/apply', token, applyBody('9555500315', `a${' '.repeat(190_000)}b`));
    const ms = performance.now() - t0;
    expect([r.status, r.body.code]).toEqual([400, 'VALIDATION']);
    expect(r.body.error).toMatch(/at most 120 characters/);
    expect(ms).toBeLessThan(2000);
    // Just under the cap: trimmed in linear time, the spaces inside collapsed to one.
    const t1 = performance.now();
    expect(trimLegalName(`a${' '.repeat(298)}b`)).toBe('a b');
    expect(trimLegalName(`${' '.repeat(100_000)}x${' '.repeat(100_000)}`)).toBe('x');
    expect(performance.now() - t1).toBeLessThan(500);
    // Same results as the round-5 regexes on the edge cases.
    const old = (s: string) => s.replace(/^[\s\u200C\u200D]+/u, '').replace(/(?:\s|(?<!\p{M})[\u200C\u200D])+$/u, '').replace(/\s+/g, ' ');
    const cases = [
      '  Arjun   Mehta ', '\u200C Ravi \u200D', 'Ravi Kumar\u200D \u200C', '\u0D2E\u0D47\u0D28\u0D4B\u0D28\u0D4D\u200D',
      '\u0D28\u0D4D\u200D\u200D', 'abc\u200D\u200D', 'abc \u200D', '\u200D\u200C', ' ', '', '\u0915\u094D\u200D',
      `x\u{1D165}\u200D`, // an astral combining mark keeps the joiner after it, as the regex did
    ];
    for (const c of cases) expect(trimLegalName(c), JSON.stringify(c)).toBe(old(c));
  });
});

// ------------------------------------------------------------------ B3: admin lists say who deleted their account
describe('B3: the admin users and sellers lists carry deletedAt', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  it('null for live accounts, the deletion time (ISO) for deleted ones', async () => {
    const admin = await a.login('9999999999');
    const token = await a.login('9555500321');
    const id = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500321'`)).rows[0].id as string;
    expect((await a.call('POST', '/api/seller/apply', token, applyBody('9555500321'))).status).toBe(200);
    expect((await a.call('DELETE', '/api/me', token, { confirm: 'DELETE' })).status).toBe(200);
    const deletedAt = new Date((await a.db.query('SELECT deleted_at FROM users WHERE id = $1', [id])).rows[0].deleted_at).toISOString();
    const handle = (await a.db.query('SELECT handle FROM users WHERE id = $1', [id])).rows[0].handle as string;

    const users = (await a.call('GET', `/api/admin/users?q=${handle}`, admin)).body;
    expect(users.find((u: any) => u.id === id)).toMatchObject({ deletedAt });
    const rohan = (await a.call('GET', '/api/admin/users?q=rohan_hw', admin)).body.find((u: any) => u.handle === 'rohan_hw');
    expect(rohan).toHaveProperty('deletedAt', null);

    const closed = (await a.call('GET', '/api/admin/sellers?status=closed', admin)).body;
    expect(closed.find((s: any) => s.userId === id)).toMatchObject({ status: 'closed', deletedAt });
    const approved = (await a.call('GET', '/api/admin/sellers?status=approved', admin)).body;
    expect(approved.length).toBeGreaterThan(0);
    for (const s of approved) expect(s).toHaveProperty('deletedAt', null);
  });
});

// ------------------------------------------------------------------ B4: more limits in platform.rules
describe('B4: GET /api/platform rules include the export and delivery-phone limits', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });

  it('exportsPerDay and addressPhoneChangesPerDay are the constants the routes enforce', async () => {
    const { rules } = (await a.call('GET', '/api/platform')).body;
    expect([EXPORTS_PER_DAY, ADDRESS_PHONE_CHANGES_PER_DAY]).toEqual([3, 5]);
    expect(rules).toMatchObject({ exportsPerDay: EXPORTS_PER_DAY, addressPhoneChangesPerDay: ADDRESS_PHONE_CHANGES_PER_DAY });
    expect(Number.isInteger(rules.exportsPerDay) && Number.isInteger(rules.addressPhoneChangesPerDay)).toBe(true);
  });
});

// ------------------------------------------------------------------ B5: socket rate-limit penalty
describe('B5: after the flood disconnect, that user (or guest IP) is refused for the penalty period', () => {
  let rt: RT;
  beforeAll(async () => {
    rt = await makeRealtime({ rules: { ...loadConfig({}).rules, socketEventsPerWindow: 8, socketWindowMs: 60_000 } });
    // The in-memory sockets have no HTTP request: give them one whose address is the handshake's `ip` field.
    Object.defineProperty(FakeSocket.prototype, 'request', {
      configurable: true,
      get(this: FakeSocket) {
        const ip = this.handshake.auth.ip;
        return typeof ip === 'string' ? { headers: {}, socket: { remoteAddress: ip } } : undefined;
      },
    });
  });
  afterAll(async () => {
    delete (FakeSocket.prototype as any).request;
    await rt?.close();
  });
  const flood = async (s: FakeSocket) => {
    for (let i = 0; i < 200 && s.connected; i++) await s.send('time:sync', { t0: i });
    expect(s.connected).toBe(false);
  };
  const refusal = (p: Promise<FakeSocket>) => p.then(() => null, (e) => e as Error & { data?: any });
  const later = async <T>(ms: number, fn: () => Promise<T>) => {
    const clock = rt.ctx.clock;
    rt.ctx.clock = () => Date.now() + ms;
    try {
      return await fn();
    } finally {
      rt.ctx.clock = clock;
    }
  };

  it('signed in: RATE_LIMITED with the seconds to wait, until the penalty ends; other users are not affected', async () => {
    expect(RATE_PENALTY_MS).toBe(60_000);
    const token = await rt.tokenFor('rohan_hw');
    await flood(await rt.io.connect(token, { ip: '10.1.1.1' }));
    const err = await refusal(rt.io.connect(token, { ip: '10.9.9.9' })); // a new IP doesn't help
    expect(err?.message).toBe('RATE_LIMITED');
    const wait = err?.data?.retryAfterSeconds;
    expect(wait).toBeGreaterThanOrEqual(55);
    expect(wait).toBeLessThanOrEqual(60);
    expect(err?.data).toEqual({ code: 'RATE_LIMITED', error: `Too many requests. Try again in ${wait} s.`, retryAfterSeconds: wait, retry: true });
    // Someone else, even on the same IP, connects normally.
    const priya = await rt.io.connect(await rt.tokenFor('priya_cards'), { ip: '10.1.1.1' });
    expect(priya.data.user).toBeTruthy();
    expect((await priya.send('time:sync', { t0: 1 })).ok).toBe(true);
    // 30 s in: still refused, with the time that is left; after the period: back in.
    const half = await later(30_000, () => refusal(rt.io.connect(token)));
    expect(half?.data?.retryAfterSeconds).toBeLessThanOrEqual(30);
    const back = await later(RATE_PENALTY_MS + 1_000, () => rt.io.connect(token, { ip: '10.1.1.1' }));
    expect(back.data.user.handle).toBe('rohan_hw');
  });

  it('guest: keyed by IP; a signed-in user behind the same IP is not refused (carrier NAT)', async () => {
    await flood(await rt.io.connect(undefined, { ip: '10.2.2.2' }));
    expect((await refusal(rt.io.connect(undefined, { ip: '10.2.2.2' })))?.data).toMatchObject({ code: 'RATE_LIMITED', retry: true });
    expect((await rt.io.connect(undefined, { ip: '10.2.2.3' })).connected).toBe(true);
    const signedIn = await rt.io.connect(await rt.tokenFor('diecast_dada'), { ip: '10.2.2.2' });
    expect(signedIn.data.user.handle).toBe('diecast_dada');
    // A guest whose address is unknown can't be keyed: nothing to refuse (and nothing remembered).
    await flood(await rt.io.connect());
    expect((await rt.io.connect()).connected).toBe(true);
  });

  it('only a flood counts: refusals spread over a long session never add up to a disconnect and a penalty', async () => {
    const token = await rt.tokenFor('card_wali');
    const s = await rt.io.connect(token, { ip: '10.3.3.3' });
    const burst = async (n: number) => {
      for (let i = 0; i < n; i++) expect((await s.send('time:sync', { t0: i })).code).toBe('RATE_LIMITED');
    };
    for (let i = 0; i < 8; i++) expect((await s.send('time:sync', { t0: i })).ok).toBe(true); // the bucket's 8
    await burst(59); // a hot minute: one refusal short of the limit
    // An hour later (the bucket is still empty in this test), another hot minute: the old refusals have expired.
    await later(3_600_000, () => burst(59));
    expect(s.connected).toBe(true);
    expect((await refusal(rt.io.connect(token, { ip: '10.3.3.3' })))).toBeNull();
    // 60 refusals inside one minute are a flood.
    await later(3_600_000, async () => {
      await burst(1);
      expect(s.connected).toBe(false);
      expect((await refusal(rt.io.connect(token)))?.data?.code).toBe('RATE_LIMITED');
    });
  });
});

// ------------------------------------------------------------------ B6: seller apply vs account deletion
describe('B6: a seller application racing an account deletion (or a ban) creates nothing', () => {
  let a: App;
  beforeAll(async () => {
    a = await makeApp({}, { io: new FakeIo() as any, autoTimers: false });
  });
  afterAll(async () => {
    await a?.close();
  });
  const sellerRow = async (id: string) => (await a.db.query('SELECT status FROM sellers WHERE user_id = $1', [id])).rows[0];

  it('the deletion commits right after the application\'s auth check: 401, no pending seller for the deleted user', async () => {
    const token = await a.login('9555500331');
    const id = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500331'`)).rows[0].id as string;
    const hook = afterQuery(a.db, 'u.deleted_at IS NULL', () => deleteAccount(a.ctx, id));
    let r;
    try {
      r = await a.call('POST', '/api/seller/apply', token, applyBody('9555500331'));
    } finally {
      hook.restore();
    }
    expect(hook.fired()).toBe(true);
    expect([r.status, r.body.code]).toEqual([401, 'UNAUTHENTICATED']);
    expect((await a.db.query('SELECT deleted_at IS NOT NULL AS gone FROM users WHERE id = $1', [id])).rows[0].gone).toBe(true);
    expect(await sellerRow(id)).toBeUndefined();
  });

  it('a ban that lands after the auth check: 403 BANNED, nothing created; a normal application still works', async () => {
    const token = await a.login('9555500332');
    const id = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500332'`)).rows[0].id as string;
    const hook = afterQuery(a.db, 'u.deleted_at IS NULL', () =>
      a.db.query('UPDATE users SET banned = TRUE, token_version = token_version + 1 WHERE id = $1', [id]),
    );
    let r;
    try {
      r = await a.call('POST', '/api/seller/apply', token, applyBody('9555500332'));
    } finally {
      hook.restore();
    }
    expect([r.status, r.body.code]).toEqual([403, 'BANNED']);
    expect(await sellerRow(id)).toBeUndefined();

    const ok = await a.login('9555500333');
    const okId = (await a.db.query(`SELECT id FROM users WHERE phone = '9555500333'`)).rows[0].id as string;
    expect((await a.call('POST', '/api/seller/apply', ok, applyBody('9555500333'))).status).toBe(200);
    const again = await a.call('POST', '/api/seller/apply', ok, applyBody('9555500333'));
    expect([again.status, again.body]).toEqual([409, { code: 'ALREADY_APPLIED', error: 'Application already pending' }]);
    expect(await sellerRow(okId)).toEqual({ status: 'pending' });
  });
});
