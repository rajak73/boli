// Round 6: audience numbers, the seller's show recap and the login security check (docs/round-6.md).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { createTestDb, migrate, MIGRATIONS_DIR, type Db } from '../src/db/index.ts';
import { seedDemo } from '../src/db/seed.ts';
import { uid } from '../src/lib/util.ts';
import { CHALLENGE_AFTER_NETWORKS } from '../src/routes/auth.ts';
import { AudienceRecorder } from '../src/services/audience.ts';
import { captchaFromEnv, createCaptchaVerifier, PhoneNetworks, TURNSTILE_VERIFY_URL, type CaptchaTransport } from '../src/services/captcha.ts';
import { classifyLots, type RecapLotRow } from '../src/services/recap.ts';
import type { SmsConfig, SmsTransport } from '../src/services/sms.ts';
import { securityHeaders } from '../src/web.ts';
import { FakeIo, makeApp } from './realtime-harness.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until fn() returns true (up to ~6 s). */
async function until(fn: () => Promise<boolean>) {
  for (let i = 0; i < 300 && !(await fn()); i++) await sleep(20);
}

describe('009_round_6 migration', () => {
  it('adds the audience columns, is idempotent, and is mirrored in schema.sql', async () => {
    const db = await createTestDb();
    try {
      await migrate(db);
      const sql = readFileSync(join(MIGRATIONS_DIR, '009_round_6.sql'), 'utf8');
      await db.tx((q) => q.exec(sql)); // a second run changes nothing
      const { rows } = await db.query(
        `SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = current_schema() AND column_name IN ('peak_viewers', 'peak_viewers_at', 'unique_viewers', 'viewers_at_close')
         ORDER BY table_name, column_name`,
      );
      expect(rows.map((r) => `${r.table_name}.${r.column_name}:${r.is_nullable}`)).toEqual([
        'lots.viewers_at_close:YES',
        'shows.peak_viewers:NO',
        'shows.peak_viewers_at:YES',
        'shows.unique_viewers:NO',
      ]);
      expect(readFileSync(join(MIGRATIONS_DIR, '..', 'schema.sql'), 'utf8')).toContain(sql.trim());
    } finally {
      await db.close();
    }
  });
});

