// Process entry point: load server/.env, build the app, listen, and shut down gracefully.
import { buildApp, type BuiltApp } from './app.ts';
import { ConfigError, describeConfig, loadDotEnv } from './config.ts';
import { initErrorTracking, logError } from './lib/observability.ts';
import { RAZORPAY_WEBHOOK_EVENTS } from './services/payments.ts';

// Last line of defence: log everything, and treat a thrown exception as fatal (drain, then exit).
process.on('unhandledRejection', (reason) => logError('process', reason, { during: 'unhandledRejection' }));
process.on('uncaughtException', (err) => {
  logError('process', err, { during: 'uncaughtException' });
  void shutdown(1);
});

const envFile = loadDotEnv();
let app: BuiltApp | undefined;
let stopping = false;

async function shutdown(code: number) {
  if (stopping) return;
  stopping = true;
  console.log('Shutting down...');
  // Never hang: a stuck query or socket must not keep the old instance (and the engine lock) alive.
  setTimeout(() => {
    console.error('Shutdown took too long, exiting');
    process.exit(1);
  }, 25_000).unref();
  try {
    await app?.close();
  } catch (err) {
    console.error('[shutdown]', err);
    code ||= 1;
  }
  process.exit(code);
}
process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

// Before the app is built, so boot failures reach the tracker too.
const tracking = await initErrorTracking(process.env.SENTRY_DSN?.trim() || undefined, process.env.NODE_ENV);

try {
  app = await buildApp({}, { onFatal: (err) => {
    console.error(`[fatal] ${err.message}`);
    void shutdown(1);
  } });
} catch (err) {
  if (err instanceof ConfigError) console.error(err.message);
  else logError('boot', err);
  process.exit(1);
}

const port = await app.listen();
const { config } = app.ctx;
console.log(`\n  Boli API running on http://localhost:${port}`);
for (const line of describeConfig(config)) console.log(`  ${line}`);
if (envFile) console.log(`  Env file : ${envFile}`);
console.log(`  Errors   : ${tracking ? 'Sentry + JSON logs' : 'JSON logs on stderr (set SENTRY_DSN for error tracking)'}`);
if (config.razorpay.webhookSecret) {
  console.log(`  Webhook  : /api/webhooks/razorpay must be subscribed to ${RAZORPAY_WEBHOOK_EVENTS.join(', ')}`);
}
if (config.devMode) {
  console.log('\n  !!! DEVELOPMENT MODE: fixed OTP, instant wallet top-ups and demo data are ON.');
  console.log('  !!! Never expose this server to the internet. Production: NODE_ENV=production (npm start).');
  if (config.devOtp) console.log(`  Dev OTP  : ${config.devOtp}  (demo logins: seller 9000000001, buyers 9000000002 / 9000000003, admin 9999999999)`);
}
console.log('');
