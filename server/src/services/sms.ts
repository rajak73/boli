// Login codes (OTP) by SMS through an Indian gateway: MSG91 or 2Factor (go-live kit G1).
//
// DLT: Indian carriers only deliver a commercial SMS whose text matches a template the sender registered on a DLT
// portal. The text therefore lives with the provider (MSG91: the template id; 2Factor: the template name). On the DLT
// portal it reads DLT_SMS_TEMPLATE below, with {#var#} where the code goes; MSG91's copy reads OTP_SMS_TEMPLATE, with
// ##OTP## there, which MSG91 fills in (docs/GO-LIVE.md gives the founder both). The "5 minutes" in it is
// OTP_TTL_MINUTES, the same constant routes/auth.ts stores codes with.
//
// The code is a login secret: it is never logged and never put in an error message. Provider answers are scrubbed
// of it (and of the API key and the phone number) before anything logs them, and transport errors are reduced to
// an error code, because their messages can quote the request URL (which carries the code, and 2Factor's key).
//
// Production refuses to boot without a provider (config.ts); dev mode never sends a text (fixed DEV_OTP).

/** How long a login code works (otp_codes.expires_at). The DLT template text says the same. */
export const OTP_TTL_MINUTES = 5;
/** The OTP template as the provider stores it: MSG91 writes the code as ##OTP## (and fills it in). */
export const OTP_SMS_TEMPLATE = `##OTP## is your Boli login code. It expires in ${OTP_TTL_MINUTES} minutes. Do not share it with anyone.`;
/**
 * The same template as it is registered on the DLT portal, where the code is written {#var#} (login-5). A DLT template
 * with a literal ##OTP## never matches a real text, so carriers drop every login code.
 */
export const DLT_SMS_TEMPLATE = OTP_SMS_TEMPLATE.replace('##OTP##', '{#var#}');
/** A provider that has not answered in this time has failed (the login screen says "try again in a minute"). */
export const SMS_TIMEOUT_MS = 5_000;

export const MSG91_OTP_URL = 'https://control.msg91.com/api/v5/otp';
export const TWOFACTOR_API_URL = 'https://2factor.in/API/V1';

export type SmsProviderName = 'msg91' | 'twofactor';
const LABEL: Record<SmsProviderName, string> = { msg91: 'MSG91', twofactor: '2Factor' };

export type SmsConfig =
  | { provider: 'msg91'; authKey: string; templateId: string }
  | { provider: 'twofactor'; apiKey: string; template?: string };

export interface SmsHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
}
export interface SmsHttpResponse {
  status: number;
  body: string;
}
/** One HTTP exchange with the provider. Tests inject a fake (no network); the default is fetch. Honour `signal`. */
export type SmsTransport = (req: SmsHttpRequest, signal: AbortSignal) => Promise<SmsHttpResponse>;
/** The part of fetch the transports use (the preflight CLI injects one for all its network checks). */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A transport over a fetch implementation. */
export function transportFromFetch(fetchImpl: FetchLike): SmsTransport {
  return async (req, signal) => {
    const res = await fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body, signal });
    return { status: res.status, body: await res.text() };
  };
}

/** The default transport: the global fetch (looked up per call, so a stubbed fetch is seen). */
export const fetchTransport: SmsTransport = (req, signal) => transportFromFetch((url, init) => globalThis.fetch(url, init))(req, signal);

/** A text that could not be sent. The message never contains the code, the API key or the full phone number. */
export class SmsError extends Error {
  readonly provider: SmsProviderName;
  /** The provider's HTTP status, or 0 when no answer arrived (timeout, network error) or nothing was sent. */
  readonly status: number;
  constructor(provider: SmsProviderName, status: number, message: string) {
    super(message);
    this.name = 'SmsError';
    this.provider = provider;
    this.status = status;
  }
}

export interface SmsSender {
  provider: SmsProviderName;
  /** 'MSG91' or '2Factor'. */
  label: string;
  /**
   * Sends `code` to a 10-digit Indian mobile number with the DLT template. Resolves once the provider accepted
   * it (requestId: the provider's reference, for support tickets); throws SmsError otherwise.
   */
  sendOtp(phone: string, code: string): Promise<{ requestId?: string }>;
}

