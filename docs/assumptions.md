# Assumptions and Decisions

This document records every interpretation of the challenge statement ([challenge.md](challenge.md)), the decisions taken where the statement is silent or ambiguous, and the inconsistencies found. The statement itself is never modified.

[requirements.md](requirements.md) references these entries by id (`D#`, `A#`, `I#`, `DB#`, `Q#`).

**Status values**
- **Approved**: confirmed by the project owner. It may be used in specifications.
- **Pending**: proposed. It must not be used in specifications until approved.

## 1. Decisions

### D1 — Total return of a position
- **Decision:** Total return (%) = (market value − cost basis) / cost basis × 100. The cost basis is the position quantity × its weighted average cost (D2).
- **Rationale:** The statement asks for "rendimiento total (%)" per position and says that a position's return uses its `FILLED` orders, which implies a return against acquisition cost. The `close`/`previousClose` rule defines a *daily* return, which the portfolio does not ask for.
- **Status:** Approved (2026-12-06).

### D2 — Cost basis method
- **Decision:** Weighted average cost of the **current** position:
  - A `FILLED` BUY recalculates the average: (held qty × avg cost + bought qty × price) / (held qty + bought qty).
  - A `FILLED` SELL reduces the quantity but leaves the average cost unchanged.
  - When the quantity reaches zero the position is closed, and the next BUY starts a new average.
  - `FILLED` orders are applied in chronological order.
- **Rationale:** It is simple, it is the usual brokerage convention, and the return reflects only the position the user holds now.
- **Status:** Approved (2026-12-06).

### D3 — Reservations by pending orders
- **Decision:**
  - A `NEW` BUY reserves `size × price` of cash.
  - A `NEW` SELL reserves `size` shares of its instrument.
  - Available cash and available shares are net of reservations.
  - Cancelling an order releases its reservation.
- **Rationale:** The statement speaks of "pesos disponibles **para operar**". Without reservations, several pending orders could together commit more than the user has.
- **Status:** Approved (2026-12-06).

### D4 — Total account value
- **Decision:** Total account value = cash balance (reservations **not** subtracted) + Σ market value of the listed positions.
- **Rationale:** Reserved cash still belongs to the account until an order executes.
- **Status:** Approved (2026-12-06).

### D5 — Non-positive holdings
- **Decision:** Instruments whose holding is ≤ 0 are excluded from the portfolio: they are not listed and do not add to the total value. Any such holding found in existing data is documented as a data inconsistency (see DB1).
- **Rationale:** The portfolio lists the assets the user *owns*. D19 prevents new operations from producing negative holdings, so one can only come from inconsistent pre-existing data.
- **Status:** Approved (2026-12-06).

### D6 — Positions without a price
- **Decision:**
  - A listed position whose instrument has no latest price is shown with unknown (null) market value and return.
  - Its value is excluded from the total account value.
  - The portfolio response explicitly indicates that the valuation is **partial**.
- **Rationale:** Valuing it at zero would report a false figure. Flagging the valuation as partial keeps the total honest.
- **Status:** Approved (2026-12-06).

### D7 — Quantity from an ARS amount
- **Decision:** quantity = floor(amount / execution price), where the execution price is the latest `close` for MARKET and the limit price for LIMIT.
- **Rationale:** The statement requires the maximum whole number of shares. The execution price is the only price known for each order type.
- **Status:** Approved (2026-12-06).

### D8 — Invalid request vs. `REJECTED` order
- **Decision:**
  - **Invalid requests** are refused with a client error, and nothing is persisted:
    - malformed input or wrong types;
    - unknown user or instrument;
    - instrument of type `MONEDA`;
    - LIMIT without a price, or MARKET with a price;
    - both or neither of quantity and amount;
    - a quantity that is not a positive integer, or an amount or price that is not positive.
  - **`REJECTED`** is reserved for well-formed orders the market refuses: insufficient available cash (BUY) or insufficient available shares (SELL). Such orders are persisted.
- **Rationale:** The statement defines `REJECTED` as "rechazada por el mercado ya que no cumple con los requerimientos", with insufficient funds as its example. Persisting malformed requests would pollute the order history.
- **Status:** Approved (2026-12-06).

