import { defineConfig } from 'vitest/config';

/*
 * Test levels (docs/architecture.md, section 12):
 * - unit: domain and application in isolation, no database.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
        },
      },
    ],
  },
});
