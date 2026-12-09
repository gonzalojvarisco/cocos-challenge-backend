import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { createDatabase } from '../../src/infrastructure/persistence/database.js';
import { MIGRATIONS_FOLDER, runMigrations } from '../../src/infrastructure/persistence/migrator.js';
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

/**
 * Applies the migrations up to `lastTag` included, to leave a database at an
 * earlier stage and test a later migration on it. The migrator reads a
 * temporary copy of the folder whose journal ends at `lastTag`.
 */
export async function applyMigrationsUpTo(databaseUrl: string, lastTag: string): Promise<void> {
  const journal = JSON.parse(
    await readFile(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: { tag: string }[] };
  const last = journal.entries.findIndex((entry) => entry.tag === lastTag);
  if (last < 0) {
    throw new Error(`Unknown migration: ${lastTag}`);
  }
  const entries = journal.entries.slice(0, last + 1);

  const folder = await mkdtemp(join(tmpdir(), 'migrations-'));
  try {
    await mkdir(join(folder, 'meta'));
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) {
      await copyFile(join(MIGRATIONS_FOLDER, `${tag}.sql`), join(folder, `${tag}.sql`));
    }
    const database = createDatabase({ url: databaseUrl, poolMax: 1, logger: silentLogger() });
    try {
      await migrate(database.db, { migrationsFolder: folder });
    } finally {
      await database.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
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
