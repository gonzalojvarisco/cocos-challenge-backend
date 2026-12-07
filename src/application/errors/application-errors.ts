/**
 * Errors raised by use cases. Each one carries a stable machine-readable `code`;
 * the HTTP adapter maps each class to a status (docs/architecture.md, section 8).
 *
 * Expected business outcomes (such as a REJECTED order) are values, not errors.
 */
export abstract class ApplicationError extends Error {
  readonly code: string;

  protected constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A well-formed request that business rules make invalid (HTTP 422). */
export class InvalidRequestError extends ApplicationError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(code, message, options);
  }
}

/** A referenced resource does not exist (HTTP 404). */
export class NotFoundError extends ApplicationError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(code, message, options);
  }
}

/** The request conflicts with the current state of a resource (HTTP 409). */
export class ConflictError extends ApplicationError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(code, message, options);
  }
}

/**
 * A technical failure that may succeed if retried, such as a lock timeout or a
 * deadlock (HTTP 503). It is never a financial rejection (D36).
 */
export class TemporarilyUnavailableError extends ApplicationError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(code, message, options);
  }
}
