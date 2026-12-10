import type { RequestHandler } from 'express';
import type { CancelOrder } from '../../application/use-cases/cancel-order.js';
import type { SubmitOrder } from '../../application/use-cases/submit-order.js';
import { presentCancelledOrder, presentSubmittedOrder } from '../presenters/order-presenter.js';
import {
  cancelOrderRequestSchema,
  formatCancelOrderPath,
  hasRequestContent,
} from '../schemas/cancel-order-schemas.js';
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

/**
 * `POST /users/{userId}/orders/{orderId}/cancel` (cancel-order spec, section 4).
 * The path and the absence of a body are validated together (P7); the body is
 * judged from the framing headers only and never read (P1). The query string
 * and every other header, `Idempotency-Key` included, are ignored and never
 * logged. A cancellation is a `200` with the cancelled order; any failure
 * reaches the error handler.
 */
export function cancelOrderHandler(cancelOrder: CancelOrder): RequestHandler {
  return async (req, res) => {
    const request = parseRequest(
      cancelOrderRequestSchema,
      {
        userId: req.params['userId'],
        orderId: req.params['orderId'],
        body: hasRequestContent(req.headers),
      },
      formatCancelOrderPath,
    );
    const order = await cancelOrder.execute({
      userId: request.userId,
      orderId: request.orderId,
    });
    res.status(200).json(presentCancelledOrder(order));
  };
}
