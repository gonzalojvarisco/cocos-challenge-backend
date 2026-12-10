import { Router } from 'express';
import type { SubmitOrder } from '../../application/use-cases/submit-order.js';
import { submitOrderHandler } from '../controllers/order-controller.js';
import { requireJsonMediaType } from '../middlewares/require-json-media-type.js';

/** The order routes (submit-order spec, section 4). */
export function ordersRouter(submitOrder: SubmitOrder): Router {
  const router = Router();
  router.post('/users/:userId/orders', requireJsonMediaType, submitOrderHandler(submitOrder));
  return router;
}
