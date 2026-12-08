import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';
import { memoryLogger, type MemoryLogger } from '../../../support/memory-logger.js';

/** pino would otherwise use the error message, with the query parameters, as the log message. */
function failedQuery(): DrizzleQueryError {
  return new DrizzleQueryError('insert into "users" values ($1)', ['jane@example.test'], undefined);
}

describe('createLogger (ADR 0008, audit SEC-01)', () => {
  it.each([
    ['an error as the only argument', (log: MemoryLogger) => log.logger.error(failedQuery())],
    [
      'an error under err, without a message',
      (log: MemoryLogger) => log.logger.error({ err: failedQuery() }),
    ],
  ])('never uses the error message as the log message: %s', (_case, write) => {
    const log = memoryLogger();

    write(log);

    expect(log.entries()[0]).toMatchObject({ msg: 'error', err: { type: 'DrizzleQueryError' } });
    expect(log.output()).not.toContain('jane@example.test');
  });

  it('keeps an explicit message', () => {
    const log = memoryLogger();

    log.logger.error(failedQuery(), 'query failed');
    log.logger.error({ err: failedQuery() }, 'query failed again');

    expect(log.entries().map((entry) => entry['msg'])).toEqual([
      'query failed',
      'query failed again',
    ]);
    expect(log.output()).not.toContain('jane@example.test');
  });

  it('serializes errors logged under the error key too', () => {
    const log = memoryLogger();

    log.logger.error({ error: failedQuery() }, 'query failed');

    expect(log.entries()[0]).toMatchObject({ error: { type: 'DrizzleQueryError' } });
    expect(log.output()).not.toContain('jane@example.test');
  });

  it('still redacts personal data passed by mistake', () => {
    const log = memoryLogger();

    log.logger.info({ email: 'jane@example.test', user: { email: 'jane@example.test' } }, 'x');

    expect(log.output()).not.toContain('jane@example.test');
  });
});
