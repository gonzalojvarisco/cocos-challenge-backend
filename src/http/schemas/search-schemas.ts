import { z } from 'zod';

/** `instruments.name` is `VARCHAR(255)`: a longer text can never match (Q18). */
const MAX_CODE_POINTS = 255;

/** Any character of the Unicode category Cc: C0, DEL and C1 (Q18). */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Static messages: they never echo the input (AC-SR-17). */
const MESSAGES = {
  required: 'is required',
  singleString: 'must be a single text value',
  control: 'must not contain control characters',
  empty: 'must not be empty',
  tooLong: `must have at most ${MAX_CODE_POINTS} characters`,
} as const;

/**
 * The search text, in the order of the search spec, section 4. Each step runs
 * only when the previous ones passed, so a request gets the error of the first
 * rule it breaks and no other (plan, section 6):
 * 1. a single string (a repeated parameter arrives as an array);
 * 2. no control character, checked before trimming;
 * 3. trimmed with `String.prototype.trim()`;
 * 4. not empty;
 * 5. at most 255 Unicode code points.
 */
const searchText = z
  .string({
    error: (issue) => (issue.input === undefined ? MESSAGES.required : MESSAGES.singleString),
  })
  .refine((text) => !CONTROL_CHARACTER.test(text), { error: MESSAGES.control, abort: true })
  .transform((text) => text.trim())
  .pipe(
    z
      .string()
      .min(1, { error: MESSAGES.empty, abort: true })
      .refine((text) => [...text].length <= MAX_CODE_POINTS, { error: MESSAGES.tooLong }),
  );

/**
 * The query string of `GET /instruments` (Q15, Q18). `z.object` ignores unknown
 * parameters (spec, section 3, rule 10; VAL-01).
 */
export const searchQuerySchema = z.object({ query: searchText });
