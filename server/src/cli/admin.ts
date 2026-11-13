// Admin rights from the command line. The app has no way to make the first admin, so this is it.
//
//   npm run admin -w server -- grant <phone>     make an existing account an admin
//   npm run admin -w server -- revoke <phone>    take admin rights away (never from the last admin)
//   npm run admin -w server -- list              list the admins
//
// <phone> as people write it: 9876543210, +91 98765 43210 (quoted or not), 09876543210. The account must exist:
// log in once on the site first. Uses the server's configuration (server/.env or the environment, DATABASE_URL),
// like `npm run migrate`. Every grant and revoke is written to the admin audit log (admin_actions, actor 'cli').
// Exit codes: 0 done (or nothing to do), 1 refused or failed, 2 usage error.
import { existsSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadConfig, loadDotEnv, type AppConfig } from '../config.ts';
import { createDb, explainDbError, type Db } from '../db/index.ts';
import { pgCode, uid } from '../lib/util.ts';
import { phoneSchema } from '../routes/auth.ts';
import { exitWhenFlushed, formatPhone, isEntryPoint } from './entry.ts';

export const ADMIN_USAGE = `Usage:
  npm run admin -w server -- grant <phone>     make an existing account an admin
  npm run admin -w server -- revoke <phone>    take admin rights away (never from the last admin)
  npm run admin -w server -- list              list the admins
<phone>: 9876543210 or +91 98765 43210. The account must exist: log in once on the site first.`;

export const NO_ACCOUNT_MESSAGE = 'No account with that phone yet: log in once on the site, then run this again';

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

const COMMANDS = ['grant', 'revoke', 'list'] as const;
type Command = (typeof COMMANDS)[number];

/** The command and its phone, or a usage error. The phone may arrive split over several arguments (+91 98765 43210). */
export function parseAdminArgs(args: string[]): { command: Command; phone?: string } | { error: string } | { help: true } {
  const [cmd, ...rest] = args;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return { help: true };
  if (!cmd) return { error: 'Missing command.' };
  if (!(COMMANDS as readonly string[]).includes(cmd)) return { error: `Unknown command "${cmd}".` };
  const command = cmd as Command;
  if (command === 'list') return rest.length ? { error: '"list" takes no arguments.' } : { command };
  if (!rest.length) return { error: `"${command}" needs the account's phone number.` };
  const parsed = phoneSchema.safeParse(rest.join(' '));
  if (!parsed.success) return { error: `"${rest.join(' ')}" is not an Indian mobile number: use 9876543210 or +91 98765 43210.` };
  return { command, phone: parsed.data };
}

/** Who ran the command, for the audit row (best effort: containers may have no user name). */
function runBy() {
  let osUser: string | undefined;
  try {
    osUser = userInfo().username;
  } catch {
    osUser = undefined;
  }
  return { via: 'cli', host: hostname(), ...(osUser ? { osUser } : {}) };
}

interface Account {
  id: string;
  handle: string;
  name: string;
  is_admin: boolean;
  banned: boolean;
}

const who = (u: Account, phone: string) => `@${u.handle}${u.name ? ` (${u.name})` : ''}, ${formatPhone(phone)}`;
const AUDIT_SQL = `INSERT INTO admin_actions (id, actor_id, action, target_type, target_id, details) VALUES ($1, 'cli', $2, 'user', $3, $4::jsonb)`;

/** Prints the usage (asked for, or after a usage error) and returns the exit code. */
function usage(parsed: { error: string } | { help: true }, io: CliIo): number {
  if ('help' in parsed) {
    io.out(ADMIN_USAGE);
    return 0;
  }
  io.err(`${parsed.error}\n\n${ADMIN_USAGE}`);
  return 2;
}

/** Runs one command against `db`. Returns the exit code. */
export async function adminCli(db: Db, args: string[], io: CliIo): Promise<number> {
  const parsed = parseAdminArgs(args);
  if ('help' in parsed || 'error' in parsed) return usage(parsed, io);
  try {
    if (parsed.command === 'list') return await list(db, io);
    if (parsed.command === 'grant') return await grant(db, parsed.phone!, io);
    return await revoke(db, parsed.phone!, io);
  } catch (err) {
    if (pgCode(err) === '42P01') {
      io.err('The database has no Boli tables yet: start the server once (or run npm run migrate -w server), log in on the site, then run this again.');
      return 1;
    }
    throw err;
  }
}

async function list(db: Db, io: CliIo): Promise<number> {
  const { rows } = await db.query<Account & { phone: string; created_at: Date; granted_at: Date | null }>(
    `SELECT u.id, u.phone, u.handle, u.name, u.is_admin, u.banned, u.created_at,
            (SELECT MAX(a.created_at) FROM admin_actions a WHERE a.action = 'user.admin_grant' AND a.target_id = u.id) AS granted_at
     FROM users u WHERE u.is_admin ORDER BY u.created_at, u.id`,
  );
  if (!rows.length) {
    io.out('No admins yet. Log in once on the site, then: npm run admin -w server -- grant <your phone>');
    return 0;
  }
  io.out(`${rows.length} admin${rows.length === 1 ? '' : 's'}:`);
  for (const u of rows) {
    const since = new Date(u.granted_at ?? u.created_at).toISOString().slice(0, 10);
    io.out(`  ${formatPhone(u.phone)}  @${u.handle}${u.name ? `  ${u.name}` : ''}  (admin since ${since}${u.banned ? ', BANNED' : ''})`);
  }
  return 0;
}

