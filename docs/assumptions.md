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
- **Status:** Approved (2026-12-06). Refined by D35.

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
- **Status:** Approved (2026-12-06). Refined by D31.

### D6 — Positions without a price
- **Decision:**
  - A listed position whose instrument has no latest price is shown with unknown (null) market value and return.
  - Its value is excluded from the total account value.
  - The portfolio response explicitly indicates that the valuation is **partial**.
- **Rationale:** Valuing it at zero would report a false figure. Flagging the valuation as partial keeps the total honest.
- **Status:** Approved (2026-12-06). Refined by D31.

### D7 — Quantity from an ARS amount
- **Decision:** quantity = floor(amount / execution price), where the execution price is the latest `close` for MARKET and the limit price for LIMIT.
- **Rationale:** The statement requires the maximum whole number of shares. The execution price is the only price known for each order type.
- **Status:** Approved (2026-12-06). Refined by D44.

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
- **Status:** Approved (2026-12-06). Refined by D43.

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
- **Status:** Approved (2026-12-06). Refined by D40.

### D15 — Asset search details
- **Decision:**
  - Instruments of type `MONEDA` are excluded from the results.
  - There is no pagination.
  - Matching is not accent-insensitive (documented limitation).
  - An empty or missing query is an invalid request.
- **Status:** Approved (2026-12-06). Refined by D40.

### D16 — Numeric precision
- **Decision:** All monetary and percentage calculations use exact decimal arithmetic. Values are rounded to 2 decimals only when building the response, and are returned as JSON numbers.
- **Rationale:** Binary floating point cannot represent most decimal amounts exactly.
- **Status:** Approved (2026-12-06).

### D17 — Idempotency
- **Decision:** Retries of the same order submission must not create duplicate orders.
- **Status:** Approved (2026-12-06). Refined by D32 and D41.

### D18 — Atomicity
- **Decision:** An order and all of its financial effects are recorded completely or not at all. No partial state is persisted or observable after a failure.
- **Status:** Approved (2026-12-06).

### D19 — Financial consistency
- **Decision:** No new operation may leave a user's available cash or available shares below zero, including under concurrent requests.
- **Status:** Approved (2026-12-06). Refined by D30.

### Step 1.2 decisions

The decisions below were approved in step 1.2, Financial invariants. D20–D26 are **additional protections**: the challenge does not require them. D27–D32 refine or complete earlier decisions. How each one is achieved is decided in step 1.3. The invariants they support are in [domain/invariants.md](domain/invariants.md).

#### D20 — Orders are immutable
- **Decision:** Once created, an order is never deleted, and none of its attributes change except `status` when a `NEW` order is cancelled.
- **Rationale:** Balances and positions are derived from `orders` (A6). Editing or deleting an order would rewrite the financial history.
- **Status:** Approved (2026-12-07). Additional protection.

#### D21 — One execution price per MARKET order
- **Decision:** The price used to validate a MARKET order is the same price stored on it: the latest price at validation time.
- **Rationale:** The availability check and the record cannot disagree about what the order costs.
- **Status:** Approved (2026-12-07). Additional protection.

#### D22 — Precomputed values match the derivation (conditional)
- **Decision:** If step 1.3 decides to store precomputed values (balances, reservations, positions), they must always equal the values derived from `orders`. This applies only if such values are stored.
- **Status:** Approved (2026-12-07). Additional protection.

#### D23 — Read-after-write
- **Decision:** Once an order submission or cancellation is confirmed, the next portfolio read reflects it.
- **Rationale:** It makes the challenge's "se tiene que actualizar el listado de posiciones" verifiable.
- **Status:** Approved (2026-12-07). Additional protection.

#### D24 — Consistent portfolio reads
- **Decision:** A portfolio read reflects each operation entirely or not at all. It never shows part of an operation, such as cash debited without the matching holding.
- **Status:** Approved (2026-12-07). Additional protection.