/** '******3210': enough to match a support ticket, not enough to text anyone. */
export const maskPhone = (phone: string) => `******${phone.slice(-4)}`;

export const SMS_REQUIRED_PROBLEM =
  'SMS_PROVIDER is required in production, or nobody can log in (login codes go out by SMS): set SMS_PROVIDER=msg91 with ' +
  'MSG91_AUTH_KEY and MSG91_OTP_TEMPLATE_ID, or SMS_PROVIDER=twofactor with TWOFACTOR_API_KEY';

/**
 * Reads SMS_PROVIDER and the provider's keys. Any mode: a provider that is named must be complete. `required`
 * (production): a provider must be named.
 */
export function smsFromEnv(env: Record<string, string | undefined>, opts: { required?: boolean } = {}): { sms?: SmsConfig; problems: string[] } {
  const str = (name: string) => env[name]?.trim() || undefined;
  const raw = str('SMS_PROVIDER');
  if (!raw) return { problems: opts.required ? [SMS_REQUIRED_PROBLEM] : [] };
  const problems: string[] = [];
  const pasted = (name: string, v: string | undefined) => {
    if (v && !/^[^\s/?#&]+$/.test(v)) problems.push(`${name} has a space or one of / ? # & in it: paste it exactly as the provider's dashboard shows it`);
  };
  const provider = raw.toLowerCase();
  if (provider === 'msg91') {
    const authKey = str('MSG91_AUTH_KEY');
    const templateId = str('MSG91_OTP_TEMPLATE_ID');
    const missing = [authKey ? null : 'MSG91_AUTH_KEY', templateId ? null : 'MSG91_OTP_TEMPLATE_ID'].filter(Boolean);
    if (missing.length) {
      problems.push(`SMS_PROVIDER=msg91 needs ${missing.join(' and ')} (MSG91 dashboard: your authkey, and the id of the DLT-approved OTP template)`);
    }
    pasted('MSG91_AUTH_KEY', authKey);
    pasted('MSG91_OTP_TEMPLATE_ID', templateId);
    return problems.length ? { problems } : { sms: { provider: 'msg91', authKey: authKey!, templateId: templateId! }, problems };
  }
  if (provider === 'twofactor') {
    const apiKey = str('TWOFACTOR_API_KEY');
    const template = str('TWOFACTOR_OTP_TEMPLATE');
    if (!apiKey) problems.push('SMS_PROVIDER=twofactor needs TWOFACTOR_API_KEY (2Factor.in dashboard)');
    pasted('TWOFACTOR_API_KEY', apiKey);
    return problems.length ? { problems } : { sms: { provider: 'twofactor', apiKey: apiKey!, ...(template ? { template } : {}) }, problems };
  }
  return { problems: [`SMS_PROVIDER must be msg91 or twofactor (it is "${raw.slice(0, 20)}")`] };
}

/** One line for the boot summary and the preflight. Never prints a key. */
export function describeSms(c: SmsConfig | undefined): string | null {
  if (!c) return null;
  if (c.provider === 'msg91') return `MSG91 (OTP template ${c.templateId})`;
  return `2Factor (${c.template ? `template ${c.template}` : "2Factor's default OTP template"})`;
}

/** null when no provider is configured (dev mode, or tests of the refusal). */
export function createSmsSender(config: SmsConfig | undefined, opts: { transport?: SmsTransport; timeoutMs?: number } = {}): SmsSender | null {
  if (!config) return null;
  const transport = opts.transport ?? fetchTransport;
  const timeoutMs = opts.timeoutMs ?? SMS_TIMEOUT_MS;
  const label = LABEL[config.provider];
  return {
    provider: config.provider,
    label,
    async sendOtp(phone, code) {
      if (!/^[6-9]\d{9}$/.test(phone)) throw new SmsError(config.provider, 0, `${label}: not sent, the phone must be a 10-digit Indian mobile number`);
      if (!/^\d{6}$/.test(code)) throw new SmsError(config.provider, 0, `${label}: not sent, the code must be 6 digits`);
      const scrub = scrubber(phone, [code, config.provider === 'msg91' ? config.authKey : config.apiKey]);
      const req = config.provider === 'msg91' ? msg91Request(config, phone, code) : twoFactorRequest(config, phone, code);
      const res = await exchange(config.provider, transport, req, timeoutMs);
      const json = parseJson(res.body);
      const accepted = res.status >= 200 && res.status < 300;
      if (config.provider === 'msg91') {
        // MSG91 answers HTTP 200 with type "error" for a missing key and some request errors: a failure. Its "success"
        // means accepted, not delivered: seen live, it accepts even a made-up authkey and template id and checks them
        // (and the balance and the DLT template) afterwards, so delivery problems show only in MSG91's own logs.
        if (accepted && json?.type === 'success') return { requestId: text(json.request_id) ?? text(json.message) };
        throw new SmsError('msg91', res.status, `MSG91 did not send the SMS (HTTP ${res.status}): ${scrub(text(json?.message) ?? (res.body || 'no details'))}`);
      }
      if (accepted && json?.Status === 'Success') return { requestId: text(json.Details) };
      throw new SmsError('twofactor', res.status, `2Factor did not send the SMS (HTTP ${res.status}): ${scrub(text(json?.Details) ?? (res.body || 'no details'))}`);
    },
  };
}

// ---------------------------------------------------------------- providers
/** POST https://control.msg91.com/api/v5/otp?template_id=<id>&mobile=91<10 digits>&otp=<code>, header authkey. */
function msg91Request(c: Extract<SmsConfig, { provider: 'msg91' }>, phone: string, code: string): SmsHttpRequest {
  const url = new URL(MSG91_OTP_URL);
  url.searchParams.set('template_id', c.templateId);
  url.searchParams.set('mobile', `91${phone}`);
  url.searchParams.set('otp', code);
  return {
    method: 'POST',
    url: url.toString(),
    headers: { authkey: c.authKey, 'content-type': 'application/json', accept: 'application/json' },
    body: '{}',
  };
}

/** GET https://2factor.in/API/V1/<key>/SMS/<+91 phone>/<code>/<template?>. */
function twoFactorRequest(c: Extract<SmsConfig, { provider: 'twofactor' }>, phone: string, code: string): SmsHttpRequest {
  const parts = [encodeURIComponent(c.apiKey), 'SMS', `+91${phone}`, code];
  if (c.template) parts.push(encodeURIComponent(c.template));
  return { method: 'GET', url: `${TWOFACTOR_API_URL}/${parts.join('/')}`, headers: { accept: 'application/json' } };
}

// ---------------------------------------------------------------- plumbing
async function exchange(provider: SmsProviderName, transport: SmsTransport, req: SmsHttpRequest, timeoutMs: number): Promise<SmsHttpResponse> {
  const label = LABEL[provider];
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject first, then abort: the timeout is the reason, not the AbortError the abort causes.
      reject(new SmsError(provider, 0, `${label} did not answer within ${timeoutMs >= 1000 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`}`));
      ac.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([transport(req, ac.signal), timedOut]);
  } catch (err) {
    if (err instanceof SmsError) throw err;
    throw new SmsError(provider, 0, `${label} could not be reached (${networkReason(err)})`);
  } finally {
    clearTimeout(timer);
  }
}

/** ENOTFOUND, ECONNRESET, UND_ERR_CONNECT_TIMEOUT, AbortError...: never the error's message (it may quote the URL). */
function networkReason(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  const code = [e?.cause?.code, e?.code].find((c): c is string => typeof c === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(c));
  if (code) return code;
  return typeof e?.name === 'string' && /^\w{1,40}$/.test(e.name) ? e.name : 'network error';
}

function scrubber(phone: string, secrets: string[]) {
  return (said: string) => {
    let out = said.replace(/\s+/g, ' ').trim();
    for (const s of secrets) if (s.length >= 4) out = out.split(s).join('[redacted]');
    out = out.split(`91${phone}`).join(maskPhone(phone)).split(phone).join(maskPhone(phone));
    return out.length > 300 ? `${out.slice(0, 299)}…` : out;
  };
}

function parseJson(body: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);
