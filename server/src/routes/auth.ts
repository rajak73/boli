import { randomInt, timingSafeEqual } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { TERMS_VERSION } from '../config.ts';
import type { Ctx } from '../context.ts';
import { authMiddleware, signToken } from '../lib/auth.ts';
import { decryptField, encryptField, otpContext } from '../lib/crypto.ts';
import { parseDeviceId, recordDevice } from '../lib/devices.ts';
import { handleLooksLikePhone } from '../lib/moderation.ts';
import { logError } from '../lib/observability.ts';
import { rateKey, tooMany, type LimitHit, type LimitRule, type RateLimiter } from '../lib/ratelimit.ts';
import { badRequest, HttpError, uid } from '../lib/util.ts';
import { MAX_TOKEN_LENGTH, PhoneNetworks, type CaptchaVerifier } from '../services/captcha.ts';
import { createAdminAlert, pushNotifications } from '../services/notifications.ts';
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

/** Code requests for one phone from one network (IP) per hour. */
export const OTP_REQUESTS_PER_PHONE_IP_HOUR = 5;
/** Code requests for one phone from all networks together per hour: only a ceiling against SMS bombing. */
export const OTP_REQUESTS_PER_PHONE_HOUR = 15;
/**
 * Round 6: a code request needs the login challenge once this many OTHER networks asked for a code for the same phone
 * in the last hour. Home Wi-Fi plus mobile data is two networks, so a person on their own phone never sees it; a third
 * network asks. Only when the challenge is configured (TURNSTILE_*).
 */
export const CHALLENGE_AFTER_NETWORKS = 2;
/**
 * Challenge answers checked: each one costs a call to Cloudflare. Mostly per (phone, network), so someone sharing the
 * owner's carrier IP (CGNAT) can't use up the owner's checks; the per-network ceiling only bounds the Cloudflare calls.
 */
const CHALLENGE_RULES: KeyedRule[] = [
  { name: 'otp-challenge-phone-ip', key: 'phone+ip', max: 10, windowMs: 600_000, message: 'Too many attempts. Try again in a few minutes.' },
  { name: 'otp-challenge-ip', key: 'ip', max: 300, windowMs: 600_000, message: 'Too many attempts. Try again in a few minutes.' },
];
/**
 * Codes sent for a phone without a checked answer because Cloudflare didn't answer. Fail-open keeps logins working
 * through a Cloudflare outage, but only this often, so an outage (or a way to provoke one) can't reopen the gap.
 */
const UNCHECKED_RULE: KeyedRule = {
  name: 'otp-challenge-unchecked', key: 'phone', max: 3, windowMs: 3_600_000,
  message: "We couldn't run the security check. Try again in a few minutes.",
};
/** A network where a phone logged in skips the challenge for this long (fix review: owners keep a way in). */
export const TRUSTED_NETWORK_MS = 30 * 86_400_000;
/** The window of the SMS volume alert (OTP_SMS_ALERT_PER_HOUR), and the least time between two alerts. */
export const SMS_ALERT_WINDOW_MS = 3_600_000;

// OTP abuse protection: SMS costs money and codes are guessable in bulk.
// All limits for a request are checked first and recorded only when every one passes, so an IP that
// is already over its limit can't burn a victim's per-phone quota.
//
// Per-IP ceilings are deliberately high: Indian mobile carriers put many users behind one CGNAT address,
// so a login burst during a promotion must not hit them. The cooldown and the tight hourly limit on code requests
// are per (phone, ip): someone hammering a victim's number from their own network only throttles themselves, so
// they can't lock the owner out (pre-launch audit login-2). The one limit per phone alone, OTP_REQUESTS_PER_PHONE_HOUR
// from all networks together, only stops SMS bombing. An attacker on several networks could use that up; round 6
// closes it with a challenge (Cloudflare Turnstile, services/captcha.ts) once a phone sees requests from several
// networks: CHALLENGE_AFTER_NETWORKS. It is optional (TURNSTILE_* unset: no challenge, as before).
type KeyedRule = LimitRule & { key: 'phone' | 'ip' | 'phone+ip'; message?: string };
/** One code request per phone and network every 30 s. Its window is also the retry hint of a failed send (502 SMS_FAILED). */
const REQUEST_COOLDOWN: KeyedRule = {
  name: 'otp-req-cooldown', key: 'phone+ip', max: 1, windowMs: 30_000, message: 'Please wait 30 seconds before asking for another code.',
};
/**
 * The hourly quotas of a phone. A text the provider refused gives its hit back (login-3), but only when it was a resend
 * of the code already stored: a request that stored a NEW code keeps its hits, refused or not, because that code can be
 * guessed whether or not the text went out (fix review login-1). The cooldown always stays.
 */
