import type { RequestHandler } from 'express';
import type { SubmitOrder } from '../../application/use-cases/submit-order.js';
import { presentSubmittedOrder } from '../presenters/order-presenter.js';
import { formatSubmitOrderPath, submitOrderRequestSchema } from '../schemas/order-schemas.js';
import { parseRequest } from '../validation.js';

/**
 * `POST /users/{userId}/orders`. Path, `Idempotency-Key` and body are validated
 * together (plan, T15); `req.body` is passed untouched, so no special property
 * is dropped or invoked before the strict check. The query string is ignored
 * and never logged. Every persisted order, `REJECTED` included, and every
 * replay is a `201` (Q21); any failure reaches the error handler.
 */
export function submitOrderHandler(submitOrder: SubmitOrder): RequestHandler {
  return async (req, res) => {
    const request = parseRequest(
      submitOrderRequestSchema,
      {
        userId: req.params['userId'],
        'Idempotency-Key': req.headersDistinct['idempotency-key'],
        body: req.body as unknown,
      },
      formatSubmitOrderPath,
    );
    const order = await submitOrder.execute({
      userId: request.userId,
      idempotencyKey: request['Idempotency-Key'],
      ...request.body,
    });
    res.status(201).json(presentSubmittedOrder(order));
  };
}
