// Error reporting (PROD-17).
//
// - logError(): one structured JSON line per error on stderr, with whatever context is known
//   (request id, user id, socket id, event, job step...), so log search can tie an error to a request.
// - An optional error tracker: with SENTRY_DSN set, initErrorTracking() loads @sentry/node if it is
//   installed (`npm i @sentry/node -w server`). It is not a dependency: without it errors are only logged.
// - reportJobFailure(): logs a failed background-job step and alerts the admins (ops_alert), at most
//   once per step per hour so a step failing every minute doesn't flood their notifications.
import type { Ctx } from '../context.ts';
import { createAdminAlert, pushNotifications } from '../services/notifications.ts';

export interface ErrorContext {
  /** HTTP request id (X-Request-Id). */
  rid?: string;
  user?: string;
  socket?: string;
  event?: string;
  job?: string;
  method?: string;
  path?: string;
  [key: string]: unknown;
}

export type ErrorReporter = (err: Error, scope: string, context: ErrorContext) => void;

let reporter: ErrorReporter | null = null;

/** Installs (or removes, with null) the hook every logged error is forwarded to. */
export function setErrorReporter(fn: ErrorReporter | null) {
  reporter = fn;
}

const asError = (err: unknown) => (err instanceof Error ? err : new Error(typeof err === 'string' ? err : JSON.stringify(err)));

/** The JSON line logError() writes (exported for tests). */
export function errorLine(scope: string, err: unknown, context: ErrorContext = {}) {
  const e = asError(err);
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(context)) if (v !== undefined && v !== null) fields[k] = v;
  const code = (e as { code?: unknown }).code;
  return {
    t: new Date().toISOString(),
    level: 'error',
    scope,
    ...fields,
    error: e.message,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    stack: e.stack,
  };
}

/** Logs an error as one JSON line and forwards it to the error tracker. Never throws. */
export function logError(scope: string, err: unknown, context: ErrorContext = {}) {
  try {
    console.error(JSON.stringify(errorLine(scope, err, context)));
  } catch {
    console.error(`[${scope}]`, err);
  }
  try {
    reporter?.(asError(err), scope, context);
  } catch {
    // The tracker must never turn a handled error into a crash.
  }
}

/**
 * Wires an error tracker when SENTRY_DSN is set. Returns true when one is active.
 * The import specifier is a variable so the package stays optional (no build-time dependency).
 */
export async function initErrorTracking(dsn: string | undefined, environment?: string): Promise<boolean> {
  if (!dsn) return false;
  const specifier = '@sentry/node';
  let sentry: any;
  try {
    sentry = await import(specifier);
  } catch {
    console.warn('[observability] SENTRY_DSN is set but @sentry/node is not installed (npm i @sentry/node -w server); errors are only logged.');
    return false;
  }
  sentry.init({ dsn, environment: environment || 'production' });
  setErrorReporter((err, scope, context) => {
    sentry.withScope((s: any) => {
      s.setTag('scope', scope);
      if (context.user) s.setUser({ id: context.user });
      if (context.rid) s.setTag('request_id', context.rid);
      s.setContext('boli', context);
      sentry.captureException(err);
    });
  });
  return true;
}

/** A failing job step alerts the admins at most this often (it is logged every time). */
export const JOB_ALERT_INTERVAL_MS = 60 * 60_000;
const lastJobAlert = new WeakMap<Ctx, Map<string, number>>();

/**
 * Call from a background job's catch handler (outside any transaction). Logs the failure and creates an
 * ops_alert for every admin, throttled per step. Never throws.
 */
export async function reportJobFailure(ctx: Ctx, job: string, err: unknown, context: ErrorContext = {}): Promise<void> {
  logError('jobs', err, { job, ...context });
  let seen = lastJobAlert.get(ctx);
  if (!seen) lastJobAlert.set(ctx, (seen = new Map()));
  const now = ctx.clock();
  const last = seen.get(job);
  if (last !== undefined && now - last < JOB_ALERT_INTERVAL_MS) return;
  seen.set(job, now);
  try {
    const pending = await createAdminAlert(ctx.db, {
      title: `Background job failing: ${job}`,
      body: `${asError(err).message.slice(0, 300)}. Repeats in the next hour are only logged; check the server logs (scope "jobs").`,
      link: '/admin',
    });
    pushNotifications(ctx.emit, pending);
  } catch (alertErr) {
    logError('jobs', alertErr, { job, during: 'admin alert' });
  }
}
