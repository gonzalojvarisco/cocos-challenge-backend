# Requirements

This document restates the challenge statement ([challenge.md](challenge.md), the source of truth) as verifiable requirements. It defines **what the system must guarantee**. **How** each guarantee is achieved is decided per feature during planning.

**Origin tags.** Each requirement cites where it comes from:
- `[C]`: stated explicitly in the challenge.
- `[D#]`, `[A#]`: an approved decision or assumption in [assumptions.md](assumptions.md).
- `[Derived]`: a direct consequence of other requirements.

Pending items are marked as such and must be approved before they are specified.

## 1. Scope

**In scope**
- Portfolio of a user `[C]`.
- Asset search `[C]`.
- Order submission `[C]`.
- Order cancellation: a scope extension, justified in D12 `[D12]`.

**Out of scope**
- Authentication and authorization `[C]`.
- Market simulation. `NEW` orders never execute by themselves `[C][A3]`.
- Creating cash transfers (`CASH_IN`/`CASH_OUT`). Existing ones are read as movements `[D12]`.
- Pagination and accent-insensitive matching in search `[D15]`.

**Optional (delivered in Phase 2)**
- A Postman, Insomnia or REST Client collection with usage examples `[C]`: the Postman collection in `postman/`, described in the README.

## 2. Glossary

| Term | Definition |
|---|---|
| Cash instrument | The instrument of type `MONEDA` (ARS). Cash is modeled as this instrument `[C]`. |
| Cash balance | The user's ARS derived from `FILLED` movements in `orders` `[C][A6]`. |
| Reserved cash | Σ size × price of the user's `NEW` BUY orders `[D3]`. |
| Available cash | Cash balance − reserved cash ("pesos disponibles para operar") `[C][D3]`. |
| Holding | Shares of an instrument derived from the user's `FILLED` BUY and SELL orders `[C][A6]`. |
| Reserved shares | Σ size of the user's `NEW` SELL orders for that instrument `[D3]`. |
| Available shares | Holding − reserved shares `[D3]`. |
| Latest price | `close` of the instrument's most recent market data entry. If that `close` is NULL, zero or negative, the instrument has no price `[C][A1][D33][D38]`. |
| Average cost | Weighted average cost of the current position `[D2][D37]`. |
| Position | An instrument other than the cash instrument whose holding is > 0 `[D5][D39]`. |
| Execution price | Latest price for MARKET orders; the limit price for LIMIT orders `[C][D7]`. |
| Financial inconsistency | Available cash < 0, or available shares < 0 for any instrument. It only arises from historical data `[D31]`. |
| Submission identity | What recognizes a retry of the same order submission. It is independent of the order's content `[D32]`. It is the client-supplied `Idempotency-Key` header, scoped per user `[D41]`. |

## 3. Functional requirements

### FR-1 Portfolio

| Id | Requirement | Origin |
|---|---|---|
| FR-1.1 | For a given user, return the total account value, the available cash and the list of positions. | `[C]` |
| FR-1.2 | Each position includes the instrument identification, quantity, market value (quantity × latest price) and total return (%). | `[C]` |
| FR-1.3 | Total return = (market value − cost basis) / cost basis × 100, where cost basis = quantity × average cost. | `[D1][D2]` |
| FR-1.4 | Quantity, market value and return of each position are computed only from `FILLED` orders. | `[C]` |
| FR-1.5 | Instruments with a holding ≤ 0 are neither listed nor counted in the total account value. | `[D5]` |
| FR-1.6 | Total account value = cash balance + Σ market value of listed positions that have a latest price. Reserved cash is not subtracted. | `[D4]` |
| FR-1.7 | A listed position without a latest price shows unknown market value and return, is excluded from the total account value, and the response states that the valuation is partial. | `[D6]` |
| FR-1.8 | A request for an unknown user is refused as not found. | `[D8]` |
| FR-1.9 | When the user is in financial inconsistency, the response states it. This indicator is separate from the partial-valuation one. The exact contract is defined in the feature spec. | `[D31]` |

### FR-2 Asset search

| Id | Requirement | Origin |
|---|---|---|
| FR-2.1 | A single text query returns the instruments whose ticker or name contains it, case-insensitively. | `[C][D14][D40]` |
| FR-2.2 | Instruments of type `MONEDA` are never returned. | `[D15]` |
| FR-2.3 | An empty or missing query is an invalid request. | `[D15]` |
| FR-2.4 | A query with no matches returns an empty list. | `[Derived]` |

### FR-3 Order submission

