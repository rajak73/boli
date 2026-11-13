import { loadConfig, type AppConfig } from '../src/config.ts';
import type { Ctx } from '../src/context.ts';
import { createTestDb, migrate, type Db, type TxQueryable } from '../src/db/index.ts';
import { uid } from '../src/lib/util.ts';
import { AuctionEngine, type EngineDeps } from '../src/services/auction.ts';
import { MemoryEmitter } from '../src/services/emitter.ts';
import { creditTopup } from '../src/services/wallet.ts';

export interface Fixture {
  /** The real database (assertions, setup). The engine talks to `engineDb`. */
  db: Db;
  /** What the engine uses: `db`, or a fault-injecting wrapper of it with { faults: true }. */
  engineDb: Db;
  /** Present with { faults: true }. */
  faults?: Faults;
  config: AppConfig;
  emit: MemoryEmitter;
  engine: AuctionEngine;
  clock: { now: number; advance(ms: number): void };
  sellerId: string;
  showId: string;
  addUser(handle: string, walletPaise?: number, opts?: { adult?: boolean; address?: boolean }): Promise<string>;
  addLot(l: { type: 'auction' | 'sudden_death' | 'buy_now'; start?: number; buyNow?: number; qty?: number; timer?: number; title?: string }): Promise<string>;
  topup(userId: string, paise: number): Promise<void>;
}

// Every account gets its own contact phone: the engine refuses bids from accounts sharing the seller's phone.
const addressFor = (phone: string) => JSON.stringify({ name: 'T', phone, line1: 'x', city: 'Pune', state: 'MH', pincode: '411001' });

export interface FixtureOptions {
  /** Extra engine options (autoTimers, dbTimeoutMs, settleRetryDelaysMs, onSold...). */
  engine?: Partial<EngineDeps>;
  /** Give the engine a fault-injecting Db (fixture.faults). */
  faults?: boolean;
}

/**
 * A live show of an approved seller on a fresh database: in-memory PGlite, or a fresh schema on
 * TEST_DATABASE_URL when that is set (CI runs the engine suites against real Postgres, PROD-13).
 */
export async function makeFixture(overrides: Partial<AppConfig> = {}, opts: FixtureOptions = {}): Promise<Fixture> {
  const config = loadConfig({ pgliteDir: 'memory://', seedDemo: false, ...overrides });
  const db = await createTestDb();
  await migrate(db);
  const emit = new MemoryEmitter();
  const clock = {
    now: 1_700_000_000_000,
    advance(ms: number) {
      this.now += ms;
    },
  };
  const faulty = opts.faults ? faultDb(db) : null;
  const engineDb = faulty ?? db;
  const engine = new AuctionEngine({ db: engineDb, config, emit, clock: () => clock.now, autoTimers: false, ...opts.engine });

  let n = 0;
  const topup = async (userId: string, paise: number) => {
    const id = uid();
    await db.query(`INSERT INTO topups (id, user_id, amount_paise, provider) VALUES ($1,$2,$3,'dev')`, [id, userId, paise]);
    await db.tx((q) => creditTopup(q, id, 'test'));
  };
  const addUser = async (handle: string, walletPaise = 0, opts: { adult?: boolean; address?: boolean } = {}) => {
    const id = uid();
    n += 1;
    const phone = `9${String(100000000 + n)}`;
    await db.query(
      `INSERT INTO users (id, phone, handle, is_adult, address) VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [id, phone, handle, opts.adult ?? true, opts.address === false ? null : addressFor(phone)],
    );
    if (walletPaise) await topup(id, walletPaise);
    return id;
  };

  const sellerId = await addUser('seller');
  await db.query(
    `INSERT INTO sellers (user_id, store_name, category, pan, bank_account_last4, bank_ifsc, pickup_address, status, commission_bps)
     VALUES ($1,'Test Store','diecast','ABCDE1234F','1234','HDFC0001234',$2::jsonb,'approved',800)`,
    [sellerId, addressFor('9100000001')],
  );
  const showId = uid();
  await db.query(
    `INSERT INTO shows (id, seller_id, title, category, scheduled_at, status, shipping_fee_paise) VALUES ($1,$2,'Show','diecast',now(),'live',7900)`,
    [showId, sellerId],
  );

  let pos = 0;
  const addLot: Fixture['addLot'] = async (l) => {
    const id = uid();
    pos += 1;
    await db.query(
      `INSERT INTO lots (id, show_id, position, title, type, start_price_paise, buy_now_price_paise, quantity, timer_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, showId, pos, l.title ?? `Lot ${pos}`, l.type, l.start ?? 100, l.buyNow ?? null, l.qty ?? 1, l.timer ?? 20],
    );
    return id;
  };

  return { db, engineDb, faults: faulty?.faults, config, emit, engine, clock, sellerId, showId, addUser, addLot, topup };
}