describe('AudienceRecorder', () => {
  let db: Db;
  let showId: string;
  let lotId: string;
  const numbers = async () =>
    (await db.query('SELECT peak_viewers, peak_viewers_at, unique_viewers FROM shows WHERE id = $1', [showId])).rows[0];

  beforeAll(async () => {
    db = await createTestDb();
    await migrate(db);
    await seedDemo(db);
    const { rows } = await db.query(`SELECT s.id AS show_id, l.id AS lot_id FROM shows s JOIN lots l ON l.show_id = s.id LIMIT 1`);
    showId = rows[0].show_id;
    lotId = rows[0].lot_id;
  });
  afterAll(() => db.close());

  it('writes the peak and the different people, batched, and never lowers them', async () => {
    let now = Date.parse('2026-11-20T14:00:00Z');
    const rec = new AudienceRecorder(db, () => now, 10, 60_000);
    rec.joined(showId, 'u:a', 1);
    now += 1000;
    rec.joined(showId, 'u:b', 2);
    rec.joined(showId, 'u:a', 2); // the same person again (a second tab): one person
    now += 1000;
    rec.joined(showId, 's:guest-1', 3);
    expect(rec.peek(showId)).toEqual({ peak: 3, unique: 3 });
    await until(async () => (await numbers()).unique_viewers === 3);
    const n = await numbers();
    expect(n.peak_viewers).toBe(3);
    expect(new Date(n.peak_viewers_at).toISOString()).toBe('2026-11-20T14:00:02.000Z');

    // A restarted server starts counting from zero; its smaller numbers don't lower what's stored.
    rec.stop();
    const fresh = new AudienceRecorder(db, () => now + 60_000, 10, 60_000);
    fresh.joined(showId, 'u:c', 1);
    await fresh.flushNow();
    expect(await numbers()).toMatchObject({ peak_viewers: 3, unique_viewers: 3 });
    expect(new Date((await numbers()).peak_viewers_at).toISOString()).toBe('2026-11-20T14:00:02.000Z');

    // A higher peak moves the time with it.
    for (const k of ['u:d', 'u:e', 'u:f']) fresh.joined(showId, k, fresh.peek(showId)!.unique + 1);
    await fresh.flushNow();
    expect(await numbers()).toMatchObject({ peak_viewers: 4, unique_viewers: 4 });
    expect(new Date((await numbers()).peak_viewers_at).toISOString()).toBe('2026-11-20T14:01:02.000Z');
    fresh.stop();
  });

  it('keeps a show through a quiet moment and forgets it once its room stays empty', async () => {
    const rec = new AudienceRecorder(db, Date.now, 5, 60);
    rec.joined(showId, 'u:x', 1);
    rec.emptied(showId);
    await sleep(20);
    rec.joined(showId, 'u:y', 1); // someone came back before the forget delay
    await sleep(120);
    expect(rec.peek(showId)).toMatchObject({ unique: 2 });
    rec.emptied(showId);
    await until(async () => rec.peek(showId) === null);
    expect(rec.peek(showId)).toBeNull();
    rec.stop();
  });

  it('adds up people from separate visits until the show closes, then writes and forgets them', async () => {
    const other = (await db.query('SELECT id FROM shows WHERE id <> $1 LIMIT 1', [showId])).rows[0].id as string;
    const rec = new AudienceRecorder(db, Date.now, 60_000, 60_000);
    for (const k of ['u:w1', 'u:w2', 'u:w3']) rec.joined(other, k, 1); // the waiting room, the day before
    rec.emptied(other); // everyone left: the numbers stay (fix review: a reset counted only the largest visit)
    for (const k of ['u:l1', 'u:l2', 'u:w1']) rec.joined(other, k, 2); // live: two new people and one returning
    expect(rec.peek(other)).toEqual({ peak: 2, unique: 5 });
    rec.showClosed(other);
    expect(rec.peek(other)).toBeNull(); // who joined is forgotten at once
    await until(async () => (await db.query('SELECT unique_viewers FROM shows WHERE id = $1', [other])).rows[0].unique_viewers === 5);
    expect((await db.query('SELECT peak_viewers, unique_viewers FROM shows WHERE id = $1', [other])).rows[0]).toEqual({ peak_viewers: 2, unique_viewers: 5 });
    rec.stop();
  });

  it('records the people watching when a lot closes, and writes what is pending on close()', async () => {
    const rec = new AudienceRecorder(db, Date.now, 60_000, 60_000);
    rec.lotClosed(lotId, 17);
    rec.joined(showId, 'u:p1', 50);
    await rec.close(); // the 60 s batch timer never fires: close() writes it
    expect((await db.query('SELECT viewers_at_close FROM lots WHERE id = $1', [lotId])).rows[0].viewers_at_close).toBe(17);
    expect((await numbers()).peak_viewers).toBe(50);
    rec.joined(showId, 'u:p2', 99); // after close: ignored
    await sleep(20);
    expect((await numbers()).peak_viewers).toBe(50);
  });
});

