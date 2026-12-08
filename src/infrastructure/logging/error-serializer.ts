import { ApplicationError } from '../../application/errors/application-errors.js';

/**
 * An error as it is written to the logs: an allowlist of properties (ADR 0008,
 * audit finding SEC-01).
 */
export interface SerializedError {
  /** Class name. */
  readonly type: string;
  /** Identifier set by code: SQLSTATE, Node.js error code or application code. */
  readonly code?: string;
  /** Name of the violated database constraint. */
  readonly constraint?: string;
  /** Only for ApplicationError, whose messages are static (CLAUDE.md). */
  readonly message?: string;
  /** Stack frames only: code locations, never the message. */
  readonly stack?: string;
  readonly cause?: SerializedError;
}

const MAX_CAUSE_DEPTH = 5;
const MAX_FRAMES = 20;

// Shape checks. They bound values that code sets; they are not what makes them
// safe. Safety comes from never reading free text: messages (except
// ApplicationError), SQL, parameters and any other property are dropped.
const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/;
const CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const CONSTRAINT = /^[a-z_][a-z0-9_$]{0,62}$/;
const STACK_FRAME =
  /^ {4}at (?:[\w$.<>[\] ]{1,200} \()?(?:node:[\w/.-]+|file:\/\/\/?[\w/.@%+:-]+|\/[\w/.@%+-]+|[A-Za-z]:\\[\w\\.@%+-]+|<anonymous>|native)(?::\d+:\d+)?\)?$/;

/**
 * Serializes any thrown value for the logs, keeping only `type`, `code`,
 * `constraint`, the stack frames and the `cause` chain. Error messages, SQL,
 * query parameters, database details and every other property are dropped:
 * they may carry request values, financial data or personal data (for
 * example, DrizzleQueryError puts the query parameters in its message).
 *
 * It never throws, even for hostile values (throwing getters, cycles).
 */
export function serializeError(value: unknown): SerializedError {
  return serialize(value, 0, new WeakSet());
}

function serialize(value: unknown, depth: number, seen: WeakSet<object>): SerializedError {
  if (!(value instanceof Error)) {
    return { type: value === null ? 'null' : typeof value };
  }
  seen.add(value);

  const code = matching(read(value, 'code'), CODE);
  const constraint = matching(read(value, 'constraint'), CONSTRAINT);
  const stack = stackFrames(value);
  const cause = read(value, 'cause');

  return {
    type:
      matching(
        safely(() => value.constructor.name),
        CLASS_NAME,
      ) ?? 'Error',
    ...(code === undefined ? {} : { code }),
    ...(constraint === undefined ? {} : { constraint }),
    ...(value instanceof ApplicationError ? { message: value.message } : {}),
    ...(stack === undefined ? {} : { stack }),
    ...(cause === undefined ? {} : { cause: serializeCause(cause, depth + 1, seen) }),
  };
}

function serializeCause(cause: unknown, depth: number, seen: WeakSet<object>): SerializedError {
  if (depth > MAX_CAUSE_DEPTH) return { type: '[Truncated]' };
  if (typeof cause === 'object' && cause !== null && seen.has(cause)) return { type: '[Circular]' };
  return serialize(cause, depth, seen);
}

/**
 * Keeps only the frame lines of the stack. V8 starts the stack with the
 * error's string form (`name: message`, possibly several lines), so that
 * header is cut structurally before filtering: a message can never pass as a
 * frame. If the stack does not start with that header (it was replaced or the
 * error changed after the stack was built), the whole stack is dropped.
 */
function stackFrames(error: Error): string | undefined {
  return safely(() => {
    const { stack } = error;
    const header = Error.prototype.toString.call(error);
    if (typeof stack !== 'string' || !stack.startsWith(header)) return undefined;
    const frames = stack
      .slice(header.length)
      .split('\n')
      .filter((line) => STACK_FRAME.test(line))
      .slice(0, MAX_FRAMES);
    return frames.length > 0 ? frames.join('\n') : undefined;
  });
}

function read(target: object, key: string): unknown {
  return safely(() => (target as Record<string, unknown>)[key]);
}

function matching(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

function safely<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}
