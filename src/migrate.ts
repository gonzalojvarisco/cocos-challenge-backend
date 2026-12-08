import { loadConfig } from './infrastructure/config/env.js';
import { createLogger } from './infrastructure/logging/logger.js';
import { createDatabase } from './infrastructure/persistence/database.js';
import { runMigrations } from './infrastructure/persistence/migrator.js';

/**
 * One-off migration entry point (Docker Compose `migrate` service and
 * `npm run db:migrate`). Migrations never run on application startup.
 */
const config = loadConfig(process.env);
const logger = createLogger({ level: config.logLevel });
const database = createDatabase({ url: config.databaseUrl, poolMax: 1, logger });

try {
  await runMigrations(database.db);
  logger.info('migrations applied');
} catch (err) {
  logger.error({ err }, 'migrations failed');
  process.exitCode = 1;
} finally {
  await database.close();
}
