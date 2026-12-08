/**
 * A violated domain rule or invariant.
 *
 * Messages are static: they never include the offending values, which may be
 * financial data, so the error is always safe to log (ADR 0008).
 */
export class DomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DomainError';
  }
}