| Id | Requirement | Origin |
|---|---|---|
| FR-3.1 | An order identifies the user, the instrument, the side (`BUY` or `SELL`) and the type (`MARKET` or `LIMIT`). It carries exactly one of: a quantity of shares, or an ARS amount. | `[C][D8][D12]` |
| FR-3.2 | A LIMIT order requires a price. A MARKET order must not include one. | `[C][D8]` |
| FR-3.3 | When an amount is given, quantity = floor(amount / execution price), on either side. | `[C][D7][D44]` |
| FR-3.4 | A BUY whose quantity × execution price exceeds the available cash is `REJECTED`. | `[C][D3]` |
| FR-3.5 | A SELL whose quantity exceeds the available shares is `REJECTED`. | `[C][D3]` |
| FR-3.6 | Otherwise, a MARKET order is `FILLED` at the latest price, and a LIMIT order is `NEW` at the limit price. | `[C]` |
| FR-3.7 | Every order that passes validation is persisted with its status, quantity, price and creation time, including `REJECTED` ones. A `REJECTED` order stores the computed quantity and the execution price it would have used. | `[C][D11][A2]` |
| FR-3.8 | After a `FILLED` order, the user's cash balance and holdings reflect it. After a `NEW` order, the reservations reflect it. | `[C][D3]` |

**FR-3.9 Invalid requests.** These are refused with a client error, and nothing is persisted `[D8][D9][D10][D12][D41][D42]`:
- malformed input or wrong types;
- unknown user or unknown instrument;
- instrument of type `MONEDA`;
- side other than `BUY`/`SELL`, or type other than `MARKET`/`LIMIT`;
- LIMIT without a price, or MARKET with a price;
- both or neither of quantity and amount;
- a quantity that is not a positive integer, or an amount or price that is not positive;
- an amount that yields 0 shares, or more shares than can be stored;
- a quantity, price or amount outside the limits of D42;
- a MARKET order on an instrument without a latest price;
- a missing or invalid submission identity, or a used one with different content `[D41]`.

The contract of each case is in the [submit-order spec](specs/submit-order/spec.md), section 4.

### FR-4 Order cancellation `[D12]`

| Id | Requirement | Origin |
|---|---|---|
| FR-4.1 | An order in status `NEW` can be cancelled. Its status becomes `CANCELLED`. | `[C]` |
| FR-4.2 | Cancelling an order in any other status is refused, and the order is left unchanged. | `[C]` |
| FR-4.3 | Cancelling an order releases its reservation. | `[D3]` |
| FR-4.4 | Cancelling an unknown order is refused as not found. | `[Derived]` |
| FR-4.5 | Cancelling an order of another user is refused as not found, and the order is left unchanged. | `[D46]` |

The contract of each case is in the [cancel-order spec](specs/cancel-order/spec.md), section 4.

## 4. Non-functional requirements

| Id | Requirement | Origin |
|---|---|---|
| NFR-1 | **Atomicity.** An operation (order submission or cancellation) and all of its financial effects are recorded completely or not at all. On failure, the previous state is kept. | `[D18]` |
| NFR-2 | **Financial consistency.** No new operation may leave below zero an available cash or available shares balance that it reduces, including under concurrent requests. | `[D13][D19][D30]` |
| NFR-3 | **Idempotency.** Retries with the same submission identity and the same content produce at most one order and receive the original response. A used identity with different content is refused. Submissions with different identities are independent, even with identical content. | `[D17][D32][D41]` |
| NFR-4 | **Exact arithmetic.** Monetary and percentage calculations are exact. Every value is rounded once, HALF_UP, to 2 decimals, only in responses, as a JSON number. | `[D16][D27][D28]` |
| NFR-5 | **Prices in ARS.** All prices and amounts are expressed in ARS. | `[C]` |
| NFR-6 | **Tests.** At least one functional test covers order submission against a real PostgreSQL database. Every implemented feature includes its tests. | `[C]` + project rule |
| NFR-7 | **Documentation.** Assumptions and design decisions are documented. Every database change is justified in the documentation; relevant architectural decisions and significant schema changes are recorded in an ADR. | `[C]` |
| NFR-8 | **Baseline preserved.** `database/database.sql` is not modified. Schema changes are made through migrations. | Project rule |
| NFR-9 | **Financial invariants.** The system upholds the invariants and passes the scenarios defined in [domain/invariants.md](domain/invariants.md). | `[D20]`–`[D32]` |
| NFR-10 | **Technical failures.** A technical failure with a confirmed rollback (for example a lock timeout or a deadlock) persists nothing new and is reported as a retryable error, never as a `REJECTED` order. Any other failure makes no claim about persistence; a retry with the same submission identity resolves it without duplicating the order. | `[D36][D45]` |

## 5. Technical constraints

