// Login challenge (round 6, docs/round-6.md): Cloudflare Turnstile, asked for only when one phone's code requests
// come from several networks in an hour. Without it, an attacker spread over many networks can use up a phone's
// hourly code quota (OTP_REQUESTS_PER_PHONE_HOUR) and keep its owner from logging in (pre-launch audit login-2).
// Optional: off unless TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are both set.

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** The script the login page loads; the CSP allows its origin only when the challenge is on. */
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
/** Turnstile tokens are at most 2048 characters. */
export const MAX_TOKEN_LENGTH = 2048;
const TIMEOUT_MS = 5_000;

export interface CaptchaConfig {
  siteKey: string;
  secretKey: string;
}

/**
 * 'ok': passed. 'failed': Cloudflare says no (a bad, used or expired token), or answered with a 4xx, which a caller
 * might be able to provoke (fix review). 'unavailable': no answer, a timeout or a 5xx, or our own secret refused.
 */
export type CaptchaVerdict = 'ok' | 'failed' | 'unavailable';

export interface CaptchaVerifier {
  siteKey: string;
  verify(token: string, ip?: string): Promise<CaptchaVerdict>;
}

/** HTTP to Cloudflare (tests pass a fake; default: fetch). */
export type CaptchaTransport = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const KEY_RE = /^[\w.-]{8,200}$/;
/** Cloudflare's published dummy keys (always pass, always fail, ...): fine for development, never for the live site. */
export const TURNSTILE_TEST_KEY_RE = /^[123]x0{10,}[A-F]{2}$/;

/** Reads TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY: both or neither. Cloudflare's test keys only in development. */
export function captchaFromEnv(
  env: Record<string, string | undefined>,
  opts: { allowTestKeys?: boolean } = {},
): { captcha?: CaptchaConfig; problems: string[] } {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim() || undefined;
  if (!siteKey && !secretKey) return { problems: [] };
  if (!siteKey || !secretKey) {
    return { problems: ['The login challenge is half configured: set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY (Cloudflare → Turnstile), or neither'] };
  }
  const problems: string[] = [];
  if (!KEY_RE.test(siteKey)) problems.push('TURNSTILE_SITE_KEY looks wrong: copy the site key from Cloudflare → Turnstile → your widget');
  if (!KEY_RE.test(secretKey)) problems.push('TURNSTILE_SECRET_KEY looks wrong: copy the secret key from Cloudflare → Turnstile → your widget');
  if (siteKey === secretKey) problems.push('TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are the same: the secret key is the other one');
  if (!opts.allowTestKeys && (TURNSTILE_TEST_KEY_RE.test(siteKey) || TURNSTILE_TEST_KEY_RE.test(secretKey))) {
    problems.push("TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY are Cloudflare's test keys (1x00…, 2x00…, 3x00…): use your widget's real keys");
  }
  return problems.length ? { problems } : { captcha: { siteKey, secretKey }, problems };
}

export function createCaptchaVerifier(
  config: CaptchaConfig | undefined,
  opts: { transport?: CaptchaTransport; timeoutMs?: number } = {},
): CaptchaVerifier | null {
  if (!config) return null;
  const transport: CaptchaTransport = opts.transport ?? ((url, init) => fetch(url, init));
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  return {
    siteKey: config.siteKey,
    async verify(token, ip) {
      const body = new URLSearchParams({ secret: config.secretKey, response: token });
      if (ip && ip !== 'unknown') body.set('remoteip', ip);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await transport(TURNSTILE_VERIFY_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: ctrl.signal,
        });
        if (res.status >= 500) return 'unavailable';
        if (!res.ok) return 'failed';
        const data = (await res.json()) as { success?: unknown; 'error-codes'?: unknown };
        if (data?.success === true) return 'ok';
        // Our own secret being refused is our problem, not the user's: treat it like an outage (and it gets logged).
        const codes = Array.isArray(data?.['error-codes']) ? (data['error-codes'] as unknown[]).map(String) : [];
        if (codes.some((c) => c === 'missing-input-secret' || c === 'invalid-input-secret' || c === 'internal-error')) return 'unavailable';
        return 'failed';
      } catch {
        return 'unavailable';
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * The networks (IPs) each phone asked for a code from, in the last hour. In memory: one Boli process serves
 * everything, and losing it on a restart only means fewer challenges for an hour.
 */
export class PhoneNetworks {
  private seen = new Map<string, Map<string, number>>();
  constructor(
    private windowMs = 3_600_000,
    private maxPhones = 100_000,
  ) {}

  /** `ip` is one of `phone`'s networks within the window. */
  has(phone: string, ip: string, now: number): boolean {
    const at = this.seen.get(phone)?.get(ip);
    return at !== undefined && now - at < this.windowMs;
  }

  /** Networks other than `ip` that asked for a code for `phone` within the window. */
  others(phone: string, ip: string, now: number): number {
    const m = this.seen.get(phone);
    if (!m) return 0;
    let n = 0;
    for (const [k, at] of m) {
      if (now - at >= this.windowMs) m.delete(k);
      else if (k !== ip) n += 1;
    }
    if (!m.size) this.seen.delete(phone);
    return n;
  }

  add(phone: string, ip: string, now: number) {
    let m = this.seen.get(phone);
    if (m) {
      this.seen.delete(phone); // re-insert: Map order stays "least recently used first" for the eviction below
    } else {
      m = new Map();
      while (this.seen.size >= this.maxPhones) {
        const oldest = this.seen.keys().next().value;
        if (oldest === undefined) break;
        this.seen.delete(oldest);
      }
    }
    m.delete(ip);
    m.set(ip, now);
    // A flood of networks for one phone: keep the newest few dozen, which is all the challenge rule needs.
    while (m.size > 50) m.delete(m.keys().next().value as string);
    this.seen.set(phone, m);
  }
}

/**
 * For the preflight: sends Cloudflare a dummy answer. A working secret gets "invalid-input-response" back; a wrong one
 * "invalid-input-secret". (The site key can only be checked by the widget itself, on the login page.)
 */
export async function checkCaptchaSecret(
  config: CaptchaConfig,
  transport: CaptchaTransport,
  timeoutMs = TIMEOUT_MS,
): Promise<'ok' | 'bad-secret' | 'test-key' | { unreachable: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await transport(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: config.secretKey, response: 'boli-preflight-check' }).toString(),
      signal: ctrl.signal,
    });
    if (!res.ok) return { unreachable: `HTTP ${res.status}` };
    const data = (await res.json()) as { success?: unknown; 'error-codes'?: unknown };
    const codes = Array.isArray(data?.['error-codes']) ? (data['error-codes'] as unknown[]).map(String) : [];
    if (codes.includes('invalid-input-secret') || codes.includes('missing-input-secret')) return 'bad-secret';
    // A made-up answer that passes: Cloudflare's always-pass test secret, which would let every request through.
    if (data?.success === true) return 'test-key';
    return 'ok';
  } catch (err) {
    return { unreachable: ctrl.signal.aborted ? `no answer within ${timeoutMs / 1000} s` : (err as Error)?.message ?? 'network error' };
  } finally {
    clearTimeout(timer);
  }
}
