import { describe, expect, inject, it } from 'vitest';
import { createDatabase } from '../../../src/infrastructure/persistence/database.js';
import { withClient } from '../../support/database.js';
import { memoryLogger } from '../../support/memory-logger.js';

/*
 * Regression test for audit finding PERS-01. When an idle pooled connection is
 * terminated by the server, the pool emits 'error'. Without a listener, Node.js
 * throws it as an uncaught exception and the process (here, the test worker)
 * crashes.
 */

const databaseUrl = inject('databaseUrl');

describe('connection pool (audit PERS-01)', () => {
  it('survives an idle connection terminated by the server, and logs it', async () => {
    const log = memoryLogger();
    const database = createDatabase({ url: databaseUrl, poolMax: 1, logger: log.logger });

    try {
      const client = await database.pool.connect();
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      client.release(); // now idle in the pool

      await withClient(databaseUrl, (admin) =>
        admin.query('SELECT pg_terminate_backend($1)', [rows[0]?.pid]),
      );

      expect(await log.waitForEntry('idle database client failed')).toMatchObject({
        level: 40,
        err: { code: '57P01' },
      });

      // The pool discards the failed client and keeps working.
      const result = await database.pool.query<{ ok: number }>('SELECT 1 AS ok');
      expect(result.rows[0]?.ok).toBe(1);
    } finally {
      await database.close();
    }
  });
});
