# Architecture

- **Status:** Approved (step 1.3, 2026-12-07). ADR 0003 was verified in practice in step 1.4. ADR 0007 was finalized with the [order-submission plan](specs/submit-order/plan.md) (2026-12-09), which also updated ADR 0005 and ADR 0006. Their order-submission decisions are implemented (plan units 1–9, `a67756b` to `c889276`), and this document describes them as built; the deviations approved during Implement are in the plan, section 17, and the evidence in the [implementation record](specs/submit-order/implementation.md). Order submission is verified and closed ([docs/audits/submit-order-review.md](audits/submit-order-review.md)). Order cancellation is implemented ([cancel-order plan](specs/cancel-order/plan.md), units 1–3, `7d6c5f2` to `435f981`), described as built, verified and closed ([docs/audits/cancel-order-review.md](audits/cancel-order-review.md)). Phase 2 is completed. Phase 3 (Hardening & Delivery) is completed ([hardening plan](specs/hardening/plan.md)): Hardening (step 3.2), the update of the persistent local stack (3.2b), the Neon migration (3.3), the final verification (3.4) and the delivery (3.5), published on GitHub on 2026-12-10.
- **Date:** 2026-12-07

This document describes how the system is built to meet [requirements.md](requirements.md) and [domain/invariants.md](domain/invariants.md). Business rules are referenced by id (`D#`, `A#`, `INV-*`) and not restated. Significant decisions have their own ADR in [adr/](adr/), with alternatives and trade-offs. This document summarizes them.

| ADR | Decision | Status |
|---|---|---|
| [0001](adr/0001-hexagonal-architecture-and-source-layout.md) | Layer-first hexagonal layout and dependency rule | Accepted |
| [0002](adr/0002-money-and-quantity-arithmetic.md) | `bigint` cents plus exact fractions; no decimal library | Accepted |
| [0003](adr/0003-persistence-and-migrations.md) | Baseline from `database.sql`, Drizzle migrations on top | Accepted; verified in step 1.4 |
| [0004](adr/0004-derived-account-state.md) | Account state derived on demand; no materialized tables | Accepted |
| [0005](adr/0005-concurrency-control-and-transactions.md) | Per-user row lock in `READ COMMITTED` transactions; `REPEATABLE READ READ ONLY` portfolio reads; transaction-local lock timeout | Accepted |
| [0006](adr/0006-baseline-schema-changes.md) | Integrity constraints, composite index, deterministic order; seed data untouched | Accepted |
| [0007](adr/0007-idempotency-storage.md) | Separate `order_submissions` table: the original status, value comparison against the joined order, a composite foreign key to the user's order | Accepted (2026-12-09); implemented (migrations `0004` and `0005`) |
| [0008](adr/0008-logging.md) | `pino` for structured logging | Accepted |

## 1. Layers

| Layer | Folder | Form | Depends on |
|---|---|---|---|
| Domain | `src/domain` | Classes for entities with invariants; pure functions for rules and calculations | Nothing |
| Application | `src/application` | Use-case classes; ports as interfaces | Domain |
| Infrastructure (output adapters) | `src/infrastructure` | Classes implementing ports: persistence, clock, logging, config | Application, domain |
| HTTP (input adapters) | `src/http` | Functions: routes, controllers, middlewares, zod schemas, presenters | Application, domain types |
| Composition root | `src/composition-root.ts` | Manual dependency injection | Everything |

The dependency rule is enforced with an ESLint import restriction (ADR 0001).

## 2. Source layout

```
src/
  domain/
    shared/          money.ts, fraction.ts, rounding.ts, domain-error.ts
    order/           order-attributes.ts (side/type/status unions and parsers),
                     order-evaluation.ts (quantity, decision, storable limits),
                     order-cancellation.ts (which statuses can be cancelled)
    account/         account-state.ts (cash, reservations, holdings, cost basis),
                     financial-consistency.ts
    portfolio/       value-portfolio.ts
    instrument/      instrument.ts, latest-price.ts
  application/
    ports/           user-repository.ts, instrument-repository.ts, instrument-search.ts,
                     market-data-repository.ts, order-repository.ts, order-writer.ts,
                     order-submission-repository.ts, order-cancellation-repository.ts,
                     read-transaction-runner.ts, transaction-runner.ts, clock.ts
    use-cases/       get-portfolio.ts, search-instruments.ts, submit-order.ts,
                     submitted-order.ts (the result and its pre-commit check),
                     cancel-order.ts, cancelled-order.ts (the result and its pre-commit check)
    errors/          application-errors.ts
  infrastructure/
    config/          env.ts
    logging/         logger.ts, error-serializer.ts
    clock/           system-clock.ts
    persistence/     database.ts, schema.ts, migrator.ts, transaction-lifecycle.ts,
                     drizzle-read-transaction-runner.ts, drizzle-transaction-runner.ts,
                     repositories/ (transaction-binding.ts, column-values.ts,
                                    drizzle-*-repository.ts, drizzle-instrument-search.ts)
  http/
    app.ts           Express app factory (receives the routers)
    routes/  controllers/  schemas/  presenters/  middlewares/
                     schemas/user-id-schema.ts is shared by the portfolio and order routes;
                     schemas/cancel-order-schemas.ts judges the absence of a body from
                     the framing headers; middlewares/require-json-media-type.ts guards
                     the submission route
  composition-root.ts
  main.ts
  migrate.ts         entry point of the one-off migration run
database/
  database.sql       baseline (immutable)
  migrations/        Drizzle Kit output
scripts/
  db/                inspect-existing-database.sql (read-only check before migrating
                     a pre-initialized database, ADR 0003)
test/
  unit/  integration/  functional/  support/ (containers, builders, fakes)
```

