# Cocos Challenge — Backend

REST API for the Cocos backend challenge: portfolio, asset search, and order submission and cancellation.

> **Status:** Phases 1 and 2 completed: the portfolio, asset search, order submission and order cancellation endpoints are implemented and verified. Phase 3 (Hardening & Delivery) is in progress: the hardening, the Neon migration and the final engineering review are completed; the final verification and the delivery are pending. Errors use the [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) Problem Details format.

## Prerequisites

- Node.js 24 LTS and npm.
- Docker with Docker Compose. Needed for the local database and for the integration and functional tests, which start PostgreSQL 18 with Testcontainers.

## Run with Docker Compose

```sh
docker compose up --build
```

Compose starts three services:

1. `db`: PostgreSQL 18. On an empty volume it runs `database/database.sql`, which creates the baseline schema and its seed.
2. `migrate`: applies the Drizzle migrations in `database/migrations`, then exits.
3. `api`: starts once the migrations succeed, on `http://localhost:3000`.

Both ports are published on `127.0.0.1` only. To change them, set `API_PORT` or `DB_PORT`. To start again from an empty database, run `docker compose down -v`.

On an existing volume, `database.sql` does not run again: `migrate` applies only the pending migrations. The repository has six migrations, `0000` to `0005`. Verified on 2026-12-10 by updating a volume from migration `0002` to `0005`, with its data unchanged ([hardening plan](docs/specs/hardening/plan.md), section 9, 3.2b).

The database is stored in the `postgres-data` volume. Before the move to PostgreSQL 18, the volume was `db-data`, holding PostgreSQL 17 data. Compose no longer uses it and never deletes it, not even with `down -v`. If you have it and no longer need it, remove it yourself with `docker volume rm cocos-challenge-backend_db-data`.

## Run locally

```sh
npm ci
cp .env.example .env
docker compose up -d db      # database only
npm run db:migrate
npm run dev                  # watch mode
```

## Run the scripts without Node on the host

Any npm script can run in a `node:24.23.0-alpine3.25` container. A named volume keeps `node_modules` out of the working tree. The Docker socket and `TESTCONTAINERS_HOST_OVERRIDE` let the database tests start PostgreSQL from inside the container (Docker Desktop):

```sh
docker run --rm -v "$PWD:/app" -v cocos-node-modules:/app/node_modules -w /app node:24.23.0-alpine3.25 npm ci
docker run --rm -v "$PWD:/app" -v cocos-node-modules:/app/node_modules -w /app \
  -v /var/run/docker.sock:/var/run/docker.sock -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal \
  node:24.23.0-alpine3.25 npm run verify
```

The first database test run pulls the `postgres:18.7-trixie` image, with no progress output.

## Verified environment

Step 1.4 was verified on 2026-12-07 with:

| Component | Version |
|---|---|
| Node.js | 24.23.0 (`node:24-alpine`, Alpine 3.25.0) |
| npm | 11.21.3 |
| PostgreSQL | 17.12 (`postgres:17`) |
| Docker Engine / Docker Compose | 29.7.2 / 5.4.0 (Docker Desktop) |

The move to PostgreSQL 18 was verified on 2026-12-08 with PostgreSQL **18.7** (`postgres:18`, `18.7-1.pgdg13+5`), the same minor version as the provided Neon database. Node.js, npm, Alpine and Docker were the versions above.

The Docker base images are pinned to exact version tags: `node:24.23.0-alpine3.25` (Node.js 24.23.0 on Alpine 3.25) and `postgres:18.7-trixie` (PostgreSQL 18.7 on Debian 13), the versions listed above. A tag is not immutable: an upstream rebuild of the same versions can change its content. The npm packages are pinned exactly in `package-lock.json`.

## API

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
- `marketValue` and `totalReturnPercent` are `null` when the instrument has no latest price; `partialValuation` is then `true`.
- `financialInconsistency` is `true` when historical data leaves negative available cash or available shares.
- `userId` must be an integer from 1 to 2147483647 in canonical form. Otherwise: `400 validation-failed`. An unknown user: `404 user-not-found`. The query string is ignored.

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