#### D25 — Per-user serializability
- **Decision:** The outcome of concurrent operations of the same user (submissions and cancellations) equals the outcome of some sequential execution of those operations.
- **Rationale:** It formalizes D13 and D19. It also covers races between a cancellation and a new order, and between a buy and a sell.
- **Status:** Approved (2026-12-07). Additional protection.

#### D26 — Financial independence between users
- **Decision:** The financial outcome of a user's operation depends only on that user's orders and on market data, never on other users' operations. This sets no constraint on technical contention.
- **Status:** Approved (2026-12-07). Additional protection.

#### D27 — Rounding mode
- **Decision:** Response values are rounded to 2 decimals using HALF_UP.
- **Rationale:** Values are rounded once, only for presentation (D16), so the cumulative bias that HALF_EVEN corrects does not arise. HALF_UP is also what readers expect.
- **Status:** Approved (2026-12-07). Refined by D34.

#### D28 — Meaning of exact arithmetic
- **Decision:** Every reported value equals the mathematically exact result, rounded once (D27). This covers divisions that do not terminate, such as the average cost and the return. The required intermediate precision is decided in step 1.3.
- **Rationale:** D16 cannot be met literally for non-terminating divisions. This makes it verifiable.
- **Status:** Approved (2026-12-07).

#### D29 — Scope of the invariants
- **Decision:**
  - The invariants are guaranteed for operations the system performs (order submissions and cancellations).
  - Historical data is not assumed to satisfy them.
  - Violations found in existing data are documented (`DB#`) and handled by D5, D30 and D31.
- **Status:** Approved (2026-12-07).

#### D30 — Operations on inconsistent historical data
- **Decision:** An operation may improve or maintain a pre-existing financial inconsistency (D31). It may not worsen it, may not create a new one, and must respect every other domain rule.
  - **Reduces:** a BUY reduces available cash. A SELL reduces the available shares of its instrument. A `NEW` order reduces the balance it reserves. A cancellation reduces nothing.
  - **Refused:** an operation that would leave below zero an available balance that it reduces. This covers both worsening an existing negative balance and creating a new one.
  - **Allowed:** an operation that increases, or leaves unchanged, a balance that is already negative. For example, a BUY may increase a negative holding if the cash is available, and a cancellation may reduce an excessive reservation.
- **Rationale:** Pre-existing inconsistencies must not block the operations that would correct them.
- **Status:** Approved (2026-12-07). Refines D19.

#### D31 — Financial inconsistency vs. partial valuation
- **Decision:**
  - A user is in **financial inconsistency** when their available cash is negative, or the available shares of any instrument are negative.
  - This covers negative cash balances, negative holdings and reservations that exceed the balance or holding they reserve. Cash is included because it is modeled as an instrument `[C]`.
  - The portfolio signals two independent conditions:
    - **Financial inconsistency**, as defined above.
    - **Partial valuation:** a listed position has no latest price (D6).
  - Instruments with a holding ≤ 0 remain excluded from the list (D5).
  - The exact response contract is defined in the portfolio feature spec.
- **Rationale:** D29 and D30 guarantee that new operations do not create inconsistencies, so any inconsistency comes from historical data and must be visible rather than silently hidden.
- **Status:** Approved (2026-12-07). Refines D5 and D6.

#### D32 — Submission identity is independent of content
- **Decision:**
  - Retries are recognized by a submission identity, not by the order's content.
  - Two orders with identical content and different identities are processed independently.
  - Reusing an identity with different content never creates a second order. The response in that case is decided in Q1.
- **Status:** Approved (2026-12-07). Refines D17 and narrows Q1. Refined by D41.

### Step 1.3 decisions

These are domain-level decisions taken in step 1.3. Technical decisions are recorded in the ADRs ([adr/](adr/)).

#### D33 — NULL latest close means no price
- **Decision:** If the most recent `marketdata` row of an instrument has a NULL `close`, the instrument has no price available. Older rows are not used as a fallback. The consequences of a missing price apply (D6, D10).
- **Rationale:** It is A1 read literally, and avoids valuing with stale prices without saying so.
- **Status:** Approved (2026-12-07). Refines A1.