## 3. Domain model

| Element | Form | Responsibility | Invariants |
|---|---|---|---|
| `Money`, `Fraction` | Immutable classes | Exact arithmetic (ADR 0002). Quantities are `bigint` with explicit ranges | INV-N1–INV-N4 |
| `Instrument`, `isCashInstrument(instrument)` | Read-only type; pure function | Identification and type; the cash instrument is the one whose type is exactly `MONEDA` (D39) | INV-O3, INV-P5 |
| `latestPrice(close)` | Pure function | The latest `close` is a price only if it is positive (D33, D38) | INV-P5, INV-P6 |
| `deriveAccountState(orders)` | Pure function | Folds the orders chronologically into the cash balance, reservations, holdings and weighted average cost (A6, D2, D3, D37) | INV-B3, INV-B4, INV-B5, INV-P1 |
| `quantityFromAmount(amount, price)` | Pure function | floor(amount / price), exact in `bigint` cents (D7, D44) | INV-M2, INV-N2 |
| `checkComputedQuantity(quantity)` | Pure function | `valid`, `zero` or `above-maximum` for a quantity computed from an amount; the use case answers `422` for the last two (D9, D42) | INV-O1 |
| `evaluateOrder(order, state)` | Pure function | Decides `FILLED`, `NEW` or `REJECTED`: a `BUY` on its effective cost against the available cash, a `SELL` against the available shares, equality sufficing, using the D30 "reduces" rule | INV-B1, INV-B2, INV-B6, INV-O4 |
| `assertStorableOrder(size, price)` | Pure function | Size and price within the stored ranges (`MAX_ORDER_SIZE`, `MAX_PRICE_CENTS`) before the insert | INV-O1 |
| `availableCash(state)`, `availableShares(state, instrumentId)` | Pure functions | Balances net of reservations (D3); shared by the evaluation and the financial-consistency check | INV-B1, INV-B2 |
| `detectFinancialInconsistency(state)` | Pure function | D31 | INV-P6 |
| `cancellationOutcome(status)` | Pure function | `cancellable` for `NEW`, `already-cancelled` for `CANCELLED`, `not-cancellable` for `FILLED` and `REJECTED` (FR-4.2, D47) | INV-O5 |
| `valuePortfolio(state, instruments, closes)` | Pure function | Positions, total value, return, partial valuation (D1, D4–D6, D38, D39) | INV-P5, INV-P6 |

A `REJECTED` decision is an outcome, not an error: it is returned as a value and persisted.

There is no `Order` entity class and no `Quantity` class (order-submission plan, T11, approved 2026-12-09):
- **Order submission** uses read-only value types (`NewOrder`, `SubmittedOrder`), pure functions and `bigint` quantities with explicit ranges, and reuses `Money` and `Fraction`.
- **Order cancellation** does not need one either (cancel-order plan, P3): the transition is one decision on the status, `cancellationOutcome`; the use case reads a `StoredOrder` and checks the `CancelledOrder` result.

## 4. Use cases and ports

| Use case | Ports used | Transaction |
|---|---|---|
| `GetPortfolio` | `ReadTransactionRunner`, which provides `UserRepository`, `OrderRepository`, `InstrumentRepository` and `MarketDataRepository` bound to the transaction | One `REPEATABLE READ READ ONLY` transaction shared by all its queries, without a user lock (ADR 0005 §4) |
| `SearchInstruments` | `InstrumentSearch`, implemented on the general client | None: one statement in autocommit (search plan, T1 and T2) |
| `SubmitOrder` | `TransactionRunner`, which provides `InstrumentRepository`, `MarketDataRepository`, `OrderRepository` with `OrderWriter`, and `OrderSubmissionRepository` bound to the transaction; `Clock` | Per-user lock, `READ COMMITTED` (ADR 0005); identity and order written in that transaction (ADR 0007) |
| `CancelOrder` | `TransactionRunner`, which provides `OrderCancellationRepository` (on the same `orders` repository) bound to the transaction | Per-user lock, `READ COMMITTED` (ADR 0005); the order read and updated in that transaction; `order_submissions` untouched (cancel-order plan, P2 and P4) |