- Node.js (24 LTS) with TypeScript in strict mode, and Express for the REST API `[C]` + project decision.
- PostgreSQL 18, accessed through Drizzle ORM, the same major version as the provided Neon database (ADR 0003). Migrations are managed with Drizzle Kit.
- Input validation with zod. Tests with Vitest, Supertest for functional API tests, and Testcontainers for tests that need a database.
- Docker and Docker Compose for the local environment. npm as the package manager.
- ESLint and Prettier.

## 6. Edge cases

| Case | Expected behavior | Ref |
|---|---|---|
| BUY cost exactly equal to the available cash | Accepted | FR-3.4 |
| SELL quantity exactly equal to the available shares | Accepted | FR-3.5 |
| Amount smaller than the execution price | Invalid request (0 shares) | FR-3.9 |
| Amount not divisible by the price | Quantity rounded down; the remainder is not used | FR-3.3 |
| SELL while other shares are reserved by `NEW` SELL orders | Only the available shares count | FR-3.5 |
| BUY while cash is reserved by `NEW` BUY orders | Only the available cash counts | FR-3.4 |
| Position fully sold, then bought again | The average cost restarts from the new purchase | D2 |
| Partial sale | Quantity decreases; the average cost is unchanged | D2 |
| User with no orders | Zero cash, no positions, total value 0 | FR-1 |
| Position without a latest price | Unknown value and return; partial valuation | FR-1.7 |
| Existing data with a holding ≤ 0 | Not listed. A SELL of it is `REJECTED`. A BUY of it is allowed if the cash is available. A negative holding sets the financial-inconsistency indicator. | FR-1.5, FR-1.9, FR-3.5, D30 |
| Existing reservations exceed the balance or holding they reserve | The financial-inconsistency indicator is set. Operations that reduce that balance are refused; a cancellation is allowed. | FR-1.9, D30 |
| Identical orders with different submission identities | Processed independently | NFR-3 |
| Orders with the same timestamp | Applied in a deterministic order: `datetime`, then `id` | D35 |
| Lock timeout or deadlock during an operation | Nothing persisted; retryable error, not `REJECTED` | NFR-10 |
| Cancelling an already cancelled, filled or rejected order | Refused; unchanged | FR-4.2 |
| Cancelling an order of another user | Refused as not found; unchanged | FR-4.5, D46 |
| Concurrent orders that fit individually but not together | The combined result never makes available cash or shares negative | NFR-2 |
| The same submission retried | At most one order exists | NFR-3 |
| A used submission identity with different content | Refused; nothing persisted | NFR-3, D41 |
| Amount yielding more shares than can be stored | Invalid request | FR-3.9, D42 |
| Search matching only the cash instrument | Empty list | FR-2.2 |

## 7. Risks

| Risk | Mitigation (requirement level) |
|---|---|
| Race conditions between concurrent orders overspend cash or shares | NFR-2; the mechanism is defined in the plan |
| Network retries create duplicate orders | NFR-3; D41 |
| Binary floating point corrupts monetary values | NFR-4 |
| Derived balances become slow as the order history grows | Considered in the architecture and database design (step 1.3) |
| Inconsistent base data (DB1–DB9) distorts results | Documented in assumptions; handled by D5 and D6; each inconsistency evaluated individually in step 1.3 |
| Without authentication, any client can read or act on any user | Accepted by the challenge `[C]`; documented as a limitation |
| Market data is static and dated, so valuations do not reflect the current market | Accepted: no market simulation `[C]` |
| Inputs outside the storable numeric ranges fail at persistence | D42: validated before persistence |

## 8. Acceptance criteria

All criteria are verified with test data created by the tests themselves. None depends on the reference seed.

### Portfolio