#### D34 — HALF_UP for negative values
- **Decision:** HALF_UP rounds ties away from zero, for negative values as well: −0.125 becomes −0.13, and 0.125 becomes 0.13.
- **Status:** Approved (2026-12-07). Refines D27.

#### D35 — Deterministic chronological order of orders
- **Decision:** "Chronological order" (D2) means `datetime ASC, id ASC`. Orders with the same timestamp are ordered by `id`.
- **Rationale:** It is deterministic. Under the per-user lock (ADR 0005), a higher `id` among a user's orders was always inserted later.
- **Limitation:** if the server clock goes backwards, a new order can get an earlier `datetime` than an existing one. The order stays deterministic but differs from insertion order. Accepted: `datetime` is server time (A2), written in UTC.
- **Status:** Approved (2026-12-07). Refines D2. See ADR 0006.

#### D36 — Technical failures are not financial rejections
- **Decision:**
  - A technical failure while processing an operation (for example a lock timeout or a deadlock) rolls everything back and persists nothing.
  - It is reported as a retryable error (HTTP 503), never as a `REJECTED` order.
  - `REJECTED` is reserved for insufficient available cash or shares (D8).
  - Clients retry with the same submission identity (D32), so a retry cannot duplicate an order.
- **Status:** Approved (2026-12-07). See ADR 0005. Refined by D45.

### Portfolio decisions

These decisions come from the Clarify step of the portfolio feature ([specs/portfolio/spec.md](specs/portfolio/spec.md)). The contract decisions of that feature (Q7, Q8, Q10, Q12) are recorded in the spec itself.

#### D37 — Average cost after a non-positive holding
- **Decision:**
  - While an instrument's holding is ≤ 0, there is no open long position, and no average cost applies.
  - A `FILLED` BUY that turns the holding from ≤ 0 to > 0 opens a position: the resulting shares take that BUY's price as their average cost.
  - Later BUYs, while the holding is > 0, use the weighted average of D2.
  - SELLs never change the average cost. A SELL that leaves the holding ≤ 0 closes the position.
  - Short selling is not supported: a negative holding is an inconsistency of historical data (D5, D31), not a short position.
- **Rationale:** D2 covers a holding that reaches zero, not one below zero. Applied to a negative holding, the D2 formula yields averages that are negative, zero or above any price paid, and divides by zero when a BUY brings the holding exactly to zero. Histories that never go below zero give the same result as D2. It also guarantees a cost basis > 0 for every listed position, which ADR 0002 relies on. Worked examples: portfolio spec, section 3.
- **Status:** Approved (2026-12-08). Refines D2.

#### D38 — A zero or negative latest close means no price
- **Decision:** If the most recent `marketdata` row of an instrument has a `close` that is NULL, zero or negative, the instrument has no price available. Older rows are not used as a fallback. The consequences of a missing price apply equally to the portfolio (D6) and to order submission (D10).
- **Rationale:** `marketdata.close` has no `CHECK` constraint (ADR 0006). A zero or negative price would produce absurd valuations, and a MARKET order at that price would violate `orders_price_check` or divide by zero when converting an amount. A `CHECK` constraint on `close` may be evaluated in Phase 3.
- **Status:** Approved (2026-12-08). Refines A1 and D33.
- **Update (Phase 3, 2026-12-10):** no `CHECK` constraint on `close` is added. The `marketdata.close` part of finding PF-01 is an accepted limitation ([portfolio-review.md](audits/portfolio-review.md)). This decision is unchanged.

