# Portfolio — Technical plan

- **Status:** Approved (2026-12-08), including T1–T9 and the precisions on transaction binding, queries, units, transactional tests, Foundation findings and commits. Implemented in commits 1 to 4 (`dfe3607`, `d37f45b`, `09534b5`, `09ebbfd`); Verify completed ([portfolio-review.md](../../audits/portfolio-review.md)).
- **Baseline:** commit `1f7e2d6`; [spec.md](spec.md) (Approved).
- **Scope:** how the approved specification is built. Rules are referenced by id (`D#`, `A#`, `INV-*`, `AC-PF-*`) and not restated.

## 1. Summary

`GET /users/{userId}/portfolio` validates the id, then calls the `GetPortfolio` use case. The use case reads everything it needs inside one `REPEATABLE READ READ ONLY` transaction (ADR 0005 §4), through repository ports bound to that transaction. The account state is derived from the orders by pure domain functions (ADR 0004), valued with exact arithmetic (ADR 0002), and turned into JSON by a presenter that rounds once and applies the JSON number check (ADR 0002, implementation note).

No new dependency, no migration, no schema change.

## 2. Technical decisions

Each decision lists the alternatives and a recommendation. Each recommendation was approved with the plan (2026-12-08). None of them changes a functional decision of the spec.

### T1. How the use case reads inside one snapshot

| Option | Advantages | Costs |
|---|---|---|
| **A. A `ReadTransactionRunner` port.** `runReadOnly(work)` opens the transaction and passes `work` the repository ports bound to it. | Mirrors `TransactionRunner.runForUser` (ADR 0005 §1), so the same repository classes serve both. The use case decides what to read and in what order; the infrastructure decides how the snapshot is made. Fakes are trivial. | One more port. |
| B. One `PortfolioDataSource.load(userId)` port that returns all the data | Smallest application code. | The choice of what to read (which instruments, which prices) moves into the adapter. Nothing in it is reusable by order submission. |
| C. An ambient transaction (`AsyncLocalStorage`) | Repositories need no binding. | Implicit: a query outside the context silently leaves the snapshot. Hard to test and to reason about. |

**Recommendation: A.**

**Binding rules (approved precision):**
- The repositories that portfolio uses are created **only** inside `runReadOnly`, bound to that transaction. No repository instance is bound to the general client, and nothing falls back to it: the composition root creates no repository.
- A repository is usable only while its transaction is open. The runner marks the binding closed when the transaction ends, whether it commits or fails. Any later call throws an error with a static message before running any query. A repository kept after the transaction ends therefore fails explicitly, never silently on a released connection.
- The ports expose only domain and application types (`Money`, `AccountOrder`, `Instrument`, `number`, `boolean`). No Drizzle, `pg` or SQL type appears in `src/application`, and the existing lint rules already forbid importing them there (ADR 0001).

### T2. The order shape the domain derives from

| Option | Advantages | Costs |
|---|---|---|
| **A. A minimal read shape `AccountOrder`** (`instrumentId`, `side`, `status`, `size`, `price`), declared next to `deriveAccountState` | Only what the derivation needs. The future `Order` entity can satisfy it structurally, so nothing is rewritten later. | Two types for orders once `Order` exists. |
| B. The full `Order` entity class now (architecture §3) | One type from the start. | Its behavior (`cancel()`, creation invariants) belongs to features not planned yet: speculative now. |

**Recommendation: A.** The `Order` entity is created by the order-submission plan.

### T3. Quantities

ADR 0002 lists a `Quantity` class for positive integers. Holdings and reserved shares can be negative or zero (D31, D37), so they are not a `Quantity`. **Recommendation:** in this feature, sizes, holdings and reserved shares are `bigint`. The mapper checks that a stored size is a positive integer. `Quantity` is created when order submission validates input quantities. ADR 0002 already requires implementing only the operations the domain needs.

### T4. Where the JSON number check lives

| Option | Advantages | Costs |
|---|---|---|
| **A. In the HTTP presenter layer** (`src/http/presenters/json-number.ts`) | It is a serialization concern; the domain stays free of output formats. ADR 0002 already assigns it to "the presenter". | None relevant. |
| B. In `domain/shared` (`Money.toJsonNumber()`) | Next to the arithmetic. | Mixes an output format into the domain. |

**Recommendation: A.** `roundHalfUp` stays in `domain/shared` (ADR 0002), applied only by presenters.

### T5. Queries

| Option | Advantages | Costs |
|---|---|---|
| **A. Four short queries in the snapshot**: user existence, the user's orders, the held instruments, their latest closes | Each repository method is reusable by order submission (instrument by id, latest price). Every query is designed to benefit from an existing index. | Four round trips plus `BEGIN` and `COMMIT`. |
| B. Instruments and latest prices in one `LEFT JOIN LATERAL` | One round trip less. | A portfolio-specific query that order submission cannot reuse. |
| C. Everything in one SQL statement | One round trip. | Business rules move into SQL (ADR 0004 rejected this). |

