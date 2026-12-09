import type { Clock } from '../../application/ports/clock.js';

/**
 * The host's clock. It is not monotonic: an adjustment can move it backwards,
 * and the order history breaks ties by id (D35).
 */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}
