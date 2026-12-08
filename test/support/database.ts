import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createDatabase } from '../../src/infrastructure/persistence/database.js';
import { runMigrations } from '../../src/infrastructure/persistence/migrator.js';
import { silentLogger } from './silent-logger.js';

const BASELINE_FILE = new URL('../../database/database.sql', import.meta.url);

/** Data tables, in an order compatible with their foreign keys. */
export const DATA_TABLES = ['orders', 'marketdata', 'instruments', 'users'] as const;

/** Runs database/database.sql (schema and seed) on an empty database. */
export async function applyBaseline(databaseUrl: string): Promise<void> {
  const baseline = await readFile(BASELINE_FILE, 'utf8');
  await withClient(databaseUrl, (client) => client.query(baseline));
}

/** Applies the Drizzle migrations with the same code the application uses. */
export async function applyMigrations(databaseUrl: string): Promise<void> {
  const database = createDatabase({ url: databaseUrl, poolMax: 1, logger: silentLogger() });
  try {
    await runMigrations(database.db);
  } finally {
    await database.close();
  }
}

/** Baseline first, then migrations: the procedure of ADR 0003. */
export async function initializeDatabase(databaseUrl: string): Promise<void> {
  await applyBaseline(databaseUrl);
  await applyMigrations(databaseUrl);
}

/**
 * Empties every data table and restarts its id sequence, so tests never see
 * the seed and always create their own data (ADR 0003, ADR 0006).
 */
export async function truncateDataTables(databaseUrl: string): Promise<void> {
  await withClient(databaseUrl, (client) =>
    client.query(`TRUNCATE TABLE ${DATA_TABLES.join(', ')} RESTART IDENTITY CASCADE`),
  );
}

/** Creates an empty database next to `databaseUrl` and returns its URL. */
export async function createScratchDatabase(databaseUrl: string, name: string): Promise<string> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid database name: ${name}`);
  }
  await withClient(databaseUrl, (client) => client.query(`CREATE DATABASE ${name}`));
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function withClient<T>(
  databaseUrl: string,
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