const REQUEST_QUOTAS: KeyedRule[] = [
  { name: 'otp-req-phone-ip', key: 'phone+ip', max: OTP_REQUESTS_PER_PHONE_IP_HOUR, windowMs: 3_600_000, message: 'Too many codes for this number. Try again in an hour.' },
  { name: 'otp-req-phone', key: 'phone', max: OTP_REQUESTS_PER_PHONE_HOUR, windowMs: 3_600_000, message: 'Too many codes were sent to this number. Try again in an hour.' },
];
const REQUEST_RULES: KeyedRule[] = [REQUEST_COOLDOWN, ...REQUEST_QUOTAS, { name: 'otp-req-ip', key: 'ip', max: 300, windowMs: 3_600_000 }];
/**
 * Checked before the code is looked at. Keyed on (phone, ip) and ip only: an attacker hammering a victim's
 * number from their own network throttles themselves, never the victim's correct code (SECURITY-9).
 * There is deliberately no limit on guesses per phone alone: anyone could use it to make the owner's correct code
 * fail (login-2). Guessing stays bounded without it: a code allows MAX_ATTEMPTS guesses (otp_codes.attempts, from any
 * network), and a phone gets at most OTP_REQUESTS_PER_PHONE_HOUR codes an hour, so at most 75 guesses an hour at one
 * of 900,000 codes.
 */
const VERIFY_RULES: KeyedRule[] = [
  { name: 'otp-verify-phone-ip', key: 'phone+ip', max: 10, windowMs: 600_000, message: 'Too many attempts. Request a new code in a few minutes.' },
  { name: 'otp-verify-ip', key: 'ip', max: 300, windowMs: 600_000 },
];