**Recommendation: A.** The round trips are negligible next to the O(n) fold (ADR 0004).

Within A, the orders query loads **all** the user's orders, not only `FILLED` and `NEW`. Filtering in SQL would move part of A6 into the query. The cost is transferring `REJECTED` and `CANCELLED` rows. Revisit only with measurements (ADR 0004).

**Query rules (approved precision):**
- **No N+1.** A read runs at most four queries, whatever the number of orders, instruments or positions. Instruments and latest closes are fetched for all the needed ids in one query each (`IN (…)`), never per instrument.
- **No empty queries.** The use case skips the instrument lookup when no instrument has a holding > 0, and skips the price lookup when no instrument is listed. As defense in depth, both repository methods return an empty result for an empty id list without querying.
- **Indexes are not guaranteed.** The queries are written so that PostgreSQL *can* use the existing indexes (section 7). Whether it does, and whether it avoids a sort, is the planner's decision, which depends on statistics and data volume. Nothing in this plan relies on a particular execution plan.
- **No new index or optimization** without measurements that justify it (ADR 0004, ADR 0006).

### T6. Latest-price query and where D38 applies

- **Query:** `SELECT DISTINCT ON (instrumentid) instrumentid, close FROM marketdata WHERE instrumentid IN (…) ORDER BY instrumentid, date DESC` (Drizzle `selectDistinctOn`). The index of `UNIQUE (instrumentid, date)` can serve it; whether it does is the planner's decision. The uniqueness is what matters for correctness: it makes "the most recent row" unambiguous (A1, ADR 0006).
  - Alternatives: `ROW_NUMBER()` over a window (same result, more verbose), or a correlated `ORDER BY date DESC LIMIT 1` per instrument (one query per instrument).
  - **The query must not filter on `close`.** Filtering `close IS NOT NULL` or `close > 0` would fall back to an older row, which D33 and D38 forbid.
- **D38 is a domain rule**, not a query rule: the repository returns the raw `close` of the latest row (possibly `null`, zero or negative), and the domain function `latestPrice(close)` decides. Order submission reuses it for D10.

**Recommendation:** `DISTINCT ON`, with D38 in the domain.

### T7. Identifying the cash instrument

The cash instrument is the instrument whose `type` is `MONEDA` (requirements glossary; D39). The domain function `isCashInstrument(instrument)` compares the stored type with `MONEDA` exactly. No instrument id is hard-coded.

### T8. Query string and unknown input

The endpoint has no body and no query parameters. A query string is ignored and never logged (ADR 0008). Rejecting it would add a contract the spec does not define. This settles audit finding VAL-01 for this endpoint (section 11).

### T9. The error for an unrepresentable value

The presenter throws `UnrepresentableNumberError`, a plain `Error` subclass in `src/http/presenters/`, with a static message and no value in any property. It is not an `ApplicationError`, so the existing error handler answers the generic `500 internal-error` and logs it as unexpected, with its type and stack frames only (ADR 0008, allowlist serializer). No change to the error handler is needed.

## 3. Architecture and dependency direction

```
http (route, controller, schema, presenter)
  └─> application: GetPortfolio ──> ports: ReadTransactionRunner, UserRepository,
        │                            OrderRepository, InstrumentRepository, MarketDataRepository
        └─> domain: deriveAccountState, valuePortfolio, latestPrice, isCashInstrument,
                    Money, Fraction, roundHalfUp
infrastructure: DrizzleReadTransactionRunner, Drizzle*Repository ──> ports, domain
composition-root.ts: wires infrastructure → use case → router
```

- The domain imports nothing outside itself. The application imports the domain and its own ports. `http` imports the application and domain types, never infrastructure (ADR 0001, audit ARCH-01). The existing ESLint rules and `test/unit/architecture` enforce it; no rule changes are needed.

**Classes, functions and interfaces (ADR 0001):**

| Form | Used for | Why |
|---|---|---|
| Immutable classes | `Money`, `Fraction` | Values with invariants (canonical form, integer cents) that must hold for every instance; private constructors behind factories. |
| Pure functions | `deriveAccountState`, `detectFinancialInconsistency`, `valuePortfolio`, `latestPrice`, `isCashInstrument`, `roundHalfUp`, the parsers of order attributes | Calculations and rules: no state, deterministic (INV-P1), unit-testable without fakes. |
| Read-only types | `AccountOrder`, `AccountState`, `Instrument`, `Portfolio`, `Position` | Data that crosses layers; no behavior to protect. |
| Interfaces | The ports | Contracts the application depends on. |
| Classes | `GetPortfolio`, `DrizzleReadTransactionRunner`, the repositories | Hold their injected dependencies (constructor injection, ADR 0001). |
| Functions | Route, controller, schema, presenter | Input adapters (ADR 0001). |