/** A Ctx over the fixture, for services that take one (shows, jobs). */
export function makeCtx(f: Fixture, extra: Partial<Ctx> = {}): Ctx {
  return {
    db: f.db,
    config: f.config,
    emit: f.emit,
    engine: f.engine,
    clock: () => f.clock.now,
    viewerCount: () => 0,
    disconnectUser: () => undefined,
    audit: async () => undefined,
    ...extra,
  };
}

// ------------------------------------------------------------------ fault injection
export interface Faults {
  /** The next `times` statements whose SQL matches `re` fail with `err` (inside or outside transactions). */
  failQuery(re: RegExp, times?: number, err?: Error): void;
  /**
   * The next `times` transactions answer `ms` late AFTER they committed: the work is in the database but
   * the caller hears nothing until then (a COMMIT whose reply is slow, the "abandoned but committed" case).
   */
  slowCommit(ms: number, times?: number): void;
  /** The next `times` statements matching `re` wait `ms` before running. */
  delayQuery(re: RegExp, ms: number, times?: number): void;
  /** Statements that matched a failQuery rule so far. */
  readonly failed: string[];
  clear(): void;
}

// Captured at import, before any test fakes timers: an injected delay is "the database is slow", which is
// real time. On the faked setTimeout it would only end when a test advanced the fake clock AFTER the delay
// was registered, and on real Postgres it is registered only after real network I/O (connect, BEGIN), so a
// test that advanced the clock first hung forever (CI, engine-timers.test.ts on Postgres 16).
const realSetTimeout = globalThis.setTimeout;
/** Real-time sleep, even while a test runs with fake timers. */
export const realSleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
const sleep = realSleep;

/** Wraps a Db so tests can make chosen statements fail or transactions answer late. */
export function faultDb(inner: Db): Db & { faults: Faults } {
  type Rule = { re: RegExp; left: number; err?: Error; delay?: number };
  let failRules: Rule[] = [];
  let delayRules: Rule[] = [];
  let slow: { ms: number; left: number } | null = null;
  const failed: string[] = [];
  const take = (rules: Rule[], text: string) => {
    const r = rules.find((x) => x.left > 0 && x.re.test(text));
    if (r) r.left -= 1;
    return r;
  };
  const before = async (text: string) => {
    const d = take(delayRules, text);
    if (d?.delay) await sleep(d.delay);
    const f = take(failRules, text);
    if (f) {
      failed.push(text);
      throw f.err ?? Object.assign(new Error(`injected failure: ${text.slice(0, 60)}`), { code: '08006' });
    }
  };
  const faults: Faults = {
    failQuery(re, times = 1, err) {
      failRules.push({ re, left: times, err });
    },
    slowCommit(ms, times = 1) {
      slow = { ms, left: times };
    },
    delayQuery(re, ms, times = 1) {
      delayRules.push({ re, left: times, delay: ms });
    },
    failed,
    clear() {
      failRules = [];
      delayRules = [];
      slow = null;
    },
  };
  return {
    kind: inner.kind,
    async query(text, params) {
      await before(text);
      return inner.query(text, params);
    },
    async tx(fn) {
      const result = await inner.tx((q: TxQueryable) =>
        fn({
          async query(text, params) {
            await before(text);
            return q.query(text, params);
          },
          exec: (sql, o) => q.exec(sql, o),
        }),
      );
      if (slow && slow.left > 0) {
        slow.left -= 1;
        await sleep(slow.ms);
      }
      return result;
    },
    exec: (sql) => inner.exec(sql),
    tryLock: (key, onLost) => inner.tryLock(key, onLost),
    stats: () => inner.stats(),
    close: () => inner.close(),
    faults,
  };
}