`ReadTransactionRunner.runReadOnly(work)` (`application/ports/read-transaction-runner.ts`) is the only way to read the portfolio. Its implementation, `DrizzleReadTransactionRunner`, creates the repositories inside the transaction, bound to it through a `TransactionBinding` that is closed when the transaction ends; no portfolio repository is bound to the general client (portfolio plan, T1).

`TransactionRunner.runForUser(userId, work)` is the only way to perform a financial write. `TransactionRunner` is an application port (`application/ports/transaction-runner.ts`). Its implementation, `DrizzleTransactionRunner`, lives in `infrastructure/persistence/` and is injected by the composition root. Inside it, the user's lock comes first, and every query, validation and write that follows shares that same transaction. The application states that the work must be serialized per user; the infrastructure decides how (ADR 0005 §1).

## 5. Main flows

**Submit order** (`POST /users/{userId}/orders`; the step-by-step flow is in the [order-submission plan](specs/submit-order/plan.md), section 6)
1. `http`: `requireJsonMediaType` (`415`), then path, `Idempotency-Key` and body validated together with zod (`submitOrderRequestSchema`, `formatSubmitOrderPath`), building the typed command. Monetary inputs become `Money`.
2. `SubmitOrder` → `runForUser(userId)`. Inside the transaction:
   1. Lock the user. If the user does not exist, `404`.
   2. Look up the identity (D41): the same content is the replay, rebuilt from the identity and its joined order with no other read or write; different content is `409`.
   3. Load the instrument: if it does not exist, `404`; if it is `MONEDA`, `422`.
   4. Determine the execution price: for MARKET, the latest price, and `422` if there is none (D10); for LIMIT, the limit price.
   5. The quantity: given, or `quantityFromAmount` checked by `checkComputedQuantity` (`422` for zero or above the maximum; D9).
   6. Load the user's orders, then `deriveAccountState` and `evaluateOrder`.
   7. `Clock.now()`, `assertStorableOrder`, insert the order, record its identity, then `assertValidSubmittedOrder` on the result before the `COMMIT`. The use case catches nothing: every failure rolls both writes back.
3. `http`: after the commit, respond `201` with the order, including `REJECTED` ones. The status codes follow section 8.

**Cancel order:** the request carries the user id (D46), so `runForUser(userId)` locks that user directly, with no read before the lock (ADR 0005 §2). Under the lock:
1. `findOwned` reads the order by its id and that user: `404 order-not-found` when absent, an order of another user included. Invalid stored data is refused while reading (`500`).
2. `cancellationOutcome` decides `409 order-already-cancelled`, `409 order-not-cancellable`, or the cancellation.
3. `cancel` runs the conditional `UPDATE` on id, user and status `NEW`, writing only the status; no row matched is a defect (`500`).
4. `assertValidCancelledOrder` checks the result before the `COMMIT`: invariants against the request and the order read (INV-O6), and the ranges that make every number representable (cancel-order plan, P5).

`http` judges the absence of a body from the framing headers, never from the parsed body (plan, P1), and responds `200` with the cancelled order after the commit. The contract is in the [cancel-order spec](specs/cancel-order/spec.md).

**Portfolio:** in one read-only snapshot (ADR 0005 §4), check that the user exists, then read the user's orders in chronological order, the instruments and the latest prices. Then `deriveAccountState`, `valuePortfolio` and the presenter (rounding, D27 and D34).

**Search:** validate the query (search spec, section 4), then one query: `(column COLLATE pg_c_utf8) ILIKE pattern` on ticker or name, by `id` ascending (D14, D40, Q17). The explicit collation makes letter case follow Unicode simple case mapping whatever the database's default collation is. The search text is escaped (`\`, `%` and `_`) and bound as a parameter, so every character matches literally. The use case then removes every `MONEDA` instrument with `isCashInstrument` (D15, D39), keeping the order.

## 6. Persistence and transactions

