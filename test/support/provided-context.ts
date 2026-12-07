import 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Connection URI of the migrated test database (test/support/postgres-global-setup.ts). */
    databaseUrl: string;
  }
}
