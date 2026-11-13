// Wave 2, seller + admin routes: exposure limit override (A), start price override and undo start (E), shared
// device/IP signals in the admin live view and the Reports tab (F), and the "starts in 15 minutes" push job (G).
// Real HTTP API, injected in-process (no network ports).
import inject from 'light-my-request';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { uid } from '../src/lib/util.ts';
import { DEFAULT_BID_LIMIT_PAISE } from '../src/services/auction.ts';
import { runJobsOnce } from '../src/services/jobs.ts';
import { creditTopup } from '../src/services/wallet.ts';
import type { PushSubscriptionInput, TransportOptions } from '../src/services/push.ts';

let built: BuiltApp;
const pushed: { endpoint: string; payload: any; options: TransportOptions }[] = [];

async function call(method: string, url: string, token?: string, payload?: unknown) {
  const res = await inject(built.app as any, {
    method: method as any,
    url,
    payload: payload as any,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
}

async function login(phone: string) {
  await call('POST', '/api/auth/otp/request', undefined, { phone });
  const r = await call('POST', '/api/auth/otp/verify', undefined, { phone, code: '123456' });
  expect(r.status).toBe(200);
  return r.body.token as string;
}

const userId = async (handle: string) => (await built.ctx.db.query('SELECT id FROM users WHERE handle=$1', [handle])).rows[0].id as string;

/** A live show of `sellerId` with auction lots at these start prices (in run-sheet order). */
async function liveShow(sellerId: string, starts: number[]) {
  const showId = uid();
  await built.ctx.db.query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, started_at, shipping_fee_paise)
     VALUES ($1,$2,'Wave 2 show','diecast',now(),'live',now(),7900)`,
    [showId, sellerId],
  );
  const lots: string[] = [];
  for (let i = 0; i < starts.length; i++) {
    const id = uid();
    await built.ctx.db.query(
      `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, timer_seconds) VALUES ($1,$2,$3,$4,'auction',$5,30)`,
      [id, showId, i + 1, `Lot ${i + 1}`, starts[i]],
    );
    lots.push(id);
  }
  return { showId, lots };
}

const audits = async (action: string, targetId: string) =>
  (await built.ctx.db.query('SELECT actor_id, details FROM admin_actions WHERE action = $1 AND target_id = $2 ORDER BY created_at', [action, targetId])).rows;

describe('wave 2 seller + admin routes', () => {
  let dada: string, cardWali: string, rohan: string, admin: string;
  let dadaId: string, cardWaliId: string, rohanId: string, priyaId: string;

  beforeAll(async () => {
    built = await buildApp(
      {
        pgliteDir: 'memory://',
        seedDemo: true,
        uploadsDir: mkdtempSync(join(tmpdir(), 'boli-wave2-up-')),
        // Push on, with a fake transport (no network): the keys are never used to sign anything real.
        webPush: { publicKey: 'BPub', privateKey: 'priv', subject: 'mailto:ops@example.com' },
      },
      {
        startJobs: false,
        autoTimers: false,
        pushTransport: async (sub: PushSubscriptionInput, payload: string, options: TransportOptions) => {
          pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), options });
        },
      },
    );
    [dada, cardWali, rohan, admin] = await Promise.all([login('9000000001'), login('9000000004'), login('9000000002'), login('9999999999')]);
    [dadaId, cardWaliId, rohanId, priyaId] = await Promise.all(['diecast_dada', 'card_wali', 'rohan_hw', 'priya_cards'].map(userId));
  });
  afterAll(async () => {
    await built?.close();
  });

  // ---------------------------------------------------------------- A: bid limit override
  describe('admin bid limit (A)', () => {
    it('sets, shows and clears a user override, audited, and the engine enforces it', async () => {
      const list = await call('GET', '/api/admin/users?q=rohan_hw', admin);
      expect(list.status).toBe(200);
      expect(list.body[0]).toMatchObject({ handle: 'rohan_hw', bidLimitPaise: null, effectiveBidLimitPaise: DEFAULT_BID_LIMIT_PAISE });
      expect(typeof list.body[0].exposurePaise).toBe('number');

      const set = await call('PATCH', `/api/admin/users/${rohanId}`, admin, { bidLimitPaise: 50_00, reason: 'Chargeback on first top-up' });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ ok: true, changed: true, bidLimitPaise: 50_00, effectiveBidLimitPaise: 50_00 });
      expect(await audits('user.bid_limit', rohanId)).toEqual([
        { actor_id: await userId('boli_admin'), details: { from: null, to: 50_00, reason: 'Chargeback on first top-up' } },
      ]);
      // The same value again changes nothing and writes no second audit row.
      expect((await call('PATCH', `/api/admin/users/${rohanId}`, admin, { bidLimitPaise: 50_00 })).body.changed).toBe(false);
      expect(await audits('user.bid_limit', rohanId)).toHaveLength(1);

      const { showId, lots } = await liveShow(dadaId, [100]);
      expect((await call('POST', `/api/seller/lots/${lots[0]}/start`, dada)).status).toBe(200);
      await expect(built.ctx.engine.placeBid(rohanId, lots[0], 100)).rejects.toMatchObject({ code: 'BID_LIMIT', extra: { limitPaise: 50_00 } });

      const clear = await call('PATCH', `/api/admin/users/${rohanId}`, admin, { bidLimitPaise: null });
      expect(clear.body).toMatchObject({ changed: true, bidLimitPaise: null, effectiveBidLimitPaise: DEFAULT_BID_LIMIT_PAISE });
      expect((await audits('user.bid_limit', rohanId)).at(-1)!.details).toEqual({ from: 50_00, to: null });
      await built.ctx.engine.placeBid(rohanId, lots[0], 100);
      await built.ctx.engine.cancelActive(showId);
      expect((await call('POST', `/api/seller/shows/${showId}/end`, dada)).status).toBe(200);
    });

    it('validates the input and is admin-only', async () => {
      for (const bad of [{ bidLimitPaise: -1 }, { bidLimitPaise: 12.5 }, { bidLimitPaise: '5000' }, {}, { bidLimitPaise: 100, extra: 1 }]) {
        expect((await call('PATCH', `/api/admin/users/${priyaId}`, admin, bad)).status).toBe(400);
      }
      expect((await call('PATCH', `/api/admin/users/${priyaId}`, admin, { bidLimitPaise: 1_00_00_000_01 })).status).toBe(400);
      expect((await call('PATCH', `/api/admin/users/nobody`, admin, { bidLimitPaise: 100 })).status).toBe(404);
      expect((await call('PATCH', `/api/admin/users/${priyaId}`, rohan, { bidLimitPaise: 100 })).status).toBe(403);
    });
  });

  // ---------------------------------------------------------------- E: Studio speed
  describe('start price override and undo start (E)', () => {
    it('starts at an override price, undoes an unbid lot, and refuses once someone bid', async () => {
      const { showId, lots } = await liveShow(dadaId, [100, 200]);
      const started = await call('POST', `/api/seller/lots/${lots[0]}/start`, dada, { startPricePaise: 50_00 });
      expect(started.status).toBe(200);
      expect(started.body).toMatchObject({ lotId: lots[0], startPrice: 50_00, minNextBid: 50_00 });

      const undo = await call('POST', `/api/seller/lots/${lots[0]}/undo-start`, dada);
      expect(undo.status).toBe(200);
      expect(undo.body).toEqual({ ok: true, lotId: lots[0], showId, status: 'pending' });
      const { rows } = await built.ctx.db.query('SELECT status, start_price_paise FROM lots WHERE id = $1', [lots[0]]);
      expect(rows[0]).toEqual({ status: 'pending', start_price_paise: 100 });
      expect(built.ctx.engine.activeLot(showId)).toBeNull();
      const again = await call('POST', `/api/seller/lots/${lots[0]}/undo-start`, dada);
      expect(again.status).toBe(409); // review round 2: engine state refusals are 409, like every route's
      expect(again.body.code).toBe('NOT_LIVE');

      // Start next picks the pulled lot again (it kept its place), at an override price.
      const next = await call('POST', `/api/seller/shows/${showId}/start-next`, dada, { startPricePaise: 20_00 });
      expect(next.status).toBe(200);
      expect(next.body).toMatchObject({ lotId: lots[0], startPrice: 20_00 });
      await built.ctx.engine.placeBid(priyaId, lots[0], 20_00);
      const refused = await call('POST', `/api/seller/lots/${lots[0]}/undo-start`, dada);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'HAS_BIDS', bidCount: 1 });

      // Someone else's lot.
      const notMine = await call('POST', `/api/seller/lots/${lots[0]}/undo-start`, cardWali);
      expect(notMine.status).toBe(404); // round 4 B7: same answer as an unknown lot
      expect(notMine.body.code).toBe('NOT_FOUND');
      await built.ctx.engine.cancelActive(showId);
      expect((await call('POST', `/api/seller/shows/${showId}/end`, dada)).status).toBe(200);
    });

    it('validates the override price', async () => {
      const { showId, lots } = await liveShow(dadaId, [100]);
      for (const startPricePaise of [50, 99.5, '100', null]) {
        expect((await call('POST', `/api/seller/lots/${lots[0]}/start`, dada, { startPricePaise })).status).toBe(400);
      }
      expect((await call('POST', `/api/seller/shows/${showId}/start-next`, dada, { startPricePaise: 10 })).status).toBe(400);
      expect(built.ctx.engine.activeLot(showId)).toBeNull();
      expect((await call('POST', `/api/seller/shows/${showId}/end`, dada)).status).toBe(200);
    });
  });

  // ---------------------------------------------------------------- F: trust signals
  describe('admin live view: bidders sharing a device or IP with the seller (F)', () => {
    it('lists them per live show, device and IP flagged separately', async () => {
      const { db, engine } = built.ctx;
      const { showId, lots } = await liveShow(cardWaliId, [100]);
      // Every test login came from 127.0.0.1: start from a clean slate so only the rows below count.
      await db.query('UPDATE users SET last_ip = NULL WHERE id IN ($1,$2,$3)', [cardWaliId, rohanId, priyaId]);
      await db.query('DELETE FROM user_devices WHERE user_id IN ($1,$2,$3)', [cardWaliId, rohanId, priyaId]);
      // A buyer with nothing in common with the seller.
      const plainId = uid();
      await db.query(
        `INSERT INTO users (id, phone, handle, is_adult, address) VALUES ($1,'9876501234','plain_buyer',TRUE,$2::jsonb)`,
        [plainId, JSON.stringify({ name: 'P', phone: '9876501234', line1: 'x', city: 'Pune', state: 'MH', pincode: '411001' })],
      );
      const topupId = uid();
      await db.query(`INSERT INTO topups (id, user_id, amount_paise, provider) VALUES ($1,$2,100000,'dev')`, [topupId, plainId]);
      await db.tx((q) => creditTopup(q, topupId, 'test'));
      const shillDevice = `dev-${uid()}`;
      await db.query(
        `INSERT INTO user_devices (user_id, device_id, first_ip, last_ip) VALUES ($1,$2,'49.36.1.1','49.36.1.1'), ($3,$2,'49.36.9.9','49.36.9.9')`,
        [cardWaliId, shillDevice, rohanId],
      );
      await db.query(`INSERT INTO user_devices (user_id, device_id, first_ip, last_ip) VALUES ($1,$2,'49.36.1.1','49.36.1.1')`, [
        priyaId, `dev-${uid()}`,
      ]);
      await engine.startLot(cardWaliId, lots[0]);
      await engine.placeBid(rohanId, lots[0], 100, { deviceId: shillDevice, ip: '49.36.9.9' });
      await engine.placeBid(priyaId, lots[0], 1_100, { ip: '10.1.1.1' });
      // A bidder with nothing in common with the seller is not listed.
      await engine.placeBid(plainId, lots[0], 2_100, { deviceId: `dev-${uid()}`, ip: '10.9.9.9' });

      const live = await call('GET', '/api/admin/shows/live', admin);
      expect(live.status).toBe(200);
      const show = live.body.find((s: any) => s.id === showId);
      expect(show.sharedBidders).toEqual([
        { userId: rohanId, handle: 'rohan_hw', bidCount: 1, sharedDevice: true, sharedIp: false },
        { userId: priyaId, handle: 'priya_cards', bidCount: 1, sharedDevice: false, sharedIp: true },
      ]);
      await engine.cancelActive(showId);
      expect((await call('POST', `/api/seller/shows/${showId}/end`, cardWali)).status).toBe(200);
    });
  });

  describe('admin Reports tab (F)', () => {
    it('lists open reports, marks one reviewed with a note (audited), and refuses a second review', async () => {
      const { db } = built.ctx;
      const { showId } = await liveShow(dadaId, []);
      const r1 = uid();
      const r2 = uid();
      await db.query(
        `INSERT INTO reports (id, show_id, reporter_id, reason, details, created_at)
         VALUES ($1,$3,$4,'fake_bidding','Same two accounts bid every lot up', now() - interval '1 minute'),
                ($2,$3,$5,'counterfeit','The Charizard looks fake', now())`,
        [r1, r2, showId, rohanId, priyaId],
      );
      const open = await call('GET', '/api/admin/reports', admin);
      expect(open.status).toBe(200);
      expect(open.body.open).toBeGreaterThanOrEqual(2);
      const mine = open.body.items.filter((x: any) => x.showId === showId);
      expect(mine.map((x: any) => x.id)).toEqual([r2, r1]); // newest first
      expect(mine[1]).toMatchObject({
        reason: 'fake_bidding', status: 'open', reporterHandle: 'rohan_hw', showTitle: 'Wave 2 show', storeName: expect.any(String),
        showReportCount: 2, sellerId: dadaId,
      });

      expect((await call('POST', `/api/admin/reports/${r1}/review`, admin, { note: 'x' })).status).toBe(400);
      expect((await call('POST', `/api/admin/reports/${r1}/review`, rohan, { note: 'Looks fine to me' })).status).toBe(403);
      const done = await call('POST', `/api/admin/reports/${r1}/review`, admin, { note: 'Checked bids: two linked accounts, seller warned' });
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ id: r1, status: 'reviewed', reviewNote: 'Checked bids: two linked accounts, seller warned' });
      expect(done.body.reviewedAt).toBeTruthy();
      expect(await audits('report.review', r1)).toEqual([
        { actor_id: await userId('boli_admin'), details: { showId, reason: 'fake_bidding', note: 'Checked bids: two linked accounts, seller warned' } },
      ]);
      const twice = await call('POST', `/api/admin/reports/${r1}/review`, admin, { note: 'Second look' });
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe('STATE_CHANGED');
      expect((await call('POST', `/api/admin/reports/nope/review`, admin, { note: 'Nothing here' })).status).toBe(404);

      const reviewed = await call('GET', `/api/admin/reports?status=reviewed&showId=${showId}`, admin);
      expect(reviewed.body.items.map((x: any) => x.id)).toEqual([r1]);
      expect(reviewed.body.items[0].reviewedByHandle).toBe('boli_admin');
      const all = await call('GET', `/api/admin/reports?status=all&showId=${showId}`, admin);
      expect(all.body.items).toHaveLength(2);
      expect((await call('GET', '/api/admin/reports', rohan)).status).toBe(403);
      expect((await call('POST', `/api/seller/shows/${showId}/end`, dada)).status).toBe(200);
    });
  });

  // ---------------------------------------------------------------- G: 15-minute push
  describe('"starts in 15 minutes" push job (G)', () => {
    it('pushes followers and reminder holders with push on, once per show and user', async () => {
      const { db } = built.ctx;
      const soon = uid();
      const later = uid();
      await db.query(
        `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise)
         VALUES ($1,$3,'Sunday Hot Wheels drop','diecast',now() + interval '9 minutes 30 seconds','scheduled',7900),
                ($2,$3,'Next week','diecast',now() + interval '40 minutes','scheduled',7900)`,
        [soon, later, dadaId],
      );
      // rohan follows dada, priya holds a reminder, card_wali follows but has no push subscription.
      await db.query('INSERT INTO follows (follower_id, seller_id) VALUES ($1,$3),($2,$3) ON CONFLICT DO NOTHING', [rohanId, cardWaliId, dadaId]);
      await db.query('DELETE FROM follows WHERE follower_id = $1 AND seller_id = $2', [priyaId, dadaId]);
      await db.query('INSERT INTO show_reminders (user_id, show_id) VALUES ($1,$2),($3,$2) ON CONFLICT DO NOTHING', [priyaId, soon, rohanId]);
      await db.query('DELETE FROM push_subscriptions WHERE user_id IN ($1,$2,$3)', [rohanId, priyaId, cardWaliId]);
      await db.query(
        `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES
           ($1,$2,'https://fcm.googleapis.com/fcm/send/rohan','p256dh-rohan','auth-rohan'),
           ($3,$4,'https://fcm.googleapis.com/fcm/send/priya','p256dh-priya','auth-priya')`,
        [uid(), rohanId, uid(), priyaId],
      );
      // Keep the seeded show (10 minutes from now) out of this run.
      await db.query(`UPDATE shows SET scheduled_at = now() + interval '2 days' WHERE status = 'scheduled' AND id NOT IN ($1,$2)`, [soon, later]);
      pushed.length = 0;

      const stats = await runJobsOnce(built.ctx);
      expect(stats.showStartingPushes).toBe(2);
      const forSoon = pushed.filter((p) => p.payload.link === `/show/${soon}`);
      expect(forSoon.map((p) => p.endpoint).sort()).toEqual([
        'https://fcm.googleapis.com/fcm/send/priya',
        'https://fcm.googleapis.com/fcm/send/rohan',
      ]);
      expect(forSoon[0].payload).toMatchObject({ kind: 'show_starting', body: 'Sunday Hot Wheels drop', tag: `show:${soon}` });
      expect(forSoon[0].payload.title).toMatch(/ goes live in 10 min$/);
      expect(forSoon[0].options.urgency).toBe('high');
      expect(pushed.some((p) => p.payload.link === `/show/${later}`)).toBe(false);
      // Round 3 (contract 10): card_wali (no push) still gets the in-app reminder, so show_push_sent has her too.
      const { rows } = await db.query('SELECT user_id FROM show_push_sent WHERE show_id = $1 ORDER BY user_id', [soon]);
      expect(rows.map((r) => r.user_id).sort()).toEqual([rohanId, priyaId, cardWaliId].sort());
      expect(stats.showStartingNotified).toBe(3);

      // The next run (or an overlapping one) sends nothing again.
      pushed.length = 0;
      expect((await runJobsOnce(built.ctx)).showStartingPushes).toBe(0);
      expect(pushed.filter((p) => p.payload.link === `/show/${soon}`)).toHaveLength(0);
      await db.query(`UPDATE shows SET status = 'cancelled' WHERE id IN ($1,$2)`, [soon, later]);
    });
  });
});