- **Data access:** Drizzle ORM over `pg`. The schema maps the lowercase columns (DB6). Repositories map rows to domain objects; `NUMERIC` strings go straight to `Money` (ADR 0002).
- **Baseline and migrations:** ADR 0003.
- **Transactions:** a `READ COMMITTED` transaction that locks the `users` row first, then reads, validates and writes, all in the same transaction (ADR 0005).
  - Locks are always acquired in the same order, which prevents lock-order deadlocks between this system's transactions. Deadlocks are not ruled out absolutely; PostgreSQL detects them and aborts one transaction, which is rolled back.
  - Lock waits are bounded by a transaction-local lock timeout from `DB_LOCK_TIMEOUT_MS` (default 5000 ms). It is set with `SELECT set_config('lock_timeout', $1, true)` inside an explicitly managed transaction lifecycle (ADR 0005 §5 and §6).
  - A lock timeout or a deadlock rolls back the whole transaction and is reported as a retryable 503 (D36) only after the rollback is confirmed. There are no automatic retries.
- **Transaction lifecycle (`transaction-lifecycle.ts`, PERS-02):** both runners issue `BEGIN`, `COMMIT` and `ROLLBACK` themselves on a connection held by a `ConnectionLease`, instead of Drizzle's `transaction()`. The lease listens for connection errors from the moment of checkout, and the connection returns to the pool only after a verified commit or a confirmed rollback; otherwise it is discarded. A failure in the commit phase is never `503`. Phases and outcomes: ADR 0005 §6; the order-submission plan, section 5, and its section 17 for the adjustments made during Implement.
- **Pool waits:** bounded by `DB_CONNECTION_TIMEOUT_MS`; the server ends a session left idle inside a transaction after `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` (section 10). On Neon, the setting has no effect, and Neon's 5 minutes apply (N4, accepted; section 11).
- **Portfolio reads:** every query runs in one `REPEATABLE READ READ ONLY` transaction, without a user lock (ADR 0005 §4).
- **Schema changes (ADR 0006):**
  - `CHECK` and `NOT NULL` constraints on `orders`.
  - A composite index `orders (userid, datetime, id)`.
  - `NOT NULL` and `UNIQUE (instrumentid, date)` on `marketdata`.
  - Migration `0003`: order prices exclude `NaN` (PF-01).
  - Migration `0004`: `UNIQUE (userid, id)` on `orders`; migration `0005`: the `order_submissions` table, with its composite foreign key to that constraint (ADR 0006, ADR 0007, D41). They are separate because drizzle-kit emits the foreign key before the constraint it needs (plan, section 17, DV-12); the migrator applies pending migrations in one transaction.
- **Chronological order of orders:** `datetime ASC, id ASC` (D35). It is deterministic even when timestamps are equal. The limitation if the clock goes backwards is documented in D35.
- **No silent rounding:** values are validated (at most 2 decimals, within range) before they reach `NUMERIC(10, 2)`, which would otherwise round them silently (ADR 0006, D42).
- **Sequences:** test fixtures never insert explicit ids. Truncation uses `RESTART IDENTITY` (ADR 0006).
- **Pool:** its size comes from configuration. Graceful shutdown closes the HTTP server first, then the pool.

## 7. Money and quantities

ADR 0002 (Accepted). In short:
- **Representation:** money as `bigint` cents, quantities as integers, and the average cost and the return as canonical exact fractions (reduced by gcd, positive denominator). Everything lives in `domain/shared`.
- **No floating point** in any calculation path.
- **Rounding:** once, HALF_UP with ties away from zero (D27, D34), in the presenters.
- **Inputs:** JSON numbers are converted through their decimal string form, within the limits of D42. Validation applies to the parsed number: digits beyond the precision of a double are lost before it (D42, ADR 0002). `NUMERIC` values are read from PostgreSQL as strings.
- **Outputs:** each value is emitted only if its conversion to a JSON number is verified to be exact. Otherwise the response fails explicitly; values are never silently imprecise. 15 significant digits (below 10^13 with 2 decimals) is the conservative reference limit, not an exact JavaScript limit (ADR 0002).

## 8. Validation and errors

**Validation layers:**
1. **HTTP (zod):** shape, types, required and exclusive fields, positivity, decimal places and ranges (D42).
2. **Application:** existence (user, instrument, order) and rules that depend on data (`MONEDA` instrument, no price, zero shares).
3. **Domain:** entity invariants, as defense in depth (INV-O*).
4. **Database:** constraints (ADR 0006).

**Error taxonomy.** Domain and application errors are typed classes with a stable `code`; the HTTP adapter maps each type to a status. Expected business outcomes, such as `REJECTED`, are values and not errors.