## 4. Components and files

New files. The layout follows architecture §2; differences are listed in section 13.

**Domain (`src/domain`)**

| File | Contents |
|---|---|
| `shared/domain-error.ts` | `DomainError`: static messages, never values |
| `shared/fraction.ts` | `Fraction` (ADR 0002): canonical `bigint` numerator and denominator; `add`, `subtract`, `multiply`, `divide`, `compare`, `sign`; zero denominator throws `DomainError` |
| `shared/money.ts` | `Money` (ADR 0002): `bigint` cents; `fromCents`, `fromWholeUnits` (cash movements, A6), `parse` (decimal string, at most 2 decimals, no exponent, no sign other than a leading `-`), `add`, `subtract`, `multiply(bigint)`, `compare`, `isNegative`, `isPositive`, `toFraction` |
| `shared/rounding.ts` | `roundHalfUp(fraction, 2)`: the scaled integer (hundredths), ties away from zero (D27, D34), never a negative zero |
| `order/order-attributes.ts` | `OrderSide`, `OrderStatus` unions and their parsers (unknown values throw `DomainError`) |
| `instrument/instrument.ts` | `Instrument` type; `isCashInstrument` (T7) |
| `instrument/latest-price.ts` | `latestPrice(close)`: `null` for a NULL, zero or negative close (D33, D38) |
| `account/account-state.ts` | `AccountOrder`, `AccountState`, `deriveAccountState(orders)` (A6, D2, D3, D37): the fold of section 6 |
| `account/financial-consistency.ts` | `detectFinancialInconsistency(state)` (D31, D39) |
| `portfolio/value-portfolio.ts` | `Portfolio`, `Position`, `valuePortfolio(state, instruments, closes)` (D1, D4–D6, D38, D39, INV-P5, INV-P6) |

**Application (`src/application`)**

| File | Contents |
|---|---|
| `ports/user-repository.ts` | `exists(userId): Promise<boolean>` |
| `ports/order-repository.ts` | `findByUserInChronologicalOrder(userId): Promise<readonly AccountOrder[]>` (D35) |
| `ports/instrument-repository.ts` | `findByIds(ids): Promise<readonly Instrument[]>` |
| `ports/market-data-repository.ts` | `findLatestCloses(ids): Promise<ReadonlyMap<number, Money \| null>>`: the `close` of each instrument's latest row; instruments without rows are absent |
| `ports/read-transaction-runner.ts` | `ReadRepositories` (the four repositories) and `ReadTransactionRunner.runReadOnly<T>(work: (repositories) => Promise<T>): Promise<T>` (T1) |
| `use-cases/get-portfolio.ts` | `GetPortfolio.execute(userId): Promise<Portfolio>`; throws `NotFoundError('user-not-found', …)` |

**Infrastructure (`src/infrastructure/persistence`)**

| File | Contents |
|---|---|
| `drizzle-read-transaction-runner.ts` | `DrizzleReadTransactionRunner` (section 7) |
| `repositories/drizzle-user-repository.ts` | `SELECT id FROM users WHERE id = $1` (no personal columns are read) |
| `repositories/drizzle-order-repository.ts` | The user's orders by `datetime, id`; maps rows to `AccountOrder` |
| `repositories/drizzle-instrument-repository.ts` | Instruments by id |
| `repositories/drizzle-market-data-repository.ts` | Latest closes (T6) |
| `repositories/transaction-binding.ts` | `TransactionBinding`: the Drizzle transaction plus an open flag that the runner closes when the transaction ends (T1). Repositories accept only a binding, never the general client |

**HTTP (`src/http`)**

| File | Contents |
|---|---|
| `schemas/portfolio-schemas.ts` | zod schema of the path parameter (section 9) |
| `presenters/json-number.ts` | `decimalToJsonNumber(hundredths)` and `integerToJsonNumber(value)` (section 8); `UnrepresentableNumberError` (T9) |
| `presenters/portfolio-presenter.ts` | `presentPortfolio(userId, portfolio)`: the response body of spec section 4 |
| `controllers/portfolio-controller.ts` | Handler: `parseRequest` → `execute` → present → `res.json` |
| `routes/portfolio-routes.ts` | `portfolioRouter(getPortfolio)`: `GET /users/:userId/portfolio` |

**Composition root:** `buildApplication` creates `DrizzleReadTransactionRunner(database.db)`, then `GetPortfolio`, then `portfolioRouter`, and passes the router to `createApp`.

## 5. Use case flow

`GetPortfolio.execute(userId)`:

1. `runReadOnly(async (repositories) => …)`. Inside the snapshot, in this order:
   1. `users.exists(userId)`. If false, throw `NotFoundError('user-not-found', 'User not found')`; the message is static. This first query establishes the snapshot (spec section 6).
   2. `orders.findByUserInChronologicalOrder(userId)`.
   3. `deriveAccountState(orders)`. It runs inside the transaction because the next queries depend on its result.
   4. `instruments.findByIds(held)`, where `held` is the instruments with holding > 0. Skipped when empty.
   5. `marketData.findLatestCloses(listed)`, where `listed` is the held instruments that are not the cash instrument. Skipped when empty. The use case then gives every id in `listed` an explicit entry: the close the repository returned, kept as it is, or `null` when the repository returned none (an instrument without `marketdata` rows). Only the requested ids get an entry. The repository contract is unchanged: instruments without rows are still absent from its result.
   6. Return the state, instruments and closes: domain values only, no repository.
2. Outside the transaction, `valuePortfolio(state, instruments, closes)`, so the connection is not held during valuation.

At most four queries per read (T5).

A held instrument missing from `findByIds` cannot happen (foreign key `orders_instrumentid_fkey`). If it ever did, a `DomainError` would make the request fail with 500, never a silent omission.

## 6. Account state reconstruction

`deriveAccountState(orders)` folds the orders in the order received. The repository guarantees `datetime ASC, id ASC` (D35); the fold does not re-sort.

| Order | Effect |
|---|---|
| `FILLED` `CASH_IN` | Cash balance + size (whole pesos, A6) |
| `FILLED` `CASH_OUT` | Cash balance − size |
| `FILLED` BUY | Cash − size × price; holding + size; average cost per D2 while the holding was > 0, or the BUY's price when it turns the holding from ≤ 0 to > 0 (D37), or none if it stays ≤ 0 |
| `FILLED` SELL | Cash + size × price; holding − size; average cost unchanged, none once the holding is ≤ 0 (D2, D37) |
| `NEW` BUY | Reserved cash + size × price (D3) |
| `NEW` SELL | Reserved shares of the instrument + size (D3) |
| Any other combination | No effect (A6) |

- Applies to every instrument, including the cash instrument (D39).
- **State:** cash balance and reserved cash (`Money`); per instrument: holding and reserved shares (`bigint`), average cost (`Fraction` or none). Instruments appear only if an order touched their holding or reservations.
- **Valuation per listed position:** market value = `price.multiply(holding)` (`Money`, exact). Cost basis = average cost × holding (`Fraction`, > 0 by D37). Return = (market value − cost basis) / cost basis × 100 (`Fraction`, exact; D1, D28).
- `valuePortfolio` treats a listed position without an average cost as an invariant breach and throws `DomainError`. D37 makes it unreachable; the check keeps ADR 0002's premise explicit.
- **Internal contract of `closes` (implementation note, 2026-12-08).** `valuePortfolio` requires an explicit entry in `closes` for every listed position. `null` means no price (D6), and NULL, zero and negative closes keep meaning no price (D33, D38). A missing key means the price was never looked up, so it throws `DomainError('listed position has no price lookup')`. A divergence between the instruments the use case prices and those `valuePortfolio` lists therefore fails the request, instead of reporting a position as unpriced. The cash instrument and holdings ≤ 0 need no entry. No functional decision and no part of the HTTP contract changes.
- **Totals:** total value = cash balance + Σ the market values that exist (D4); available cash = cash balance − reserved cash (D3). `partialValuation` and `financialInconsistency` are computed independently (INV-P6).
- **Reuse:** `deriveAccountState`, `detectFinancialInconsistency`, `latestPrice` and the repositories are what order submission and cancellation need. Nothing specific to them is built now: no `evaluateOrder`, no `Order` entity, no write methods, no `TransactionRunner`.

**Units (approved precision).** One unit per kind of value, and a single conversion point:

| Value | Type | Unit |
|---|---|---|
| Cash balance, reserved cash, available cash, total value, market value | `Money` | Integer **cents** of ARS (`Money.cents`) |
| Order price, latest price | `Money` | Integer **cents** of ARS per share |
| Order size, holding, reserved shares | `bigint` | Shares; for `CASH_IN` and `CASH_OUT`, whole pesos (A6) |
| Average cost | `Fraction` | **ARS** per share (not cents) |
| Cost basis | `Fraction` | **ARS** |
| Return | `Fraction` | **Percentage points**: 20 means 20% |
| Rounded return, presented amounts | `bigint` | Hundredths: of a percentage point, and of ARS (that is, cents) |

- **Single conversion `Money` → `Fraction`:** `Money.toFraction()` returns cents / 100, that is ARS. It is the only place where a factor of 100 between cents and ARS appears. There is no `Fraction` → `Money` conversion: market values are computed directly in `Money`.
- **Cash movements:** `Money.fromWholeUnits(size)` converts whole pesos to cents. It is the only other conversion, and it is explicit.
- **The return's factor of 100** converts a ratio into percentage points. It is unrelated to cents: the ratio (market value − cost basis) / cost basis has no unit, because both terms are in ARS.
- **Unit tests pin each unit down,** with values where a factor of 100 would be visible:
  - `Money.parse('10.00').toFraction()` equals 10;
  - the average cost of a BUY of 1 @ 10.00 is 10, not 1000;
  - the return of AC-PF-02 is exactly 20, not 2000 or 0.2;
  - the market value of 5 @ 120.00 is 60000 cents.

