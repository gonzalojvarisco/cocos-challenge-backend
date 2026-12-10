import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { initializeDatabase } from './database.js';
import './provided-context.js';

/** The same exact tag as docker-compose.yml (hardening plan, unit H2). */
const POSTGRES_IMAGE = 'postgres:18.7-trixie';

/**
 * Starts one PostgreSQL 18 container per test project run, initializes it with
 * the baseline and the migrations (ADR 0003), and exposes its URL to the tests
 * through `inject('databaseUrl')`.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  const databaseUrl = container.getConnectionUri();

  await initializeDatabase(databaseUrl);
  project.provide('databaseUrl', databaseUrl);

  return async () => {
    await container.stop();
  };
}