- Letter case is ignored, including accented letters and `ñ`; accents are not (`compania` does not find `Compañía`).
- `%`, `_` and `\` match literally. The cash instrument (`MONEDA`) is never returned. Results are ordered by `id`, without pagination; no match returns an empty list.
- `query` is required, a single value, without control characters, and at most 255 characters after trimming surrounding whitespace. Otherwise: `400 validation-failed`. Other query parameters are ignored.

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

- **Size:** exactly one of `quantity` (whole shares, 1 to 2147483647) or `amount` (ARS, 0.01 to 99999999.99, at most 2 decimals). An amount buys or sells floor(amount / price) shares at the execution price; never a fraction. If that is 0 shares: `422 zero-quantity`; above the maximum: `422 quantity-out-of-range`.
- **Price:** `MARKET` orders carry no `price` and execute at the instrument's latest close (`422 price-unavailable` if there is none). `LIMIT` orders require `price`, which is stored as the order's price.
- **Status:** a `MARKET` order is `FILLED` or `REJECTED`; a `LIMIT` order is `NEW` (it reserves cash for a `BUY`, shares for a `SELL`) or `REJECTED`. `REJECTED` means not enough available cash (a `BUY` is judged on quantity × price) or available shares. It is still a `201`: the order is stored, with no financial effect.
- **`Idempotency-Key`:** required. 1 to 255 characters from `A`–`Z`, `a`–`z`, `0`–`9`, `-`, `.`, `_`, `~`, sent bare or quoted; a UUID is recommended. It is scoped per user, compared exactly, and never logged or returned.
  - **Same key, same content:** the replay. The original `201` body, with the original status and price, without evaluating the order again.
  - **Same key, different content:** `409 idempotency-key-reused`, with no effect. Content is the instrument, side, type, price and size, with its mode: `quantity` and `amount` are different content even if they give the same number of shares.
- **Errors** are Problem Details with a stable `code`: `400 validation-failed`, `404 user-not-found` or `instrument-not-found`, `415 unsupported-media-type` (the body must be `application/json`), and `422` (`cash-instrument-not-tradable`, `price-unavailable`, `zero-quantity`, `quantity-out-of-range`).
- **`503 temporarily-unavailable`:** a database connection could not be obtained, or the user's lock could not be taken in time (`DB_LOCK_TIMEOUT_MS`) or a deadlock occurred. This attempt persisted nothing. There is no `Retry-After` header.
- **`500 internal-error`:** makes no claim about persistence. The order may or may not have been stored, for example if the connection dropped while committing.
- **Retrying safely:** after a `503`, a `500` or no response, retry with **the same key and the same body**. If the order was stored, the retry returns it (replay); if not, it is evaluated now. It never creates a second order. To submit a new order, use a new key.

The examples' values are illustrative: they depend on the data in the database.

### `POST /users/{userId}/orders/{orderId}/cancel`

Cancels a `NEW` order of the user. The contract and the rules are in [docs/specs/cancel-order/spec.md](docs/specs/cancel-order/spec.md).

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

- **Effect:** only the status changes, to `CANCELLED`. Every other attribute is as stored; `datetime` is the creation time, in ISO 8601 UTC, to the millisecond. The order's reservation is released, cash for a `BUY` and shares for a `SELL`; the cash balance and the holdings do not change, and the next portfolio read reflects the release.
- **No body:** a request with `Content-Length` greater than 0, even `{}`, or with `Transfer-Encoding`, is `400 validation-failed` on `body`. No body, or `Content-Length: 0`, is accepted. The query string and `Idempotency-Key` are ignored.
- **Ownership:** an order of another user is answered as an unknown order. This is not authentication: any client can name any user.
- **Errors** are Problem Details with a stable `code`: `400 validation-failed`, `404 user-not-found` or `order-not-found`, `409 order-already-cancelled` (already `CANCELLED`) and `409 order-not-cancellable` (`FILLED` or `REJECTED`).
- **`503 temporarily-unavailable`:** as for order submission. This attempt changed nothing, though an earlier attempt may have cancelled the order. There is no `Retry-After` header.
- **`500 internal-error`:** makes no claim: the cancellation may or may not have been committed.
- **Retrying safely:** after a `503`, a `500` or no response, send the same request again. A `200` or a `409 order-already-cancelled` both mean that the order is cancelled and its reservation was released once.
- **The original submission** of a cancelled order, replayed with its key and body, still returns its original `201` body, with status `NEW`.

The example's values are illustrative: they depend on the data in the database.

## Postman collection

The [`postman/`](postman/) directory has a Postman collection for manual checks of the API, with one folder per implemented feature, and a `Local` environment.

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

The tests check status codes, response structure and Problem Details. They assert no financial values that depend on the data in the database: balances, market prices, or statuses that depend on them. The search tests also check the search rules: no cash instrument, `id` order, and the text in each result's ticker or name, checked only for ASCII text.

**The Submit Order folder changes data:** every run stores four orders and their identities for `existingUserId`, and changes that user's portfolio. Use it against a local database only.
- Its order tests check:
  - the response contract;
  - the request echoed;
  - a status compatible with the type: `FILLED` or `REJECTED` for `MARKET`, `NEW` or `REJECTED` for `LIMIT`;
  - the quantity given or computed from the amount;
  - the limit price.

  An order may be `REJECTED` once the user's balances run low; that is an outcome, not a failure.
- Every request gets a new `Idempotency-Key`, so the folder can run again without conflicts.
- Only the replay and the conflict reuse the key of "MARKET BUY by quantity", which must run first.

**The Cancel Order folder changes data too:** every run creates two orders for `existingUserId`, with their identities: a `NEW` `LIMIT` BUY of 1 at 0.01, which the folder then cancels, and a `MARKET` BUY of 1, `FILLED` or `REJECTED`.
- Run it in order: the cancellations use the orders that the folder itself creates, never a fixed id.
- Its tests check:
  - the cancelled order against the order as created: only the status changes;
  - a repeated cancellation, an order that is not `NEW`, an unknown order and an order of another user;
  - a request with a body and an invalid `orderId`;
  - the replay of the original submission after the cancellation, still `NEW`.
- Every order gets a new `Idempotency-Key`, so the folder can run again without conflicts.

The collection was verified manually in Postman, not with Newman, using the `Local` environment against the local API seeded with `database/database.sql`:
- 2026-12-08, the Portfolio folder: 4 requests, 12 tests passed.
- 2026-12-09, the whole collection with the Collection Runner: 8 requests, 25 tests passed (Portfolio 12, Search 13), none failed or skipped.
- 2026-12-10, the whole collection with the Collection Runner, twice in a row. Each run sent 21 requests and passed 65 tests (Portfolio 12, Search 13, Submit Order 40); none failed or skipped, and there were no errors. The second run confirmed that the folder runs again without idempotency conflicts. The API ran on a disposable Docker Compose stack with a new database seeded from `database/database.sql` and migrated to the latest migration; the stack was removed afterwards.
- 2026-12-10, after adding the Cancel Order folder: the whole collection with the Collection Runner, twice in a row. Each run covered the 31 requests of the collection and passed 92 tests (Portfolio 12, Search 13, Submit Order 40, Cancel Order 27); none failed or skipped, and there were no errors. The second run confirmed that the collection runs again without idempotency conflicts.
  - The API ran on a disposable Docker Compose stack with a new database seeded from `database/database.sql` and migrated through migration 0005.
  - Read-only queries afterwards found the expected 25 orders and 14 submission identities: the 11 orders of the seed with their original side, type and status, and 6 new orders per run plus 2 from a preliminary check. Each cancelled order is `CANCELLED` and its identity still records `NEW`. The second user of the seed has no orders or identities.
  - The stack was removed afterwards.

## Neon database

The PostgreSQL 18.7 database on Neon provided by the challenge was migrated on 2026-12-10, from the `database.sql` baseline to migration `0005`. The original data, sequences, privileges and ownership are unchanged, and `order_submissions` is empty. The evidence is in [docs/audits/neon-inspection.md](docs/audits/neon-inspection.md).

- **Connections:** two connection strings, kept only in `.env.neon`, which is never committed and is passed explicitly with `--env-file`.
  - `NEON_DATABASE_URL` is Neon's pooled connection, for the API.
  - `MIGRATION_DATABASE_URL` is a direct connection, for the migrator, backups and administrative inspections.
  - **TLS:** both strings carry `sslmode=verify-full&channel_binding=require`. `pg` verifies the certificate and the host name, and does not use channel binding; libpq tools (`psql`, `pg_dump`) honor it, with a CA bundle given to them separately. Do not add `sslrootcert` to these strings: `pg` reads it as a file path (FV-02, [docs/audits/full-review.md](docs/audits/full-review.md)).
- **API against Neon:** build the image with `docker compose build api`, then run it with the pooled connection, resolved inside the container so that it never appears on the command line:

  ```sh
  docker run --rm -p 127.0.0.1:3000:3000 --env-file .env.neon cocos-challenge-backend-api:latest \
    sh -c 'DATABASE_URL="$NEON_DATABASE_URL" exec node --enable-source-maps dist/main.js'
  ```

  The local port must be free. If the Compose stack, or anything else, already uses port 3000, publish another one, for example `-p 127.0.0.1:3001:3000`. Order submission and cancellation then write to the Neon database.
- **Migrator:** run outside Compose with its explicit command, `node --enable-source-maps dist/migrate.js`, and with `PGOPTIONS='-c lock_timeout=5s'`. The full command is in the evidence record.
- **Before the migration:**
  - a read-only inspection;
  - a `pg_dump` backup, kept outside the repository;
  - rehearsals on disposable local copies: the migration, a failed migration, a DDL revert and a restore from the backup.

  No recovery was run against Neon.
- **Verified against Neon:**
  - Portfolio and Search, read-only, through the pooled connection: 10 checks passed;
  - no order was submitted or cancelled on Neon.

  The four endpoints, writes included, were verified on a restored and migrated local copy of Neon (15 checks).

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
- **Dependencies:** 11 moderate advisories in development dependencies only, and type declarations in the production image, with no executable code ([docs/architecture.md](docs/architecture.md), section 14).
- **Idle transactions on Neon:** Neon ignores the API's `idle_in_transaction_session_timeout`, so `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` has no effect there, and Neon's 5 minutes apply (N4, [docs/audits/neon-inspection.md](docs/audits/neon-inspection.md)).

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

## Documentation

- [Challenge statement](docs/challenge.md)
- [Requirements](docs/requirements.md) and [decisions and assumptions](docs/assumptions.md)
- [Financial invariants](docs/domain/invariants.md)
- [Architecture](docs/architecture.md) and [ADRs](docs/adr/)
- Feature specifications and plans: [portfolio](docs/specs/portfolio/), [search instruments](docs/specs/search-instruments/), [submit order](docs/specs/submit-order/) (with its [implementation record](docs/specs/submit-order/implementation.md)), [cancel order](docs/specs/cancel-order/)
- [Technical reviews](docs/audits/)