#### D39 — The cash instrument is not a position
- **Decision:**
  - The `MONEDA` instrument is never listed among the portfolio positions, so cash is never counted twice in the total account value: it is counted through the cash balance (D4). Orders on that instrument affect the cash balance as A6 states.
  - The financial-inconsistency check (D31) applies unchanged, including the available-shares balance of the `MONEDA` instrument. For example, a historical SELL on it without a holding sets the indicator.
  - **Limitation:** a positive holding of the `MONEDA` instrument, which only a historical BUY on it can create, is neither listed nor flagged, because D31 only flags negative balances. Its effect on the cash balance follows A6.
- **Rationale:** Under A6, `CASH_IN` and `CASH_OUT` change the cash balance, not a holding, so the cash instrument can only have a holding through historical BUY or SELL orders on it, which D8 forbids for new orders. Not listing it is a presentation rule; it must not hide those anomalies from D31.
- **Status:** Approved (2026-12-08).

### Search decisions

These decisions come from the Clarify step of the search feature ([specs/search-instruments/spec.md](specs/search-instruments/spec.md)). The contract and validation decisions of that feature (Q15 to Q18) are recorded in the spec itself.

#### D40 — Letter case in the search
- **Decision:**
  - The case-insensitive matching of D14 follows Unicode simple case mapping, for every letter, including accented letters and `ñ`: `Compañía` matches `COMPAÑÍA`.
  - Matching stays accent-sensitive (D15): `Compania` does not match `Compañía`.
  - The result does not depend on the database's default collation.
  - **Limitations:** simple case mapping is one character to one character, so multi-character equivalences (`ß` and `SS`) do not match; and there is no Unicode normalization, so a precomposed character and its decomposed form (NFC and NFD) do not match.
- **Rationale:** Instrument names are Spanish, and D14 would be incomplete if `Ñ` and `ñ` differed. Under a database's default collation, case-insensitive matching depends on the platform's locale: on PostgreSQL 18.7 it covered non-ASCII letters with a default of `en_US.utf8` but not with `C`. The predefined collation `pg_c_utf8` applies Unicode simple case mapping on every platform, with no extension, migration or dependency. Evidence: search spec, section 7.
- **Status:** Approved (2026-12-08). Refines D14 and D15.

### Submit order decisions

These decisions come from the Clarify step of the order-submission feature ([specs/submit-order/spec.md](specs/submit-order/spec.md)). The contract decisions of that feature (Q20 to Q23) are recorded in the spec itself.

#### D41 — Submission identity contract
- **Decision:**
  - The submission identity is the `Idempotency-Key` request header. It is required, and scoped per user: the same key under two users is two identities.
  - A key is 1 to 255 characters from `A`–`Z`, `a`–`z`, `0`–`9`, `-`, `.`, `_` and `~`, compared exactly, letter case included. It is sent bare or as a quoted string; both forms are the same identity. A UUID is recommended, not required. A missing, empty, repeated or otherwise invalid key is an invalid request.
  - The content compared is the validated command, by value: instrument, side, type, price or its absence, and the mode with its value (quantity or amount). The order of the JSON properties does not matter; `1000` and `1000.00` are the same value; a quantity and an amount that yield the same quantity are different content.
  - **Same identity, same content:** the original status and body are returned, without evaluating the order again, whatever has changed since: prices, balances, holdings or the order's status.
  - **Same identity, different content:** refused with a conflict (HTTP 409); nothing is persisted.
  - Only a persisted order consumes an identity. The order and its identity are persisted atomically. Outcomes that persist nothing leave the identity free.
  - The contract follows the IETF Internet-Draft on the `Idempotency-Key` header (revision 09) without claiming conformance; the deliberate differences are listed in the spec.
- **Rationale:** Clients retry after a `503`, a `500` or a lost response (D36, D45). Without a required identity, each such retry could duplicate an order. The per-user lock serializes concurrent retries (ADR 0005), so a request still in progress is never observed.
- **Status:** Approved (2026-12-09). Resolves Q1. Refines D17 and D32.