- **AC-PF-01** — Given a user whose only movement is a `FILLED` `CASH_IN` of 1000, the portfolio shows available cash 1000, total value 1000 and no positions.
- **AC-PF-02** — Given cash 1000 and a `FILLED` BUY of 5 @ 100 with latest price 120, the position shows quantity 5, market value 600 and return 20%. Available cash is 500 and total value is 1100.
- **AC-PF-03** — Given `FILLED` BUYs of 10 @ 100 and 10 @ 200 with latest price 180, the average cost is 150 and the return is 20%.
- **AC-PF-04** — Given a `FILLED` BUY of 10 @ 100 then a `FILLED` SELL of 4 @ 150, with latest price 120: quantity 6, market value 720, return 20%. The average cost stays at 100.
- **AC-PF-05** — Given a `FILLED` BUY of 10 @ 100, a `FILLED` SELL of 10, then a `FILLED` BUY of 5 @ 200, the average cost is 200.
- **AC-PF-06** — Given a `NEW` BUY of 10 @ 100, available cash drops by 1000, total value is unchanged, and no position is added.
- **AC-PF-07** — Given `CANCELLED` and `REJECTED` orders, they change neither cash, positions nor total value.
- **AC-PF-08** — Given data where an instrument's holding is ≤ 0, that instrument is not listed and does not change the total value.
- **AC-PF-09** — Given a position whose instrument has no latest price, its market value and return are unknown, the total value excludes it, and the response states that the valuation is partial.
- **AC-PF-10** — Given amounts whose binary floating-point sum is inexact (for example 0.10 + 0.20), the response shows the exact decimal result (0.30).
- **AC-PF-11** — Given an unknown user, the request is refused as not found.
- **AC-PF-12** — Given historical data with a negative cash balance, a negative holding or reservations that exceed their balance, the response sets the financial-inconsistency indicator. The partial-valuation indicator is set only if a listed position has no price.

### Asset search

- **AC-SR-01** — A query matching part of a ticker, in any letter case, returns that instrument.
- **AC-SR-02** — A query matching part of a name, in any letter case, returns that instrument.
- **AC-SR-03** — A query matching only the `MONEDA` instrument returns an empty list.
- **AC-SR-04** — An empty or missing query is refused as an invalid request.
- **AC-SR-05** — A query without matches returns an empty list.

AC-SR-06 to AC-SR-20, from the Clarify step, are in the [search spec](specs/search-instruments/spec.md), section 9.

### Order submission

- **AC-OR-01** — Given enough available cash, a MARKET BUY by quantity is persisted as `FILLED` with price = latest price, and the portfolio reflects the new holding and the reduced cash.
- **AC-OR-02** — A MARKET BUY by amount 1000 with latest price 300 is persisted with quantity 3.
- **AC-OR-03** — A LIMIT BUY by amount 1000 with limit price 400 is persisted with quantity 2.
- **AC-OR-04** — Given enough available cash, a LIMIT BUY is persisted as `NEW` at the limit price and reserves quantity × price.
- **AC-OR-05** — A BUY whose cost exceeds the available cash is persisted as `REJECTED` with its computed quantity and price. Cash, holdings and reservations are unchanged.
- **AC-OR-06** — A SELL whose quantity exceeds the available shares is persisted as `REJECTED`.
- **AC-OR-07** — Given shares reserved by a `NEW` SELL, a SELL that exceeds only the remaining available shares is `REJECTED`.
- **AC-OR-08** — Given cash reserved by a `NEW` BUY, a BUY that exceeds only the remaining available cash is `REJECTED`.
- **AC-OR-09** — A BUY whose cost equals the available cash exactly is accepted.
- **AC-OR-10** — A valid MARKET SELL within the available shares is persisted as `FILLED`, and the holding and cash reflect it.
- **AC-OR-11** — Each invalid request listed in FR-3.9 is refused, and no order is persisted.
- **AC-OR-12** — A persisted order's datetime is the server time at its creation, in UTC (A2). It is not guaranteed to be monotonic (D35).

AC-OR-13 to AC-OR-39, from the Clarify step, are in the [submit-order spec](specs/submit-order/spec.md), section 14.

### Order cancellation

- **AC-CN-01** — Cancelling a `NEW` BUY makes it `CANCELLED` and restores the reserved cash.
- **AC-CN-02** — Cancelling a `NEW` SELL makes it `CANCELLED` and restores the reserved shares.
- **AC-CN-03** — Cancelling a `FILLED`, `REJECTED` or `CANCELLED` order is refused, and the order is unchanged.
- **AC-CN-04** — Cancelling an unknown order is refused as not found.

AC-CN-05 to AC-CN-15, from the Clarify step, are in the [cancel-order spec](specs/cancel-order/spec.md), section 10.

### Non-functional

- **AC-NF-01** — Given available cash for exactly one of several identical BUYs submitted concurrently, exactly one is accepted and the others are `REJECTED`. Available cash never goes below zero.
- **AC-NF-02** — The same scenario with concurrent SELLs never makes available shares negative.
- **AC-NF-03** — Retrying a submission with the same submission identity and the same content results in exactly one persisted order, and the retry receives the original response (D41).
- **AC-NF-04** — If a failure occurs while an order is being recorded, neither the order nor any of its effects is persisted.
- **AC-NF-05** — Given historical data with a negative holding and enough available cash, a BUY of that instrument is accepted, while a SELL of it is `REJECTED`.
- **AC-NF-06** — Every concurrency and failure scenario (`CS-*`) in [domain/invariants.md](domain/invariants.md) passes.