### D9 — Amount yielding zero shares
- **Decision:** An order whose amount yields 0 shares is an invalid request (D8). It is not persisted.
- **Rationale:** A zero-share order has no meaning as a record.
- **Status:** Approved (2026-12-06).

### D10 — MARKET order on an instrument without a price
- **Decision:** It is an invalid request (D8). It is not persisted.
- **Rationale:** The order cannot be executed. This is not a market condition.
- **Status:** Approved (2026-12-06).

### D11 — Values stored on a `REJECTED` order
- **Decision:** A `REJECTED` order stores the computed quantity and the price that would have been used (latest `close` for MARKET, limit price for LIMIT).
- **Rationale:** The record then shows exactly what was attempted and why it did not fit.
- **Status:** Approved (2026-12-06).

### D12 — Scope: order cancellation (extension)
- **Decision:**
  - The API adds an operation to cancel orders, beyond the three endpoints the statement lists.
  - Cash transfers (`CASH_IN`/`CASH_OUT`) are read as existing movements but cannot be created through the API.
  - Order submission accepts only `BUY` and `SELL`.
- **Rationale for the extension:** The statement defines the `CANCELLED` status ("cuando la orden es cancelada por el usuario") and the rule "solo se pueden cancelar las ordenes con estado `NEW`". Neither can be exercised or verified without a cancellation capability. Transfers are only described as a modeling choice ("se pueden modelar como ordenes"), so creating them stays out of scope.
- **Status:** Approved (2026-12-06).

### D13 — Concurrent submissions
- **Decision:** Concurrent order submissions of the same user must not commit the same available cash or shares twice. This is a verifiable non-functional requirement. The mechanism is defined in the plan.
- **Status:** Approved (2026-12-06). Generalized by D19.

### D14 — Asset search semantics
- **Decision:** A single text query matches instruments whose ticker **or** name contains it, case-insensitively.
- **Rationale:** It is simple and covers "búsqueda por ticker y/o por nombre".
- **Status:** Approved (2026-12-06).

### D15 — Asset search details
- **Decision:**
  - Instruments of type `MONEDA` are excluded from the results.
  - There is no pagination.
  - Matching is not accent-insensitive (documented limitation).
  - An empty or missing query is an invalid request.
- **Status:** Approved (2026-12-06).

### D16 — Numeric precision
- **Decision:** All monetary and percentage calculations use exact decimal arithmetic. Values are rounded to 2 decimals only when building the response, and are returned as JSON numbers.
- **Rationale:** Binary floating point cannot represent most decimal amounts exactly.
- **Status:** Approved (2026-12-06).

### D17 — Idempotency
- **Decision:** Retries of the same order submission must not create duplicate orders.
- **Status:** Approved (2026-12-06). How a retry is identified is an open question (Q1).

### D18 — Atomicity
- **Decision:** An order and all of its financial effects are recorded completely or not at all. No partial state is persisted or observable after a failure.
- **Status:** Approved (2026-12-06).

### D19 — Financial consistency
- **Decision:** No new operation may leave a user's available cash or available shares below zero, including under concurrent requests.
- **Status:** Approved (2026-12-06).

## 2. Assumptions

| Id | Assumption | Status |
|---|---|---|
| A1 | The latest price of an instrument is the `close` of its most recent `marketdata` row by date, whatever the current date is. | Approved (2026-12-06) |
| A2 | An order's `datetime` is the server time at which the order is created. | Approved (2026-12-06) |
| A3 | There is no market simulation: `NEW` orders never become `FILLED` by themselves. | Approved (2026-12-06) |
| A4 | Historical `FILLED` LIMIT orders are accepted as valid history, even though new LIMIT orders are always created as `NEW` (see DB2). | Approved (2026-12-06) |
| A5 | The inconsistencies between the statement and the base schema are recorded here, not fixed in the statement (see section 3). | Approved (2026-12-06) |
| A6 | See the formulas below. | Approved (2026-12-06) |