## 7. Persistence and transaction

**`DrizzleReadTransactionRunner.runReadOnly(work)`:**
- `db.transaction(tx => …, { isolationLevel: 'repeatable read', accessMode: 'read only' })`. Drizzle 0.45 sends `begin isolation level repeatable read read only` (verified in the installed package).
- Inside the callback it creates a `TransactionBinding` for `tx`, builds the four repositories on it, and runs `work`. In a `finally`, it closes the binding before the transaction ends, so a repository that escapes `work` can no longer query (T1).
- Any exception rolls back and is rethrown unchanged; the connection returns to the pool.
- No user lock and no `lock_timeout`: the read never waits for the user row lock (spec section 6). A table-level exclusive lock, for example from a migration, can still block it, as the spec accepts.

**Repositories:**
- Drizzle query builder only, so every query is parameterized and no SQL is built from strings.
- `pool` is not used (audit PERS-03). `datetime` is used only in `ORDER BY`, never selected.
- **Mapping:**
  - `NUMERIC` strings go to `Money.parse`, never through `number` (ADR 0002);
  - `size` (`INT`) goes to `bigint` after checking it is a positive integer;
  - `side` and `status` go through the domain parsers. A value outside them, which the ADR 0006 constraints prevent, fails the request with 500.
- **No silent reinterpretation (approved precision).** Only the data anomalies that approved decisions cover are interpreted:
  - a negative holding (D5, D31, D37);
  - an excessive reservation (D31);
  - a NULL, zero or negative latest `close` (D33, D38);
  - historical BUY or SELL orders on the cash instrument (D39);
  - a NULL `ticker`, `name` or `type` (spec section 4; T7).

  Anything else fails the request with a generic 500 and is never clamped, defaulted or skipped. That includes a malformed `NUMERIC` string, a size that is not a positive integer, an order price ≤ 0, an unknown side or status, and a missing instrument. The ADR 0006 constraints already prevent the database cases; the checks make a violation visible instead of producing a figure.
- **Indexes the queries are written to benefit from** (the planner decides whether to use them, T5):
  - `users_pkey`;
  - `orders_userid_datetime_id_idx`, for the filter and the order;
  - `instruments_pkey`;
  - `marketdata_instrumentid_date_key`.
- **Pool:** one connection per read, for the duration of the snapshot. The pool timeouts are audit finding PERS-02 (section 11).

## 8. Arithmetic, rounding and JSON representability

- **Exact paths:** every amount is `Money` (integer cents) and every ratio is a `Fraction`; no `number` touches a monetary value (ADR 0002). The average cost is never rounded (D28, AC-PF-24). Units and conversions: section 6.
- **`Money.parse(text)`** accepts only a string matching `^-?(0|[1-9][0-9]*)(\.[0-9]{1,2})?$`, which covers PostgreSQL's `NUMERIC` output.
  - It rejects everything else, without converting through `number`: `NaN`, `Infinity`, `-Infinity`, the empty string, surrounding whitespace, a leading `+`, exponents, more than 2 decimals, `1.` and `.5`, and any non-string value.
  - A rejection throws `DomainError` with the static message `invalid decimal amount`. The rejected text appears in no message or property, so it can never reach a log.
- **Rounding:** only the return is rounded, once, by the presenter: `roundHalfUp(return, 2)` → hundredths (D27, D34). Monetary values are already exact in cents.
- **Formatting:** hundredths → canonical decimal string (no trailing fractional zeros, no exponent, `0` for zero, so never `-0`; D34, AC-PF-26).
- **JSON number check** (ADR 0002 implementation note), in `decimalToJsonNumber`. For canonical string `s` and its 2-decimal form `f`, with `n = Number(s)`:
  1. `JSON.stringify(n) === s`;
  2. `n.toFixed(2) === f`.

  If both hold, it returns `n`. Otherwise it throws `UnrepresentableNumberError`. `integerToJsonNumber` accepts only values within ±`Number.MAX_SAFE_INTEGER`.
- **All or nothing:** the presenter converts every field before anything is sent, so a failure produces the generic 500 and never a partial or rounded body (spec section 4).
- `userId`, `instrumentId` and `quantity` go through `integerToJsonNumber`. `ticker` and `name` are emitted as stored, `null` included.

## 9. Validation, errors and logging

