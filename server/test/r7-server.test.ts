// Round 7: founder metrics (GET /api/admin/growth, docs/round-7.md).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, migrate, type Db } from '../src/db/index.ts';
import { seedDemo } from '../src/db/seed.ts';
import { uid } from '../src/lib/util.ts';
import { growth, istWeekStart } from '../src/services/growth.ts';
import { makeApp } from './realtime-harness.ts';

const iso = (ms: number) => new Date(ms).toISOString();

describe('istWeekStart', () => {
  it('is Monday 00:00 IST', () => {
    // Wednesday 12 June 2030, noon IST → Monday 10 June, 00:00 IST.
    expect(iso(istWeekStart(Date.parse('2030-06-12T06:30:00Z')))).toBe('2030-06-09T18:30:00.000Z');
    // Monday 00:10 IST starts its own week; Sunday 23:50 IST still belongs to the one before.
    expect(iso(istWeekStart(Date.parse('2030-06-09T18:40:00Z')))).toBe('2030-06-09T18:30:00.000Z');
    expect(iso(istWeekStart(Date.parse('2030-06-09T18:20:00Z')))).toBe('2030-06-02T18:30:00.000Z');
    expect(iso(istWeekStart(Date.parse('2030-06-09T18:30:00Z')))).toBe('2030-06-09T18:30:00.000Z');
  });
});

