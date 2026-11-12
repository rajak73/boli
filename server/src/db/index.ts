// Thin database adapter. Dev/tests use PGlite (real Postgres compiled to WASM, no install needed).
// Production uses a real Postgres via DATABASE_URL. Both speak the same SQL.
import { PGlite } from '@electric-sql/pglite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export interface Queryable {
  query<T = any>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** A transaction handle: parameterised queries plus multi-statement scripts (used by migrations). */
export interface TxQueryable extends Queryable {
  exec(sql: string, opts?: { timeoutMs?: number }): Promise<void>;
}

export interface Db extends Queryable {
  kind: 'pglite' | 'postgres';
  tx<T>(fn: (q: TxQueryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  /**
   * Takes a session-level advisory lock on a dedicated connection and holds it until close().
   * Returns false when another process holds it. `onLost` runs if that connection dies later
   * (the lock is gone with it, so another instance may take over).
   */
  tryLock(key: number, onLost?: (err: Error) => void): Promise<boolean>;
  /** Connection pool counters (all zero for PGlite). */
  stats(): { total: number; idle: number; waiting: number };
  /** Idempotent: a second call waits for the first. */
  close(): Promise<void>;
}

export interface CreateDbOptions {
  databaseUrl?: string;
  pgliteDir: string;
  poolMax?: number;
  /** Postgres only: run every connection with this search_path (isolated test schemas). */
  schema?: string;
  /** Postgres only: DROP SCHEMA <schema> CASCADE on close (test databases). */
  dropSchemaOnClose?: boolean;
}

const INT8 = 20;
const NUMERIC = 1700;
const toNumber = (v: string) => Number(v);
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;
/** Generous per-statement limit for migrations (normal queries are cut off much sooner). */
const MIGRATION_TIMEOUT_MS = 30 * 60_000;

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => (p ??= fn());
}

/**
 * Turns well-known connection failures into an actionable message. The common one: DATABASE_URL points at
 * a transaction-mode pooler (PgBouncer, Supabase port 6543, Neon "-pooler" hosts), which rejects the
 * session settings this pool sends at startup and cannot hold the engine's session advisory lock anyway.
 */
export function explainDbError(err: unknown): Error {
  const e = asError(err);
  if (/unsupported startup parameter|prepared statement .* does not exist|transaction pool/i.test(e.message)) {
    return new Error(
      `${e.message}. DATABASE_URL must be a direct (session-mode) Postgres connection, not a transaction-mode pooler: ` +
        'the server sets per-session timeouts and holds a session advisory lock (one engine per database). ' +
        'Supabase: use the direct connection or the session pooler (port 5432). Neon: use the host without "-pooler".',
      { cause: err },
    );
  }
  return e;
}

export async function createDb(opts: CreateDbOptions): Promise<Db> {
  if (opts.databaseUrl) return createPgDb(opts.databaseUrl, opts);
  return createPgliteDb(opts.pgliteDir);
}

function createPgDb(connectionString: string, opts: CreateDbOptions): Db {
  if (opts.schema && !SCHEMA_RE.test(opts.schema)) throw new Error(`Invalid schema name ${opts.schema}`);
  pg.types.setTypeParser(INT8, toNumber);
  pg.types.setTypeParser(NUMERIC, toNumber);
  const pool = new pg.Pool({
    connectionString,
    max: opts.poolMax ?? 10,
    // Never wait forever: a hung connection must not freeze a lot's bid queue (ENGINE-7 / PROD-9).
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    query_timeout: 15_000,
    statement_timeout: 10_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 15_000,
    application_name: 'boli',
    options: opts.schema ? `-c search_path=${opts.schema}` : undefined,
  });
  // An idle client whose connection dies emits 'error' on the pool; without a listener that crashes the process.
  pool.on('error', (err) => console.error('[db] idle connection error:', err.message));

  let lockClient: pg.PoolClient | null = null;

  return {
    kind: 'postgres',
    query: (text, params) => pool.query(text, params as any[]) as any,
    async tx(fn) {
      const client = await pool.connect();
      // A checked-out client emits 'error' itself if its connection drops mid-transaction.
      const onError = (err: Error) => console.error('[db] connection error inside a transaction:', err.message);
      client.on('error', onError);
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await fn({
          query: (t, p) => client.query(t, p as any[]) as any,
          async exec(sql, o) {
            await client.query({ text: sql, query_timeout: o?.timeoutMs } as any);
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        // A failed ROLLBACK means the connection is unusable: destroy it instead of returning it to the pool,
        // and always rethrow the original error, not the rollback's.
        await client.query('ROLLBACK').catch((e) => {
          broken = asError(e);
        });
        throw err;
      } finally {
        client.off('error', onError);
        client.release(broken);
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async tryLock(key, onLost) {
      if (lockClient) return true;
      const client = await pool.connect();
      try {
        const { rows } = await client.query<{ ok: boolean }>(
          'SELECT pg_try_advisory_lock($1::int, hashtext(current_schema())) AS ok',
          [key],
        );
        if (!rows[0]?.ok) {
          client.release();
          return false;
        }
      } catch (err) {
        client.release(asError(err));
        throw err;
      }
      lockClient = client;
      const lost = (err: Error) => {
        if (lockClient !== client) return;
        lockClient = null;
        onLost?.(err);
      };
      client.on('error', (err) => lost(err));
      client.on('end', () => lost(new Error('lock connection closed')));
      return true;
    },
    stats: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
    close: once(async () => {
      if (lockClient) {
        const c = lockClient;
        lockClient = null;
        c.release(true); // destroying the session releases its advisory locks
      }
      if (opts.schema && opts.dropSchemaOnClose) {
        await pool.query(`DROP SCHEMA IF EXISTS ${opts.schema} CASCADE`).catch((e) => console.error('[db] drop schema failed', e));
      }
      await pool.end();
    }),
  };
}

/**
 * PGlite has a single connection: a transaction holds it until it ends. Code that calls db.query /
 * db.tx / db.exec from INSIDE a transaction callback (instead of using the transaction's `q`) would
 * wait for itself forever. That is always a bug (on Postgres it reads outside the transaction and
 * ignores its locks), so in PGlite mode it fails loudly instead of hanging. The flag lives in the
 * callback's async context, so concurrent requests are unaffected.
 */
const insidePgliteTx = new AsyncLocalStorage<true>();
function assertNotInsideTx(what: string) {
  if (insidePgliteTx.getStore()) {
    throw new Error(`db.${what}() called inside a db.tx() callback: use the transaction's q instead (this deadlocks on PGlite)`);
  }
}

async function createPgliteDb(dir: string): Promise<Db> {
  if (!dir.startsWith('memory://')) mkdirSync(dir, { recursive: true });
  const lite = new PGlite(dir, { parsers: { [INT8]: toNumber, [NUMERIC]: toNumber } });
  await lite.waitReady;
  return {
    kind: 'pglite',
    query: (text, params) => {
      assertNotInsideTx('query');
      return lite.query(text, params as any[]) as any;
    },
    tx: (fn) => {
      assertNotInsideTx('tx');
      return lite.transaction((t) =>
        insidePgliteTx.run(true, () =>
          fn({
            query: (q, p) => t.query(q, p as any[]) as any,
            async exec(sql) {
              await t.exec(sql);
            },
          }),
        ),
      );
    },
    async exec(sql) {
      assertNotInsideTx('exec');
      await lite.exec(sql);
    },
    // One embedded database belongs to one process; there is nobody to compete with.
    tryLock: async () => true,
    stats: () => ({ total: 0, idle: 0, waiting: 0 }),
    close: once(() => lite.close()),
  };
}

/**
 * A throwaway database for tests: a fresh schema on TEST_DATABASE_URL when that is set
 * (CI runs the suites against real Postgres), otherwise an in-memory PGlite.
 */
export async function createTestDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return createDb({ pgliteDir: 'memory://' });
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  return createDb({ databaseUrl: url, pgliteDir: 'memory://', schema, dropSchemaOnClose: true, poolMax: 5 });
}

// ---------------------------------------------------------------- migrations
const DB_DIR = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(DB_DIR, 'migrations');
/** Serialises migrations across instances booting at the same time. */
const MIGRATION_LOCK = 727274001;
/** How long a migrator waits for another instance's migration (and for table locks inside one). */
const MIGRATION_LOCK_WAIT_S = 60;

function pgErrorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

export function listMigrations(dir = MIGRATIONS_DIR): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d{3,}_[\w-]+\.sql$/.test(f))
    .sort();
}

/**
 * Applies server/src/db/migrations/NNN_name.sql in lexical order, each in its own transaction,
 * recording them in schema_migrations. Safe to run from several instances at once (advisory lock).
 * Migration files must be transactional (no CREATE INDEX CONCURRENTLY).
 * Until the first numbered migration exists, the legacy idempotent schema.sql is applied instead.
 * Returns the versions applied by this call.
 */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = listMigrations(dir);
  const prepare = async (q: TxQueryable) => {
    // Relax the pool's per-session limits (lock_timeout 5 s, statement_timeout 10 s, query_timeout 15 s)
    // BEFORE waiting for the lock: a second migrator (a pre-deploy `npm run migrate` racing a booting
    // server, or two replicas) must wait for the first one's migration, not fail after 5 s.
    await q.query('SET LOCAL statement_timeout = 0');
    await q.query(`SET LOCAL lock_timeout = '${MIGRATION_LOCK_WAIT_S}s'`);
    try {
      await q.exec(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`, { timeoutMs: (MIGRATION_LOCK_WAIT_S + 15) * 1000 });
    } catch (err) {
      if (pgErrorCode(err) === '55P03' || /timeout/i.test(asError(err).message)) {
        throw new Error(
          `Timed out after ${MIGRATION_LOCK_WAIT_S} s waiting for another instance to finish migrating ` +
            `(advisory lock ${MIGRATION_LOCK}). Retry once it is done.`,
          { cause: err },
        );
      }
      throw err;
    }
  };

  if (!files.length) {
    const legacy = join(DB_DIR, 'schema.sql');
    if (!existsSync(legacy)) throw new Error(`No migrations in ${dir} and no schema.sql`);
    const sql = readFileSync(legacy, 'utf8');
    await db.tx(async (q) => {
      await prepare(q);
      await q.exec(sql, { timeoutMs: MIGRATION_TIMEOUT_MS });
    });
    return [];
  }

  await db.tx(async (q) => {
    await prepare(q);
    await q.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    );
  });
  const { rows } = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
  const done = new Set(rows.map((r) => r.version));
  const applied: string[] = [];
  for (const file of files) {
    const version = file.replace(/\.sql$/, '');
    if (done.has(version)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    const ran = await db.tx(async (q) => {
      await prepare(q);
      // Another instance may have applied it while we waited for the lock.
      const { rows: again } = await q.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version]);
      if (again[0]) return false;
      try {
        await q.exec(sql, { timeoutMs: MIGRATION_TIMEOUT_MS });
      } catch (err) {
        throw new Error(`Migration ${file} failed: ${asError(err).message}`, { cause: err });
      }
      await q.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      return true;
    });
    if (ran) applied.push(version);
  }
  return applied;
}