#### D42 — Numeric inputs
- **Decision:**
  - Prices and amounts: from 0.01 to 99999999.99, with at most 2 decimals (at most 10 significant digits). Quantities: integers from 1 to 2147483647.
  - A quantity computed from an amount must be from 1 to 2147483647. A computed quantity of 0 is an invalid request (D9); one above the maximum is an invalid request as well, because it cannot be stored, not even on a `REJECTED` order (D11).
  - Inputs are JSON numbers, converted with `String(n)` after `JSON.parse` (ADR 0002). Validation applies to the parsed number. Every value inside the accepted range with at most 2 decimals is read exactly.
  - **Accepted limitations:** digits beyond the precision of a double are lost before validation, so a written value with more than 2 decimals can be read as a valid one (`100.0000000000000001` as `100`); exponent notation is read by value; `-0` is read as `0`; with duplicate properties, the last one wins. Non-finite values are invalid.
  - No silent rounding after parsing: money is exact integer cents, the floor of D7 is the only truncation, and values reach the database already within the column ranges.
- **Rationale:** The limits match the storage (DB8, DB9) and stay within 15 significant digits, so the conversion is exact. Detecting the lost digits would need a custom JSON parser or decimal strings, both more complex, and decimal strings would contradict ADR 0002.
- **Status:** Approved (2026-12-09). Resolves Q3.

#### D43 — LIMIT orders do not need a market price
- **Decision:** D10 applies to `MARKET` orders only. A `LIMIT` order on an instrument without a latest price is evaluated normally, with its limit price, under every other rule.
- **Rationale:** A `LIMIT` order's execution price is its limit price (D7), so the missing market price does not prevent evaluating it.
- **Status:** Approved (2026-12-09). Refines D10.

#### D44 — Amount on SELL orders
- **Decision:** An order may carry an amount on either side (FR-3.1). For a `SELL`, the quantity to sell is floor(amount / execution price), as in D7.
- **Status:** Approved (2026-12-09). Refines D7.

#### D45 — Outcome of a failed submission
- **Decision:**
  - A `503` is answered only for a recoverable failure before the transaction starts, or with a confirmed rollback. It guarantees that the current attempt persisted nothing new. It does not guarantee that no order exists for the identity: an earlier attempt may have created it.
  - A `500` makes no claim about persistence: the transaction may have been rolled back, committed with the response failing afterwards, or ended with an uncertain commit.
  - A client resolves any of these cases, and a lost response, by retrying with the same identity and the same content (D41): it gets the original response if the order was committed, or a normal evaluation if it was not. Never two orders.
- **Rationale:** D36 states that a technical failure persists nothing. That holds only when the rollback is confirmed; a failure during or after the commit cannot know the outcome.
- **Status:** Approved (2026-12-09). Refines D36.

#### D46 — Cancellation ownership
- **Decision:**
  - A cancellation names its user in the path, as order submission does (Q20).
  - The user's lock is taken first, and the order is read under it, by its id and that user (ADR 0005 §2).
  - An order that does not exist, and one that belongs to another user, are both refused as not found. The response does not reveal whether the id exists for someone else.
  - This keeps each operation within one user's data. It is not authentication or authorization, which stay out of scope: any client can name any user.
- **Rationale:** Q2 recommended it. With the user in the path, the lock is taken before any read. A single answer for both cases does not expose other users' order ids (OWASP API1).
- **Status:** Approved (2026-12-10). Resolves Q2 and Q26.

#### D47 — Repeated and failed cancellations
- **Decision:**
  - A cancellation stores no identity: the order's state resolves a repetition. The first cancellation of a `NEW` order succeeds. A later one is refused as already cancelled, with a code of its own, distinct from the refusal of `FILLED` and `REJECTED` orders.
  - Failures follow D45. A `503` guarantees that the current attempt changed nothing, not that the order is still `NEW`. A `500` makes no claim, because the `COMMIT` outcome may be unknown.
  - After a `503`, a `500` or a lost response, the client sends the same request again. A success or an "already cancelled" answer both mean that the order is cancelled and its reservation was released once.
