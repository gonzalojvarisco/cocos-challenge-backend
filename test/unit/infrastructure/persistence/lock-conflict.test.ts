import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  NotFoundError,
  TemporarilyUnavailableError,
} from '../../../../src/application/errors/application-errors.js';
import { toProblem } from '../../../../src/http/middlewares/error-handler.js';
import { asLockConflict } from '../../../../src/infrastructure/persistence/drizzle-transaction-runner.js';
import {
  CommitOutcomeUnknownError,
  CommitRolledBackError,
  ConnectionLostError,
  RollbackFailedError,
  TransactionStateError,
} from '../../../../src/infrastructure/persistence/transaction-lifecycle.js';

/*
 * Which statement failures of the per-user runner are retryable (order-
 * submission plan, T4): a lock timeout (55P03) or a deadlock (40P01) raised by
 * a statement, as pg's DatabaseError or Drizzle's error directly around it.
 * Lifecycle errors are never reclassified, whatever their causes hold.
 */

function databaseError(code: string | undefined): pg.DatabaseError {
  const error = new pg.DatabaseError('database error', 0, 'error');
  error.code = code;
  return error;
}

function drizzleError(cause: Error): DrizzleQueryError {
  return new DrizzleQueryError('select 1', [], cause);
}

describe('asLockConflict', () => {
  it.each(['55P03', '40P01'])(
    'answers %s raised by a statement, alone or wrapped by Drizzle, as a 503 that keeps the original as cause',
    (code) => {
      for (const statementError of [databaseError(code), drizzleError(databaseError(code))]) {
        const conflict = asLockConflict(statementError);

        expect(conflict).toBeInstanceOf(TemporarilyUnavailableError);
        expect(conflict).toMatchObject({
          code: 'temporarily-unavailable',
          message: 'The service is temporarily unavailable',
        });
        expect(conflict?.cause).toBe(statementError);
        expect(toProblem(conflict)).toMatchObject({
          status: 503,
          code: 'temporarily-unavailable',
        });
      }
    },
  );

  it.each([
    ['a unique violation', '23505'],
    ['a serialization failure', '40001'],
    ['a canceled statement', '57014'],
    ['a terminated session', '57P01'],
    ['a division by zero', '22012'],
    ['a database error without a code', undefined],
  ])('leaves %s unclassified', (_case, code) => {
    expect(asLockConflict(databaseError(code))).toBeUndefined();
    expect(asLockConflict(drizzleError(databaseError(code)))).toBeUndefined();
  });

  it.each([
    ['RollbackFailedError', (cause: Error) => new RollbackFailedError({ cause })],
    ['CommitOutcomeUnknownError', (cause: Error) => new CommitOutcomeUnknownError({ cause })],
    ['ConnectionLostError', (cause: Error) => new ConnectionLostError({ cause })],
    ['TransactionStateError', (cause: Error) => new TransactionStateError({ cause })],
    ['an Error', (cause: Error) => new Error('wrapped', { cause })],
    [
      'a DrizzleQueryError around another wrapper',
      (cause: Error) => drizzleError(drizzleError(cause)),
    ],
  ])(
    'never reclassifies %s, even when its cause chain holds a lock conflict (an uncertain outcome stays a 500)',
    (_case, wrap) => {
      for (const code of ['55P03', '40P01']) {
        const wrapper = wrap(databaseError(code));

        expect(asLockConflict(wrapper)).toBeUndefined();
      }
    },
  );

  it('never reclassifies CommitRolledBackError', () => {
    expect(asLockConflict(new CommitRolledBackError())).toBeUndefined();
  });

  it('keeps application errors as they are, whatever their cause', () => {
    const notFound = new NotFoundError('user-not-found', 'User not found', {
      cause: databaseError('55P03'),
    });
    const unavailable = new TemporarilyUnavailableError(
      'temporarily-unavailable',
      'The service is temporarily unavailable',
    );

    expect(asLockConflict(notFound)).toBeUndefined();
    expect(asLockConflict(unavailable)).toBeUndefined();
  });

  it('trusts no lookalike: only pg DatabaseError carries a SQLSTATE', () => {
    const lookalike = Object.assign(new Error('lock timeout'), { code: '55P03' });

    expect(asLockConflict(lookalike)).toBeUndefined();
    expect(asLockConflict(drizzleError(lookalike))).toBeUndefined();
    expect(asLockConflict({ code: '40P01' })).toBeUndefined();
    expect(asLockConflict('55P03')).toBeUndefined();
    expect(asLockConflict(undefined)).toBeUndefined();
  });
});
