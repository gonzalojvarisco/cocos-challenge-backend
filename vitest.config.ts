import { defineConfig } from 'vitest/config';

/*
 * Test levels (docs/architecture.md, section 12):
 * - unit: domain and application in isolation, no database.
 * - integration: infrastructure against a PostgreSQL 17 Testcontainers instance.
 * The database project shares one container per run and executes serially.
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
    ],
  },
});
