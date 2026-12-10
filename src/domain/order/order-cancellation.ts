import type { OrderStatus } from './order-attributes.js';

/** What a cancellation can do with an order, decided by its status alone. */
export type CancellationOutcome = 'cancellable' | 'already-cancelled' | 'not-cancellable';

/**
 * Only a `NEW` order can be cancelled (INV-O5, FR-4.1). `FILLED`, `REJECTED`
 * and `CANCELLED` are terminal (FR-4.2); an order already `CANCELLED` is told
 * apart, so a repeated cancellation has its own answer (D47).
 */
export function cancellationOutcome(status: OrderStatus): CancellationOutcome {
  switch (status) {
    case 'NEW':
      return 'cancellable';
    case 'CANCELLED':
      return 'already-cancelled';
    case 'FILLED':
    case 'REJECTED':
      return 'not-cancellable';
  }
}
