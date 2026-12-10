import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import type { PathFormatter } from '../validation.js';
import { userIdParam } from './user-id-schema.js';

/** The same rule as `userId`: canonical decimal, the range of `orders.id` (spec, section 4; P7). */
const orderIdParam = userIdParam;

/** Static: it never echoes the content. */
const BODY_MESSAGE = 'must be absent: this request takes no body';

/**
 * Whether the request carries a body, from its framing headers alone (spec,
 * section 4; plan, P1). The global JSON parser cannot tell: it sets `{}` both
 * for `Content-Length: 0` and for the content `{}`, and never reads a body of
 * another media type.
 *
 * - `Transfer-Encoding`, whatever its content, even an empty one: its content
 *   is not known without reading the stream.
 * - `Content-Length` greater than 0. Node's HTTP parser refuses a malformed or
 *   conflicting value before the application, so only digits reach here.
 *
 * Neither header, or `Content-Length: 0`, is no body.
 */
export function hasRequestContent(headers: IncomingHttpHeaders): boolean {
  if (headers['transfer-encoding'] !== undefined) {
    return true;
  }
  const length = headers['content-length'];
  return length !== undefined && Number(length) > 0;
}

/**
 * The whole request of `POST /users/{userId}/orders/{orderId}/cancel`,
 * validated together (P7). The key order fixes the error order: path, then
 * body. `body` is the result of `hasRequestContent`, never the content.
 */
export const cancelOrderRequestSchema = z.object({
  userId: userIdParam,
  orderId: orderIdParam,
  body: z.boolean().refine((hasContent) => !hasContent, BODY_MESSAGE),
});

/**
 * The paths of this route's field errors, as an allowlist (VAL-02): `userId`,
 * `orderId`, or `body`, the root marker, for any other shape.
 */
export const formatCancelOrderPath: PathFormatter = (path) => {
  const [first] = path;
  if (path.length === 1 && (first === 'userId' || first === 'orderId')) {
    return first;
  }
  return 'body';
};
