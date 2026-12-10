# ADR 0008 — Logging

- **Status:** Accepted (2026-12-07). The `pino` dependency is approved.
- **Date:** 2026-12-07
- **Related:** [architecture.md](../architecture.md#logging)

## Context

The service needs structured logs:
- every request, with a correlation id, its status and duration;
- errors with their stack, server-side only;
- a configurable log level.

Logs must not contain personal data such as emails, or request bodies.

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. `pino`, plus a small custom request middleware** | Fast structured JSON logging, the de facto standard for Node. Child loggers carry the request id. Built-in redaction. One dependency. | A new dependency. |
| B. `pino` + `pino-http` | Request logging out of the box. | A second dependency for something a ~20-line middleware does. |
| C. A custom JSON logger over `console` | No dependency. | Reimplements levels, serialization of errors and redaction. Easy to get subtly wrong. |
| D. `winston` | Flexible transports. | Heavier and slower. Its flexibility is not needed. |

## Decision

Option A.

- **Logger:** created in `infrastructure/logging`, with its level taken from configuration.
- **Request middleware:** assigns a request id (accepting a valid inbound `X-Request-Id`, otherwise generating one with `crypto.randomUUID()`) and returns it in the response. It logs one line per request with:
  - the request id;
  - the method;
  - the route **pattern** (for example `/users/:userId/portfolio`), not the concrete URL;
  - the status code;
  - the duration;
  - the error code, if any.
- **Never logged:**
  - request or response bodies;
  - query strings;
  - financial data: amounts, prices, quantities, balances, positions or returns;
  - personal data, such as emails.

  Redaction is configured as a safety net, but the rule is not to pass such data to the logger at all.
- **Error handler:** logs unexpected errors with their stack.
- **Application layer:** logs nothing for now. If a use case needs to log, a `Logger` port is added.
- **Development:** readable output comes from piping through `pino-pretty` with `npx`, without adding it as a dependency.

## Consequences

- Logs are JSON on stdout, which suits Docker.
- Diagnosing a financial problem relies on the order ids and the database, not on the logs.

## Implementation note (Foundation review, 2026-12-07)

The decision is unchanged; this note records how its rule "never logged" is enforced for errors (finding SEC-01 in [the Foundation review](../audits/foundation-review.md)):
- Errors are serialized with an allowlist: type, identifier-shaped `code` and `constraint`, stack frames and the `cause` chain. Messages are dropped, except those of `ApplicationError`, which must be static. SQL, query parameters, database details and any other property are dropped too.
- A logger hook gives a fixed message to calls that pass an error without one, because pino would otherwise use the error message.
- Errors are logged under the `err` key.

## Update (Phase 3, 2026-12-10): aborted requests

The decision is unchanged; this update records how its line per request covers a request whose connection closes before the response is finished (finding ERR-02 in [the Foundation review](../audits/foundation-review.md); [hardening plan](../specs/hardening/plan.md), unit H1):
- The middleware writes exactly one line per request, whichever of the response's `'finish'` and `'close'` events come.
- `request completed`, with the status and the error code, once the response is finished.
- `request aborted`, with the request id, method, route pattern and duration but **no status and no error code**, when the connection closes first: the status set by the application may never have reached the client.
- A disconnection only changes the log. The work in progress is not cancelled, and a transaction already running ends as it would have.
