// Hardening: rate-limit eviction never wipes a live block, IPv6 limit keys by /64, login codes sealed at rest.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestDb, migrate, MIGRATIONS_DIR } from '../src/db/index.ts';
import { decryptField, encryptField, otpContext } from '../src/lib/crypto.ts';
import { RateLimiter, rateKey } from '../src/lib/ratelimit.ts';

describe('rate limiter eviction (key-rotation flood)', () => {
  it('keeps a key that is refusing requests while thousands of new keys arrive', () => {
    let now = 0;
    const l = new RateLimiter(() => now, 1000);
    const quota = { name: 'otp-req-phone', max: 3, windowMs: 3_600_000 };
    for (let i = 0; i < 3; i++) expect(l.take(quota, 'victim')).toBe(0);
    expect(l.take(quota, 'victim')).toBeGreaterThan(0);
    const flood = { name: 'otp-req-ip', max: 300, windowMs: 3_600_000 };
    for (let i = 0; i < 20_000; i++) {
      now += 1;
      l.take(flood, `ip${i}`);
    }
    expect(l.size).toBeLessThanOrEqual(1000);
    expect(l.check(quota, 'victim')).toBeGreaterThan(0); // still blocked
  });

  it('evicts keys furthest below their limit before busier ones', () => {
    let now = 0;
    const l = new RateLimiter(() => now, 100);
    const rule = { name: 'r', max: 10, windowMs: 3_600_000 };
    for (let i = 0; i < 9; i++) l.take(rule, 'busy'); // 9 of 10 used
    for (let i = 0; i < 500; i++) {
      now += 1;
      l.take(rule, `k${i}`);
    }
    expect(l.check(rule, 'busy', 2)).toBeGreaterThan(0); // its 9 hits are still counted
  });

  it('sweeps each key by its own window', () => {
    let now = 0;
    const l = new RateLimiter(() => now);
    l.take({ name: 'cooldown', max: 1, windowMs: 30_000 }, 'a');
    l.take({ name: 'hourly', max: 5, windowMs: 3_600_000 }, 'a');
    now = 60_000;
    l.sweep();
    expect(l.size).toBe(1);
  });

  it('still bounds memory when every key is blocking', () => {
    const l = new RateLimiter(Date.now, 100);
    for (let i = 0; i < 1000; i++) l.take({ name: 'x', max: 1, windowMs: 60_000 }, `k${i}`);
    expect(l.size).toBeLessThanOrEqual(200);
  });
});

describe('rateKey', () => {
  it('keeps IPv4, unwraps IPv4-mapped IPv6 and groups IPv6 by /64', () => {
    expect(rateKey('203.0.113.7')).toBe('203.0.113.7');
    expect(rateKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(rateKey('2001:db8:85a3:12:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:85a3:12::/64');
    expect(rateKey('2001:0DB8:85a3:0012::1')).toBe('2001:db8:85a3:12::/64');
    expect(rateKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateKey(undefined)).toBe('unknown');
  });
});

describe('login code sealing', () => {
  it('binds a sealed code to its phone', () => {
    const key = 'ab'.repeat(32);
    const sealed = encryptField(key, '123456', otpContext('9811100001'));
    expect(sealed).not.toContain('123456');
    expect(decryptField(key, sealed, otpContext('9811100001'))).toBe('123456');
    expect(() => decryptField(key, sealed, otpContext('9811100002'))).toThrow();
  });
});

describe('010_otp_at_rest migration', () => {
  it('adds otp_codes.issued_at, is idempotent, and is mirrored in schema.sql', async () => {
    const db = await createTestDb();
    try {
      await migrate(db);
      const sql = readFileSync(join(MIGRATIONS_DIR, '010_otp_at_rest.sql'), 'utf8');
      await db.tx((q) => q.exec(sql)); // a second run changes nothing
      const { rows } = await db.query(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'otp_codes' AND column_name = 'issued_at'`,
      );
      expect(rows).toEqual([{ is_nullable: 'NO' }]);
      expect(readFileSync(join(MIGRATIONS_DIR, '..', 'schema.sql'), 'utf8')).toContain(sql.trim());
    } finally {
      await db.close();
    }
  });
});
