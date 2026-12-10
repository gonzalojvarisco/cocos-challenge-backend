import type { z } from 'zod';
import type { FieldError } from './problem-details.js';

/** Raised when request input does not match its schema (HTTP 400). */
export class RequestValidationError extends Error {
  readonly errors: readonly FieldError[];

  constructor(errors: readonly FieldError[]) {
    super('Request validation failed');
    this.name = 'RequestValidationError';
    this.errors = errors;
  }
}

/** Turns the path of an issue into the `path` of a field error. */
export type PathFormatter = (path: readonly PropertyKey[]) => string;

/** The segments joined with dots, as the portfolio and search routes report them. */
const joinPath: PathFormatter = (path) => path.map(String).join('.');

/**
 * Validates untrusted input (body, query or params) against a zod schema and
 * returns the typed result. Controllers call it explicitly instead of mutating
 * the Express request.
 *
 * Each field error keeps only the issue's path, through `formatPath`, and its
 * message: nothing else of the issue (such as the input or unknown keys) can
 * reach a response.
 */
export function parseRequest<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
  formatPath: PathFormatter = joinPath,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new RequestValidationError(
      result.error.issues.map((issue) => ({
        path: formatPath(issue.path),
        message: issue.message,
      })),
    );
  }
  return result.data;
}
