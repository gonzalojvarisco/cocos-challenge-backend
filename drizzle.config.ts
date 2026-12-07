import { defineConfig } from 'drizzle-kit';

/*
 * Used only by `npm run db:generate` (drizzle-kit generate), which needs no
 * database connection. Migrations are applied by the programmatic migrator
 * (src/migrate.ts), never by drizzle-kit (ADR 0003).
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/infrastructure/persistence/schema.ts',
  out: './database/migrations',
  strict: true,
  verbose: true,
});
