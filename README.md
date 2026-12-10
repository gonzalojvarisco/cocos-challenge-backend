# Cocos Challenge — Backend

REST API for the Cocos backend challenge: a user's portfolio, instrument search, order submission and, as an approved extension, order cancellation. Built with Node.js, TypeScript, Express and PostgreSQL. Errors use the [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) Problem Details format.

> **Status:** Phases 1 and 2 completed: the four endpoints are implemented and verified. Phase 3 (Hardening & Delivery): the hardening, the Neon migration and the final verification are completed, and the delivery is prepared; the push is pending. The delivery candidate `6054b24` passed the final verification on 2026-12-10, from a clean clone ([docs/audits/final-verification.md](docs/audits/final-verification.md)). Later commits change documentation only.

## Contents

- [Overview](#overview)
- [Quick start](#quick-start)
- [Stack](#stack)
- [API](#api)
- [Architecture and engineering decisions](#architecture-and-engineering-decisions)
- [Financial consistency, concurrency and idempotency](#financial-consistency-concurrency-and-idempotency)
- [Database and migrations](#database-and-migrations)
- [Neon database](#neon-database)
- [Testing and verification](#testing-and-verification)
- [Postman collection](#postman-collection)
- [Configuration](#configuration)
- [Scripts](#scripts)
- [Known limitations](#known-limitations)
- [Documentation](#documentation)

## Overview

| Endpoint | Purpose | Scope |
|---|---|---|
| `GET /users/{userId}/portfolio` | Total account value, cash available to trade, and the positions held, with quantity, market value and total return | Required by the challenge |
| `GET /instruments?query={text}` | Search instruments by ticker or name | Required by the challenge |
| `POST /users/{userId}/orders` | Submit a `BUY` or `SELL` order, `MARKET` or `LIMIT`, by quantity or by an ARS amount | Required by the challenge |
| `POST /users/{userId}/orders/{orderId}/cancel` | Cancel a `NEW` order | Extension (D12): the challenge defines `CANCELLED` and "only `NEW` orders can be cancelled", but lists no endpoint to exercise them |

**Where the rules are:**
- every interpretation of the statement is an approved decision (`D#`) or assumption (`A#`) in [docs/assumptions.md](docs/assumptions.md);
- the requirements and acceptance criteria are in [docs/requirements.md](docs/requirements.md);
- the original statement is [docs/challenge.md](docs/challenge.md).

## Quick start

**Prerequisites:** Docker with Docker Compose. Node.js 24 is needed only to run the tests or the API outside Docker.

```sh
docker compose up --build
```

Compose starts three services:

1. `db`: PostgreSQL 18. On an empty volume it runs `database/database.sql`, which creates the baseline schema and its seed.
2. `migrate`: applies the Drizzle migrations in `database/migrations`, then exits.
3. `api`: starts once the migrations succeed, on `http://localhost:3000`.

```sh
curl http://localhost:3000/users/1/portfolio
curl 'http://localhost:3000/instruments?query=ar'
```

- **Ports:** both are published on `127.0.0.1` only. To change them, set `API_PORT` or `DB_PORT`, for example `API_PORT=3001 docker compose up --build`.
- **Reset:** `docker compose down -v` starts again from an empty database.
- **Existing volume:** `database.sql` does not run again, and `migrate` applies only the pending migrations. Updating a volume from migration `0002` to `0005` was verified with its data unchanged ([hardening plan](docs/specs/hardening/plan.md), section 9, 3.2b).
- **Old volume:**
  - The database is stored in the `postgres-data` volume.
  - Before the move to PostgreSQL 18, it was `db-data`, with PostgreSQL 17 data.
  - Compose no longer uses `db-data` and never deletes it, not even with `down -v`. To remove it: `docker volume rm cocos-challenge-backend_db-data`.

### Run locally

```sh
npm ci
cp .env.example .env
docker compose up -d db      # database only
npm run db:migrate
npm run dev                  # watch mode
```

### Run the scripts without Node on the host

Any npm script can run in a `node:24.23.0-alpine3.25` container:
- a named volume keeps `node_modules` out of the working tree;
- the Docker socket and `TESTCONTAINERS_HOST_OVERRIDE` let the database tests start PostgreSQL from inside the container (Docker Desktop).

```sh
docker run --rm -v "$PWD:/app" -v cocos-node-modules:/app/node_modules -w /app node:24.23.0-alpine3.25 npm ci
docker run --rm -v "$PWD:/app" -v cocos-node-modules:/app/node_modules -w /app \
  -v /var/run/docker.sock:/var/run/docker.sock -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal \
  node:24.23.0-alpine3.25 npm run verify
```

The first database test run pulls the `postgres:18.7-trixie` image, with no progress output.

## Stack

| Concern | Choice |
|---|---|
| Runtime and language | Node.js 24 LTS, TypeScript 6 in `strict` mode (ESM, `NodeNext`); `tsx` in development, compiled JavaScript in production |
| HTTP | Express 5, zod 4 for input validation, Problem Details for errors |
| Data access | PostgreSQL 18 through `pg` and Drizzle ORM 0.45; migrations with Drizzle Kit 0.31 |
| Logging | pino, structured JSON |
| Tests | Vitest, Supertest, Testcontainers (real PostgreSQL 18) |
| Quality | ESLint, including the layer import rules, and Prettier |
| Packaging | Docker multi-stage image, Docker Compose |

**Pinning:**
- Every npm dependency is pinned to an exact version in `package-lock.json` and installed with `npm ci`.
- The Docker base images are pinned to exact version tags: `node:24.23.0-alpine3.25` and `postgres:18.7-trixie`. A tag is not immutable: an upstream rebuild of the same versions can change its content.

**Verified environment** (final verification, 2026-12-10):

| Component | Version |
|---|---|
| Node.js | 24.23.0 (`node:24.23.0-alpine3.25`, Alpine 3.25.0) |
| npm | 11.21.3 |
| PostgreSQL | 18.7 (`postgres:18.7-trixie`, `18.7-1.pgdg13+5`), the same version as the provided Neon database |
| Docker Engine / Docker Compose | 29.7.2 / 5.4.0 (Docker Desktop) |

Step 1.4 was first verified on 2026-12-07 with PostgreSQL 17.12, and the move to PostgreSQL 18 on 2026-12-08.

## API

**Every endpoint:**
- Every response handled by Express carries `Cache-Control: no-store` and no `ETag`.
- Errors are `application/problem+json`, with a stable kebab-case `code`.
- An unexpected error is a generic `500 internal-error`, with no internal detail.

### `GET /users/{userId}/portfolio`

A user's portfolio: total account value, cash balance, reserved and available cash, and the positions held, each with quantity, market value and total return. The contract and the rules are in [docs/specs/portfolio/spec.md](docs/specs/portfolio/spec.md).

```sh
curl http://localhost:3000/users/7/portfolio
```

```json
{
  "userId": 7,
  "totalValue": 1100,
  "cashBalance": 500,
  "reservedCash": 0,
  "availableCash": 500,
  "positions": [
    {
      "instrumentId": 12,
      "ticker": "ABC",
      "name": "ABC S.A.",
      "quantity": 5,
      "marketValue": 600,
      "totalReturnPercent": 20
    }
  ],
  "partialValuation": false,
  "financialInconsistency": false
}
```

- Amounts are in ARS, exact to the cent. `totalReturnPercent` is a percentage (`20` means 20%), rounded once to 2 decimals.
- **Definitions:**
  - `totalValue` is the cash balance plus the market value of the positions (D4);
  - `availableCash` is net of the cash reserved by `NEW` buy orders (D3);
  - the total return is measured against the weighted average cost of the current position (D1, D2).
- `marketValue` and `totalReturnPercent` are `null` when the instrument has no latest price; `partialValuation` is then `true`.
- `financialInconsistency` is `true` when historical data leaves negative available cash or available shares.
- **`userId`:** an integer from 1 to 2147483647 in canonical form.
  - Otherwise: `400 validation-failed`.
  - An unknown user: `404 user-not-found`.
  - The query string is ignored.

The example's values are illustrative: they depend on the data in the database.

### `GET /instruments?query={text}`

Searches the instruments whose ticker or name contains the text. The contract and the rules are in [docs/specs/search-instruments/spec.md](docs/specs/search-instruments/spec.md).

```sh
curl 'http://localhost:3000/instruments?query=abc'
```

```json
{
  "instruments": [
    { "id": 12, "ticker": "ABC", "name": "ABC S.A.", "type": "ACCIONES" }
  ]
}
```

- **Matching:**
  - Letter case is ignored, including accented letters and `ñ`; accents are not (`compania` does not find `Compañía`).
  - `%`, `_` and `\` match literally.
- **Results:**
  - The cash instrument (`MONEDA`) is never returned.
  - Results are ordered by `id`, without pagination.
  - No match returns an empty list.
- **`query`:** required, a single value, without control characters, and at most 255 characters after trimming surrounding whitespace.
  - Otherwise: `400 validation-failed`.
  - Other query parameters are ignored.

The example's values are illustrative: they depend on the data in the database.

### `POST /users/{userId}/orders`

Submits a `BUY` or `SELL` order of type `MARKET` or `LIMIT`. The contract and the rules are in [docs/specs/submit-order/spec.md](docs/specs/submit-order/spec.md).

A `MARKET` buy of 10 shares:

```sh
curl -i -X POST http://localhost:3000/users/1/orders \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: 8e03978e-40d5-43e8-bc93-6894a57f9324' \
  -d '{"instrumentId": 47, "side": "BUY", "type": "MARKET", "quantity": 10}'
```

A `LIMIT` sell for an amount of 10000 ARS at 950.50:

```sh
curl -i -X POST http://localhost:3000/users/1/orders \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: 3b241101-e2bb-4255-8caf-4136c566a962' \
  -d '{"instrumentId": 47, "side": "SELL", "type": "LIMIT", "price": 950.50, "amount": 10000}'
```

`201 Created`:

```json
{
  "id": 12,
  "userId": 1,
  "instrumentId": 47,
  "side": "SELL",
  "type": "LIMIT",
  "status": "NEW",
  "quantity": 10,
  "price": 950.5,
  "datetime": "2026-12-09T15:04:05.123Z"
}
```

- **Size:** exactly one of `quantity` (whole shares, 1 to 2147483647) or `amount` (ARS, 0.01 to 99999999.99, at most 2 decimals).
  - An amount buys or sells floor(amount / price) shares at the execution price; never a fraction.
  - If that is 0 shares: `422 zero-quantity`. Above the maximum: `422 quantity-out-of-range`.
- **Price:**
  - `MARKET` orders carry no `price` and execute at the instrument's latest close (`422 price-unavailable` if there is none).
  - `LIMIT` orders require `price`, which is stored as the order's price.
- **Status:**
  - A `MARKET` order is `FILLED` or `REJECTED`.
  - A `LIMIT` order is `NEW` (it reserves cash for a `BUY`, shares for a `SELL`) or `REJECTED`.
  - `REJECTED` means not enough available cash (a `BUY` is judged on quantity × price) or available shares. It is still a `201`: the order is stored, with no financial effect.
- **`Idempotency-Key`:** required. 1 to 255 characters from `A`–`Z`, `a`–`z`, `0`–`9`, `-`, `.`, `_`, `~`, sent bare or quoted; a UUID is recommended. It is scoped per user, compared exactly, and never logged or returned.
  - **Same key, same content:** the replay. The original `201` body, with the original status and price, without evaluating the order again.
  - **Same key, different content:** `409 idempotency-key-reused`, with no effect. Content is the instrument, side, type, price and size, with its mode: `quantity` and `amount` are different content even if they give the same number of shares.
- **Errors** are Problem Details with a stable `code`:
  - `400 validation-failed`;
  - `404 user-not-found` or `instrument-not-found`;
  - `415 unsupported-media-type` (the body must be `application/json`);
  - `422` (`cash-instrument-not-tradable`, `price-unavailable`, `zero-quantity`, `quantity-out-of-range`).
- **`503 temporarily-unavailable`:** a database connection could not be obtained, or the user's lock could not be taken in time (`DB_LOCK_TIMEOUT_MS`), or a deadlock occurred. This attempt persisted nothing. There is no `Retry-After` header.
- **`500 internal-error`:** makes no claim about persistence. The order may or may not have been stored, for example if the connection dropped while committing.
- **Retrying safely:** after a `503`, a `500` or no response, retry with **the same key and the same body**.
  - If the order was stored, the retry returns it (replay); if not, it is evaluated now. It never creates a second order.
  - To submit a new order, use a new key.

The examples' values are illustrative: they depend on the data in the database.

### `POST /users/{userId}/orders/{orderId}/cancel`

An extension of the challenge (D12). Cancels a `NEW` order of the user. The contract and the rules are in [docs/specs/cancel-order/spec.md](docs/specs/cancel-order/spec.md).

```sh
curl -i -X POST http://localhost:3000/users/1/orders/12/cancel
```

`200 OK`, with the cancelled order:

```json
{
  "id": 12,
  "userId": 1,
  "instrumentId": 47,
  "side": "BUY",
  "type": "LIMIT",
  "status": "CANCELLED",
  "quantity": 10,
  "price": 900.5,
  "datetime": "2026-12-09T15:04:05.123Z"
}
```

- **Effect:** only the status changes, to `CANCELLED`.
  - Every other attribute is as stored; `datetime` is the creation time, in ISO 8601 UTC, to the millisecond.
  - The order's reservation is released: cash for a `BUY`, shares for a `SELL`. The cash balance and the holdings do not change, and the next portfolio read reflects the release.
- **No body:** a request with `Content-Length` greater than 0, even `{}`, or with `Transfer-Encoding`, is `400 validation-failed` on `body`.
  - No body, or `Content-Length: 0`, is accepted.
  - The query string and `Idempotency-Key` are ignored.
- **Ownership:** an order of another user is answered as an unknown order. This is not authentication: any client can name any user.
- **Errors** are Problem Details with a stable `code`:
  - `400 validation-failed`;
  - `404 user-not-found` or `order-not-found`;
  - `409 order-already-cancelled` (already `CANCELLED`);
  - `409 order-not-cancellable` (`FILLED` or `REJECTED`).
- **`503 temporarily-unavailable`:** as for order submission. This attempt changed nothing, though an earlier attempt may have cancelled the order. There is no `Retry-After` header.
- **`500 internal-error`:** makes no claim: the cancellation may or may not have been committed.
- **Retrying safely:** after a `503`, a `500` or no response, send the same request again. A `200` or a `409 order-already-cancelled` both mean that the order is cancelled and its reservation was released once.
- **The original submission** of a cancelled order, replayed with its key and body, still returns its original `201` body, with status `NEW`.

The example's values are illustrative: they depend on the data in the database.

## Architecture and engineering decisions

Pragmatic hexagonal architecture ([docs/architecture.md](docs/architecture.md)):

| Layer | Directory | Responsibility |
|---|---|---|
| Domain | `src/domain` | Business rules as pure functions and small classes; no framework or persistence imports |
| Application | `src/application` | Use cases, and the ports they depend on |
| Infrastructure | `src/infrastructure` | Drizzle/PostgreSQL adapters, configuration, logging |
| HTTP | `src/http` | Express routes, zod validation, Problem Details |

Dependencies point inward, enforced by an ESLint import rule and a test that proves it. Dependency injection is manual, in `src/composition-root.ts`.

The significant decisions have their own ADR, with alternatives and trade-offs:

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-hexagonal-architecture-and-source-layout.md) | Layer-first hexagonal layout and dependency rule |
| [0002](docs/adr/0002-money-and-quantity-arithmetic.md) | Money as `bigint` cents and exact fractions; rounding only in responses |
| [0003](docs/adr/0003-persistence-and-migrations.md) | `database.sql` as the baseline, Drizzle migrations on top, the pre-initialized Neon database |
| [0004](docs/adr/0004-derived-account-state.md) | Account state always derived from `orders`; no stored balances or positions |
| [0005](docs/adr/0005-concurrency-control-and-transactions.md) | Per-user lock, transaction boundaries, lock timeouts and failure classification |
| [0006](docs/adr/0006-baseline-schema-changes.md) | Constraints and indexes added to the baseline schema, with their justification |
| [0007](docs/adr/0007-idempotency-storage.md) | Idempotency identities in their own table |
| [0008](docs/adr/0008-logging.md) | Structured logging without sensitive data |

## Financial consistency, concurrency and idempotency

The guarantees are stated in [docs/domain/invariants.md](docs/domain/invariants.md) and covered by tests against a real PostgreSQL.

- **Derived account state (ADR 0004).** Cash, holdings and reservations are always computed from the user's orders, in the order `datetime, id` (D35).
  - `FILLED` orders move cash and shares; `NEW` orders reserve them (D3).
  - Nothing is materialized, so nothing can drift.
- **Exact arithmetic (ADR 0002).** Money is never a floating-point number. Values are rounded once, half up, when the response is built (D16, D27).
- **No overspending or overselling, even under concurrency (D19, D25).**
  - Every submission and cancellation runs in one transaction that first locks the user's row (`SELECT … FOR UPDATE`), then reads the history, evaluates and writes (ADR 0005).
  - Operations of the same user are serialized; operations of different users are independent (D26).
- **Atomicity (D18).** An order and its effects are stored completely or not at all.
- **Idempotent submission (D17, D32, ADR 0007).** The `Idempotency-Key` identifies a submission per user, in the `order_submissions` table. A retry never creates a second order.
- **Consistent reads (D24).** A portfolio is read in one `REPEATABLE READ READ ONLY` transaction.
- **Financial rejection vs. technical failure (D36).** `REJECTED` is a financial outcome, stored with no effect. A technical failure is a `503` or `500` and is never stored as `REJECTED`.
- **Historical inconsistencies (D30, D31).** The seed contains inconsistent history (DB1). It is reported as it is, with `financialInconsistency`, never corrected silently.

## Database and migrations

`database/database.sql` is the baseline: it is never modified. On top of it, six Drizzle migrations, justified in [ADR 0006](docs/adr/0006-baseline-schema-changes.md):

| Migration | Change |
|---|---|
| `0000_baseline` | No DDL: records the baseline schema as the starting snapshot |
| `0001_orders_integrity` | `NOT NULL` and `CHECK` constraints on `orders`, and the index for reading a user's history |
| `0002_marketdata_integrity` | `NOT NULL`, and one price row per instrument and date |
| `0003_orders_price_not_nan` | Excludes `NaN` prices |
| `0004_orders_userid_id_key` | A `(userid, id)` key, referenced by the idempotency table |
| `0005_order_submissions` | The idempotency table (ADR 0007) |

- **Seed and schema inconsistencies:** recorded as `DB#` entries in [docs/assumptions.md](docs/assumptions.md), each with its own decision.
- **Verification:** the six migrations were verified on new local databases, on an updated local volume, and on the provided Neon database.

## Neon database

The PostgreSQL 18.7 database on Neon provided by the challenge was migrated on 2026-12-10, from the `database.sql` baseline to migration `0005`. The original data, sequences, privileges and ownership are unchanged, and `order_submissions` is empty. The evidence is in [docs/audits/neon-inspection.md](docs/audits/neon-inspection.md).

- **Connections:** two connection strings, kept only in `.env.neon`, which is never committed and is passed explicitly with `--env-file`.
  - `NEON_DATABASE_URL` is Neon's pooled connection, for the API.
  - `MIGRATION_DATABASE_URL` is a direct connection, for the migrator, backups and administrative inspections.
  - **TLS:** both strings carry `sslmode=verify-full&channel_binding=require`.
    - `pg` verifies the certificate and the host name, and does not use channel binding.
    - libpq tools (`psql`, `pg_dump`) honor it, with a CA bundle given to them separately.
    - Do not add `sslrootcert` to these strings: `pg` reads it as a file path (FV-02, [docs/audits/full-review.md](docs/audits/full-review.md)).
- **Image:** build it once, with an explicit name that does not depend on the repository's directory:

  ```sh
  docker build -t cocos-challenge-backend:local .
  ```

  - It is the image Compose builds for `api` and `migrate`: the same Dockerfile, its final stage, with no build arguments. Only the command differs.
  - The connection strings are resolved inside the container, so they never appear on the command line.
- **API against Neon:**

  ```sh
  docker run --rm -p 127.0.0.1:3000:3000 --env-file .env.neon cocos-challenge-backend:local \
    sh -c 'DATABASE_URL="$NEON_DATABASE_URL" exec node --enable-source-maps dist/main.js'
  ```

  - The local port must be free. If the Compose stack, or anything else, already uses port 3000, publish another one, for example `-p 127.0.0.1:3001:3000`.
  - **Order submission and cancellation then write to the Neon database.**
- **Migrator against Neon:** the database is already at `0005`, and the migrator applies only pending migrations.
  - Before any future migration, run the read-only inspection script (`scripts/db/inspect-existing-database.sql`, usage in its header) and take a backup (ADR 0003).
  - The migrator's command is always explicit, because the image's default command starts the API:

  ```sh
  docker run --rm --env-file .env.neon -e PGOPTIONS='-c lock_timeout=5s' cocos-challenge-backend:local \
    sh -c 'DATABASE_URL="$MIGRATION_DATABASE_URL" exec node --enable-source-maps dist/migrate.js'
  ```

  The commands as executed on 2026-12-10, with the image built by Compose, are recorded in the evidence record.
- **Before the migration:**
  - a read-only inspection;
  - a `pg_dump` backup, kept outside the repository;
  - rehearsals on disposable local copies: the migration, a failed migration, a DDL revert and a restore from the backup.

  No recovery was run against Neon.
- **Verified against Neon:**
  - Portfolio and Search, read-only, through the pooled connection: 10 checks passed;
  - no order was submitted or cancelled on Neon.

  The four endpoints, writes included, were verified on a restored and migrated local copy of Neon (15 checks).

## Testing and verification

```sh
npm run verify     # typecheck, lint, format check, all tests, build
```

| Layer | Directory | Files | Database |
|---|---|---|---|
| Unit | `test/unit` | 40 | None; no Docker needed |
| Integration | `test/integration` | 10 | Real PostgreSQL 18 through Testcontainers |
| Functional | `test/functional` | 23 | HTTP through Supertest, against a real PostgreSQL 18 |

- **The functional test the challenge requires** covers order submission, in `test/functional/orders/submit-order-*.test.ts`: the contract, the computed values, idempotency, concurrency, failures, logging and the effect on the portfolio.
- Test names reference the acceptance criteria (`AC-*`) of [docs/requirements.md](docs/requirements.md).
- Database tests create their own data and never depend on the seed.

**Verified results** of the delivery candidate `6054b24`, on 2026-12-10, from a clean clone of the repository ([docs/audits/final-verification.md](docs/audits/final-verification.md)):
- **Tests:** `npm run verify` passed. 1459 tests passed in 73 files, none failed or skipped. The format check covers the files Prettier checks; Markdown is formatted by hand and excluded.
- **Dependencies:** `npm audit --omit=dev` found 0 vulnerabilities in production dependencies. 11 moderate advisories, in development dependencies only, are accepted ([docs/architecture.md](docs/architecture.md), section 14).
- **Docker:** the images were built with no application cache, and the six migrations were applied on a new database.
- **Production image:** it runs as a non-root user, with source maps, and without development dependencies.
- **Postman:** two runs of the whole collection with the Collection Runner. Each run had 31 requests and 96 tests passed, so 192 of 192 tests passed, none failed.

The commits after `6054b24` change documentation only, so these results apply to them.

## Postman collection

The [`postman/`](postman/) directory has a Postman collection, with one folder per endpoint, and a `Local` environment.

1. Start the API (`docker compose up --build`).
2. In Postman, import `postman/Cocos Challenge.postman_collection.json` and `postman/Local.postman_environment.json`.
3. Select the `Local` environment, then send a request or run the collection.

| Variable | Default | Meaning |
|---|---|---|
| `baseUrl` | `http://localhost:3000` | The API. Change it if `API_PORT` is set |
| `existingUserId` | `1` | A user of the seed in `database/database.sql` |
| `nonExistingUserId` | `999999` | A valid identifier with no user |
| `matchingSearchText` | `ar` | ASCII text found in at least one instrument of the seed other than the cash instrument |
| `nonMatchingSearchText` | `zzzzzz` | Text found in no instrument |
| `tradableInstrumentId` | `47` | An instrument of the seed with a latest price, held by `existingUserId` |
| `cashInstrumentId` | `66` | The cash instrument of the seed (type `MONEDA`) |
| `nonExistingInstrumentId` | `999999` | A valid identifier with no instrument |
| `otherExistingUserId` | `2` | A user of the seed other than `existingUserId` |
| `nonExistingOrderId` | `999999` | A valid identifier with no order |

**What the tests check:**
- status codes, response structure, Problem Details and `Cache-Control: no-store`;
- the search rules: no cash instrument, `id` order, and the text in each result's ticker or name, checked only for ASCII text;
- no financial value that depends on the data in the database: balances, market prices, or statuses that depend on them.

**The order folders change data. Run the collection against a local database only, and check that `baseUrl` points at the intended API.**
- **Submit Order:** every run stores four orders and their identities for `existingUserId`, and changes that user's portfolio.
  - Its order tests check the response contract, the request echoed, a status compatible with the type, the quantity given or computed from the amount, and the limit price.
  - An order may be `REJECTED` once the user's balances run low; that is an outcome, not a failure.
  - Only the replay and the conflict reuse the key of "MARKET BUY by quantity", which must run first.
- **Cancel Order:** every run creates two orders for `existingUserId`: a `NEW` `LIMIT` BUY of 1 at 0.01, which the folder then cancels, and a `MARKET` BUY of 1, `FILLED` or `REJECTED`.
  - Run it in order: the cancellations use the orders that the folder itself creates, never a fixed id.
  - **Its tests check:**
    - the cancelled order against the order as created;
    - a repeated cancellation, an order that is not `NEW`, an unknown order and an order of another user;
    - a request with a body and an invalid `orderId`;
    - the replay of the original submission after the cancellation.
- Every order gets a new `Idempotency-Key`, so the collection can run again without conflicts.

**How it was verified:** manually in Postman, not with Newman, against a disposable Docker Compose stack seeded from `database/database.sql` and migrated to the latest migration.
- **Final verification, 2026-12-10:** 31 requests and 96 tests per run (Portfolio 13, Search 14, Submit Order 41, Cancel Order 28). Two runs, 192 of 192 tests passed. The effects on the database were checked afterwards ([docs/audits/final-verification.md](docs/audits/final-verification.md)).
- **Earlier runs, as each folder was added:**
  - 2026-12-08: the Portfolio folder, 12 tests;
  - 2026-12-09: the whole collection, 25 tests;
  - 2026-12-10, after Submit Order: the whole collection, 65 tests per run, twice;
  - 2026-12-10, after Cancel Order: the whole collection, 92 tests per run, twice.

## Configuration

Environment variables, validated at startup. `.env.example` lists them with local defaults.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | none (required) | PostgreSQL connection string (`postgres://` or `postgresql://`) |
| `PORT` | `3000` | HTTP port |
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `DB_POOL_MAX` | `10` | Maximum connections in the pool |
| `DB_LOCK_TIMEOUT_MS` | `5000` | Longest wait for a user's lock in an order transaction, in ms; beyond it, `503` |
| `DB_CONNECTION_TIMEOUT_MS` | `5000` | Longest wait for a pooled connection, in ms; beyond it, `503` (instrument search: `500`) |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `10000` | The server ends a session left idle inside a transaction after this many ms, releasing its locks. No effect on Neon (N4) |
| `LOG_LEVEL` | `info` | pino log level |

The three timeouts accept 1 to 2147483647 ms.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Runs the API from source with `tsx`, in watch mode |
| `npm run build` / `npm start` | Compiles to `dist/` / runs the compiled API |
| `npm run typecheck` | Type-checks sources and tests |
| `npm run lint` | ESLint, including the layer import rules |
| `npm run format` / `npm run format:check` | Prettier |
| `npm test` | All tests: unit, integration and functional |
| `npm run test:unit` | Unit tests only; no Docker needed |
| `npm run test:integration` / `npm run test:functional` | Database and HTTP tests (Docker needed) |
| `npm run db:generate` | Generates a migration from the Drizzle schema |
| `npm run db:migrate` | Applies pending migrations to `DATABASE_URL` |
| `npm run verify` | Type-check, lint, format check, all tests and build |

One test file, or one test: `npx vitest run <file> -t "<test name>"`. The database tests start one PostgreSQL 18 container per test project and run their files serially.

## Known limitations

Accepted, with the reasons in the linked records:
- **No authentication:** any client can name any user (D46, [docs/assumptions.md](docs/assumptions.md)).
- **Instrument search with no database connection available:** answers `500`, not `503` ([ADR 0005](docs/adr/0005-concurrency-control-and-transactions.md), section 5).
- **No `statement_timeout`:** lock waits and idle transactions are bounded; a slow statement that waits on no lock is not ([docs/architecture.md](docs/architecture.md), section 14).
- **`marketdata.close` has no `CHECK` constraint:** an invalid stored close answers `500`, and a NULL, zero or negative one means no price (PF-01, [docs/audits/portfolio-review.md](docs/audits/portfolio-review.md)).
- **Compose uses the PostgreSQL superuser:** the recommended minimum privileges are in SEC-02 ([docs/audits/foundation-review.md](docs/audits/foundation-review.md)).
- **No health endpoint:** Compose starts the API after the database is healthy and the migrations succeed (OPS-03, same record).
- **Cancellation `datetime`:** millisecond resolution, while PostgreSQL stores microseconds (CN-01, [cancel-order spec](docs/specs/cancel-order/spec.md), section 4).
- **`Cache-Control: no-store`** covers every response handled by Express. Requests that Node's HTTP parser refuses before Express get its own `400` ([hardening plan](docs/specs/hardening/plan.md), section 9, H1).
- **Errors after the response headers were sent** would be written to stderr by Express's default handler, bypassing the structured logger and its serializer. No route reaches that path today (FV-03, [docs/audits/full-review.md](docs/audits/full-review.md)).
- **Dependencies:** 11 moderate advisories in development dependencies only, and type declarations in the production image, with no executable code ([docs/architecture.md](docs/architecture.md), section 14).
- **Idle transactions on Neon:** Neon ignores the API's `idle_in_transaction_session_timeout`, so `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` has no effect there, and Neon's 5 minutes apply (N4, [docs/audits/neon-inspection.md](docs/audits/neon-inspection.md)).

## Documentation

- [Challenge statement](docs/challenge.md)
- [Requirements](docs/requirements.md) and [decisions and assumptions](docs/assumptions.md)
- [Financial invariants](docs/domain/invariants.md)
- [Architecture](docs/architecture.md) and [ADRs](docs/adr/)
- Feature specifications and plans: [portfolio](docs/specs/portfolio/), [search instruments](docs/specs/search-instruments/), [submit order](docs/specs/submit-order/) (with its [implementation record](docs/specs/submit-order/implementation.md)), [cancel order](docs/specs/cancel-order/), [hardening and delivery](docs/specs/hardening/plan.md)
- [Technical reviews](docs/audits/), including the [final review](docs/audits/full-review.md) and the [final verification](docs/audits/final-verification.md)
