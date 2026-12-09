# Cocos Challenge — Backend

REST API for the Cocos backend challenge: portfolio, asset search, and order submission and cancellation.

> **Status:** in development. The portfolio and asset search endpoints are available; orders are not implemented yet. Errors use the [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) Problem Details format.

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

Any npm script can run in a `node:24-alpine` container. A named volume keeps `node_modules` out of the working tree. The Docker socket and `TESTCONTAINERS_HOST_OVERRIDE` let the database tests start PostgreSQL from inside the container (Docker Desktop):

```sh
docker run --rm -v "$PWD:/app" -v cocos-node-modules:/app/node_modules -w /app node:24-alpine npm ci
docker run --rm -v "$PWD:/app" -v cocos-node-modules:/app/node_modules -w /app \
  -v /var/run/docker.sock:/var/run/docker.sock -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal \
  node:24-alpine npm run verify
```

The first database test run pulls the `postgres:18` image, with no progress output.

## Verified environment

Step 1.4 was verified on 2026-12-07 with:

| Component | Version |
|---|---|
| Node.js | 24.23.0 (`node:24-alpine`, Alpine 3.25.0) |
| npm | 11.21.3 |
| PostgreSQL | 17.12 (`postgres:17`) |
| Docker Engine / Docker Compose | 29.7.2 / 5.4.0 (Docker Desktop) |

The move to PostgreSQL 18 was verified on 2026-12-08 with PostgreSQL **18.7** (`postgres:18`, `18.7-1.pgdg13+5`), the same minor version as the provided Neon database. Node.js, npm, Alpine and Docker were the versions above.

The `node:24-alpine` and `postgres:18` tags follow the latest minor release of each major version. The npm packages are pinned exactly in `package-lock.json`.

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

The tests check status codes, response structure and Problem Details. They assert no financial values, which depend on the data in the database. The search tests also check the search rules: no cash instrument, `id` order, and the text in each result's ticker or name, checked only for ASCII text.

The collection was verified manually in Postman, not with Newman, using the `Local` environment against the local API seeded with `database/database.sql`:
- 2026-12-08, the Portfolio folder: 4 requests, 12 tests passed.
- 2026-12-09, the whole collection with the Collection Runner: 8 requests, 25 tests passed (Portfolio 12, Search 13), none failed or skipped.

## Configuration

Environment variables, validated at startup. `.env.example` lists them with local defaults.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | none (required) | PostgreSQL connection string (`postgres://` or `postgresql://`) |
| `PORT` | `3000` | HTTP port |
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `DB_POOL_MAX` | `10` | Maximum connections in the pool |
| `DB_LOCK_TIMEOUT_MS` | `5000` | Lock timeout of financial transactions |
| `LOG_LEVEL` | `info` | pino log level |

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

## Documentation

- [Challenge statement](docs/challenge.md)
- [Requirements](docs/requirements.md) and [decisions and assumptions](docs/assumptions.md)
- [Financial invariants](docs/domain/invariants.md)
- [Architecture](docs/architecture.md) and [ADRs](docs/adr/)