- **Rationale:**
  - The transition `NEW → CANCELLED` happens at most once (INV-O5, INV-I5), so the order's state already makes a retry safe.
  - A stored identity, as in D41, would allow an exact response replay but require additional persistence without adding financial guarantees needed by cancellation.
  - Refusing the repetition keeps AC-CN-03 and CS-05.
- **Status:** Approved (2026-12-10). Resolves Q27. Applies D45 to cancellation.

## 2. Assumptions

| Id | Assumption | Status |
|---|---|---|
| A1 | The latest price of an instrument is the `close` of its most recent `marketdata` row by date, whatever the current date is. Refined by D33. | Approved (2026-12-06) |
| A2 | An order's `datetime` is the server time at which the order is created. | Approved (2026-12-06) |
| A3 | There is no market simulation: `NEW` orders never become `FILLED` by themselves. | Approved (2026-12-06) |
| A4 | Historical `FILLED` LIMIT orders are accepted as valid history, even though new LIMIT orders are always created as `NEW` (see DB2). | Approved (2026-12-06) |
| A5 | The inconsistencies between the statement and the base schema are recorded here, not fixed in the statement (see section 3). | Approved (2026-12-06) |
| A6 | See the formulas below. | Approved (2026-12-06) |
| A7 | The Neon PostgreSQL instance provided by Cocos, already initialized with `database.sql`, is assigned to this candidate for solving the challenge. Its exclusivity is not explicitly confirmed. | Approved (2026-12-08). **Confirmed (2026-12-10):** Cocos confirmed that the instance is assigned exclusively to the candidate. |

**A6 formulas.** They are derived from "utilizar todos los movimientos pertinentes que hay en la tabla `orders`, utilizando la columna `size`":
- **Cash balance** = Σ `FILLED` `CASH_IN` size − Σ `FILLED` `CASH_OUT` size − Σ `FILLED` BUY (size × price) + Σ `FILLED` SELL (size × price).
- **Holding** of an instrument = Σ `FILLED` BUY size − Σ `FILLED` SELL size.
- `NEW`, `REJECTED` and `CANCELLED` orders do not change balances or holdings. Only `NEW` orders create reservations (D3).

**A7 versus the statement.** Two different things:
- **Stated in [challenge.md](challenge.md)** ("Base de datos"): the provided database is a working model, and the candidate may modify, add or adjust tables when the changes are justified in the documentation. This permission is explicit, and it covers the migrations of ADR 0006.
- **Assumed (A7):** the provided instance is for this candidate only. The statement does not say so. Because of that, migrations reach it only after a read-only inspection and a backup, and not before Phase 3 (ADR 0003, "Pre-initialized databases"). Confirmed by Cocos on 2026-12-10, before the migration ([neon-inspection.md](audits/neon-inspection.md)).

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
| DB1 | The seed yields a negative holding: user 1 has `FILLED` BUY 20 and `FILLED` SELL 30 of instrument 31. | The holding is inconsistent; it is handled by D5, D30 and D31. |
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

These do not block the requirements. Each is decided in the Clarify step of the feature it affects, except Q6, which is resolved in Phase 3 before the Neon database is migrated.

