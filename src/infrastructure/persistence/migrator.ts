import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Database } from './database.js';

/**
 * Location of the Drizzle migrations. It resolves to the same folder from
 * `src/` (development, tests) and from `dist/` (production image).
 */
export const MIGRATIONS_FOLDER = fileURLToPath(
  new URL('../../../database/migrations', import.meta.url),
);

/**
 * Applies pending migrations on top of the baseline created by
 * database/database.sql (ADR 0003). The first migration, 0000_baseline, only
 * records the baseline snapshot and executes no DDL.
 */
export async function runMigrations(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