| Error type | Examples | HTTP (proposed convention) |
|---|---|---|
| Validation | zod failure | 400 |
| Malformed request | Malformed JSON, oversized body, unsupported charset, malformed URL (only the recognized parser and router errors); a media type other than JSON on a JSON endpoint | 400, 413 or 415, without `detail` |
| Invalid request (business) | `MONEDA` instrument, zero shares or more than can be stored, MARKET without price | 422 |
| Not found | Unknown user, instrument or order; an order of another user is `order-not-found` too (D46) | 404 |
| Conflict | Cancelling an order already cancelled (`order-already-cancelled`) or one `FILLED` or `REJECTED` (`order-not-cancellable`), D47; identity reuse with different content (D41) | 409 |
| Temporarily unavailable | No database connection obtained (PERS-02); a lock timeout or deadlock with a confirmed rollback. Technical, never a `REJECTED` order (D36, D45, ADR 0005 §5 and §6) | 503, retryable, without `Retry-After` (API-01); logged without exposing internals |
| Unexpected | Anything else, including every commit-phase failure, a `BEGIN` failure, a connection lost before the commit and an unconfirmed rollback: the outcome may be unknown (D45) | 500, generic body, logged with its stack |

**Error response format: RFC 9457 Problem Details** (`application/problem+json`). Approved. It carries `type`, `title`, `status` and `detail`, plus extensions such as `code` and `errors`. The final status codes and bodies are fixed in each feature spec.

**Caching (PF-02).** Every response, success or error, carries `Cache-Control: no-store` and no `ETag`. The middleware that sets the header runs before the JSON parser, so its errors carry it as well.

## 9. Logging

ADR 0008 (Accepted). In short:
- **Library:** `pino`, writing JSON to stdout.
- **Request id:** from `X-Request-Id`, or generated.
- **Per request:** one log line with method, route pattern, status, duration and error code. A request whose connection closes before the response is finished is logged once as `request aborted`, with no status (ERR-02).
- **Unexpected errors:** logged with their stack frames, through an allowlist serializer that drops messages, SQL and query parameters (ADR 0008, implementation note).
- **Never logged:** bodies, query strings, financial data (amounts, prices, quantities, balances, positions, returns) and personal data.

## 10. Configuration

- **Environment variables:** `NODE_ENV`, `PORT`, `DATABASE_URL`, `DB_POOL_MAX`, `LOG_LEVEL`, `DB_LOCK_TIMEOUT_MS` (default 5000), `DB_CONNECTION_TIMEOUT_MS` (default 5000) and `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` (default 10000). The three timeouts are milliseconds from 1 to 2147483647. They are validated with zod at startup, and the process fails fast on invalid configuration.
- **Local `.env` file:** loaded with Node's native `--env-file-if-exists`, so `dotenv` is not needed. A `.env.example` is committed; `.env` is ignored.
- **Single reader:** configuration is read once, in the composition root, and passed down explicitly.

## 11. Docker

- **`Dockerfile`:** multi-stage, based on `node:24.23.0-alpine3.25`, an exact version tag.
  - The build stage installs dependencies with `npm ci` and compiles with `tsc`.
  - The runtime stage installs production dependencies only (`npm ci --omit=dev`) and runs as the non-root `node` user with `node --enable-source-maps dist/main.js`, so stack traces point to the TypeScript sources (OPS-02).
  - `pg` is pure JavaScript, so Alpine raises no native build issues.
- **`docker-compose.yml`:**
  - `db`: `postgres:18.7-trixie`, the same exact tag as Testcontainers, with `database/database.sql` mounted read-only in `/docker-entrypoint-initdb.d`, a `pg_isready` healthcheck and the named volume `postgres-data` mounted at `/var/lib/postgresql` (PostgreSQL 18 images keep data in `/var/lib/postgresql/18/docker`).
  - `migrate`: a one-off service that runs the programmatic Drizzle migrator, with source maps enabled. It depends on `db` being healthy.
  - `api`: depends on `migrate` completing successfully.
- **Migrations:** they never run on application startup. Running them separately avoids concurrent migrations when several instances start.

**Database environments (ADR 0003):**

| Environment | Purpose | Database | Initialization |
|---|---|---|---|
| Docker Compose | Local development | Empty `postgres:18.7-trixie` container with the named volume `postgres-data` | `database.sql`, then migrations |
| Testcontainers | Automated tests: isolated and reproducible | Empty `postgres:18.7-trixie` container per test run | `database.sql`, then migrations; tests truncate the data and create their own |
| Neon | Final validation and delivery | Provided by the challenge, already initialized with `database.sql` (A7) | Migrations only, never `database.sql`. Migrated to `0005` on 2026-12-10 ([neon-inspection.md](audits/neon-inspection.md)) |

- **Neon** is never used by automated tests. Its connection strings live only in `.env.neon` at the project root, which Git and the Docker build context ignore. Nothing loads them automatically: they are passed explicitly with `--env-file`. They are separate from the local `.env`.
  - `NEON_DATABASE_URL`, pooled, is for the API.
  - `MIGRATION_DATABASE_URL`, direct, is for the migrator, backups and administrative inspections (N2).
