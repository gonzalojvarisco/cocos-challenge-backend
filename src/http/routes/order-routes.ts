import { Router } from 'express';
import type { CancelOrder } from '../../application/use-cases/cancel-order.js';
import type { SubmitOrder } from '../../application/use-cases/submit-order.js';
import { cancelOrderHandler, submitOrderHandler } from '../controllers/order-controller.js';
import { requireJsonMediaType } from '../middlewares/require-json-media-type.js';

/**
 * The order routes: submission (submit-order spec, section 4) and cancellation
 * (cancel-order spec, section 4). The cancellation takes no body, so it has no
 * media type requirement (cancel-order plan, P1).
 */
export function ordersRouter(submitOrder: SubmitOrder, cancelOrder: CancelOrder): Router {
  const router = Router();
  router.post('/users/:userId/orders', requireJsonMediaType, submitOrderHandler(submitOrder));
  router.post('/users/:userId/orders/:orderId/cancel', cancelOrderHandler(cancelOrder));
  return router;
}
