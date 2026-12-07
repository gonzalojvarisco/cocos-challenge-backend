import { defineConfig } from 'vitest/config';

/*
 * Three test levels (docs/architecture.md, section 12):
 * - unit: domain and application in isolation, no database.
 * - integration: infrastructure against a PostgreSQL 17 Testcontainers instance.
 * - functional: the HTTP API end to end, with Supertest and the same database.
 * Database projects share one container per project run and execute serially.
 */
const DATABASE_PROJECT = {
  globalSetup: ['test/support/postgres-global-setup.ts'],
  fileParallelism: false,
  testTimeout: 30_000,
  hookTimeout: 180_000,
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          ...DATABASE_PROJECT,
        },
      },
      {
        test: {
          name: 'functional',
          include: ['test/functional/**/*.test.ts'],
          ...DATABASE_PROJECT,
        },
      },
    ],
  },
});
