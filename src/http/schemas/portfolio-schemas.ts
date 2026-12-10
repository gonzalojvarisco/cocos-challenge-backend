import { z } from 'zod';
import { userIdParam } from './user-id-schema.js';

/** The path parameters of `GET /users/{userId}/portfolio` (Q12). */
export const portfolioParamsSchema = z.object({ userId: userIdParam });