// ------------------------------------------------------------------ invariants
/**
 * Money invariants that must hold after every engine test (ENGINE-14):
 * every ledger transaction balances (so the ledger sums to 0), no wallet has more held than it holds,
 * no money is held on a lot that isn't live, at most one active hold per lot, and every order's escrow
 * holds exactly what the order says is still held.
 */
export async function assertInvariants(db: Db) {
  const problems: string[] = [];
  const { rows: unbalanced } = await db.query<{ txn_id: string; s: number }>(
    'SELECT txn_id, SUM(amount_paise)::float8 AS s FROM ledger_entries GROUP BY txn_id HAVING SUM(amount_paise) <> 0',
  );
  for (const r of unbalanced) problems.push(`ledger txn ${r.txn_id} sums to ${r.s}`);
  const total = await ledgerTotal(db);
  if (total !== 0) problems.push(`ledger sums to ${total}`);
  const { rows: wallets } = await db.query<{ user_id: string; bal: number; held: number }>(
    `SELECT u.id AS user_id,
            (SELECT COALESCE(SUM(e.amount_paise), 0)::float8 FROM ledger_entries e WHERE e.account = 'wallet:' || u.id) AS bal,
            (SELECT COALESCE(SUM(h.amount_paise), 0)::float8 FROM wallet_holds h WHERE h.user_id = u.id AND h.status = 'active') AS held
     FROM users u`,
  );
  for (const w of wallets) if (w.bal - w.held < 0) problems.push(`wallet of ${w.user_id}: balance ${w.bal} - held ${w.held} < 0`);
  const { rows: stray } = await db.query<{ id: string; lot_id: string; status: string }>(
    `SELECT h.id, h.lot_id, l.status FROM wallet_holds h JOIN lots l ON l.id = h.lot_id WHERE h.status = 'active' AND l.status <> 'live'`,
  );
  for (const h of stray) problems.push(`active hold ${h.id} on lot ${h.lot_id} which is ${h.status}`);
  const { rows: multi } = await db.query<{ lot_id: string; n: number }>(
    `SELECT lot_id, COUNT(*)::int AS n FROM wallet_holds WHERE status = 'active' GROUP BY lot_id HAVING COUNT(*) > 1`,
  );
  for (const m of multi) problems.push(`lot ${m.lot_id} has ${m.n} active holds`);
  const { rows: escrow } = await db.query<{ id: string; status: string; expected: number; held: number }>(
    `SELECT o.id, o.status,
            CASE WHEN o.status IN ('completed', 'refunded') THEN 0 ELSE o.total_paise - o.refunded_paise END::float8 AS expected,
            (SELECT COALESCE(SUM(e.amount_paise), 0)::float8 FROM ledger_entries e WHERE e.account = 'escrow:' || o.id) AS held
     FROM orders o`,
  );
  for (const o of escrow) if (o.expected !== o.held) problems.push(`order ${o.id} (${o.status}): escrow ${o.held}, expected ${o.expected}`);
  if (problems.length) throw new Error(`Money invariants broken:\n  ${problems.join('\n  ')}`);
}

export async function ledgerTotal(db: Db) {
  const { rows } = await db.query<{ s: number }>('SELECT COALESCE(SUM(amount_paise),0)::float8 AS s FROM ledger_entries');
  return rows[0].s;
}
