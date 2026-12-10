# Foundation technical review

- **Date:** 2026-12-07
- **Reviewed state:** `main` at `f91b687` (end of Phase 1 — Foundation).
- **Status:** Blocking findings resolved before Phase 2; deferred findings are tracked below. Update of 2026-12-10 (Phase 3, [hardening plan](../specs/hardening/plan.md)): every deferred finding has its final status. OPS-02 and ERR-02 are resolved; SEC-02 and OPS-03 are accepted limitations; OPS-04 and Q-01 are discarded.

This document is the single source of the review's findings. Other documents point here instead of repeating them. A deferred finding is checked in the step its "Resolution" column names, and its status is updated here when it is resolved.

## Scope and method

**In scope:** source code, configuration, tests and documentation of Phase 1:
- architecture: dependency direction, separation of responsibilities, dependency injection, conformance to the ADRs;
- security: applicable OWASP Top 10 and OWASP API Security Top 10 risks, input validation, SQL injection, sensitive data and secrets, error handling and logging, Express, PostgreSQL and Docker configuration, supply chain, resource limits;
- code quality, persistence, testing, configuration and DevOps.

**Out of scope:** business features not implemented yet, and the approved scope exclusions (for example, authentication, out of scope by the challenge).

**Method:** reading the real code, then reproducing every suspected defect before reporting it, on a scratch copy of the repository and on temporary containers:
- error logging through `pino` with real `DrizzleQueryError`s raised by PostgreSQL 17;
- Express error mapping with a malformed percent-encoded route parameter;
- the ESLint layer rules, with probe files importing forbidden modules from every layer;
- the handling of `timestamp` columns by Drizzle and raw `pg` under a non-UTC process time zone.

Severity scale: Critical, High, Medium, Low, Informational.

## Findings

### Resolved before Phase 2

| Id | Category | Severity | Location (before the fix) | Evidence | Impact | Status |
|---|---|---|---|---|---|---|
| SEC-01 | Security, logging | High | `src/http/middlewares/error-handler.ts`, `src/infrastructure/logging/logger.ts` | A failed query raises `DrizzleQueryError`, whose message is `Failed query: <sql>\nparams: <values>`. The error handler logged it with pino's default serializer: the parameters (`-123.45`, `jane@example.test`) appeared in `message`, `stack` and `params`. pino also copies `err.message` into the log message when a call passes an error without a message. Redaction did not apply: the values are not under an `email` key. | Financial and personal data in the logs, against ADR 0008 (OWASP A09). Certain on the first unexpected database error; it also affects the 503 of ADR 0005, whose error carries the database error as its cause. | Resolved in `671fa3d`; end-to-end tests in `af43a38` |
| ERR-01 | Error handling | Medium | `src/http/middlewares/error-handler.ts` | `GET /users/%E0%A4%A/portfolio`: Express raises a `URIError` with status 400; the API answered `500 internal-error` and logged an error. Unlisted body parser errors (`request.aborted`, `request.size.invalid`) did the same. | Client errors reported as server failures, against the error contract; noisy error logs. Every route with a parameter is exposed. | Resolved in `e68e21a` |
| PERS-01 | Persistence | Medium | `src/infrastructure/persistence/database.ts` | The `pg.Pool` had no `'error'` listener. When the server terminates an idle pooled connection, the pool emits `'error'` and Node.js throws it as an uncaught exception. | The whole process crashes on a database restart or a network error. | Resolved in `18ee7fc` |
| ARCH-01 | Architecture | Low | `eslint.config.js` | Probe imports: the domain, application and infrastructure restrictions rejected all 12 forbidden imports, but `src/http` could import `infrastructure`, while ADR 0001 sets `http → application → domain`. | A controller could use a repository directly, bypassing the use cases, without any check failing. | Resolved in `9fb8ef0` |
| TEST-01 | Testing | Medium | `test/functional/http/error-handling.test.ts` | Every test used a silent logger; no test checked the logging policy of ADR 0008. | SEC-01 went unnoticed. | Resolved in `af43a38` |
| OPS-01 | DevOps | Low | `docker-compose.yml` | The database and the API were published on all interfaces, and the database has fixed development credentials. | Anyone on the local network could reach the development database. Brought forward from Phase 3 at the reviewer's request. | Resolved in `4af9422` |
| TEST-03 | Testing | Low | `test/functional/http/error-handling.test.ts` | The test for an invalid inbound request id only checked that the value changed. | A malformed replacement id would pass. Resolved together with TEST-01. | Resolved in `e68e21a` |

**Resolution decisions:**