describe('growth()', () => {
  // The demo data is from 2026: well outside every window below.
  const NOW = Date.parse('2030-06-12T06:30:00Z'); // Wednesday, week of Monday 10 June (IST)
  let db: Db;
  let dada: string;
  let cardWali: string;

  beforeAll(async () => {
    db = await createTestDb();
    await migrate(db);
    await seedDemo(db);
    const id = async (handle: string) => (await db.query('SELECT id FROM users WHERE handle = $1', [handle])).rows[0].id as string;
    dada = await id('diecast_dada');
    cardWali = await id('card_wali');

    let phone = 9000000200;
    const user = async (createdAt: string) => {
      const u = uid();
      await db.query('INSERT INTO users (id, phone, handle, created_at) VALUES ($1,$2,$3,$4)', [u, String(phone++), `u_${u.slice(0, 8)}`, createdAt]);
      return u;
    };
    // Signups: 1 in the week of 27 May, 2 in the week of 3 June, 2 in this week.
    const b1 = await user('2030-05-27T05:00:00Z');
    await user('2030-06-03T05:00:00Z');
    await user('2030-06-04T05:00:00Z');
    const b2 = await user('2030-06-10T05:00:00Z');
    const b3 = await user('2030-06-11T05:00:00Z');
    // A seller approved in the week of 3 June (the account itself is older).
    const s3 = uid();
    await db.query('INSERT INTO users (id, phone, handle) VALUES ($1, $2, $3)', [s3, String(phone++), 'seller_three']);
    await db.query(
      `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status, approved_at)
       VALUES ($1,'Third Store','diecast','ABCDE1234F','1111','HDFC0001234','{}'::jsonb,'approved','2030-06-04T06:00:00Z')`,
      [s3],
    );

    const show = async (seller: string, startedAt: string, peak: number) => {
      const s = uid();
      await db.query(
        `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, ended_at, shipping_fee_paise, peak_viewers)
         VALUES ($1,$2,'Show','diecast',$3,'ended',$3,$3::timestamptz + interval '1 hour',7900,$4)`,
        [s, seller, startedAt, peak],
      );
      return s;
    };
    let pos = 0;
    const lot = async (showId: string, status: string, ran: boolean) => {
      const l = uid();
      await db.query(
        `INSERT INTO lots (id, show_id, position, title, type, status, started_at, quantity_sold) VALUES ($1,$2,$3,'Lot','auction',$4,$5,$6)`,
        [l, showId, ++pos, status, ran ? '2030-06-01T00:00:00Z' : null, status === 'sold' ? 1 : 0],
      );
      return l;
    };
    const order = async (showId: string, buyer: string, seller: string, status: string, createdAt: string, items: [string, number][], refunded = 0) => {
      const o = uid();
      const total = items.reduce((a, [, p]) => a + p, 0);
      await db.query(
        `INSERT INTO orders (id, show_id, buyer_id, seller_id, status, items_total_paise, total_paise, refunded_paise, commission_bps, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,0,$8)`,
        [o, showId, buyer, seller, status, total, refunded, createdAt],
      );
      for (const [l, p] of items) {
        await db.query(`INSERT INTO order_items (id, order_id, lot_id, title, price_paise, kind) VALUES ($1,$2,$3,'Lot',$4,'auction')`, [uid(), o, l, p]);
      }
    };

    // Week of 27 May: b1's first order.
    const old = await show(dada, '2030-05-28T14:00:00Z', 10);
    await order(old, b1, dada, 'completed', '2030-05-28T14:30:00Z', [[await lot(old, 'sold', true), 100_00]]);
    // Week of 3 June: b1 again (a repeat buyer); one lot sold, one passed, one never run.
    const a = await show(dada, '2030-06-05T14:00:00Z', 40);
    const a1 = await lot(a, 'sold', true);
    await lot(a, 'unsold', true);
    await lot(a, 'pending', false);
    await order(a, b1, dada, 'delivered', '2030-06-05T14:30:00Z', [[a1, 1000_00]]);
    // This week: b2 and b3 buy for the first time; b1's order here was refunded (left out everywhere).
    const b = await show(dada, '2030-06-11T09:00:00Z', 20);
    await order(b, b2, dada, 'paid', '2030-06-11T09:30:00Z', [[await lot(b, 'sold', true), 500_00]]);
    const c = await show(cardWali, '2030-06-11T12:00:00Z', 30);
    const c1 = await lot(c, 'sold', true);
    const c2 = await lot(c, 'sold', true);
    await order(c, b1, cardWali, 'refunded', '2030-06-11T12:30:00Z', [[c1, 300_00]]);
    await order(c, b3, cardWali, 'paid', '2030-06-11T12:40:00Z', [[c2, 200_00]], 50_00); // partly refunded
  });
  afterAll(() => db.close());

  it('reports each IST week, newest first, with refunds left out', async () => {
    const g = await growth(db, NOW);
    expect(g.weeks).toHaveLength(8);
    const zero = { signups: 0, buyers: 0, firstTimeBuyers: 0, repeatBuyers: 0, orders: 0, gmv: 0, shows: 0, avgPeakViewers: null, offered: 0, sold: 0, sellThrough: null, newSellers: 0 };
    expect(g.weeks[0]).toEqual({
      ...zero, start: '2030-06-09T18:30:00.000Z', partial: true,
      signups: 2, buyers: 2, firstTimeBuyers: 2, orders: 2, gmv: 650_00,
      shows: 2, avgPeakViewers: 25, offered: 3, sold: 2, sellThrough: 2 / 3,
    });
    expect(g.weeks[1]).toEqual({
      ...zero, start: '2030-06-02T18:30:00.000Z', partial: false,
      signups: 2, buyers: 1, repeatBuyers: 1, orders: 1, gmv: 1000_00,
      shows: 1, avgPeakViewers: 40, offered: 2, sold: 1, sellThrough: 0.5, newSellers: 1,
    });
    expect(g.weeks[2]).toEqual({
      ...zero, start: '2030-05-26T18:30:00.000Z', partial: false,
      signups: 1, buyers: 1, firstTimeBuyers: 1, orders: 1, gmv: 100_00, shows: 1, avgPeakViewers: 10, offered: 1, sold: 1, sellThrough: 1,
    });
    for (const w of g.weeks.slice(3)) expect({ ...w, start: '', partial: false }).toEqual({ ...zero, start: '', partial: false });
    expect(g.weeks[7].start).toBe('2030-04-21T18:30:00.000Z');
  });

  it('gives the all-time repeat rate and the top sellers of the last 30 days', async () => {
    const g = await growth(db, NOW);
    expect(g.repeatRate).toEqual({ buyers: 3, repeatBuyers: 1, rate: 1 / 3 });
    expect(g.topSellers).toEqual([
      { sellerId: dada, storeName: 'Diecast Dada', orders: 3, gmv: 1600_00, shows: 3, avgPeakViewers: 23.3 },
      { sellerId: cardWali, storeName: 'Card Wali', orders: 1, gmv: 150_00, shows: 1, avgPeakViewers: 30 },
    ]);
    // Twenty days later the order of 28 May is out of the 30 days; and only 4 weeks were asked for.
    const later = await growth(db, NOW + 20 * 86_400_000, 4);
    expect(later.weeks).toHaveLength(4);
    expect(later.topSellers[0]).toMatchObject({ storeName: 'Diecast Dada', orders: 2, gmv: 1500_00, shows: 2 });
  });
});

describe('GET /api/admin/growth', () => {
  let a: Awaited<ReturnType<typeof makeApp>>;
  beforeAll(async () => {
    a = await makeApp();
  });
  afterAll(() => a.close());

  it('is for admins only and takes 1 to 26 weeks', async () => {
    const admin = await a.login('9999999999');
    const r = await a.call('GET', '/api/admin/growth', admin);
    expect(r.status).toBe(200);
    expect(r.body.weeks).toHaveLength(8);
    expect(r.body.weeks[0]).toMatchObject({ partial: true, signups: expect.any(Number) });
    expect(r.body.weeks[0].start).toBe(iso(istWeekStart(Date.now())));
    expect((await a.call('GET', '/api/admin/growth?weeks=12', admin)).body.weeks).toHaveLength(12);
    expect((await a.call('GET', '/api/admin/growth?weeks=500', admin)).body.weeks).toHaveLength(8);
    const buyer = await a.login('9000000002');
    expect((await a.call('GET', '/api/admin/growth', buyer)).status).toBe(403);
    expect((await a.call('GET', '/api/admin/growth')).status).toBe(401);
  });
});