/** Login texts sent in the last hour, counted per minute (the SMS volume alert needs no more precision). */
class HourlyCount {
  private buckets: { minute: number; n: number }[] = [];
  /** Counts one at `now` (ms) and returns the count of the last 60 minutes, this one included. */
  add(now: number): number {
    const minute = Math.floor(now / 60_000);
    const i = ((minute % 60) + 60) % 60;
    const b = this.buckets[i];
    if (b && b.minute === minute) b.n += 1;
    else this.buckets[i] = { minute, n: 1 };
    let total = 0;
    for (const x of this.buckets) if (x && minute - x.minute < 60 && x.minute <= minute) total += x.n;
    return total;
  }
}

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
export function authRoutes(ctx: Ctx, deps: { limiter: RateLimiter; sms?: SmsSender | null; captcha?: CaptchaVerifier | null }) {
  const r = Router();
  const auth = authMiddleware(ctx);
  // Dev mode uses a fixed, public code and sends no SMS, so these limits only apply outside it.
  const limitsOn = () => ctx.config.rateLimit && !ctx.config.devOtp;
  /** Login codes at rest: AES-256-GCM with DATA_ENCRYPTION_KEY, bound to the phone (a row copied to another phone fails). */
  const sealOtp = (phone: string, code: string) => encryptField(ctx.config.dataEncryptionKey, code, otpContext(phone));
  /** Reverses sealOtp. Rows from before migration 010 hold the plain 6 digits and expire within OTP_TTL_MINUTES. */
  const openOtp = (phone: string, stored: string) => (/^\d{6}$/.test(stored) ? stored : decryptField(ctx.config.dataEncryptionKey, stored, otpContext(phone)));
  /** Round 6: the networks each phone asked for a code from in the last hour (for the login challenge). */
  const networks = new PhoneNetworks();
  /** Round 6: networks each phone logged in from (a correct code), which skip the challenge for TRUSTED_NETWORK_MS. */
  const trusted = new PhoneNetworks(TRUSTED_NETWORK_MS);
  let challengeOutageLoggedAt: number | null = null;

  /**
   * Round 6: asks for the login challenge when this phone's codes were requested from CHALLENGE_AFTER_NETWORKS other
   * networks in the last hour, unless this network is one the phone logged in from (trusted). Runs before any quota is
   * recorded, so requests without a valid answer never use up the phone's codes. If Cloudflare doesn't answer, the
   * request goes on, at most UNCHECKED_RULE.max times per phone an hour: a challenge outage must not become a login
   * outage, nor reopen the gap.
   */
  const challenge = async (req: Request, phone: string) => {
    const captcha = deps.captcha;
    if (!captcha || !limitsOn()) return;
    const ip = req.ip ?? 'unknown';
    const now = ctx.clock();
    if (trusted.has(phone, ip, now)) return;
    if (networks.others(phone, ip, now) < CHALLENGE_AFTER_NETWORKS) return;
    const raw = req.body?.captchaToken;
    const token = typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_TOKEN_LENGTH ? raw : null;
    if (!token) {
      throw new HttpError(403, 'CAPTCHA_REQUIRED', "Confirm you're a person to get a code.", { siteKey: captcha.siteKey });
    }
    enforce(CHALLENGE_RULES, req, phone);
    const verdict = await captcha.verify(token, ip);
    if (verdict === 'failed') {
      throw new HttpError(403, 'CAPTCHA_FAILED', "That check didn't go through. Try it once more.", { siteKey: captcha.siteKey });
    }
    if (verdict === 'unavailable') {
      enforce([UNCHECKED_RULE], req, phone);
      if (challengeOutageLoggedAt === null || now - challengeOutageLoggedAt > 600_000) {
        challengeOutageLoggedAt = now;
        logError('auth', new Error('Cloudflare Turnstile did not answer; login codes are sent without the challenge meanwhile'), {
          during: 'otp challenge',
        });
      }
    }
  };

  const keyOf = (rule: KeyedRule, req: Request, phone: string) => {
    const ip = rateKey(req.ip); // IPv6 by /64: rotating addresses inside one subscriber's prefix is one network
    return rule.key === 'phone' ? phone : rule.key === 'ip' ? ip : `${phone}|${ip}`;
  };
  /** Checks every rule, then records them all. Returns the hits, so a text the provider refused can give its quota back. */
  const enforce = (rules: KeyedRule[], req: Request, phone: string): { rule: KeyedRule; key: string; hit: LimitHit }[] => {
    if (!limitsOn()) return [];
    const keyed = rules.map((rule) => ({ rule, key: keyOf(rule, req, phone) }));
    for (const { rule, key } of keyed) {
      const wait = deps.limiter.check(rule, key);
      if (wait) throw tooMany(wait, rule.message);
    }
    return keyed.map(({ rule, key }) => ({ rule, key, hit: deps.limiter.record(rule, key) }));
  };

  // SMS volume alert: a drain spread over many networks passes every per-phone and per-IP limit and can empty the
  // prepaid SMS balance, after which MSG91 still answers "success" and every login silently fails. More than
  // OTP_SMS_ALERT_PER_HOUR texts in an hour alerts the admins, at most once an hour. Logins are never refused for it
  // (that would be a self-inflicted outage).
  const sentTexts = new HourlyCount();
  let lastVolumeAlertAt: number | null = null;
  const countSentText = () => {
    const threshold = ctx.config.otpSmsAlertPerHour;
    if (!threshold) return;
    const now = ctx.clock();
    const count = sentTexts.add(now);
    if (count <= threshold || (lastVolumeAlertAt !== null && now - lastVolumeAlertAt < SMS_ALERT_WINDOW_MS)) return;
    lastVolumeAlertAt = now;
    console.warn(`[auth] ${count} login texts sent in the last hour (more than OTP_SMS_ALERT_PER_HOUR=${threshold}): alerting the admins`);
    void (async () => {
      try {
        const pending = await createAdminAlert(ctx.db, {
          title: 'Unusually many login texts',
          body:
            `${count} login codes were texted in the last hour (the alert is set at ${threshold}, OTP_SMS_ALERT_PER_HOUR). If that isn't ` +
            "real sign-up traffic, someone may be draining your SMS balance: check the delivery logs and the balance in your SMS " +
            "provider's dashboard. Logins are not limited because of this alert. The next one comes an hour from now at the earliest.",
          link: '/admin',
        });
        pushNotifications(ctx.emit, pending);
      } catch (err) {
        logError('auth', err, { during: 'sms volume alert' });
      }
    })();
  };

  r.post('/otp/request', async (req, res) => {
    const phone = phoneSchema.parse(req.body?.phone);
    await challenge(req, phone);
    const hits = enforce(REQUEST_RULES, req, phone);
    if (limitsOn()) networks.add(phone, req.ip ?? 'unknown', ctx.clock());
    // Dev mode: the fixed DEV_OTP and no text. Everywhere else the code goes out by SMS (services/sms.ts).
    const sms = ctx.config.devOtp ? null : (deps.sms ?? null);
    if (!ctx.config.devOtp && !sms) {
      // Refuse before storing anything, so no unsent (guessable) codes exist.
      throw new HttpError(503, 'SMS_NOT_CONFIGURED', 'SMS provider not configured');
    }
    const fresh = ctx.config.devOtp ?? String(randomInt(100000, 1000000));
    // Codes are stored sealed with DATA_ENCRYPTION_KEY (bound to the phone), never in plain text.
    const freshSealed = sealOtp(phone, fresh);
    // A resend keeps the current code and its attempt count (resending must not reset the brute-force
    // budget or invalidate the code the user is typing), but only while that code is younger than the TTL:
    // after that a new code is issued (attempts kept), so repeated resends cannot keep one code alive forever.
    // A new code with a fresh budget is issued after expiry or lockout. RETURNING gives the stored code to text.
    const live = `otp_codes.expires_at > now() AND otp_codes.attempts < ${MAX_ATTEMPTS}`;
    const young = `otp_codes.issued_at > now() - interval '${OTP_TTL_MINUTES} minutes'`;
    const { rows } = await ctx.db.query<{ code: string }>(
      `INSERT INTO otp_codes (phone, code, expires_at, attempts, issued_at) VALUES ($1, $2, now() + interval '${OTP_TTL_MINUTES} minutes', 0, now())
       ON CONFLICT (phone) DO UPDATE SET
         code = CASE WHEN ${live} AND ${young} THEN otp_codes.code ELSE EXCLUDED.code END,
         attempts = CASE WHEN ${live} THEN otp_codes.attempts ELSE 0 END,
         issued_at = CASE WHEN ${live} AND ${young} THEN otp_codes.issued_at ELSE now() END,
         expires_at = EXCLUDED.expires_at
       RETURNING code`,
      [phone, freshSealed],
    );
    if (sms) {
      try {
        await sms.sendOtp(phone, openOtp(phone, rows[0].code));
      } catch (err) {
        // The code never reaches a log or the answer (SmsError messages are scrubbed of it; anything else is
        // reduced to its name). The stored code stays: after a timeout the text may still arrive, and the
        // retry resends the same code.
        const safe = err instanceof SmsError ? err : new Error(`SMS send failed (${(err as Error | null)?.name ?? 'unknown error'})`);
        logError('auth', safe, { during: 'otp sms', provider: sms.provider, status: err instanceof SmsError ? err.status : undefined, phone: maskPhone(phone) });
        // A definitive refusal (the provider answered: an HTTP error, or MSG91's HTTP 200 with type "error") sent nothing,
        // so a RESEND gives the phone's hourly quotas back, or users who retry while the provider is down are locked out
        // for an hour after it recovers (login-3). A request that stored a new code keeps them: the code is live and
        // guessable even though no text went out, so refunding it would let an attacker mint unlimited codes (and so
        // unlimited guesses) at one phone during an outage (fix review login-1). The 30 s cooldown stays (so
        // retryAfterSeconds below holds). A timeout or a network error (status 0) keeps counting: that text may arrive.
        const minted = rows[0].code === freshSealed;
        if (err instanceof SmsError && err.status > 0 && !minted) {
          for (const h of hits) if (REQUEST_QUOTAS.includes(h.rule)) deps.limiter.unrecord(h.rule, h.key, h.hit);
        }
        throw new HttpError(
          502,
          'SMS_FAILED',
          "We couldn't send the code. Try again in a minute.",
          limitsOn() ? { retryAfterSeconds: REQUEST_COOLDOWN.windowMs / 1000 } : undefined,
        );
      }
      countSentText();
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

    // Count the attempt atomically before comparing: parallel guesses can't all slip under the limit.
    const { rows } = await ctx.db.query<{ code: string; attempts: number }>(
      `UPDATE otp_codes SET attempts = attempts + 1
       WHERE phone = $1 AND attempts < ${MAX_ATTEMPTS} AND expires_at > now() RETURNING code, attempts`,
      [phone],
    );
    const otp = rows[0];
    let stored: string | null = null;
    if (otp) {
      try {
        stored = openOtp(phone, otp.code);
      } catch {
        // Sealed with another DATA_ENCRYPTION_KEY (key changed): the code can't be checked, so it is gone.
        await ctx.db.query('DELETE FROM otp_codes WHERE phone = $1 AND code = $2', [phone, otp.code]);
        throw badRequest('OTP_EXPIRED', 'OTP expired, request a new one');
      }
    }
    if (!otp || stored === null) {
      const { rows: s } = await ctx.db.query<{ live: boolean }>('SELECT expires_at > now() AS live FROM otp_codes WHERE phone = $1', [phone]);
      if (s[0]?.live) throw badRequest('OTP_LOCKED', 'Too many attempts, request a new OTP');
      throw badRequest('OTP_EXPIRED', 'OTP expired, request a new one');
    }
    if (!sameCode(stored, code)) {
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
    // Round 6: this network now skips the login challenge for this phone (TRUSTED_NETWORK_MS).
    if (req.ip) trusted.add(phone, req.ip, ctx.clock());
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
