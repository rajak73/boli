// DATABASE_URL's TLS settings, read the way libpq (psql, pg_dump) reads them, so ONE URL works for the server and for
// deploy/backup.sh's pg_dump (pre-launch audit deploy-1, runtime-1, login-1, firstlaunch-2).
//
// node-postgres reads them differently: it treats sslmode=require as verify-full against Node's public roots (which
// fails on AWS RDS, Supabase and DigitalOcean: their CAs are private), and its own fixes (sslmode=no-verify,
// uselibpqcompat) are values pg_dump rejects. So the TLS parameters are taken out of the URL here and given to pg as
// an explicit `ssl` option. They must leave the URL: pg lets whatever the URL says replace the option.
//
//   no sslmode, or disable     no TLS (local and CI databases)
//   require                    TLS without certificate verification; with sslrootcert, the chain is verified (libpq:
//                              "require with a root certificate file behaves like verify-ca")
//   verify-ca                  TLS; the chain is verified against sslrootcert, not the host name
//   verify-full                TLS; the chain and the host name are verified
//   sslrootcert=<file>         the trusted CA certificates: a PEM file, read at startup (it may hold many, like AWS's
//                              global-bundle.pem)
//   sslrootcert=system         Node's default roots. libpq allows it only with verify-full, and defaults to verify-full
//                              with it, so the same applies here (a URL pg_dump refuses would break the nightly backup).
//   verify-full                without sslrootcert: Node's default roots (pg_dump then has none: preflight warns)
//   sslcert / sslkey / sslpassword   a client certificate, read at startup
// Refused, because the server and pg_dump would treat them differently (fix review dbtls-4, dbtls-6): allow and prefer
// (libpq may fall back to plain text, or try it first), verify-ca without sslrootcert (libpq refuses it; against public
// roots without a host check it proves nothing), and certificate files without an sslmode (libpq's default, prefer).
// A Unix-socket host never uses TLS (libpq doesn't either). PGSSLMODE and the other PG* TLS variables are not read: the
// URL alone decides, as it does for pg_dump in backup.sh.
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import type { ConnectionOptions } from 'node:tls';

export const SSL_MODES = ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'] as const;
export type SslMode = (typeof SSL_MODES)[number];

/** How the database connection is secured, as DATABASE_URL asks (preflight reports it; createPgDb applies it). */
export interface DbTls {
  /** sslmode as written in the URL; null when it has none. */
  sslmode: SslMode | null;
  /** TLS is used: the connection is encrypted, or it fails. */
  encrypted: boolean;
  /** What is checked: nothing, the certificate chain, or the chain and the host name. */
  verify: 'none' | 'chain' | 'full';
  /** Where the trusted roots come from when anything is verified ('default': Node's, no sslrootcert). */
  roots: { kind: 'file'; path: string; certificates: number } | { kind: 'system' } | { kind: 'default' } | null;
  /** The host pg connects to (a Unix socket directory starts with "/"). */
  host: string;
  /** localhost, 127.0.0.0/8, ::1 or a Unix socket: the traffic never leaves the machine. */
  local: boolean;
}

/** What createPgDb gives pg.Pool. */
export interface PgConnection {
  /** DATABASE_URL without its TLS parameters. */
  connectionString: string;
  /** pg's `ssl` option (false: no TLS). */
  ssl: false | ConnectionOptions;
  /** sslnegotiation=direct (Postgres 17), passed on as an option because pg would let it switch TLS on by itself. */
  sslnegotiation?: 'postgres' | 'direct';
  tls: DbTls;
}

/** DATABASE_URL can't be used as written. The message names the problem (never the URL: it holds the password). */
export class DatabaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseUrlError';
  }
}

/** The URL parameters taken out before pg sees the URL (pg would let them replace the `ssl` option). */
const TLS_PARAMS = new Set(['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword', 'sslnegotiation', 'ssl', 'uselibpqcompat']);
const GUIDE = 'docs/GO-LIVE.md step 2';

const clip = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Parses like pg-connection-string does (the same fallbacks), so the host and parameters are the ones pg uses. */
function parseUrl(str: string): { url: URL; dummyHost: boolean } {
  let s = str;
  if (/ |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(s)) s = encodeURI(s).replace(/%25(\d\d)/g, '%$1');
  try {
    return { url: new URL(s, 'postgres://base'), dummyHost: false };
  } catch {
    try {
      // postgres://user:pw@/db?host=/socket/dir: an empty host, which WHATWG URL refuses next to credentials.
      return { url: new URL(s.replace('@/', '@___DUMMY___/'), 'postgres://base'), dummyHost: true };
    } catch {
      throw new DatabaseUrlError('DATABASE_URL is not a valid URL: it looks like postgres://USER:PASSWORD@HOST:5432/DBNAME');
    }
  }
}

/** The host pg connects to: a host= parameter wins over the URL's (as in pg-connection-string), then PGHOST, then localhost. */
function hostOf(parsed: URL, dummyHost: boolean, hostParam: string | undefined): string {
  if (parsed.protocol === 'socket:') return decodeURI(parsed.pathname);
  if (hostParam) return hostParam;
  let hostname = dummyHost ? '' : parsed.hostname.replace(/^\[(.+)\]$/, '$1');
  try {
    hostname = decodeURIComponent(hostname);
  } catch {
    throw new DatabaseUrlError('DATABASE_URL: the host name has a broken %-escape in it');
  }
  return hostname || process.env.PGHOST || 'localhost';
}

