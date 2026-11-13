import { randomInt, timingSafeEqual } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { TERMS_VERSION } from '../config.ts';
import type { Ctx } from '../context.ts';
import { authMiddleware, signToken } from '../lib/auth.ts';
import { parseDeviceId, recordDevice } from '../lib/devices.ts';
import { handleLooksLikePhone } from '../lib/moderation.ts';
import { logError } from '../lib/observability.ts';
import { tooMany, type LimitRule, type RateLimiter } from '../lib/ratelimit.ts';
import { badRequest, HttpError, uid } from '../lib/util.ts';
import { maskPhone, OTP_TTL_MINUTES, SmsError, type SmsSender } from '../services/sms.ts';

/** Accepts autofilled formats: "98765 43210", "+91 98765-43210", "09876543210". */
export const phoneSchema = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v;
    const d = v.replace(/[\s\-().]/g, '');
    if (/^\+91\d{10}$/.test(d)) return d.slice(3);
    if (/^91\d{10}$/.test(d)) return d.slice(2);
    if (/^0\d{10}$/.test(d)) return d.slice(1);
    return d;
  },
  z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number'),
);

const MAX_ATTEMPTS = 5;

// OTP abuse protection: SMS costs money and codes are guessable in bulk.
// All limits for a request are checked first and recorded only when every one passes, so an IP that
// is already over its limit can't burn a victim's per-phone quota.
//
// Per-IP ceilings are deliberately high: Indian mobile carriers put many users behind one CGNAT address,
// so a login burst during a promotion must not hit them. The tight limits are per phone and per
// (phone, ip), which a third party on another network can't use against the owner of a number.
type KeyedRule = LimitRule & { key: 'phone' | 'ip' | 'phone+ip'; message?: string };
const REQUEST_RULES: KeyedRule[] = [
  { name: 'otp-req-phone-cooldown', key: 'phone', max: 1, windowMs: 30_000, message: 'Please wait 30 seconds before asking for another code.' },
  { name: 'otp-req-phone', key: 'phone', max: 5, windowMs: 3_600_000, message: 'Too many codes for this number. Try again in an hour.' },
  { name: 'otp-req-ip', key: 'ip', max: 300, windowMs: 3_600_000 },
];
/**
 * Checked before the code is looked at. Keyed on (phone, ip) and ip only: an attacker hammering a victim's
 * number from their own network throttles themselves, never the victim's correct code (SECURITY-9).
 */
const VERIFY_RULES: KeyedRule[] = [
  { name: 'otp-verify-phone-ip', key: 'phone+ip', max: 10, windowMs: 600_000, message: 'Too many attempts. Request a new code in a few minutes.' },
  { name: 'otp-verify-ip', key: 'ip', max: 300, windowMs: 600_000 },
];
/**
 * Wrong guesses against a live code, per phone, from any network. Only recorded for a wrong guess on a live
 * code and only enforced while a live code exists, so it can't be raised (or used to lock anyone out) when
 * the owner has no code pending. Each code also allows MAX_ATTEMPTS guesses (otp_codes.attempts).
 */
const VERIFY_PHONE_RULE: KeyedRule = {
  name: 'otp-verify-phone', key: 'phone', max: 10, windowMs: 600_000, message: 'Too many attempts. Request a new code in a few minutes.',
};

const HANDLE_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';
/** Random public handle; never derived from the phone number. */
function generateHandle() {
  for (;;) {
    let s = '';
    for (let i = 0; i < 8; i++) s += HANDLE_CHARS[randomInt(HANDLE_CHARS.length)];
    const handle = `collector_${s}`;
    if (!handleLooksLikePhone(handle)) return handle;
  }
}

