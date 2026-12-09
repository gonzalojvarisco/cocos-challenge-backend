import { describe, expect, it } from 'vitest';
import { escapeLikePattern } from '../../../../src/infrastructure/persistence/repositories/drizzle-instrument-search.js';

/*
 * Escaping of the search text before it becomes an ILIKE pattern (search plan,
 * T4). Its effect in PostgreSQL is covered by the integration tests (AC-SR-07).
 */
describe('escapeLikePattern', () => {
  it('leaves text without special characters unchanged', () => {
    expect(escapeLikePattern('Compañía (Argentina) S.A.')).toBe('Compañía (Argentina) S.A.');
    expect(escapeLikePattern('')).toBe('');
  });

  it('AC-SR-07: escapes %, _ and \\ with a backslash', () => {
    expect(escapeLikePattern('%')).toBe('\\%');
    expect(escapeLikePattern('_')).toBe('\\_');
    expect(escapeLikePattern('\\')).toBe('\\\\');
    expect(escapeLikePattern('50%_off\\x')).toBe('50\\%\\_off\\\\x');
  });

  it('escapes the backslash first, so the escapes it adds are not escaped again', () => {
    expect(escapeLikePattern('\\%')).toBe('\\\\\\%');
    expect(escapeLikePattern('\\_')).toBe('\\\\\\_');
    expect(escapeLikePattern('%%__\\\\')).toBe('\\%\\%\\_\\_\\\\\\\\');
  });

  it('does not touch quotes or SQL syntax: the pattern is a bound parameter', () => {
    expect(escapeLikePattern("'; DROP TABLE instruments; --")).toBe(
      "'; DROP TABLE instruments; --",
    );
  });
});