/** localhost, 127.0.0.0/8, ::1 (also as ::ffff:127.x.x.x). */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const v = isIP(h);
  if (v === 4) return h.startsWith('127.');
  if (v === 6) return h === '::1' || /^(?:0{1,4}:){7}0{0,3}1$/.test(h) || /^::ffff:127\./.test(h);
  return false;
}

/** The URL without the given query parameters; everything else stays byte for byte. */
function withoutParams(str: string, drop: Set<string>): string {
  const q = str.indexOf('?');
  if (q < 0) return str;
  const hash = str.indexOf('#', q);
  const end = hash < 0 ? str.length : hash;
  const kept = str
    .slice(q + 1, end)
    .split('&')
    .filter((pair) => {
      if (!pair) return false;
      const raw = pair.split('=')[0];
      let name = raw;
      try {
        name = decodeURIComponent(raw.replace(/\+/g, ' '));
      } catch {
        name = raw;
      }
      return !drop.has(name);
    });
  return str.slice(0, q) + (kept.length ? `?${kept.join('&')}` : '') + str.slice(end);
}

function readTlsFile(param: string, path: string, readFile: (p: string) => string): string {
  try {
    return readFile(path);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    const why = typeof code === 'string' ? code : (err as Error).message;
    throw new DatabaseUrlError(
      param === 'sslrootcert'
        ? `DATABASE_URL: can't read the sslrootcert file ${path} (${why}): save your database provider's CA certificate there (${GUIDE}), or fix the path`
        : `DATABASE_URL: can't read the ${param} file ${path} (${why})`,
    );
  }
}

/** The certificates in a PEM file (a bundle is fine), each checked to be one. */
function pemCertificates(path: string, text: string): string[] {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (!blocks.length) {
    throw new DatabaseUrlError(
      `DATABASE_URL: the sslrootcert file ${path} has no certificate in it (a PEM file has -----BEGIN CERTIFICATE----- lines): ` +
        `download your database provider's CA certificate again (${GUIDE})`,
    );
  }
  blocks.forEach((pem, i) => {
    try {
      new X509Certificate(pem);
    } catch {
      throw new DatabaseUrlError(
        `DATABASE_URL: certificate ${i + 1} of ${blocks.length} in the sslrootcert file ${path} is damaged: download your database provider's CA certificate again (${GUIDE})`,
      );
    }
  });
  return blocks;
}

/**
 * DATABASE_URL turned into what pg needs, with libpq's TLS meaning. Throws DatabaseUrlError when the URL can't be used
 * as written: an sslmode libpq doesn't know, node-postgres-only parameters, sslrootcert=system with a weaker mode, or
 * a certificate file that can't be read.
 */