- **On Neon,** the API's `idle_in_transaction_session_timeout` startup parameter is ignored, and Neon's 5 minutes apply (N4, an accepted limitation). Both connection strings carry `sslmode=verify-full&channel_binding=require`: the `pg` driver verifies the TLS certificate and the host name but does not use channel binding (FV-02, [full-review.md](audits/full-review.md)). Details in [neon-inspection.md](audits/neon-inspection.md).
- **Before migrating Neon:** run the read-only `scripts/db/inspect-existing-database.sql` (no writes, no `nextval()`; it prints only metadata and counts), then back up the database, including the migration history. The steps and risks are in ADR 0003, "Pre-initialized databases"; the procedure executed on 2026-12-10, with the explicit migrator command and `PGOPTIONS`, is in [neon-inspection.md](audits/neon-inspection.md).

## 12. Testing

| Level | Scope | Tooling | Database |
|---|---|---|---|
| Unit | Domain functions and entities; use cases with in-memory fakes of the ports | Vitest | None |
| Integration | Repositories, the transaction runner, migrations, constraints | Vitest + Testcontainers | PostgreSQL 18 container |
| Functional | HTTP API end to end: acceptance criteria (`AC-*`), concurrency and fault scenarios (`CS-*`), the required order-submission test | Vitest + Supertest + Testcontainers | PostgreSQL 18 container |

- **Container lifecycle:** one container per test run, started in the Vitest global setup. It runs the baseline, then the migrations, and the data is truncated before each test (ADR 0003). Database tests run serially at first.
- **Concurrency scenarios:** they launch parallel requests (`Promise.all`) over separate pool connections and assert the invariants on the final state.
- **Fault scenarios:** `buildApplication` takes one test-only hook, `decorateTransactionRunner`, so that tests use the real wiring while injecting failures, pausing a request before its commit with the lock held, or losing a response after the commit (order-submission plan, T16). Real connection failures use `pg_terminate_backend`, and a lost commit confirmation uses a test-only TCP proxy (`test/support/commit-ack-proxy.ts`, plain connections only). Lock waits are observed in `pg_stat_activity` and `pg_blocking_pids` (`test/support/order-sync.ts`), never with fixed sleeps. Cancellation faults (CS-16) arrive with Cancel Order.
- **Test data:** builders in `test/support` create users, instruments, prices and orders. No test reads the seed.
- **Naming:** test names include the acceptance criterion or scenario id (`AC-OR-05`, `CS-04`).

## 13. Runtime and tooling

**Express 5.** It forwards rejected promises from async handlers to the error middleware, which removes the need for wrapper utilities.

**TypeScript execution (approved):**
- `tsx` for development (watch mode).
- `tsc` for type checking (`--noEmit`) and for the production build.
- Node runs the compiled JavaScript in production (`node dist/main.js`).

**Module system:** ESM (`"type": "module"`), TypeScript `strict`, `module`/`moduleResolution` set to `NodeNext`.

**Local prerequisites:** Node.js 24 LTS and npm for the scripts; Docker for the database tests (Testcontainers) and for Compose.

## 14. Dependencies

| Package | Purpose | Status |
|---|---|---|
| `express`, `zod`, `drizzle-orm`, `pg` | Runtime stack | Agreed |
| `typescript`, `drizzle-kit`, `vitest`, `supertest`, `@testcontainers/postgresql`, `eslint`, `typescript-eslint`, `prettier`, `eslint-config-prettier` | Development stack | Agreed |
| `@types/express`, `@types/pg`, `@types/supertest`, `@types/node` | Type definitions for the agreed stack | Agreed (implied) |
| `@eslint/js` | ESLint recommended rules for the flat config, published separately from `eslint` | Agreed (implied by ESLint) |
| `pino` | Structured logging (ADR 0008) | Approved |
| `tsx` | TypeScript execution in development | Approved |

**Dependency rules:**
- Every dependency is pinned to an exact version: no `^` or `~` ranges. For example, the latest stable `drizzle-kit` 0.31.x (ADR 0003).
- `package-lock.json` is committed.
- Docker builds and continuous integration install dependencies with `npm ci`, never `npm install`.
- Never run `npm audit fix --force`: its fixes downgrade or break pinned dependencies.

**Install scripts (step 1.4, approved):** npm 11 runs no install script that `allowScripts` does not cover, and none is allowlisted. The packages with scripts are all development dependencies:
- `esbuild` (0.18.20, 0.25.12, 0.28.2): its script only verifies the platform binary, which npm installs anyway as the optional dependency `@esbuild/linux-x64`.
- `ssh2`: it builds an optional native crypto binding and falls back to pure JavaScript.
- `protobufjs`: version checks only.