async function grant(db: Db, phone: string, io: CliIo): Promise<number> {
  const out = await db.tx(async (q) => {
    const { rows } = await q.query<Account>(
      'SELECT id, handle, name, is_admin, banned FROM users WHERE phone = $1 AND deleted_at IS NULL FOR UPDATE',
      [phone],
    );
    const u = rows[0];
    if (!u) return { result: 'missing' as const };
    if (u.is_admin) return { result: 'already' as const, u };
    if (u.banned) return { result: 'banned' as const, u };
    await q.query('UPDATE users SET is_admin = TRUE WHERE id = $1', [u.id]);
    await q.query(AUDIT_SQL, [uid(), 'user.admin_grant', u.id, JSON.stringify({ handle: u.handle, ...runBy() })]);
    return { result: 'granted' as const, u };
  });
  switch (out.result) {
    case 'missing':
      io.err(NO_ACCOUNT_MESSAGE);
      return 1;
    case 'already':
      io.out(`${who(out.u, phone)} is already an admin. Nothing changed.`);
      return 0;
    case 'banned':
      io.err(`${who(out.u, phone)} is banned. Unban the account first (Admin → Users), then run this again.`);
      return 1;
    case 'granted':
      // There is no Admin tab: admins get an "Admin console" row on the Me page (firstlaunch-7).
      io.out(`✓ ${who(out.u, phone)} is now an admin. Reload the site and open Me → Admin console.`);
      return 0;
  }
}

async function revoke(db: Db, phone: string, io: CliIo): Promise<number> {
  const out = await db.tx(async (q) => {
    // Lock every admin first: two revokes at once can't both pass the last-admin check.
    const { rows: admins } = await q.query<{ id: string; banned: boolean }>('SELECT id, banned FROM users WHERE is_admin ORDER BY id FOR UPDATE');
    const { rows } = await q.query<Account>('SELECT id, handle, name, is_admin, banned FROM users WHERE phone = $1 AND deleted_at IS NULL', [phone]);
    const u = rows[0];
    if (!u) return { result: 'missing' as const };
    if (!u.is_admin) return { result: 'not-admin' as const, u };
    if (!u.banned && !admins.some((a) => a.id !== u.id && !a.banned)) return { result: 'last' as const, u };
    await q.query('UPDATE users SET is_admin = FALSE WHERE id = $1', [u.id]);
    await q.query(AUDIT_SQL, [uid(), 'user.admin_revoke', u.id, JSON.stringify({ handle: u.handle, ...runBy() })]);
    return { result: 'revoked' as const, u };
  });
  switch (out.result) {
    case 'missing':
      io.err(NO_ACCOUNT_MESSAGE);
      return 1;
    case 'not-admin':
      io.out(`${who(out.u, phone)} is not an admin. Nothing changed.`);
      return 0;
    case 'last':
      io.err(`${who(out.u, phone)} is the last admin. Grant admin to someone else first, then revoke this one.`);
      return 1;
    case 'revoked':
      // Admin rights are read from the database on every request: they are gone from the next one.
      io.out(`✓ ${who(out.u, phone)} is no longer an admin.`);
      return 0;
  }
}

/**
 * The embedded database (PGlite, no DATABASE_URL) belongs to one process at a time, and opening it next to a running
 * server can corrupt it. PGlite holds postmaster.pid in its folder while it is open. Returns why not, or null.
 */
export function pgliteInUse(dir: string): string | null {
  if (dir.startsWith('memory://')) return null;
  const pid = join(dir, 'postmaster.pid');
  if (!existsSync(pid)) return null;
  return (
    `The embedded database at ${dir} is in use: stop the server, run this again, then start the server. ` +
    `(Nothing is running? Then it was not shut down cleanly: delete ${pid} and run this again.)`
  );
}

async function main(args: string[]): Promise<number> {
  const io: CliIo = { out: (line) => console.log(line), err: (line) => console.error(line) };
  // Usage needs no configuration or database.
  const parsed = parseAdminArgs(args);
  if ('help' in parsed || 'error' in parsed) return usage(parsed, io);
  loadDotEnv();
  let db: Db | undefined;
  let config: AppConfig | undefined;
  try {
    // The CLI doesn't serve the web app: skip the web build check, as `npm run migrate` does.
    config = loadConfig({ webDistDir: undefined });
    const busy = config.databaseUrl ? null : pgliteInUse(config.pgliteDir);
    if (busy) {
      console.error(busy);
      return 1;
    }
    db = await createDb({ databaseUrl: config.databaseUrl, pgliteDir: config.pgliteDir, poolMax: 2 });
    return await adminCli(db, args, io);
  } catch (err) {
    console.error(err instanceof ConfigError ? err.message : explainDbError(err, { databaseUrl: config?.databaseUrl }).message);
    return 1;
  } finally {
    await db?.close().catch(() => undefined);
  }
}

if (isEntryPoint(import.meta.url)) await exitWhenFlushed(await main(process.argv.slice(2)));