describe('classifyLots', () => {
  const lot = (o: Partial<RecapLotRow> & { id: string }): RecapLotRow => ({
    title: o.id, type: 'auction', status: 'pending', quantity_sold: 0, bid_count: 0, relisted_from: null, viewers_at_close: null, ...o,
  });

  it('counts a lot relisted in the same show once, through the copy that ran', () => {
    const lots = [
      lot({ id: 'a', status: 'unsold' }),
      lot({ id: 'a2', status: 'sold', quantity_sold: 1, relisted_from: 'a' }),
      lot({ id: 'b', status: 'unsold' }),
      lot({ id: 'b2', relisted_from: 'b' }), // relisted but never opened: b still counts as offered and passed
      lot({ id: 'c', status: 'cancelled' }),
      lot({ id: 'd', type: 'buy_now' }), // a Buy Now listing is offered once the show went live
      lot({ id: 'e', type: 'buy_now', quantity_sold: 2, status: 'sold_out' }),
    ];
    expect(classifyLots(lots, true, new Set(['a2', 'e']))).toEqual({ listed: 6, offered: 4, sold: 2, notRun: 1 });
    // Never live: only the lots that actually ran count as offered.
    expect(classifyLots([lot({ id: 'd', type: 'buy_now' }), lot({ id: 'p' })], false, new Set())).toEqual({ listed: 2, offered: 0, sold: 0, notRun: 2 });
  });

  it('keeps the sales of a Buy Now listing relisted for its remaining stock (fix review)', () => {
    const lots = [
      lot({ id: 'bn', type: 'buy_now', status: 'withdrawn', quantity_sold: 2 }), // sold 2 of 5, then withdrawn
      lot({ id: 'bn2', type: 'buy_now', relisted_from: 'bn' }), // the remaining 3, relisted: sold none
    ];
    expect(classifyLots(lots, true, new Set(['bn']))).toEqual({ listed: 2, offered: 2, sold: 1, notRun: 0 });
  });

  it('counts only sales whose order stands, and lots that ran before they were cancelled (fix review)', () => {
    const lots = [
      lot({ id: 's1', status: 'sold', quantity_sold: 1, started_at: '2026-11-20T15:00:00Z' }),
      lot({ id: 's2', status: 'sold', quantity_sold: 1, started_at: '2026-11-20T15:01:00Z' }), // its order was refunded
      lot({ id: 'k', status: 'cancelled', started_at: '2026-11-20T15:02:00Z' }), // stopped by the admin while live
      lot({ id: 'x', status: 'cancelled' }), // removed before it ran
      lot({ id: 'u', status: 'pending' }), // undo start clears started_at: it never ran
    ];
    expect(classifyLots(lots, true, new Set(['s1']))).toEqual({ listed: 4, offered: 3, sold: 1, notRun: 1 });
  });
});