A clean `npm ci` runs every tool (tsc, ESLint, Prettier, Vitest, Testcontainers, tsx, drizzle-kit) without them. Revisit this if a tool fails after a clean install.

**Known advisories (step 1.4, accepted temporarily; review in Phase 3; accepted as a limitation in Phase 3 and re-evaluated in the final verification).** `npm audit` reports 11 moderate advisories, all in development dependencies; `npm audit --omit=dev` reports none, and the production image does not contain them.

| Chain | Advisories | Risk for this project | Fix `npm audit` proposes |
|---|---|---|---|
| `drizzle-kit` → `@esbuild-kit/esm-loader` → `@esbuild-kit/core-utils` → `esbuild` ≤ 0.24.2 (4 packages) | GHSA-67mh-4wv8-2f99: esbuild's development server answers requests from any website | None in practice: drizzle-kit never starts esbuild's development server, and it runs only on developer machines | Downgrade `drizzle-kit` to 0.18.1, which is incompatible with ADR 0003 |
| `@testcontainers/postgresql` → `testcontainers` → `archiver` → `archiver-utils`, `zip-stream` → `glob` ≤ 14.0.5 → `minimatch` 7.0.0–11.0.7 (7 packages) | GHSA-3g3m-2fjr-6pw4, GHSA-c6wh-w8c3-cv3g (`glob`); GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 (`minimatch`) | Low: they need untrusted glob patterns or paths, and the tests use none. They run only in test processes | Downgrade `@testcontainers/postgresql` to 10.10.4, a breaking change |

Phase 3 checks for upstream releases that drop the vulnerable versions, and upgrades within the stable lines.

**Recorded for Phase 3 — Hardening & Delivery (at the close of Phase 1 and later), each with its final status** (decisions in the [hardening plan](specs/hardening/plan.md), section 2; evidence in its section 9):
- **Development dependency advisories:** re-evaluate the 11 moderate advisories in the table above. **Status:** accepted limitation, re-evaluated in the final review (step 3.4, 2026-12-10): the same 11 advisories, no compatible upstream fix, and none in production dependencies ([full-review.md](audits/full-review.md), "Dependencies").
- **Type declarations in the production image:** `@types/pg` and `@types/node` are installed by `npm ci --omit=dev`, because `drizzle-orm` declares `@types/pg` as an optional peer dependency. They contain no executable code. Accepted for now; review whether to keep them. **Status:** accepted limitation.
- **Docker base images:** `node:24-alpine` and `postgres:18` follow the latest minor release of each major version. For reproducibility, evaluate pinning them to exact versions or digests. Step 1.4 was verified with Node.js 24.23.0 and PostgreSQL 17.12, and the PostgreSQL 18 alignment with 18.7 (README, "Verified environment"). **Status:** resolved in `b2e7c10`, with exact tags, not digests: `node:24.23.0-alpine3.25` and `postgres:18.7-trixie`. They resolve to the digests of the images verified until then.
- **Wording of ADR 0006 on index use (recorded by the portfolio plan, T5):** ADR 0006 states that the composite index `orders (userid, datetime, id)` serves the filter and the order "with no sort step", and that the index of `UNIQUE (instrumentid, date)` serves the latest-price lookup. The queries are written so that PostgreSQL *can* use those indexes; whether it does, and whether it avoids a sort, is the planner's decision. Reword the ADR as a design intent, not a guarantee. Documentation only: no code or schema change. **Status:** resolved in Phase 3 (ADR 0006, update of 2026-12-10).
- **Portfolio review findings (recorded in the portfolio Verify step):** PF-02 (`Cache-Control` on financial responses; its scope includes the order submission responses, SO-04 in [docs/audits/submit-order-review.md](audits/submit-order-review.md), and the order cancellation responses, [docs/audits/cancel-order-review.md](audits/cancel-order-review.md)) and the `marketdata.close` part of PF-01 (`NaN` in `CHECK` constraints, with D38). Evidence, correction and status: [docs/audits/portfolio-review.md](audits/portfolio-review.md). **Status:** PF-02 resolved in `4df5c5d`, with SO-04 and the cancellation responses; the `marketdata.close` part of PF-01 is an accepted limitation.
- **Order-submission limitations (recorded in its Implement step):** instrument search runs on the general client, so with an exhausted pool it answers `500` after `DB_CONNECTION_TIMEOUT_MS`, not `503`; `statement_timeout` is not set. Both are revisited here (order-submission plan, sections 15 and 16; [implementation record](specs/submit-order/implementation.md), section 7). **Status:** both are accepted limitations. Search has no side effects (ADR 0005, section 5). Lock waits and idle transactions are already bounded by `lock_timeout` and `idle_in_transaction_session_timeout`; a slow statement that waits on no lock is not.