- **Path parameter:** `z.object({ userId: z.string().regex(/^[1-9][0-9]{0,9}$/, MESSAGE).transform(Number).refine(n => n <= 2147483647, MESSAGE) })`, through `parseRequest` (Q12).
  - `MESSAGE` is static: `must be an integer between 1 and 2147483647`. Neither it nor zod's default for these checks echoes the input (AC-PF-14).
  - Express decodes the parameter before validation, so `%31` reads as `1`. Malformed percent-encoding is already `400 malformed-url` (audit ERR-01).
- **Errors:** spec section 4. `400 validation-failed` comes from `parseRequest`; `404 user-not-found` from `NotFoundError`; everything else is the generic `500`. No change to the error handler or to `application-errors.ts`.
- **Logging:**
  - The use case and the repositories log nothing.
  - The access line already holds only the route pattern (`/users/:userId/portfolio`), status, duration and error code (ADR 0008).
  - An unexpected error is logged by the existing handler through the allowlist serializer, so no value, SQL or parameter is logged (audit SEC-01). AC-PF-32 verifies it on the real logger.

## 10. Testing

Tests never read the seed: database tests truncate the data tables and create their own rows (ADR 0003). Test names start with the `AC-PF-*` id they verify.

**Support (`test/support`):**
- `portfolio-fixtures.ts`: builders `createUser`, `createInstrument`, `createOrder` and `createMarketData`. They insert through Drizzle with no explicit ids (ADR 0006). `createOrder` assigns strictly increasing `datetime` values unless a test sets them (D35).
- A test composition helper that builds the app on the container database. AC-PF-36 composes its own runner (below).

**Unit (`test/unit`):**

| File | Covers |
|---|---|
| `domain/shared/fraction.test.ts` | Normalization: gcd reduction, sign carried by the numerator, zero as 0/1, equal values with equal representation. Signs in every operation. Identities: a + 0 = a, a × 1 = a, a − a = 0, a / a = 1 (a ≠ 0), commutativity of + and ×. Inverse operations: (a + b) − b = a, (a × b) / b = a. Zero denominator and division by zero. Values far beyond 2^53 and 2^64 |
| `domain/shared/money.test.ts` | Parsing: accepted forms, and rejection of every form of section 8 (`NaN`, `Infinity`, empty, whitespace, `+`, exponent, 3 decimals, `1.`, `.5`, non-strings) with a static message that does not contain the input. Arithmetic with signs; (a + b) − b = a; multiplication by large quantities beyond 2^53; 0.10 + 0.20 = 0.30 (AC-PF-10, INV-N1). Units: `toFraction` and `fromWholeUnits` (section 6) |
| `domain/shared/rounding.test.ts` | Ties ±0.125 away from zero, −0.00125 → 0 with no negative zero, ADR 0002's worked example (800/801) |
| `domain/order/order-attributes.test.ts` | Parsers reject unknown values |
| `domain/instrument/latest-price.test.ts` | NULL, 0, −5 and positive closes (D38) |
| `domain/account/account-state.test.ts` | A6, D2, D3, D35 (applied in the order given), D37 with E1–E6, INV-B4; the units of section 6 |
| `domain/account/financial-consistency.test.ts` | D31 conditions, each alone and combined; the cash instrument included (D39) |
| `domain/portfolio/value-portfolio.test.ts` | D1, D4–D6, D38, D39, INV-P5, INV-P6, order by `instrumentId` |
| `application/get-portfolio.test.ts` | With in-memory fakes that count calls: 404 for an unknown user, with no further query; every read inside `runReadOnly`; each repository method called at most once whatever the number of orders and instruments (no N+1); price lookup only for listed instruments; neither lookup when nothing is held, and no price lookup when only the cash instrument is held; `valuePortfolio` applied after `runReadOnly` resolves |
| `http/presenters/json-number.test.ts` | Both counterexamples of ADR 0002, values below 10^13, 199999999980000000, 214748364678525163.53, `MAX_SAFE_INTEGER` ± 1, zero |
| `http/presenters/portfolio-presenter.test.ts` | Exact field set, `null` values, return rounding, all-or-nothing failure |
| `http/schemas/portfolio-schemas.test.ts` | Every input of AC-PF-14 and AC-PF-38 |

**Integration (`test/integration/persistence`, PostgreSQL 18):**

| File | Covers |
|---|---|
| `portfolio-repositories.test.ts` | Orders by `datetime, id`, equal timestamps resolved by `id` (D35); other users' orders excluded; latest close by `date` whatever the insertion order (AC-PF-20); a latest NULL, 0 or −5 close returned as such, never an older row (AC-PF-21, AC-PF-33, AC-PF-34); `NUMERIC` 99999999.99 exact; NULL ticker and name; `exists` |
| `drizzle-read-transaction-runner.test.ts` | Inside `runReadOnly`: `transaction_isolation` is `repeatable read` and `transaction_read_only` is `on`; a write fails; rollback and connection release after an exception (pool counts); a change committed by another client after the first query is not visible. A repository kept after `runReadOnly` resolves, and after it rejects, throws on use without running a query (T1). Empty id lists return empty results without a query |