describe('the show recap (GET /api/seller/shows/:id)', () => {
  let a: Awaited<ReturnType<typeof makeApp>>;
  beforeAll(async () => {
    a = await makeApp({}, { autoTimers: false });
  });
  afterAll(() => a.close());

  it('reports audience, sell-through, bidding and buyers of an ended show', async () => {
    const db = a.db;
    const dada = await a.userId('diecast_dada');
    const rohan = await a.userId('rohan_hw');
    const priya = await a.userId('priya_cards');
    const cardWali = await a.userId('card_wali');
    const showId = uid();
    await db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, ended_at, shipping_fee_paise,
                          peak_viewers, peak_viewers_at, unique_viewers)
       VALUES ($1,$2,'Recap show','diecast',now() - interval '2 hours','ended',now() - interval '2 hours',now() - interval '1 hour',7900,
               42, now() - interval '90 minutes', 120)`,
      [showId, dada],
    );
    const lots: Record<string, string> = {};
    const addLot = async (key: string, pos: number, cols: Record<string, unknown>) => {
      lots[key] = uid();
      const c = { type: 'auction', status: 'pending', quantity: 1, quantity_sold: 0, bid_count: 0, final_price_paise: null, winner_id: null,
        relisted_from: null, viewers_at_close: null, ...cols };
      await db.query(
        `INSERT INTO lots (id, show_id, position, title, type, status, quantity, quantity_sold, bid_count, final_price_paise, winner_id,
                           relisted_from, viewers_at_close)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [lots[key], showId, pos, `Lot ${key}`, c.type, c.status, c.quantity, c.quantity_sold, c.bid_count, c.final_price_paise, c.winner_id,
          c.relisted_from ? lots[c.relisted_from as string] : null, c.viewers_at_close],
      );
    };
    await addLot('L1', 1, { status: 'sold', quantity_sold: 1, bid_count: 7, final_price_paise: 1000_00, winner_id: rohan, viewers_at_close: 30 });
    await addLot('L2', 2, { status: 'unsold', viewers_at_close: 25 });
    await addLot('L3', 3, { status: 'sold', quantity_sold: 1, bid_count: 3, final_price_paise: 500_00, winner_id: priya, relisted_from: 'L2', viewers_at_close: 20 });
    await addLot('L4', 4, { type: 'buy_now', quantity: 5, quantity_sold: 2 });
    await addLot('L5', 5, {});
    await addLot('L6', 6, { status: 'cancelled' });
    await addLot('L7', 7, { type: 'buy_now' });

    const order = async (buyer: string, show: string, status: string, createdAt: string, items: [string, number][]) => {
      const id = uid();
      const total = items.reduce((s, [, p]) => s + p, 0);
      await db.query(
        `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, total_paise, commission_bps, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7)`,
        [id, show, buyer, dada, status, total, createdAt],
      );
      for (const [lotKey, price] of items) {
        await db.query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,$4,$5,'auction')`,
          [uid(), id, lots[lotKey] ?? lotKey, `Lot ${lotKey}`, price]);
      }
    };
    // Rohan bought from this store before (another show, ten days ago).
    const oldShow = uid();
    await db.query(
      `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise) VALUES ($1,$2,'Old','diecast',now() - interval '10 days','ended',7900)`,
      [oldShow, dada],
    );
    const oldLot = uid();
    await db.query(`INSERT INTO lots (id, show_id, position, title, type, status) VALUES ($1,$2,1,'Old lot','auction','sold')`, [oldLot, oldShow]);
    lots.OLD = oldLot;
    await order(rohan, oldShow, 'completed', new Date(Date.now() - 10 * 86_400_000).toISOString(), [['OLD', 100_00]]);
    const during = new Date(Date.now() - 100 * 60_000).toISOString();
    await order(rohan, showId, 'paid', during, [['L1', 1000_00], ['L4', 200_00], ['L4', 200_00]]);
    await order(priya, showId, 'paid', during, [['L3', 500_00]]);
    await order(cardWali, showId, 'refunded', during, [['L7', 9999_00]]); // refunded: left out everywhere

    const bid = (lotKey: string, user: string, amount: number) =>
      db.query('INSERT INTO bids (id, lot_id, user_id, amount_paise) VALUES ($1,$2,$3,$4)', [uid(), lots[lotKey], user, amount]);
    for (let i = 0; i < 4; i++) await bid('L1', rohan, 100_00 * (2 * i + 2));
    for (let i = 0; i < 3; i++) await bid('L1', priya, 100_00 * (2 * i + 1));
    await bid('L3', priya, 400_00);
    await bid('L3', priya, 500_00);
    await bid('L3', rohan, 450_00);

    for (const [user, text, system] of [[rohan, 'Hi!', false], [priya, 'Nice car', false], [rohan, 'Ship fast pls', false], [null, '🎉 won', true]] as const) {
      await db.query('INSERT INTO chat_messages (id, show_id, user_id, text, system) VALUES ($1,$2,$3,$4,$5)', [uid(), showId, user, text, system]);
    }
    await db.query('INSERT INTO show_reminders (user_id, show_id) VALUES ($1,$3),($2,$3)', [rohan, priya, showId]);
    // Two follows during the show; the demo follows (Rohan's and Priya's) are from "now", after the show ended.
    const admin = await a.userId('boli_admin');
    await db.query(
      `INSERT INTO follows (follower_id, seller_id, created_at) VALUES ($1,$3,now() - interval '90 minutes'),($2,$3,now() - interval '80 minutes')`,
      [admin, cardWali, dada],
    );

    const token = await a.login('9000000001');
    const r = await a.call('GET', `/api/seller/shows/${showId}`, token);
    expect(r.status).toBe(200);
    expect(r.body.recap).toEqual({
      durationMinutes: 60,
      audience: { peak: 42, peakAt: expect.any(String), unique: 120, reminders: 2, newFollowers: 2 },
      lots: { listed: 6, offered: 4, sold: 3, notRun: 1, itemsSold: 4, sellThrough: 0.75 },
      activity: { bids: 10, bidders: 2, chatMessages: 3 },
      buyers: { total: 2, firstOrderOnBoli: 1, returning: 1 },
      sales: {
        averageItemPaise: 475_00,
        topItem: { lotId: lots.L1, title: 'Lot L1', pricePaise: 1000_00, bids: 7, viewersAtClose: 30 },
      },
    });
    expect(r.body.lots.find((l: any) => l.id === lots.L2).viewersAtClose).toBe(25);

    // Not ended yet: no recap. Another seller's show: not found, as before.
    const upcoming = (await db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled' LIMIT 1`, [dada])).rows[0].id;
    expect((await a.call('GET', `/api/seller/shows/${upcoming}`, token)).body.recap).toBeNull();
    const other = await a.login('9000000004');
    expect((await a.call('GET', `/api/seller/shows/${showId}`, other)).status).toBe(404);
  });
});