**A6 formulas.** They are derived from "utilizar todos los movimientos pertinentes que hay en la tabla `orders`, utilizando la columna `size`":
- **Cash balance** = Σ `FILLED` `CASH_IN` size − Σ `FILLED` `CASH_OUT` size − Σ `FILLED` BUY (size × price) + Σ `FILLED` SELL (size × price).
- **Holding** of an instrument = Σ `FILLED` BUY size − Σ `FILLED` SELL size.
- `NEW`, `REJECTED` and `CANCELLED` orders do not change balances or holdings. Only `NEW` orders create reservations (D3).

## 3. Inconsistencies in the challenge statement

| Id | Inconsistency | Handling |
|---|---|---|
| I1 | The statement lists a `datetime` column for `marketdata`; the provided schema names it `date` (type `DATE`). | The schema is the reference for column names. |
| I2 | The portfolio asks for "rendimiento total (%)", but the statement only defines how to compute a *daily* return (`close` vs `previousClose`). | Resolved by D1. |
| I3 | The status `CANCELLED` and its rule are defined, but no cancellation endpoint is listed. | Resolved by D12. |

## 4. Base database observations

The statement describes `database.sql` as "un modelo funcional que sirve tal como está, aunque es una implementación básica", and allows changing it with justification. **No requirement is derived from its data.** The observations below are inputs for the database design. Each one is evaluated individually in step 1.3 (architecture and database design), and not every one requires a correction. Changes that are adopted are applied through migrations in `database/migrations/` and justified in the documentation, with an ADR when the change is significant. `database.sql` itself stays unchanged.

| Id | Observation | Impact |
|---|---|---|
| DB1 | The seed yields a negative holding: user 1 has `FILLED` BUY 20 and `FILLED` SELL 30 of instrument 31. | The holding is inconsistent; it is handled by D5. |
| DB2 | The seed contains a `FILLED` LIMIT order (instrument 31, user 1), although new LIMIT orders are always `NEW`. | Accepted as history (A4). |
| DB3 | Some instruments of type `ACCIONES` have no `marketdata` rows (ids 3 and 10). The `MONEDA` instrument has none either. | Handled by D6 and D10. Valuing cash must not depend on `marketdata`. |
| DB4 | Some `marketdata` rows have NULL `open`, `high` and `low`. | Not used by any requirement; noted for data quality. |
| DB5 | Seed prices are written with 8 decimals into `NUMERIC(10, 2)` columns and are silently rounded. | Precision loss in the reference data. |
| DB6 | Columns are declared in camelCase without quotes, so PostgreSQL stores them in lowercase (`instrumentid`, `userid`, `accountnumber`, `previousclose`). | Persistence code must use the actual names. |
| DB7 | The schema lacks basic constraints and indexes. | Integrity is not enforced by the database. Common queries (orders by user, latest price by instrument) are unindexed. |
| DB8 | `orders.size` is `INT`, and cash movements store the ARS amount in `size` with price 1. | Cash movements can only represent whole pesos. |
| DB9 | `orders.price` is `NUMERIC(10, 2)`. | Bounds the prices that can be stored (max 99,999,999.99) and their precision. |

DB7 in detail:
- no `NOT NULL` constraints;
- no constraints restricting `side`, `type` and `status` to valid values;
- no uniqueness for `instruments.ticker` or for one `marketdata` row per instrument and date;
- no indexes besides primary keys.

## 5. Open questions

These do not block the requirements. They are decided in the Clarify step of the feature they affect.

| Id | Question | Recommendation |
|---|---|---|
| Q1 | Idempotency (D17): how is a retry identified? What happens when a retry carries the same identity but different content, and what does a retry return? | The client supplies an idempotency identifier. A retry with different content is refused. A retry returns the original result. |
| Q2 | Cancellation (D12): there is no authentication. Must a cancel request identify the user, and be refused when the order belongs to someone else? | Yes. |
| Q3 | Input limits: limit prices with more than 2 decimals, and quantities, prices or amounts outside the storable ranges (DB8, DB9). | Treat them as invalid requests (D8). The exact limits are fixed in the plan. |
