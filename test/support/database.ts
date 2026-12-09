import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { createDatabase } from '../../src/infrastructure/persistence/database.js';
import { MIGRATIONS_FOLDER, runMigrations } from '../../src/infrastructure/persistence/migrator.js';
import { silentLogger } from './silent-logger.js';

const BASELINE_FILE = new URL('../../database/database.sql', import.meta.url);

/** Data tables with an id sequence, in an order compatible with their foreign keys. */
export const DATA_TABLES = ['orders', 'marketdata', 'instruments', 'users'] as const;

/** Every table the data tests write, in an order compatible with their foreign keys. */
const TRUNCATED_TABLES = ['order_submissions', ...DATA_TABLES] as const;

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
  await applyMigrationsCopy(databaseUrl, { lastTag });
}

/**
 * Runs Drizzle's migrator on a temporary copy of the migrations folder, never
 * on the folder itself: the journal ends at `lastTag` (by default, the last
 * migration), and `rewrite` may change the SQL of any copied migration, for
 * example to make it fail on purpose.
 */
export async function applyMigrationsCopy(
  databaseUrl: string,
  options: { lastTag?: string; rewrite?: (tag: string, sql: string) => string } = {},
): Promise<void> {
  const journal = JSON.parse(
    await readFile(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: { tag: string }[] };
  const last =
    options.lastTag === undefined
      ? journal.entries.length - 1
      : journal.entries.findIndex((entry) => entry.tag === options.lastTag);
  if (last < 0) {
    throw new Error(`Unknown migration: ${String(options.lastTag)}`);
  }
  const entries = journal.entries.slice(0, last + 1);

  const folder = await mkdtemp(join(tmpdir(), 'migrations-'));
  try {
    await mkdir(join(folder, 'meta'));
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) {
      const sql = await readFile(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8');
      await writeFile(join(folder, `${tag}.sql`), options.rewrite?.(tag, sql) ?? sql);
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
 * Empties every data table, order identities included, and restarts the id
 * sequences, so tests never see the seed and always create their own data
 * (ADR 0003, ADR 0006).
 */
export async function truncateDataTables(databaseUrl: string): Promise<void> {
  await withClient(databaseUrl, (client) =>
    client.query(`TRUNCATE TABLE ${TRUNCATED_TABLES.join(', ')} RESTART IDENTITY CASCADE`),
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