describe('audience recording in the running app', () => {
  it('counts each person once, never the host, records lot closes, and stops counting once the show ended', async () => {
    const io = new FakeIo();
    const a = await makeApp({}, { io: io as any, autoTimers: false });
    try {
      const seller = await a.login('9000000001');
      const rohanTok = await a.login('9000000002');
      const priyaTok = await a.login('9000000003');
      const walTok = await a.login('9000000004');
      const dada = await a.userId('diecast_dada');
      const rohan = await a.userId('rohan_hw');
      const show = (await a.db.query(`SELECT id FROM shows WHERE seller_id = $1 AND status = 'scheduled' ORDER BY scheduled_at LIMIT 1`, [dada])).rows[0].id;
      expect((await a.call('POST', `/api/seller/shows/${show}/go-live`, seller)).status).toBe(200);

      const join = async (token?: string) => {
        const s = await io.connect(token);
        expect((await s.send('show:join', { showId: show })).ok).toBe(true);
        return s;
      };
      await join(seller); // the host's Studio: never counted
      await join(rohanTok);
      await join(rohanTok); // Rohan's second tab: still one person
      await join(priyaTok);
      const guest = await join();
      expect(a.ctx.viewerCount(show)).toBe(3);

      const lot = (await a.call('GET', `/api/seller/shows/${show}`, seller)).body.lots[0];
      expect((await a.call('POST', `/api/seller/lots/${lot.id}/start`, seller, {})).status).toBe(200);
      await a.ctx.engine.placeBid(rohan, lot.id, lot.startPricePaise || 100);
      await a.ctx.engine.finalizeNow(lot.id);
      const closed = async () => (await a.db.query('SELECT viewers_at_close FROM lots WHERE id = $1', [lot.id])).rows[0].viewers_at_close;
      await until(async () => (await closed()) !== null);
      expect(await closed()).toBe(3);

      guest.disconnect();
      expect((await a.call('POST', `/api/seller/shows/${show}/end`, seller)).status).toBe(200);
      const numbers = async () => (await a.db.query('SELECT peak_viewers, unique_viewers FROM shows WHERE id = $1', [show])).rows[0];
      await until(async () => (await numbers()).unique_viewers === 3);
      expect(await numbers()).toEqual({ peak_viewers: 3, unique_viewers: 3 });

      // Someone opening the ended show isn't part of its audience.
      await join(walTok);
      await a.built.close(); // writes whatever is still pending
      expect(await numbers()).toEqual({ peak_viewers: 3, unique_viewers: 3 });
    } finally {
      await a.built.close();
      await a.db.close();
    }
  }, 30_000);
});

// ------------------------------------------------------------------ the login challenge (Turnstile)