The runner test reads the transaction settings through an infrastructure-level function that the runner itself uses. The port exposes no SQL.

**Functional (`test/functional/portfolio`, Supertest + PostgreSQL 18):**

| File | Covers |
|---|---|
| `portfolio-contract.test.ts` | AC-PF-11, 13, 14, 15, 16, 17, 38 |
| `portfolio-values.test.ts` | AC-PF-01–10, 12, 18–23, 28–31, 39 |
| `portfolio-precision.test.ts` | AC-PF-24–27, 35 |
| `portfolio-read-consistency.test.ts` | AC-PF-36, 37 |
| `portfolio-logging.test.ts` | AC-PF-32, and the 500 of AC-PF-27 logged without values |

**Traceability.** Every criterion has a functional test through the HTTP API; the unit and integration tests pin down the rule underneath it. File names abbreviated: `account-state` = `domain/account/account-state.test.ts`, and so on.

| AC | Functional | Unit or integration |
|---|---|---|
| AC-PF-01 | `portfolio-values` | `account-state` |
| AC-PF-02 | `portfolio-values` | `value-portfolio` |
| AC-PF-03 | `portfolio-values` | `account-state` (average 150) |
| AC-PF-04 | `portfolio-values` | `account-state` (SELL keeps the average) |
| AC-PF-05 | `portfolio-values` | `account-state` (reset at zero) |
| AC-PF-06 | `portfolio-values` | `account-state`, `value-portfolio` |
| AC-PF-07 | `portfolio-values` | `account-state` |
| AC-PF-08 | `portfolio-values` | `value-portfolio` |
| AC-PF-09 | `portfolio-values` | `value-portfolio` |
| AC-PF-10 | `portfolio-values` (`NEW` BUYs of 1 @ 0.10 and 1 @ 0.20: `reservedCash` 0.3) | `money` |
| AC-PF-11 | `portfolio-contract` | `get-portfolio` |
| AC-PF-12 | `portfolio-values` | `financial-consistency` |
| AC-PF-13 | `portfolio-contract` | `portfolio-presenter` |
| AC-PF-14 | `portfolio-contract` | `portfolio-schemas` |
| AC-PF-15 | `portfolio-contract` | `get-portfolio` |
| AC-PF-16 | `portfolio-contract` | `value-portfolio` |
| AC-PF-17 | `portfolio-contract` | `value-portfolio` |
| AC-PF-18 | `portfolio-values` | `account-state` |
| AC-PF-19 | `portfolio-values` | `account-state` |
| AC-PF-20 | `portfolio-values` | `portfolio-repositories` |
| AC-PF-21 | `portfolio-values` | `latest-price`, `portfolio-repositories` |
| AC-PF-22 | `portfolio-values` | `portfolio-repositories` |
| AC-PF-23 | `portfolio-values` | `value-portfolio` (same input, same output) |
| AC-PF-24 | `portfolio-precision` | `value-portfolio`, `rounding` |
| AC-PF-25 | `portfolio-precision` | `rounding` |
| AC-PF-26 | `portfolio-precision` | `rounding`, `json-number` |
| AC-PF-27 | `portfolio-precision`, `portfolio-logging` | `json-number` |
| AC-PF-28 | `portfolio-values` | `financial-consistency` |
| AC-PF-29 | `portfolio-values` | `account-state`, `financial-consistency` |
| AC-PF-30 | `portfolio-values` | `value-portfolio` |
| AC-PF-31 | `portfolio-values` (E2, E5, E6) | `account-state` (E1–E6) |
| AC-PF-32 | `portfolio-logging` | — |
| AC-PF-33 | `portfolio-values` | `latest-price`, `portfolio-repositories` |
| AC-PF-34 | `portfolio-values` | `latest-price`, `portfolio-repositories` |
| AC-PF-35 | `portfolio-precision` | `json-number` |
| AC-PF-36 | `portfolio-read-consistency` | `drizzle-read-transaction-runner` |
| AC-PF-37 | `portfolio-read-consistency` | — |
| AC-PF-38 | `portfolio-contract` | `portfolio-schemas` |
| AC-PF-39 | `portfolio-values` | `account-state`, `financial-consistency` |

**Read-consistency tests, deterministic:**
- **AC-PF-36:** the test composition wraps the real runner and gates the repositories handed to the use case. Once `users.exists` has returned, the snapshot is established. The test then commits, from a separate client, a `FILLED` order and a newer `marketdata` row, and only then releases the gate. The response reflects neither change; a second read reflects both. Nothing is added to production code for it.
- **AC-PF-37:** a separate client runs `BEGIN`, `SELECT … FROM users WHERE id = $1 FOR UPDATE` and an uncommitted insert.
  - **The main assertion is ordering, not speed:** the read's response arrives while that transaction still holds the lock.
  - After the response, a third client runs `SELECT … FOR UPDATE NOWAIT` on the same row and must fail with `55P03`. That proves the lock was still held after the read had finished.
  - The response shows the state before the insert. The test then rolls back.
  - **Safety timeout:** if the read waited for the lock, it would never finish. A 10-second timer fails the test with an explicit message, so the test does not hang until Vitest's 30-second limit. This is a safety net, not a performance requirement.