function sameCode(a: string, b: string) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * `sms`: the gateway login codes go out through (app.ts builds it from config.sms). Without one, and outside dev
 * mode, code requests are refused (production can't boot without one).
 */
export function authRoutes(ctx: Ctx, deps: { limiter: RateLimiter; sms?: SmsSender | null }) {
  const r = Router();
  const auth = authMiddleware(ctx);
  // Dev mode uses a fixed, public code and sends no SMS, so these limits only apply outside it.
  const limitsOn = () => ctx.config.rateLimit && !ctx.config.devOtp;

  const keyOf = (rule: KeyedRule, req: Request, phone: string) => {
    const ip = req.ip ?? 'unknown';
    return rule.key === 'phone' ? phone : rule.key === 'ip' ? ip : `${phone}|${ip}`;
  };
  const enforce = (rules: KeyedRule[], req: Request, phone: string) => {
    if (!limitsOn()) return;
    const keyed = rules.map((rule) => ({ rule, key: keyOf(rule, req, phone) }));
    for (const { rule, key } of keyed) {
      const wait = deps.limiter.check(rule, key);
      if (wait) throw tooMany(wait, rule.message);
    }
    for (const { rule, key } of keyed) deps.limiter.record(rule, key);
  };

  r.post('/otp/request', async (req, res) => {
    const phone = phoneSchema.parse(req.body?.phone);
    enforce(REQUEST_RULES, req, phone);
    // Dev mode: the fixed DEV_OTP and no text. Everywhere else the code goes out by SMS (services/sms.ts).
    const sms = ctx.config.devOtp ? null : (deps.sms ?? null);
    if (!ctx.config.devOtp && !sms) {
      // Refuse before storing anything, so no unsent (guessable) codes exist.
      throw new HttpError(503, 'SMS_NOT_CONFIGURED', 'SMS provider not configured');
    }
    const fresh = ctx.config.devOtp ?? String(randomInt(100000, 1000000));
    // A resend keeps the current code and its attempt count (resending must not reset the brute-force
    // budget or invalidate the code the user is typing); a new code is issued only after expiry or lockout.
    // RETURNING gives the code that is stored now, which is the one to text.
    const { rows } = await ctx.db.query<{ code: string }>(
      `INSERT INTO otp_codes (phone, code, expires_at, attempts) VALUES ($1, $2, now() + interval '${OTP_TTL_MINUTES} minutes', 0)
       ON CONFLICT (phone) DO UPDATE SET
         code = CASE WHEN otp_codes.expires_at > now() AND otp_codes.attempts < ${MAX_ATTEMPTS} THEN otp_codes.code ELSE EXCLUDED.code END,
         attempts = CASE WHEN otp_codes.expires_at > now() AND otp_codes.attempts < ${MAX_ATTEMPTS} THEN otp_codes.attempts ELSE 0 END,
         expires_at = EXCLUDED.expires_at
       RETURNING code`,
      [phone, fresh],
    );
    if (sms) {
      try {
        await sms.sendOtp(phone, rows[0].code);
      } catch (err) {
        // The code never reaches a log or the answer (SmsError messages are scrubbed of it; anything else is
        // reduced to its name). The stored code stays: after a timeout the text may still arrive, and the
        // retry resends the same code.
        const safe = err instanceof SmsError ? err : new Error(`SMS send failed (${(err as Error | null)?.name ?? 'unknown error'})`);
        logError('auth', safe, { during: 'otp sms', provider: sms.provider, status: err instanceof SmsError ? err.status : undefined, phone: maskPhone(phone) });
        const cooldown = REQUEST_RULES.find((rule) => rule.name === 'otp-req-phone-cooldown')!;
        throw new HttpError(502, 'SMS_FAILED', "We couldn't send the code. Try again in a minute.", limitsOn() ? { retryAfterSeconds: cooldown.windowMs / 1000 } : undefined);
      }
    } else {
      console.log(`[auth] DEV OTP for ${phone}: ${ctx.config.devOtp}`);
    }
    res.json({ ok: true, devHint: ctx.config.devMode && ctx.config.devOtp ? `Dev mode: use ${ctx.config.devOtp}` : undefined });
  });

  r.post('/otp/verify', async (req, res) => {
    const phone = phoneSchema.parse(req.body?.phone);
    const code = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code').parse(req.body?.code);
    // Consent (DPDP Act 2023, round 3 contract 4): the Terms / Privacy version the user agreed to on the login screen.
    // Only the current version can be accepted; checked before the code is touched, so a stale page burns no attempt.
    const acceptedTermsVersion = z
      .literal(TERMS_VERSION, { error: 'The Terms and Privacy Policy were updated: reload the page and accept the current version' })
      .nullish()
      .parse(req.body?.acceptedTermsVersion);
    enforce(VERIFY_RULES, req, phone);
    if (limitsOn()) {
      const wait = deps.limiter.check(VERIFY_PHONE_RULE, phone);
      if (wait) {
        // Over the cross-network guess budget: refuse only while a code is live (an unguessable state otherwise).
        const { rows: live } = await ctx.db.query(
          `SELECT 1 FROM otp_codes WHERE phone = $1 AND attempts < ${MAX_ATTEMPTS} AND expires_at > now()`,
          [phone],
        );
        if (live[0]) throw tooMany(wait, VERIFY_PHONE_RULE.message);
      }
    }

    // Count the attempt atomically before comparing: parallel guesses can't all slip under the limit.
    const { rows } = await ctx.db.query<{ code: string; attempts: number }>(
      `UPDATE otp_codes SET attempts = attempts + 1
       WHERE phone = $1 AND attempts < ${MAX_ATTEMPTS} AND expires_at > now() RETURNING code, attempts`,
      [phone],
    );
    const otp = rows[0];
    if (!otp) {
      const { rows: s } = await ctx.db.query<{ live: boolean }>('SELECT expires_at > now() AS live FROM otp_codes WHERE phone = $1', [phone]);
      if (s[0]?.live) throw badRequest('OTP_LOCKED', 'Too many attempts, request a new OTP');
      throw badRequest('OTP_EXPIRED', 'OTP expired, request a new one');
    }
    if (!sameCode(otp.code, code)) {
      if (limitsOn()) deps.limiter.record(VERIFY_PHONE_RULE, phone);
      throw badRequest('OTP_WRONG', 'Wrong OTP', { attemptsLeft: Math.max(0, MAX_ATTEMPTS - otp.attempts) });
    }

    // Consume the code and find or create the user in one transaction: exactly one request wins the code,
    // and a failure leaves the code usable instead of burning it.
    const out = await ctx.db.tx(async (q) => {
      const { rows: used } = await q.query('DELETE FROM otp_codes WHERE phone = $1 AND code = $2 RETURNING phone', [phone, otp.code]);
      if (!used[0]) throw badRequest('OTP_EXPIRED', 'OTP expired, request a new one');
      let { rows: users } = await q.query<{ id: string; banned: boolean; token_version: number }>(
        'SELECT id, banned, token_version FROM users WHERE phone = $1',
        [phone],
      );
      let isNew = false;
      for (let i = 0; !users[0] && i < 5; i++) {
        const { rows: created } = await q.query<{ id: string; banned: boolean; token_version: number }>(
          `INSERT INTO users (id, phone, handle) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id, banned, token_version`,
          [uid(), phone, generateHandle()],
        );
        if (created[0]) {
          users = created;
          isNew = true;
        } else {
          // Either the phone was registered meanwhile, or the handle collided: look, then retry with a new handle.
          ({ rows: users } = await q.query('SELECT id, banned, token_version FROM users WHERE phone = $1', [phone]));
        }
      }
      const user = users[0];
      if (!user) throw new Error('Could not create the account');
      if (acceptedTermsVersion) {
        // The first acceptance of a version is the record; signing in again with the same version keeps its time.
        await q.query(
          `UPDATE users SET terms_accepted_at = now(), terms_version = $2 WHERE id = $1 AND terms_version IS DISTINCT FROM $2`,
          [user.id, acceptedTermsVersion],
        );
      }
      // A banned user still signs in, into a restricted session (MONEY-11): every normal route refuses them
      // (auth.required), and only the allow-list behind auth.requiredAllowBanned lets them see their wallet,
      // withdraw their balance and deal with their open orders.
      return { user, isNew };
    });
    if (req.ip) {
      // Shill signal for the admin console; never worth failing a login over.
      ctx.db
        .query('UPDATE users SET last_ip = $2 WHERE id = $1 AND last_ip IS DISTINCT FROM $2', [out.user.id, req.ip])
        .catch((err) => console.error('[auth] last_ip update failed', err));
    }
    // Trust signal (F): which devices this account signs in from (the web app's X-Device-Id header).
    recordDevice(ctx.db, out.user.id, parseDeviceId(req.get('x-device-id')), req.ip).catch((err) =>
      logError('auth', err, { user: out.user.id, during: 'device record' }),
    );
    res.json({
      token: signToken(ctx.config.jwtSecret, out.user.id, out.user.token_version),
      isNew: out.isNew,
      ...(out.user.banned ? { banned: true } : {}),
    });
  });

  /**
   * Log out everywhere: every token issued so far stops working, open sockets are dropped and browser push is
   * switched off on every device (a lost or shared phone must not keep showing "You won…" and order links
   * on its lock screen). The device that is still in use subscribes again after its next login.
   */
  r.post('/logout-all', auth.requiredAllowBanned, async (req, res) => {
    await ctx.db.tx(async (q) => {
      await q.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [req.user!.id]);
      await q.query('DELETE FROM push_subscriptions WHERE user_id = $1', [req.user!.id]);
    });
    ctx.disconnectUser(req.user!.id);
    res.json({ ok: true });
  });

  return r;
}