- **SEC-01:**
  - Errors are serialized with an allowlist (`src/infrastructure/logging/error-serializer.ts`), registered for the `err` and `error` keys. It keeps only:
    - `type`;
    - `code` (SQLSTATE, Node.js or application code) and `constraint`, when they have the shape of an identifier;
    - the stack frames;
    - the `cause` chain, with the same rules, at most 5 levels, with cycle detection.
  - It drops every message, except an `ApplicationError` message, whose text must be static. It also drops SQL, parameters, database details and any other property.
  - The stack header (the error's `name: message`, possibly several lines) is cut structurally before keeping frame lines, so a message can never pass as a frame. A stack that does not start with that header is dropped entirely.
  - Shape checks bound identifiers but are not the safety guarantee; the guarantee is that free text is never read.
  - A pino hook gives a fixed message (`error`) to calls that pass an error without one.
  - The serializer never throws, even with throwing getters.
- **ERR-01:**
  - Only recognized client errors become 4xx:
    - body parser errors whose `type` and `status` both match a fixed table: `malformed-json`, `payload-too-large`, `unsupported-encoding`, `request-aborted`, `invalid-content-length`;
    - `URIError` with status 400 (`malformed-url`).
  - A `status` property alone is never trusted.
  - Client errors carry no `detail`: parser and router messages may echo request content.
- **PERS-01:** `createDatabase` takes the logger and registers `pool.on('error')`, which logs the serialized error as a warning; the pool discards the failed client by itself.
- **ARCH-01:** a lint block forbids `src/http` from importing `infrastructure`, `pg` and `drizzle-orm`. An automated test runs the real ESLint configuration on forbidden and allowed imports for every layer.
- **TEST-01 and TEST-03:** the logging policy is tested on the real application logger, written to memory. The regenerated request id must be a UUID v4.
- **OPS-01:** Compose publishes both ports on `127.0.0.1` only.

### Deferred

| Id | Category | Severity | Location | Evidence and impact | Resolution | Status |
|---|---|---|---|---|---|---|
| PERS-02 | Persistence | Medium | `src/infrastructure/persistence/database.ts`, `src/main.ts` | The pool has no `connectionTimeoutMillis` (default: wait forever): when it is exhausted, requests hang instead of receiving the retryable 503 of ADR 0005, and shutdown can wait until SIGKILL. No `idle_in_transaction_session_timeout` releases a user lock if a transaction is left open. | Plan of `TransactionRunner` (first financial-write feature): set the timeouts and map pool waits to 503. Implemented by order submission (unit 3): `DB_CONNECTION_TIMEOUT_MS` and `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, an explicit transaction lifecycle, and `503` when no connection is obtained (ADR 0005 §6). Instrument search still answers `500` under pool exhaustion (accepted as a limitation in Phase 3: ADR 0005, section 5). Reviewed again in the Verify step of order submission. | Resolved in `9809c4c` |
| PERS-03 | Persistence | Low | `src/infrastructure/persistence/database.ts` (`pool` exposed), `schema.ts` (`datetime`) | Verified with `TZ=America/Argentina/Buenos_Aires`: Drizzle writes and reads `timestamp` as UTC (D35, A2), but a raw `pool.query` reads it 3 hours off. | First repository: read timestamps only through Drizzle, or stop exposing `pool`. The portfolio repositories avoid the risk: they query only through Drizzle, bound to a transaction, and never select `datetime`, which they use only to order rows. The finding stays open until a repository reads `datetime` (order submission). Order submission writes and reads `datetime` only through Drizzle; a regression test checks the instant under `TZ=America/Argentina/Buenos_Aires` (unit 5). Reviewed again in the Verify step of order submission. | Resolved in `0f47bb1` |
| VAL-02 | Validation | Low | `src/http/validation.ts` | When the whole body is invalid (not an object), the field error has `path: ""`. | First endpoint with a body: use an explicit root marker. Defined for order submission (submit-order spec, section 4): the root marker is `body`. Implemented with an allowlist of error paths for the order endpoint (unit 8). Reviewed again in the Verify step of order submission. | Resolved in `ac93a3d` |
| TEST-02 | Testing | Low | `test/integration/persistence/migrations.test.ts` | The Drizzle-versus-database check covers columns, types and nullability, not checks, uniques, foreign keys or indexes: a constraint changed in `schema.ts` without its migration goes unnoticed. | Before the first new migration (ADR 0007): compare constraint and index names too. Implemented (order submission, unit 1): constraints by name and kind, and indexes that back no constraint, for every table of `schema.ts`. | Resolved in `a67756b` |
| API-01 | API | Informational | `src/http/middlewares/error-handler.ts` | The retryable 503 sends no `Retry-After` (RFC 9110). | Plan of `TransactionRunner`: decide. Decided in the order-submission plan (T5, ADR 0005 §5): `Retry-After` is not sent. Verified by inspection only: no code sets it, and no test asserts its absence. | Resolved (decision) in `6dbd460` |
| PERS-04 | Persistence | Informational | ADR 0005 (lock timeout) | `SET LOCAL lock_timeout` takes no bind parameters; `SELECT set_config('lock_timeout', $1, true)` avoids `sql.raw`. | Plan of `TransactionRunner`. Implemented (order submission, unit 4): the lock timeout is set with `set_config(…, true)` as a bind parameter; a test shows it does not outlive the transaction on a reused connection. | Resolved in `295077f` |
| VAL-01 | Validation | Informational | `src/http/validation.ts` | `z.object` silently drops unknown fields. | Specify of each feature: decide per endpoint whether to reject them (`z.strictObject`), for example for orders. Decided for the portfolio endpoint (portfolio plan, T8): it has no body, its path schema has a single field, and the query string is ignored and never logged. Decided for the search endpoint (search plan, T7): unknown query parameters are ignored and never logged. Decided for order submission (submit-order spec, section 4): unknown body fields are refused with one static error that never echoes them; the query string is ignored. Implemented for order submission in `ac93a3d`, with `__proto__` and `constructor` tested independently. Reviewed again in the Verify step of order submission. Decided for order cancellation (cancel-order spec, section 4): the endpoint takes no body, any non-empty content is refused with one static error on `body`, and the query string is ignored. Implemented for order cancellation in `937509e`: the body is judged from the framing headers alone, never from the parsed body (cancel-order plan, P1). Verified by AC-CN-12 (raw requests), V1 to V3 and the killed mutations M-CN-05 and M-CN-06, and reviewed in the Verify step of order cancellation ([cancel-order-review.md](cancel-order-review.md)). Every endpoint now decides and implements its handling of unknown input. | Resolved in `937509e` |
| SEC-02 | Security | Low | `docker-compose.yml` | The API and the migrations use the PostgreSQL superuser. | Phase 3: an application role with minimal privileges, separate from the migration role. Not implemented: the cost is disproportionate for the challenge, and the benefit falls on the local environment. The recommended privileges and the Neon case are under "SEC-02 — accepted limitation" below. | Accepted limitation |
| OPS-02 | DevOps | Low | `Dockerfile`, `tsconfig.build.json` | Source maps are generated but not enabled, so production stacks point into `dist/`. | Phase 3: `--enable-source-maps`. Done for the API (`Dockerfile`) and the migrator (`docker-compose.yml`); the stack frames of a controlled error point to `src/*.ts` (hardening plan, section 9, H2). | Resolved in `b2e7c10` |
| ERR-02 | Logging | Low | `src/http/middlewares/request-context.ts` | The access log listens only to `'finish'`: a request aborted by the client is not logged. | Phase 3: also listen to `'close'`. Done in Phase 3: one line per request, `request completed` with the status once the response is finished, or `request aborted` with no status when the connection closes first (ADR 0008, update of 2026-12-10). | Resolved in `62b3226` |
| OPS-03 | DevOps | Informational | `src/main.ts`, `Dockerfile` | No health check for the API, and it starts without checking the database. | Phase 3. Not implemented: Compose already orders the startup (`db` healthy, then `migrate` completed, then `api`), and a health endpoint would widen the API beyond the challenge. | Accepted limitation |
| OPS-04 | DevOps | Informational | `docker-compose.yml` | `migrate` and `api` build the same image twice. | Phase 3. Discarded: BuildKit reuses the layers, so the second build costs little, and avoiding it would complicate the Compose file. | Discarded |
| Q-01 | Code quality | Informational | `src/application/errors/application-errors.ts` | The four subclasses repeat an identical constructor; a public base constructor would allow empty classes. No action required. | Phase 3, optional. Discarded: a refactoring with no functional or hardening value. | Discarded |

The Phase 3 tasks recorded before this review (development dependency advisories, type declarations in the production image, pinning the Docker base images) stay in [architecture.md, section 14](../architecture.md#14-dependencies), with their final status.

### SEC-02 — accepted limitation (Phase 3, 2026-12-10)

The role separation is not implemented, and no privilege is changed in PostgreSQL or Neon ([hardening plan](../specs/hardening/plan.md), section 2). For a production deployment, the recommended minimum privileges are the following.

**An application role** that owns nothing, with `CONNECT` on the database and `USAGE` on the schema `public`:

| Object | Privileges | Why |
|---|---|---|
| `users` | `SELECT`, and `UPDATE` on at least one column | The per-user lock is `SELECT … FOR UPDATE` (ADR 0005), which PostgreSQL allows only with `UPDATE` privilege. That privilege also allows updating the column: a row lock cannot be had without some write privilege |
| `instruments`, `marketdata` | `SELECT` | Read only |
| `orders` | `SELECT`, `INSERT`, and `UPDATE` on `status` only, no `DELETE` | Cancellation writes only `status`. Without `DELETE`, the database would enforce INV-O6 too |
| `orders_id_seq` | `USAGE` | Order ids come from the `SERIAL` sequence |
| `order_submissions` | `SELECT`, `INSERT` | It has no sequence and is never updated |
| Schema `drizzle`, DDL | None | Migrations only |

**A separate migration role** owns the tables and runs the DDL. A role that is not a superuser is not least privilege by itself: the owner of a table can alter, truncate and delete.

**Local and Neon differ:**
- **Local (Compose):** both services use the superuser of the image, with development credentials, on ports bound to `127.0.0.1`. Separating the roles would need an initialization script, which runs only on an empty volume, two connection strings, and the same grants in the test setup. The benefit is defense in depth on a local database.
- **Neon:** the provided role is not a superuser, but it owns the tables, so it is not least privilege either ([neon-inspection.md](neon-inspection.md)). A separate role would have to be created outside the migrations, through the Neon console or API (Q6), with its password kept outside the repository. Grants in a migration would fail wherever the role does not exist.
  - **Update (2026-12-10, step 3.3).** The effective privileges are broader than ownership of the tables ([neon-inspection.md](neon-inspection.md), "Effective privileges of the role"):
    - the role is a member of `neon_superuser`;
    - it has `CREATEROLE`, `CREATEDB`, `REPLICATION` and `BYPASSRLS`;
    - it owns the database, the schema `public` (through `pg_database_owner`), the tables and the sequences, and owns the objects created by the migrations.

    The API and the migrator both use it. There is no console (Q6), so a separate application role could only be created through SQL by this role. That is not done: the limitation stays accepted, and no privilege was changed.

### Reviewed without findings

- **Dependency direction:** enforced by lint and now tested; manual dependency injection in a single composition root; no speculative abstractions.
- **SQL injection:** Drizzle parameterizes every query; no SQL is built from strings in `src`.
- **Secrets:** configuration errors name variables, never values (tested); `.env` is ignored by Git and Docker; only local development credentials exist.
- **Express:** `x-powered-by` disabled; a 10 KB JSON limit with `strict`; asynchronous errors reach the error handler (tested); query strings are never logged.
- **TypeScript:** no `any`; full `strict` configuration.
- **Resources:** clients and pools are released in `finally`; shutdown closes the HTTP server, then the pool.
- **Migrations:** the ADR 0003 checklist and the ADR 0006 constraints were verified in practice.
- **Supply chain:** exact versions, committed lockfile, `npm ci`, install scripts blocked.
- **Docker:** non-root user, production dependencies only, multi-stage build.
- **Denial of service:** body size limit and Node.js default timeouts. There is no rate limiting, which is consistent with a challenge without authentication (out of scope), so it is not reported as a defect.

## Verification after the fixes

- `npm run verify`: type check, lint, format check, 131 tests in 11 files (unit, integration, functional) and build: all pass.
- **Regression proof:** with the new tests kept and only the fixes reverted (logger serializers and hook, previous error handler, pool listener, previous lint configuration), 20 tests fail and the terminated pool connection escapes as an uncaught exception (`terminating connection due to administrator command`). With the fixes, all pass.
- **Reproductions from the review, now as tests:**
  - real PostgreSQL errors through the real error handler log `DrizzleQueryError`, `DatabaseError`, `23514` and `orders_price_check`, and never the parameters, SQL or row data (`test/functional/http/database-error-logging.test.ts`);
  - a malformed route parameter answers `400 malformed-url` and logs no error (`test/functional/http/error-handling.test.ts`, `request-logging.test.ts`);
  - every forbidden import is rejected and every allowed one passes, for all four layers (`test/unit/architecture/layer-imports.test.ts`).
- **Docker Compose** from an empty volume: `db` healthy, `migrate` exits 0, `api` answers; both ports are published on `127.0.0.1` only.
- **Each fix commit on its own,** checked out in a clean clone: `npm run verify` passes at `671fa3d` (65 tests), `e68e21a` (81), `18ee7fc` (82), `9fb8ef0` (123) and `af43a38` (131). At `4af9422`, `docker compose config` resolves both published ports to `127.0.0.1`.
- **Logged metadata,** inspected on a real log line: class names, application codes and SQLSTATEs (`lock-timeout`, `23514`), constraint names (`orders_price_check`), static `ApplicationError` messages, and stack frames that hold only code paths and function names. No `ApplicationError` is raised in `src` yet; the CLAUDE.md convention requires their messages to be static.
