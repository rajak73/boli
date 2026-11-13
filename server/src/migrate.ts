// Applies pending database migrations and exits. Use as the platform's release / pre-deploy command
// (`npm run migrate -w server`); the server also migrates on boot, so this is optional.
import { ConfigError, loadConfig, loadDotEnv, type AppConfig } from './config.ts';
import { createDb, explainDbError, migrate } from './db/index.ts';

loadDotEnv();
let config: AppConfig | undefined;
try {
  // Migrations don't serve the web app: skip the web build check (the key being present is what counts).
  config = loadConfig({ webDistDir: undefined });
  const db = await createDb({ databaseUrl: config.databaseUrl, pgliteDir: config.pgliteDir, poolMax: 2 });
  try {
    const applied = await migrate(db);
    console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database schema is up to date');
  } finally {
    await db.close();
  }
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : explainDbError(err, { databaseUrl: config?.databaseUrl }));
  process.exit(1);
}
