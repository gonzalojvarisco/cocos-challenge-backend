import { z } from 'zod';

/** PostgreSQL `INT` upper bound, the largest id a user can have (Q12). */
const MAX_USER_ID = 2147483647;

/** Static: it never echoes the input (AC-PF-14). */
const USER_ID_MESSAGE = `must be an integer between 1 and ${MAX_USER_ID}`;

/**
 * The path parameters of `GET /users/{userId}/portfolio` (Q12): `userId` in
 * canonical decimal (digits only, no leading zero, no sign, exponent, decimal
 * point, prefix or whitespace), from 1 to 2147483647. At most 10 digits pass
 * the pattern, so the conversion to `number` is always exact.
 */
export const portfolioParamsSchema = z.object({
  userId: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/, USER_ID_MESSAGE)
    .transform(Number)
    .refine((userId) => userId <= MAX_USER_ID, USER_ID_MESSAGE),
});