export function pgConnection(url: string, opts: { readFile?: (path: string) => string } = {}): PgConnection {
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  // pg's legacy form "/socket/dir dbname": a Unix socket, no parameters.
  if (url.startsWith('/')) {
    const host = url.split(' ')[0];
    return { connectionString: url, ssl: false, tls: { sslmode: null, encrypted: false, verify: 'none', roots: null, host, local: true } };
  }
  const { url: parsed, dummyHost } = parseUrl(url);
  const params = parsed.searchParams;
  /** The last value wins, as in pg and libpq. Empty means not given. */
  const param = (name: string) => params.getAll(name).at(-1) || undefined;

  for (const name of new Set(params.keys())) {
    if (!TLS_PARAMS.has(name) && TLS_PARAMS.has(name.toLowerCase())) {
      throw new DatabaseUrlError(`DATABASE_URL: write ${name.toLowerCase()} in lower case (libpq, which pg_dump uses, doesn't know "${clip(name)}")`);
    }
  }
  for (const name of ['ssl', 'uselibpqcompat']) {
    if (params.has(name)) {
      throw new DatabaseUrlError(
        `DATABASE_URL: "${name}=" is a node-postgres-only setting that pg_dump (deploy/backup.sh) rejects: use sslmode=require, ` +
          `or sslmode=verify-full with sslrootcert (${GUIDE})`,
      );
    }
  }
  const rawMode = param('sslmode');
  if (rawMode !== undefined && !(SSL_MODES as readonly string[]).includes(rawMode)) {
    throw new DatabaseUrlError(
      `DATABASE_URL: sslmode must be disable, allow, prefer, require, verify-ca or verify-full (libpq's values, which pg_dump also ` +
        `reads), not "${clip(rawMode, 20)}". For an encrypted connection without the certificate check, use sslmode=require.`,
    );
  }
  const sslmode = (rawMode as SslMode | undefined) ?? null;
  if (sslmode === 'allow' || sslmode === 'prefer') {
    throw new DatabaseUrlError(
      `DATABASE_URL: use sslmode=require (encrypted) or sslmode=verify-full with sslrootcert (encrypted and verified), not ` +
        `sslmode=${sslmode}: with ${sslmode}, pg_dump in deploy/backup.sh may connect without TLS (${GUIDE})`,
    );
  }
  const rootcert = param('sslrootcert');
  if (sslmode === 'verify-ca' && !rootcert) {
    throw new DatabaseUrlError(
      `DATABASE_URL: sslmode=verify-ca needs sslrootcert=<your provider's CA file> (pg_dump refuses it without one; ${GUIDE}). ` +
        'For a certificate from a public CA, use sslmode=verify-full',
    );
  }
  if (rootcert === 'system' && sslmode !== null && sslmode !== 'verify-full') {
    throw new DatabaseUrlError(
      `DATABASE_URL: sslrootcert=system needs sslmode=verify-full (anyone can get a publicly trusted certificate for a name they own, ` +
        `so libpq, which pg_dump uses, refuses sslmode=${sslmode} with it)`,
    );
  }
  const sslcert = param('sslcert');
  const sslkey = param('sslkey');
  const sslpassword = param('sslpassword');
  const sslnegotiation = param('sslnegotiation');
  if (sslnegotiation !== undefined && sslnegotiation !== 'postgres' && sslnegotiation !== 'direct') {
    throw new DatabaseUrlError(`DATABASE_URL: sslnegotiation must be postgres or direct, not "${clip(sslnegotiation, 20)}"`);
  }

  const host = hostOf(parsed, dummyHost, param('host'));
  const socket = host.startsWith('/');
  const local = socket || isLoopbackHost(host);

  // Without sslmode libpq uses prefer, which only matters when the URL names a certificate file: refused like an
  // explicit prefer. sslrootcert=system alone means verify-full (libpq's default with it); otherwise no TLS.
  if (!sslmode && rootcert !== 'system' && (rootcert || sslcert || sslkey)) {
    throw new DatabaseUrlError(
      `DATABASE_URL: add sslmode=verify-full (or sslmode=require) next to its certificate file: without sslmode, pg_dump in ` +
        `deploy/backup.sh would not check the certificate (${GUIDE})`,
    );
  }
  const mode: SslMode = sslmode ?? (rootcert === 'system' ? 'verify-full' : 'disable');
  const connectionString = withoutParams(url, TLS_PARAMS);
  // Belt and braces: nothing pg would read as a TLS setting may be left in the URL it gets.
  if ([...parseUrl(connectionString).url.searchParams.keys()].some((k) => TLS_PARAMS.has(k))) {
    throw new DatabaseUrlError('DATABASE_URL: its TLS parameters could not be separated from the rest: write them as ?sslmode=...&sslrootcert=...');
  }
  const extra: Pick<PgConnection, 'sslnegotiation'> = sslnegotiation ? { sslnegotiation } : {};

  if (mode === 'disable' || socket) {
    return { connectionString, ssl: false, ...extra, tls: { sslmode, encrypted: false, verify: 'none', roots: null, host, local } };
  }

  const ssl: ConnectionOptions = {};
  let roots: DbTls['roots'] = null;
  if (rootcert === 'system') roots = { kind: 'system' };
  else if (rootcert) {
    const certificates = pemCertificates(rootcert, readTlsFile('sslrootcert', rootcert, readFile));
    ssl.ca = certificates;
    roots = { kind: 'file', path: rootcert, certificates: certificates.length };
  } else if (mode === 'verify-ca' || mode === 'verify-full') roots = { kind: 'default' };

  const verify: DbTls['verify'] = mode === 'verify-full' ? 'full' : mode === 'verify-ca' || roots?.kind === 'file' ? 'chain' : 'none';
  if (verify === 'none') ssl.rejectUnauthorized = false;
  // The chain is verified (rejectUnauthorized stays true); only the host name check is switched off.
  else if (verify === 'chain') ssl.checkServerIdentity = () => undefined;

  if (sslcert) ssl.cert = readTlsFile('sslcert', sslcert, readFile);
  if (sslkey) ssl.key = readTlsFile('sslkey', sslkey, readFile);
  if (sslpassword) ssl.passphrase = sslpassword;

  return { connectionString, ssl, ...extra, tls: { sslmode, encrypted: true, verify, roots, host, local } };
}

/** The host DATABASE_URL connects to (no files read), or null when the URL can't be parsed. */
export function databaseHost(url: string): string | null {
  try {
    if (url.startsWith('/')) return url.split(' ')[0];
    const { url: parsed, dummyHost } = parseUrl(url);
    return hostOf(parsed, dummyHost, parsed.searchParams.getAll('host').at(-1) || undefined);
  } catch {
    return null;
  }
}

/** One phrase for the boot summary: "TLS, certificate verified" etc. Never throws. */
export function describeDbTls(url: string): string {
  try {
    const { tls } = pgConnection(url);
    if (!tls.encrypted) return tls.local ? 'no TLS, on this machine' : 'NOT encrypted';
    return tls.verify === 'none' ? 'TLS, certificate not checked' : `TLS, certificate verified (${tls.verify === 'full' ? 'verify-full' : 'verify-ca'})`;
  } catch {
    return 'TLS settings invalid';
  }
}