## 15. Invariant coverage

| Invariants | Guaranteed by |
|---|---|
| INV-O1–INV-O5 | Domain functions (`evaluateOrder`, `checkComputedQuantity`, `assertStorableOrder`, `cancellationOutcome`), `assertValidSubmittedOrder` and `assertValidCancelledOrder` before the commit (order-submission plan, T11 and T12; cancel-order plan, P5), the conditional status update of a cancellation (cancel-order plan, P4), zod schemas, database constraints (ADR 0006) |
| INV-O6 | Repositories expose only inserts and the conditional status update; no delete |
| INV-B1–INV-B6, INV-M1–INV-M4 | `evaluateOrder` and `deriveAccountState`, inside the per-user transaction |
| INV-P1, INV-P5, INV-P6 | `deriveAccountState`, `valuePortfolio`, `detectFinancialInconsistency` |
| INV-P2 | Not applicable: no precomputed state (ADR 0004) |
| INV-P3, INV-P4 | Responses sent after commit; portfolio reads from one read-only snapshot through `ReadTransactionRunner` (ADR 0005 §4) |
| INV-A1–INV-A3, INV-I5 | `TransactionRunner` with the per-user lock (ADR 0005) |
| INV-I1–INV-I4 | `order_submissions` inside the same transaction (ADR 0007; contract D41) |
| INV-N1–INV-N4 | The exact-arithmetic module and the rounding function (ADR 0002) |

## 16. Open items

| Id | Item | Where it is resolved |
|---|---|---|
| Phase 3 hardening tasks | Closed in steps 3.2 and 3.2b: each resolved or accepted, with its status in section 14. The development advisories were re-evaluated in the final review and stay accepted | [Hardening plan](specs/hardening/plan.md), sections 2 and 9; the advisories in [docs/audits/full-review.md](audits/full-review.md) |
| Persistent local stack | Updated in step 3.2b: `postgres:18.7-trixie`, the same volume, migrations `0000` to `0005` applied with the original data unchanged, and the API rebuilt. The backup and the previous images are kept until the end of the project | Closed: evidence in the [hardening plan](specs/hardening/plan.md), section 9 (`2eb9c2a`) |
| Neon migration | Migrated to `0005` on 2026-12-10, through a direct connection. A `pg_dump` backup, and recovery rehearsed on local copies only. Original data, sequences, privileges and ownership unchanged. Portfolio and Search verified against Neon through the pooled connection; order submission and cancellation only on a restored local copy. Q6 resolved, A7 confirmed, N2 resolved, N4 accepted | Closed: [docs/audits/neon-inspection.md](audits/neon-inspection.md), "Phase 3: backup, rehearsals and migration" |
| Final verification | Completed in step 3.4 on the candidate `6054b24`: `npm run verify` on a clean clone (1459 tests in 73 files), the Docker build and the production artifact, and two Postman runs of 96 tests each, all passed. V3-01 and V3-03 are left for 3.5; V3-02 and OD-01 are accepted | Closed: [docs/audits/final-verification.md](audits/final-verification.md) |
| Delivery | Completed in step 3.5: the final README, with V3-01 and V3-03 resolved, and `main` published on GitHub on 2026-12-10 (`428168a..7a5718f`, fast-forward, no tags). The repository is public | Closed: [hardening plan](specs/hardening/plan.md), sections 7 and 9 |
| Final review | No blocking findings; the status of each finding is in the record | [docs/audits/full-review.md](audits/full-review.md) |
| Foundation review | Every finding has its final status: resolved, accepted limitation (SEC-02, OPS-03) or discarded (OPS-04, Q-01) | [docs/audits/foundation-review.md](audits/foundation-review.md) |
| Portfolio review | PF-01: `orders.price` resolved by order submission (`6c14338`); `marketdata.close` accepted as a limitation. PF-02 resolved in `4df5c5d` | [docs/audits/portfolio-review.md](audits/portfolio-review.md) |
| Search Instruments review | SR-01 and SR-02 resolved; no deferred findings | [docs/audits/search-instruments-review.md](audits/search-instruments-review.md) |
| Submit Order review | SO-01 to SO-03 resolved (`65ae0f4`); SO-04 resolved within PF-02 (`4df5c5d`) | [docs/audits/submit-order-review.md](audits/submit-order-review.md) |
| Cancel Order review | No findings above Informational; CN-01 accepted and documented in the [cancel-order spec](specs/cancel-order/spec.md), section 4; PF-02 extended to the cancellation responses and resolved in `4df5c5d` | [docs/audits/cancel-order-review.md](audits/cancel-order-review.md) |

Q4 and Q5 were resolved as D33 and D34; Q1 and Q3 as D41 and D42; Q2 as D46.