const MSG91: SmsConfig = { provider: 'msg91', authKey: 'MSG91AUTHKEY0123456789', templateId: '64c8f2a1d6fc0567e1234567' };
/** Cloudflare's always-pass test keys: allowed in development and tests only. */
const KEYS = { siteKey: '1x00000000000000000000AA', secretKey: '1x0000000000000000000000000000000AA' };
/** Keys shaped like real ones. */
const REAL = { siteKey: '0x4AAAAAAAboliSiteKey', secretKey: '0x4AAAAAAAboliSecretKey' };

/** A fake Cloudflare: 'good' passes, anything else fails; `mode` simulates outages. Records every call. */
function cloudflare() {
  const calls: { url: string; body: URLSearchParams }[] = [];
  let mode: 'normal' | 'http-500' | 'http-429' | 'http-400' | 'throw' | 'hang' | 'bad-secret' = 'normal';
  const transport: CaptchaTransport = async (url, init) => {
    calls.push({ url, body: new URLSearchParams(init.body) });
    if (mode === 'throw') throw new Error('ECONNRESET');
    if (mode === 'hang') {
      await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    if (mode === 'http-500') return { ok: false, status: 500, json: async () => ({}) };
    if (mode === 'http-429') return { ok: false, status: 429, json: async () => ({}) };
    if (mode === 'http-400') return { ok: false, status: 400, json: async () => ({}) };
    const response = new URLSearchParams(init.body).get('response');
    const body = mode === 'bad-secret'
      ? { success: false, 'error-codes': ['invalid-input-secret'] }
      : response === 'good' ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] };
    return { ok: true, status: 200, json: async () => body };
  };
  return { calls, transport, set: (m: typeof mode) => (mode = m) };
}

describe('captcha config and verifier', () => {
  it('needs both keys or neither', () => {
    expect(captchaFromEnv({})).toEqual({ problems: [] });
    expect(captchaFromEnv({ TURNSTILE_SITE_KEY: REAL.siteKey }).problems[0]).toMatch(/half configured/);
    expect(captchaFromEnv({ TURNSTILE_SECRET_KEY: REAL.secretKey }).problems[0]).toMatch(/half configured/);
    expect(captchaFromEnv({ TURNSTILE_SITE_KEY: REAL.siteKey, TURNSTILE_SECRET_KEY: REAL.siteKey }).problems[0]).toMatch(/are the same/);
    expect(captchaFromEnv({ TURNSTILE_SITE_KEY: 'has space', TURNSTILE_SECRET_KEY: REAL.secretKey }).problems[0]).toMatch(/SITE_KEY looks wrong/);
    expect(captchaFromEnv({ TURNSTILE_SITE_KEY: ` ${REAL.siteKey} `, TURNSTILE_SECRET_KEY: REAL.secretKey })).toEqual({ captcha: REAL, problems: [] });
    expect(createCaptchaVerifier(undefined)).toBeNull();
    // Cloudflare's test keys (always pass / always fail) only in development (fix review).
    const test = { TURNSTILE_SITE_KEY: KEYS.siteKey, TURNSTILE_SECRET_KEY: KEYS.secretKey };
    expect(captchaFromEnv(test).problems).toEqual([
      "TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY are Cloudflare's test keys (1x00…, 2x00…, 3x00…): use your widget's real keys",
    ]);
    expect(captchaFromEnv({ ...test, TURNSTILE_SECRET_KEY: '2x0000000000000000000000000000000AA' }).problems).toHaveLength(1);
    expect(captchaFromEnv(test, { allowTestKeys: true })).toEqual({ captcha: KEYS, problems: [] });
  });

  it('asks Cloudflare and tells a failed answer from an outage', async () => {
    const cf = cloudflare();
    const v = createCaptchaVerifier(KEYS, { transport: cf.transport, timeoutMs: 50 })!;
    expect(v.siteKey).toBe(KEYS.siteKey);
    expect(await v.verify('good', '203.0.113.9')).toBe('ok');
    expect(cf.calls[0].url).toBe(TURNSTILE_VERIFY_URL);
    expect(Object.fromEntries(cf.calls[0].body)).toEqual({ secret: KEYS.secretKey, response: 'good', remoteip: '203.0.113.9' });
    expect(await v.verify('forged')).toBe('failed');
    expect(cf.calls[1].body.has('remoteip')).toBe(false);
    for (const mode of ['http-500', 'throw', 'hang', 'bad-secret'] as const) {
      cf.set(mode);
      expect(await v.verify('good', '203.0.113.9')).toBe('unavailable');
    }
    // A 4xx is something a caller might provoke: it fails rather than letting the request through (fix review).
    for (const mode of ['http-429', 'http-400'] as const) {
      cf.set(mode);
      expect(await v.verify('good', '203.0.113.9')).toBe('failed');
    }
  });

  it('remembers the networks of each phone for an hour, and stays bounded', () => {
    const n = new PhoneNetworks(3_600_000, 3);
    n.add('9000000002', 'a', 0);
    n.add('9000000002', 'b', 1000);
    n.add('9000000002', 'a', 2000); // the same network again
    expect(n.others('9000000002', 'c', 2000)).toBe(2);
    expect(n.others('9000000002', 'a', 2000)).toBe(1);
    expect(n.others('9000000002', 'c', 3_601_000)).toBe(1); // 'b' (1000) left the window; 'a' (2000) is still in it
    expect(n.others('9000000002', 'c', 3_602_000)).toBe(0);
    for (const p of ['9000000003', '9000000004', '9000000005', '9000000006']) n.add(p, 'x', 5000);
    expect(n.others('9000000003', 'y', 5000)).toBe(0); // evicted: only the 3 most recent phones are kept
    expect(n.others('9000000006', 'y', 5000)).toBe(1);
  });
});

