import { describe, expect, it } from 'vitest';
import { portfolioParamsSchema } from '../../../../src/http/schemas/portfolio-schemas.js';
import { parseRequest, RequestValidationError } from '../../../../src/http/validation.js';

/* The path parameter of GET /users/{userId}/portfolio (Q12). */

const MESSAGE = 'must be an integer between 1 and 2147483647';

/** Every input of AC-PF-14, and a few more non-canonical forms. */
const INVALID = [
  'abc',
  '0',
  '-1',
  '01',
  '+1',
  '1.0',
  '1e2',
  '0x10',
  ' 1',
  '1 ',
  '2147483648',
  '9999999999',
  '123456789012345678901234567890',
  '',
  '1_000',
  '١', // a non-ASCII digit
];

function validationErrors(input: unknown): unknown {
  try {
    parseRequest(portfolioParamsSchema, input);
  } catch (error) {
    expect(error).toBeInstanceOf(RequestValidationError);
    return (error as RequestValidationError).errors;
  }
  throw new Error('Expected a validation error');
}

describe('portfolioParamsSchema', () => {
  it.each(['1', '7', '10', '1000000000', '2147483647'])('accepts %s', (userId) => {
    expect(parseRequest(portfolioParamsSchema, { userId })).toEqual({ userId: Number(userId) });
  });

  it('AC-PF-38: accepts 2147483647, the largest id', () => {
    expect(parseRequest(portfolioParamsSchema, { userId: '2147483647' })).toEqual({
      userId: 2147483647,
    });
  });

  it.each(INVALID)(
    'AC-PF-14: rejects %j with one error naming userId and a static message',
    (userId) => {
      const errors = validationErrors({ userId });
      expect(errors).toEqual([{ path: 'userId', message: MESSAGE }]);
    },
  );

  it('AC-PF-14: never echoes the input in the errors', () => {
    // Inputs that occur in the static message itself, such as '1', prove nothing here;
    // the exact error list above covers them.
    const distinctive = INVALID.map((input) => input.trim()).filter(
      (input) => input !== '' && !MESSAGE.includes(input),
    );
    for (const userId of distinctive) {
      expect(JSON.stringify(validationErrors({ userId }))).not.toContain(userId);
    }
  });

  it('rejects a missing or non-string userId, naming the parameter', () => {
    for (const input of [{}, { userId: 7 }, { userId: null }]) {
      const errors = validationErrors(input) as { path: string }[];
      expect(errors.map((e) => e.path)).toEqual(['userId']);
    }
  });
});
