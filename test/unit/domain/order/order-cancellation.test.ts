import { describe, expect, it } from 'vitest';
import { cancellationOutcome } from '../../../../src/domain/order/order-cancellation.js';

describe('cancellationOutcome (INV-O5, FR-4.1, FR-4.2, D47)', () => {
  it('a NEW order can be cancelled (AC-CN-01, AC-CN-02)', () => {
    expect(cancellationOutcome('NEW')).toBe('cancellable');
  });

  it('a CANCELLED order is already cancelled (AC-CN-08)', () => {
    expect(cancellationOutcome('CANCELLED')).toBe('already-cancelled');
  });

  it.each(['FILLED', 'REJECTED'] as const)(
    'a %s order cannot be cancelled (AC-CN-03, AC-CN-08)',
    (status) => {
      expect(cancellationOutcome(status)).toBe('not-cancellable');
    },
  );
});