describe('the login challenge on code requests', () => {
  const PHONE = '9000000077';
  async function challengeApp(captcha: boolean) {
    const texts: unknown[] = [];
    const sms: SmsTransport = async (req) => {
      texts.push(req);
      return { status: 200, body: JSON.stringify({ type: 'success', request_id: 'r' }) };
    };
    const cf = cloudflare();
    const a = await makeApp(
      { devOtp: undefined, rateLimit: true, sms: MSG91, ...(captcha ? { captcha: KEYS } : {}) },
      { smsTransport: sms, captchaTransport: cf.transport },
    );
    let now = Date.now();
    a.ctx.clock = () => now;
    const request = (ip: string, captchaToken?: string) =>
      a.call('POST', '/api/auth/otp/request', null, { phone: PHONE, ...(captchaToken === undefined ? {} : { captchaToken }) }, { remoteAddress: ip });
    return { a, cf, texts, request, advance: (ms: number) => (now += ms) };
  }

  it('asks once a phone saw requests from two other networks, and never uses up its codes without an answer', async () => {
    expect(CHALLENGE_AFTER_NETWORKS).toBe(2);
    const t = await challengeApp(true);
    try {
      expect((await t.request('198.51.100.1')).status).toBe(200); // home Wi-Fi
      expect((await t.request('198.51.100.2')).status).toBe(200); // mobile data
      expect(t.texts).toHaveLength(2);

      const asked = await t.request('198.51.100.3');
      expect(asked.status).toBe(403);
      expect(asked.body).toMatchObject({ code: 'CAPTCHA_REQUIRED', siteKey: KEYS.siteKey });
      // 20 more tries without an answer: no text, no call to Cloudflare, nothing counted against the phone.
      for (let i = 0; i < 20; i++) expect((await t.request(`198.51.100.${10 + i}`)).body.code).toBe('CAPTCHA_REQUIRED');
      expect(t.texts).toHaveLength(2);
      expect(t.cf.calls).toHaveLength(0);

      const forged = await t.request('198.51.100.3', 'forged');
      expect(forged.status).toBe(403);
      expect(forged.body).toMatchObject({ code: 'CAPTCHA_FAILED', siteKey: KEYS.siteKey });
      expect(t.texts).toHaveLength(2);

      const solved = await t.request('198.51.100.3', 'good');
      expect(solved.status).toBe(200);
      expect(t.texts).toHaveLength(3);
      expect(t.cf.calls.at(-1)!.body.get('remoteip')).toBe('198.51.100.3');

      // The owner's own two networks still need no answer... until those are also "other" networks for a new one.
      t.advance(31_000);
      expect((await t.request('198.51.100.1')).body.code).toBe('CAPTCHA_REQUIRED'); // 3 other networks seen now
      // An hour later the phone starts fresh.
      t.advance(3_600_000);
      expect((await t.request('198.51.100.1')).status).toBe(200);

      // A Cloudflare outage doesn't stop logins (the per-phone quotas still hold).
      t.advance(31_000);
      expect((await t.request('198.51.100.2')).status).toBe(200);
      t.advance(31_000);
      t.cf.set('throw');
      expect((await t.request('198.51.100.40')).body.code).toBe('CAPTCHA_REQUIRED'); // no answer at all: still asked
      expect((await t.request('198.51.100.40', 'anything')).status).toBe(200);
      // ...but only 3 times per phone an hour (fix review: an outage, or a way to provoke one, can't reopen the gap).
      expect((await t.request('198.51.100.41', 'anything')).status).toBe(200);
      expect((await t.request('198.51.100.42', 'anything')).status).toBe(200);
      const capped = await t.request('198.51.100.43', 'anything');
      expect(capped.status).toBe(429);
      expect(capped.body.error).toBe("We couldn't run the security check. Try again in a few minutes.");
    } finally {
      await t.a.close();
    }
  });

  it('never asks on a network where the phone already logged in (fix review)', async () => {
    const t = await challengeApp(true);
    try {
      expect((await t.request('198.51.100.1')).status).toBe(200);
      const code = new URL((t.texts.at(-1) as { url: string }).url).searchParams.get('otp')!;
      const v = await t.a.call('POST', '/api/auth/otp/verify', null, { phone: PHONE, code }, { remoteAddress: '198.51.100.1' });
      expect(v.status).toBe(200);
      // Two more networks ask (one solves the check): every other network now needs it.
      expect((await t.request('198.51.100.2')).status).toBe(200);
      expect((await t.request('198.51.100.3', 'good')).status).toBe(200);
      expect((await t.request('198.51.100.4')).body.code).toBe('CAPTCHA_REQUIRED');
      t.advance(31_000);
      // The owner's home network, where they logged in: no check.
      expect((await t.request('198.51.100.1')).status).toBe(200);
    } finally {
      await t.a.close();
    }
  });

  it('is off without the keys', async () => {
    const off = await challengeApp(false);
    try {
      for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4']) expect((await off.request(ip)).status).toBe(200);
      expect(off.texts).toHaveLength(4);
    } finally {
      await off.a.close();
    }
  });

  it('lets the page load Turnstile (CSP) only when the challenge is on', () => {
    const csp = (config: ReturnType<typeof loadConfig>) => {
      const headers: Record<string, string> = {};
      const res = { setHeader: (k: string, v: string) => (headers[k] = v) };
      const req = { path: '/login', secure: false, get: () => 'boli.in' };
      securityHeaders(config, { imageOrigin: () => '' } as any)(req as any, res as any, () => undefined);
      return headers['Content-Security-Policy'];
    };
    const off = csp(loadConfig({ pgliteDir: 'memory://' }));
    expect(off).toContain("script-src 'self' https://checkout.razorpay.com;");
    expect(off).not.toContain('challenges.cloudflare.com');
    const on = csp(loadConfig({ pgliteDir: 'memory://', captcha: KEYS }));
    expect(on).toContain("script-src 'self' https://checkout.razorpay.com https://challenges.cloudflare.com;");
    expect(on).toContain('frame-src https://api.razorpay.com https://checkout.razorpay.com https://challenges.cloudflare.com;');
  });
});