- **Cleanup even when a test fails:**
  - Every extra client is used in a `try`/`finally` that rolls back any open transaction and closes the client.
  - In AC-PF-36, the `finally` also releases the gate and waits for the request, so no request or connection is left pending.
  - Each test file closes its application's pool in `afterAll`.
  - The database is truncated before each test, as in the existing suites.

**Verification:** `npm run verify` (type check, lint, format check, all tests, build) in the Docker command of the README.

## 11. Foundation findings that apply

| Finding | Applies | Plan |
|---|---|---|
| PERS-03 (timestamps through raw `pool`) | Yes: these are the first repositories | Repositories use only Drizzle bound to the transaction, and never select `datetime` (section 7), so portfolio avoids the risk. **The finding stays Deferred** globally; the note records that portfolio avoids it. It is resolved by the first repository that reads `datetime` (order submission). |
| VAL-01 (`z.object` drops unknown fields) | Partly: there is no body | T8, approved for this endpoint: the path schema has one field; the query string is ignored. The finding stays open for the other endpoints, decided in each of their Specify steps. |
| PERS-02 (pool timeouts) | Indirectly: a read holds a pooled connection | **Stays Deferred** to the `TransactionRunner` plan, as agreed. Under pool exhaustion a read waits; the spec answers database failures with 500. Not brought forward. |
| ERR-02 (aborted requests not logged) | Indirectly | Phase 3, unchanged. |
| VAL-02, TEST-02, API-01, PERS-04 | No | No body, no migration, no 503, no lock timeout in reads. |
| SEC-02, OPS-02, OPS-03, OPS-04, Q-01 | No | Phase 3, unchanged. |

Status changes are written to `docs/audits/foundation-review.md` with the commit that implements them.

## 12. Implementation order and commits

Five commits. Each implementation unit (commits 1 to 4) ends with `npm run verify` passing, and each commit, including commit 0, is made only after explicit human approval. Explicit paths only, never `-A`.

| # | Commit | Contents |
|---|---|---|
| 0 | `docs(portfolio): add technical plan` | This plan, once approved |
| 1 | `feat(domain): add exact money and fraction arithmetic` | `domain/shared` and its unit tests |
| 2 | `feat(domain): derive account state and value the portfolio` | `order`, `instrument`, `account` and `portfolio` domain files and their unit tests |
| 3 | `feat(persistence): read portfolio data in one read-only snapshot` | Ports, repositories, runner, fixtures, integration tests; PERS-03 note |
| 4 | `feat(portfolio): add the portfolio endpoint` | Use case, schema, presenters, controller, route, composition root, unit and functional tests; architecture and README updates (section 13); VAL-01 decision for this endpoint |

After the implementation, **Verify** runs `/engineering-review portfolio`. Its findings are recorded and corrected only with their own approvals.

## 13. Documentation updated during Implement

- `docs/architecture.md`:
  - §2: add `read-transaction-runner.ts`, `latest-price.ts`, `transaction-binding.ts` and the actual persistence file names (`database.ts`, `migrator.ts`; the layout still says `client.ts`, `migrate.ts`);
  - §3: `valuePortfolio(state, instruments, closes)`, `latestPrice`, `isCashInstrument`;
  - §4: `GetPortfolio` uses `ReadTransactionRunner`;
  - §15: INV-P4 through `ReadTransactionRunner`.
- `README.md`: the endpoint and an example request.
- `CLAUDE.md`: status changes as the steps are approved, shown as a diff first.

## 14. Out of scope

- `TransactionRunner`, `Clock`, the `Order` entity, `Quantity`, `evaluateOrder` and `quantityFromAmount`: they belong to the order features.
- Search, pagination, caching and authentication: not in the spec.
- A `CHECK (close > 0)` constraint: Phase 3 (D38).

## 15. Risks

| Risk | Mitigation |
|---|---|
| Fraction growth with many purchases since the position was last opened (ADR 0002) | gcd reduction; growth resets when the position closes. Unit test with a long purchase sequence. Revisit only with measurements. |
| O(n) rebuild per read (ADR 0004) | One query for all the orders, designed to benefit from the composite index; no lock held. Revisit only with measurements. |
| A future query outside the snapshot | Repositories reach the use case only through `runReadOnly`; the use-case unit test asserts that every read happens inside it. |
| Long reads hold pooled connections | Short transaction: valuation happens after commit. Pool timeouts are PERS-02. |