| Id | Question | Recommendation |
|---|---|---|
| Q1 | Idempotency (D17, D32): how is the submission identity supplied? What is the response when an identity is reused with different content? What does a retry return? | **Resolved (2026-12-09): D41.** |
| Q2 | Cancellation (D12): there is no authentication. Must a cancel request identify the user, and be refused when the order belongs to someone else? | **Resolved (2026-12-10): D46.** |
| Q3 | Input limits: limit prices or amounts with more than 2 decimals, and quantities, prices or amounts outside the storable ranges (DB8, DB9). Constraints from step 1.3: PostgreSQL silently rounds excess decimals in `NUMERIC(10, 2)`, so values must never reach persistence unvalidated (ADR 0006). Conversion to JSON numbers is verified value by value. 15 significant digits is the conservative reference limit (ADR 0002). | **Resolved (2026-12-09): D42.** |
| Q4 | Latest `marketdata` row with a NULL `close`: is there no price, or is the latest non-null `close` used? | **Resolved (2026-12-07): D33.** |
| Q5 | HALF_UP for negative values: are ties rounded away from zero? | **Resolved (2026-12-07): D34.** |
| Q6 | Neon console access for the provided instance (A7): is it available, and does it allow creating branches or restore points? Pending confirmation. | **Resolved (2026-12-10):** no console access, only the connection string, so no branches, snapshots or point-in-time restore. Backup with `pg_dump`; recovery rehearsed on local copies ([neon-inspection.md](audits/neon-inspection.md)). |
| Q7 | Portfolio: endpoint path. | **Resolved (2026-12-08):** `GET /users/{userId}/portfolio` (portfolio spec). |
| Q8 | Portfolio: response fields beyond the statement. | **Resolved (2026-12-08):** adds `cashBalance` and `reservedCash`; no average cost or available quantity per position (portfolio spec). |
| Q9 | Portfolio: is the cash instrument listed among the positions? | **Resolved (2026-12-08): D39.** |
| Q10 | Portfolio: order of the positions. | **Resolved (2026-12-08):** `instrumentId` ascending (portfolio spec). |
| Q11 | Average cost after a holding below zero (historical data, DB1). | **Resolved (2026-12-08): D37.** |
| Q12 | Portfolio: format and range of `userId`. | **Resolved (2026-12-08):** canonical decimal, 1 to 2147483647 (portfolio spec). |
| Q13 | Latest `close` equal to zero or negative. | **Resolved (2026-12-08): D38.** |
| Q14 | Criterion for emitting a value as an exact JSON number (ADR 0002). | **Resolved (2026-12-08):** ADR 0002, implementation note on the JSON number check. |
| Q15 | Search: endpoint path and parameter name. | **Resolved (2026-12-08):** `GET /instruments?query={text}` (search spec). |
| Q16 | Search: response shape and fields. | **Resolved (2026-12-08):** `{ "instruments": [...] }` with `id`, `ticker`, `name` and `type`; no prices (search spec). |
| Q17 | Search: order of the results. | **Resolved (2026-12-08):** `id` ascending (search spec). |
| Q18 | Search: normalization and limits of the query. | **Resolved (2026-12-08):** a single string; no `Cc` character, checked before trimming; `String.prototype.trim()`; not empty; at most 255 code points (search spec). |
| Q19 | Search: letter case of non-ASCII letters. | **Resolved (2026-12-08): D40.** |
| Q20 | Order submission: endpoint path and location of the user id. | **Resolved (2026-12-09):** `POST /users/{userId}/orders` (submit-order spec). |
| Q21 | Order submission: status and body of a persisted order, `REJECTED` included. | **Resolved (2026-12-09):** `201 Created` for every persisted order, with the order in the body (submit-order spec). |
| Q22 | Order submission: unknown fields and explicit `null` values. | **Resolved (2026-12-09):** both refused, with static errors that never echo the request (submit-order spec). |
| Q23 | Order submission: a request whose media type is not JSON. | **Resolved (2026-12-09):** `415 unsupported-media-type`, including an absent `Content-Type` (submit-order spec). |
| Q24 | Order cancellation: endpoint path and method. | **Resolved (2026-12-10):** `POST /users/{userId}/orders/{orderId}/cancel` (cancel-order spec). |
| Q25 | Order cancellation: status and body of a successful cancellation. | **Resolved (2026-12-10):** `200 OK` with the cancelled order (cancel-order spec). |
| Q26 | Order cancellation: the answer for an order of another user. | **Resolved (2026-12-10): D46.** |
| Q27 | Order cancellation: a repeated cancellation, and retries after a failure. | **Resolved (2026-12-10): D47.** |
| Q28 | Order cancellation: a request with a body (VAL-01). | **Resolved (2026-12-10):** the endpoint takes no body; any non-empty content is refused with a static error (cancel-order spec). |
