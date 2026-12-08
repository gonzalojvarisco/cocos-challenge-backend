import type { AccountOrder } from '../../domain/account/account-state.js';

/** Read access to the order history. */
export interface OrderRepository {
  /** All of the user's orders, in the order `datetime ASC, id ASC` (D35). */
  findByUserInChronologicalOrder(userId: number): Promise<readonly AccountOrder[]>;
}
