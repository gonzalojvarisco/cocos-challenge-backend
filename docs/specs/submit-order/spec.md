# Submit Order — Specification

- **Status:** Completed (2026-12-10). Approved (2026-12-09); Specify and Clarify completed; Q1, Q3 and Q20 to Q23 resolved (section 12). Plan approved (2026-12-09, [plan.md](plan.md)). Implemented in units 1–9 and documented in unit 10 ([implementation.md](implementation.md)); Verify completed ([submit-order-review.md](../../audits/submit-order-review.md)), with SO-01 to SO-03 resolved (`65ae0f4`) and SO-04 deferred to Phase 3 within PF-02; Postman `Submit Order` folder run against the local API (README, "Postman collection").
- **Feature:** submit a buy or sell order to the market.
- **Requirements:** FR-3.1 to FR-3.9, NFR-1 to NFR-4, NFR-6, NFR-9, NFR-10 ([requirements.md](../../requirements.md)).
- **Invariants:** INV-O1 to INV-O6, INV-B1 to INV-B6, INV-M1 to INV-M4, INV-A1 to INV-A3, INV-I1 to INV-I4, INV-N1 to INV-N4 ([domain/invariants.md](../../domain/invariants.md)).

This document states **what** order submission does and how it behaves. How it is built (locking, transactions, the `order_submissions` table, migrations, persistence and tests) is decided in the plan. Rules are referenced by id and not restated; their rationale lives in [assumptions.md](../../assumptions.md).

## 1. Purpose

A user submits a `BUY` or `SELL` order of type `MARKET` or `LIMIT`, for a quantity of shares or for an ARS amount. The order is recorded in `orders` with its status and values (`[C]`). The decision uses the user's available cash and shares, net of reservations (D3), derived from the order history exactly as the portfolio derives them (ADR 0004).

## 2. Scope

**In scope:**
- validation of the request, the user, the instrument and the numeric inputs;
- the quantity computed from an amount (D7, D44);
- the availability decision, with reservations (D3, D30);
- persistence of `FILLED`, `NEW` and `REJECTED` orders (D8, D11);
- idempotency through a client-supplied identity (D41);
- atomicity, per-user serialization and the failure contract (D18, D25, D45);
- the required functional test against a real PostgreSQL database (NFR-6).

**Out of scope:**
- by approved decisions:
  - the execution of `LIMIT` orders: they never fill by themselves (A3);
  - order cancellation: the next feature (D12);
  - creating `CASH_IN` and `CASH_OUT` movements (D12);
  - authentication;
  - market simulation;
  - price changes during an operation;
  - short selling (D37);
  - automatic retries (ADR 0005);
- by this specification, because no requirement asks for them:
  - reading or listing orders;
  - partial fills, fees, expiration or time in force;
  - rate limiting;
  - expiration of submission identities (ADR 0007).

## 3. Rules

1. **Execution price (D7, D21):**
   - for `MARKET`, the latest price of the instrument, read inside the operation; the order is validated and stored with that same price;
   - for `LIMIT`, the limit price.
2. **No price (D10, D33, D38):** a `MARKET` order on an instrument without a latest price (no `marketdata` row, or a latest `close` that is NULL, zero or negative) is an invalid request. A `LIMIT` order does not need a market price and is evaluated normally (D43).
3. **Quantity:** given directly, or computed from an amount as floor(amount / execution price), on both sides (D7, D44). The remainder of the amount is not used. A computed quantity of 0, or above the maximum quantity, is an invalid request (D9, D42).
4. **Availability (D3, D30):** an order is judged only on the available balance it reduces.
   - A `BUY` reduces the available cash by quantity × execution price. It is `REJECTED` if that leaves the available cash below zero. A cost exactly equal to the available cash is accepted (INV-N3). The amount is never compared with the available cash: only the cost is.
   - A `SELL` reduces the available shares of its instrument by the quantity. It is `REJECTED` if that leaves them below zero.
   - A `BUY` does not look at shares, and a `SELL` does not look at cash.
5. **Status:**
   - an accepted `MARKET` order is `FILLED`;
   - an accepted `LIMIT` order is `NEW`, whatever the relation between its price and the market (A3, INV-M4);
   - an order that fails the availability check is `REJECTED` and stores the computed quantity and the execution price (D11). `CANCELLED` is never created here.
6. **Effects (A6, D3, INV-B4, INV-B5):**
   - `FILLED` `BUY`: cash balance − quantity × price; holding + quantity.
   - `FILLED` `SELL`: cash balance + quantity × price; holding − quantity.
   - `NEW` `BUY`: reserved cash + quantity × price, so available cash − the same. The cash balance, the holding and the total account value (D4) are unchanged.
   - `NEW` `SELL`: reserved shares of its instrument + quantity, so its available shares − the same. Reserved cash, available cash and the holding are unchanged.
   - `REJECTED`: no effect.
7. **Instrument:** it must exist. The instrument whose `type` is exactly `MONEDA` is not tradable (D8, D39). A NULL `type`, or any other value (including `moneda`), is tradable.
8. **Historical inconsistencies (D29, D30, D31):** historical data is derived as it is, never corrected, and never blocks the user as a whole.
   - An operation is refused (`REJECTED`) only if it would leave below zero an available balance it reduces. It never creates a new negative balance, and never makes an existing one worse.
   - An operation that does not reduce a negative balance is evaluated normally. With a negative available cash, every `BUY` (`MARKET` or `LIMIT`) is `REJECTED`, and a `SELL` within the available shares is accepted.
   - With a negative holding (DB1), a `SELL` of that instrument is `REJECTED`; a `MARKET` `BUY` of it within the available cash is accepted and increases the holding; a `LIMIT` `BUY` of it only reserves cash and leaves the holding unchanged.
   - The portfolio's `financialInconsistency` indicator may stay `true` after an accepted operation, because of the pre-existing data, never because of the new operation. It may become `false` when an operation corrects every existing inconsistency, for example a `MARKET` `BUY` that brings the only negative holding to zero.
9. **Derivation and order (ADR 0004, D35):** the available balances are derived from the user's full history with the same derivation the portfolio uses. They are sums, so they do not depend on the order of the history; D35 orders only the average-cost fold. An order's `datetime` is the server time at its creation, in UTC (A2). It is not guaranteed to be monotonic; the limitation of D35 applies.

## 4. API contract

### Request

`POST /users/{userId}/orders` (Q20)

```
POST /users/1/orders HTTP/1.1
Content-Type: application/json
Idempotency-Key: 8e03978e-40d5-43e8-bc93-6894a57f9324

{ "instrumentId": 47, "side": "SELL", "type": "MARKET", "amount": 1000 }
```

| Element | Rule |
|---|---|
| `userId` (path) | Canonical decimal, from 1 to 2147483647, as in the portfolio (Q12) |
| `Idempotency-Key` (header) | Required. Format and semantics: section 5 (D41) |
| `Content-Type` (header) | Media type `application/json`, in any letter case, with any parameters. Anything else, including an absent header, is `415 unsupported-media-type` (Q23) |
| `instrumentId` | Required. A JSON integer from 1 to 2147483647 |
| `side` | Required. Exactly `BUY` or `SELL` (D12) |
| `type` | Required. Exactly `MARKET` or `LIMIT` |
| `quantity` | A JSON integer from 1 to 2147483647 (D42) |
| `amount` | A JSON number from 0.01 to 99999999.99, with at most 2 decimals (D42) |
| `price` | Required for `LIMIT`, and must be absent for `MARKET` (D8). A JSON number from 0.01 to 99999999.99, with at most 2 decimals (D42) |

- **Exactly one** of `quantity` and `amount` (D8).
- **Unknown fields** are refused (Q22). This decides VAL-01 for this endpoint.
- **Explicit `null`** is invalid in every field: an optional field is omitted (Q22).
- **Numbers** are JSON numbers, validated after `JSON.parse` (D42, ADR 0002). Strings, booleans and non-finite values are invalid.
- **The body** must be a JSON object.
- **The query string** is ignored and never logged, as in the portfolio and the search.

**Character encoding.** The contract covers UTF-8: a `charset` parameter of `utf-8` in any letter case, an empty one, or none. The global JSON parser handles other values before this endpoint is reached; with the installed versions, it accepts `utf-16`, `utf-16le`, `utf-16be`, `utf-32`, `utf-32le`, `utf-32be`, `utf-7` and `utf-7-imap`, and answers `415 unsupported-encoding` to `utf8`, `latin1`, `us-ascii` and unknown names (section 13). That behavior belongs to the parser, and the contract does not guarantee it.

**Absent or empty body**, with `Content-Type: application/json`:
- `Content-Length: 0`, or an empty chunked body, is read as `{}`: `400 validation-failed`, with an error for each required field;
- a request with no body at all is read as no body: `400 validation-failed`, with an error on `body`.

### Successful response

`201 Created`, `Content-Type: application/json`, for every persisted order, `REJECTED` included (Q21). A `REJECTED` order is an outcome, not an error (D8).

```json
{
  "id": 12,
  "userId": 1,
  "instrumentId": 47,
  "side": "SELL",
  "type": "MARKET",
  "status": "FILLED",
  "quantity": 3,
  "price": 300,
  "datetime": "2026-12-09T15:04:05.123Z"
}
```

| Field | Type | Meaning |
|---|---|---|
| `id` | integer | The order id |
| `userId`, `instrumentId` | integer | As requested |
| `side`, `type` | string | As requested |
| `status` | string | `FILLED`, `NEW` or `REJECTED` |
| `quantity` | integer | The stored `size`: given, or computed from the amount |
| `price` | number | The stored price: the execution price (D11, D21) |
| `datetime` | string | Creation time, ISO 8601 in UTC |

- The response carries no balances: the portfolio is their source.
- No `Location` header: there is no endpoint to read an order.
- Every number passes the JSON number check of ADR 0002. Within the limits of D42, it cannot fail for this body.

### Errors

All errors are RFC 9457 Problem Details (`application/problem+json`) with a stable `code`.

| Case | Status | `code` |
|---|---|---|
| Body over 10 KB | 413 | `payload-too-large` |
| Unsupported `charset` or `Content-Encoding` | 415 | `unsupported-encoding` |
| Malformed JSON, or a top-level `null`, string, number or only whitespace | 400 | `malformed-json` |
| Unknown route or method | 404 | `route-not-found` |
| Media type other than `application/json`, or absent | 415 | `unsupported-media-type` |
| Invalid path, header or body | 400 | `validation-failed` |
| Unknown user | 404 | `user-not-found` |
| Identity already used with different content | 409 | `idempotency-key-reused` |
| Unknown instrument | 404 | `instrument-not-found` |
| Instrument of type `MONEDA` | 422 | `cash-instrument-not-tradable` |
| `MARKET` order without a latest price | 422 | `price-unavailable` |
| Amount that yields 0 shares | 422 | `zero-quantity` |
| Amount that yields more than 2147483647 shares | 422 | `quantity-out-of-range` |
| Retryable technical failure (D45) | 503 | `temporarily-unavailable` |
| Any other failure | 500 | `internal-error` |

**Validation errors (`400 validation-failed`):**
- Path, header and body are validated together, and every error is reported in one response, in that order.
- `errors[].path` takes only fixed values: `userId`, `Idempotency-Key`, `body`, `instrumentId`, `side`, `type`, `quantity`, `amount` and `price`. `body` is the root marker (VAL-02): a body that is not an object, a missing body, the rule "exactly one of `quantity` and `amount`" and unknown fields are reported on it.
- Unknown fields produce a single error on `body`, whatever their number. It never contains their names. Special names such as `__proto__` and `constructor` are unknown fields like any other (section 13).
- Messages are static. They never contain a value, a field name or any other text from the request.

**Order of precedence.** The first failure wins:
1. The global JSON parser runs before routing, for every path and method: `413`, `415 unsupported-encoding`, `400 malformed-json`.
2. Routing: `404 route-not-found`.
3. Media type: `415 unsupported-media-type`.
4. Validation of path, header and body together: `400 validation-failed`.
5. The user: `404 user-not-found`.
6. The identity (section 5): an identity already used with the same content is answered with the replay; with different content, `409`. This step precedes the instrument, so different content with an unknown instrument is `409`, not `404`.
7. The instrument: `404 instrument-not-found`, then `422 cash-instrument-not-tradable`.
8. The execution price: `422 price-unavailable`.
9. The quantity: `422 zero-quantity` or `422 quantity-out-of-range`.
10. The availability decision: `201` with `FILLED`, `NEW` or `REJECTED`.

A technical failure from step 5 onwards is answered with `503` or `500` (D45). A `503` can also come before the transaction starts: no database connection was obtained within `DB_CONNECTION_TIMEOUT_MS`, or none could be established (PERS-02; plan, T2 and T4).

## 5. Idempotency (D41)

- **Identity:** the `Idempotency-Key` header, required, scoped per user (ADR 0007). The same key under two users is two identities.
- **Format:**
  - the key is 1 to 255 characters from `A`–`Z`, `a`–`z`, `0`–`9`, `-`, `.`, `_` and `~`;
  - it is compared exactly, with letter case;
  - it is sent either bare (`abc`) or as a quoted string (`"abc"`): both forms are the same identity;
  - a UUID is recommended, not required;
  - a missing, empty or repeated header, or any other value, is `400 validation-failed` on `Idempotency-Key`;
  - the key is never logged and never appears in a response.
- **Content:** the validated command, compared by value:
  - `instrumentId`, `side`, `type`, `price` or its absence, and the mode with its value: `quantity` or `amount`;
  - the order of the JSON properties does not matter, and `1000` and `1000.00` are the same value;
  - `quantity` and `amount` are different content even when they yield the same quantity;
  - the path's `userId` is the scope, not content. Other headers are not content.
- **Same identity, same content:** the replay. It returns the original status (`201`) and the original body, without evaluating the order again. It does not depend on later changes of prices, balances, holdings or the order's status: a `MARKET` order keeps its original price, a `REJECTED` order stays `REJECTED` even if the cash is now enough (INV-I3), and a `NEW` order is returned as `NEW` even if it was later cancelled.
- **Same identity, different content:** `409 idempotency-key-reused`. Nothing is persisted, and the identity stays bound to its original order.
- **Atomicity:** an order and its identity are persisted in the same transaction, or neither is (D18). An identity is recorded only together with an order.

### Outcomes and the identity

| Outcome | Persisted | Identity consumed | Next request, same content | Next request, different content |
|---|---|---|---|---|
| `400`, `413`, `415` | No | No | Evaluated normally | Evaluated normally |
| `404 user-not-found` | No | No | Evaluated normally | Evaluated normally |
| `404 instrument-not-found`, `422` | No | No | Evaluated again; may now succeed if the data changed | Evaluated normally |
| `201` (`FILLED`, `NEW`, `REJECTED`) | The order and its identity, atomically | Yes | Replay | `409` |
| Replay | Nothing new | Already | Replay | `409` |
| `409` | Nothing | Stays bound to the original order | Replay | `409` |
| `503` | No new effect of this attempt | Not by this attempt | Replay if an earlier attempt persisted an order; otherwise evaluated normally | `409` if an earlier attempt persisted an order; otherwise evaluated normally |
| `500` with rollback | No | No | Evaluated normally | Evaluated normally |
| `500` with an uncertain commit | Unknown | Unknown | Replay if it was committed; otherwise evaluated normally | `409` if it was committed; otherwise evaluated normally |
| Committed, response lost | Yes | Yes | Replay | `409` |

In every case, at most one order exists per identity.

### Failures (D45)

- **`503 temporarily-unavailable`** is answered only for a recoverable failure before the transaction starts, or with a confirmed rollback: a lock timeout, a deadlock, or a failure to obtain a database connection (PERS-02; plan, T4). It guarantees that the current attempt persisted nothing new. It does not say that no order exists for the identity: an earlier attempt may have created it.
- **`500 internal-error`** makes no claim about persistence. The transaction may have been rolled back, committed with the response failing afterwards, or ended with an uncertain commit (for example, the connection dropped during the commit).
- **Resolution:** a client that receives a `503` or a `500`, or no response at all, retries with the same key and the same content. The retry returns the replay if the order was committed, or evaluates the request if it was not; it never creates a second order.
- `503` carries no `Retry-After` header (API-01; plan, T5).

### Differences from the IETF draft

The contract follows the Internet-Draft "The Idempotency-Key HTTP Header Field" (`draft-ietf-httpapi-idempotency-key-header-09`, 2026-11-21, an active draft and not an RFC). It does not claim conformance; the deliberate differences are:

| Topic | Draft -09 | This API |
|---|---|---|
| Value syntax | A Structured Field String (quoted) | Quoted or bare, normalized to the same identity |
| Key format | Opaque; UUID recommended | Opaque, restricted to 1–255 unreserved characters; UUID recommended |
| Same key, different payload | `422` | `409 idempotency-key-reused` (Architecture §8) |
| Request still in progress | `409` | Never observed: the per-user lock serializes it, and it then gets the replay, or `503` if the lock wait times out |
| Missing key | `400` | `400 validation-failed` |
| Expiration | Should be documented | No expiration (ADR 0007) |
| Fingerprint | Optional; methods listed | Value comparison of the validated command |

## 6. Numeric inputs (D42)

| Input | Accepted |
|---|---|
| `price`, `amount` | 0.01 to 99999999.99, with at most 2 decimals: at most 10 significant digits |
| `quantity` | Integers from 1 to 2147483647 |
| Computed quantity | From 1 to 2147483647; 0 is `422 zero-quantity`, above is `422 quantity-out-of-range` |

- **Validation applies to the parsed number**, written in its shortest decimal form (`String(n)`, ADR 0002). Every value inside the accepted range with at most 2 decimals is read exactly.
- **Limitations of `JSON.parse`, accepted:**
  - digits beyond the precision of a double are lost before validation: `100.0000000000000001` is read as `100` and accepted. The API does not reject every written form with more than 2 decimals, only the parsed values that have them;
  - `1000.00` is read as `1000`, and `10.0` as the integer `10`;
  - exponent notation is valid JSON and is read by value: `1E-2` is `0.01`;
  - `-0` is read as `0`, and is invalid because it is not positive;
  - a value too large for a double (`1e400`) is read as `Infinity` and refused: non-finite values are invalid;
  - with duplicate properties, the last one wins (`{"quantity":1,"quantity":2}` is read as `2`).
- **No silent rounding after parsing:** money is integer cents (`bigint`). The floor of D7 is the only truncation, and it is specified. Comparisons are exact. Values reach `NUMERIC(10, 2)` and `INT` already within their ranges (ADR 0006).
- **The cost** (quantity × price) can reach about 2.1 × 10^17 ARS, about 2.1 × 10^19 cents, above the `int64` range. It is computed exactly with `bigint`, and is neither stored nor emitted.

## 7. Scenarios

| Scenario | Result |
|---|---|
| `MARKET` `BUY` within the available cash | `201`, `FILLED` at the latest price |
| `LIMIT` `BUY` within the available cash | `201`, `NEW`; reserves quantity × limit price |
| `LIMIT` `SELL` within the available shares | `201`, `NEW`; reserves the shares |
| `BUY` whose cost exceeds the available cash | `201`, `REJECTED`, with the computed quantity and the execution price |
| `SELL` above the available shares | `201`, `REJECTED` |
| `MARKET` order without a latest price | `422 price-unavailable`; nothing persisted |
| `LIMIT` order without a latest price | Evaluated normally (D43) |
| Order on the `MONEDA` instrument | `422 cash-instrument-not-tradable` |
| Retry with the same identity and content | The original response |

## 8. Edge cases

| Case | Result |
|---|---|
| Available cash 1000, `BUY` 10 @ 100 | Accepted (cost equal to the available cash) |
| Available cash 999.99, `BUY` 10 @ 100 | `REJECTED`, storing 10 and 100 |
| Available cash 1000, `BUY` by amount 1000.01 @ 100 | 10 shares costing 1000: accepted |
| Available cash 0.30 from movements of 0.10 and 0.20, `BUY` 3 @ 0.10 | Accepted exactly (INV-N3) |
| Amount 1000 @ 300 | 3 shares; 100 unused |
| Amount 0.30 @ 0.10, amount 0.29 @ 0.10 | 3 shares; 2 shares |
| Amount 99.99 @ 100 | `422 zero-quantity` |
| Amount 21474836.47 @ 0.01 | 2147483647 shares: valid |
| Amount 21474836.48 @ 0.01 | `422 quantity-out-of-range` |
| `SELL` by amount 1000 @ 300 | Sells 3 shares, if available (D44) |
| `BUY` 2147483647 @ 99999999.99 without cash | `REJECTED`, with storable values |
| `price` 99999999.99 / 100000000 | Valid / `400` |
| `price` 99999999.995 | `400`: 3 decimals |
| `price` 99999999.999999999 | Read as 100000000: `400` |
| `price` 0.01 / 0.001 / 0 / -0 / 1E-2 | Valid / `400` / `400` / `400` / valid |
| `price` `"12.30"` (a string) or `null` | `400` |
| `LIMIT` `BUY` above the market price | `NEW` (INV-M4) |
| Latest `close` NULL, 0 or negative, `MARKET` | `422 price-unavailable` (D38) |
| Instrument with a NULL `type`, or `moneda` | Tradable |
| Selling the whole holding | Accepted |
| User without orders | Every `BUY` and `SELL` is `REJECTED` |
| `NEW` orders reserving cash or shares | Only the remaining available balance counts |
| Body `[]` / `{}` / no body | `400` on `body` / `400` per required field / `400` on `body` |
| Unknown field, including `__proto__` or `constructor` | `400`, one static error on `body` |
| `side` `buy` (lowercase) or `CASH_IN` | `400` |
| Both, or neither, of `quantity` and `amount` | `400` on `body` |
| `price` on a `MARKET` order, none on a `LIMIT` order | `400` on `price` |
| Unknown query parameters | Ignored |
| Invalid `userId` with malformed JSON | `400 malformed-json` (the parser runs first) |
| `Content-Type: text/plain`, `application/merge-patch+json`, or none | `415 unsupported-media-type` |

## 9. Concurrency and idempotency

The concurrency and failure scenarios of [domain/invariants.md](../../domain/invariants.md), section 8, and AC-NF-06 are unchanged. This feature verifies those that need only order submission; the others need cancellation and are verified in Cancel Order:

| Verified in Submit Order | Verified in Cancel Order |
|---|---|
| CS-01, CS-02, CS-03, CS-06, CS-07, CS-08, CS-09, CS-10, CS-11, CS-12, CS-14, CS-15, CS-17 | CS-04, CS-05, CS-13, CS-16 |

CS-07 starts from a `NEW` `SELL` created as test data.

Submission scenarios of this feature:

| Id | Situation | Expected result |
|---|---|---|
| SO-C1 | A retry arrives while the original attempt holds the user's lock | It waits. If the original committed, it gets the replay; if the original ended in a rollback, it is evaluated normally. If the wait exceeds the lock timeout, it gets `503`, and a later retry gets the replay or a normal evaluation |
| SO-C2 | Two users submit with the same key at the same time | Two independent orders |
| SO-C3 | A retry after a `503` | Evaluated normally if no earlier attempt persisted an order, otherwise the replay. At most one order |
| SO-C4 | The original attempt is answered `422`, the data changes, and the client retries with the same key | The retry is evaluated again and may create the order |
| SO-C5 | The commit outcome is uncertain, or the response is lost | A retry with the same key and content returns the replay if the order was committed, or evaluates the request if it was not. Never two orders. How a test induces it is decided in the plan |

## 10. Consistency with the portfolio

- One derivation: the available cash the submission uses is the `availableCash` the portfolio reports for the same state (ADR 0004).
- After a `201`, the next portfolio read reflects the order (D23):
  - a `FILLED` order moves the cash balance and the positions;
  - a `NEW` `BUY` changes `reservedCash` and `availableCash`, not `totalValue`;
  - a `NEW` `SELL` changes no field of the portfolio response, which does not expose available quantities (Q8). It is observable through the next `SELL`.
- A concurrent portfolio read sees an order entirely or not at all (D24, CS-09).

## 11. Logging (ADR 0008)

Never logged: the body, amounts, prices, quantities, balances, the `Idempotency-Key` and the query string. The access log holds the route pattern only. Unexpected errors are logged through the allowlist serializer (SEC-01).

## 12. Clarify outcomes

| Question | Outcome |
|---|---|
| Q1 | Idempotency contract: D41 and section 5 |
| Q3 | Numeric inputs: D42 and section 6 |
| Q20 | `POST /users/{userId}/orders` |
| Q21 | `201 Created` for every persisted order, `REJECTED` included |
| Q22 | Unknown fields and explicit `null` refused; static errors |
| Q23 | `415 unsupported-media-type` for any media type other than `application/json`, including an absent one |
| S1, S2 | D43 (`LIMIT` without a market price), D44 (amount on `SELL`) |
| Failure contract | D45 |
| CS-17 | Added to [domain/invariants.md](../../domain/invariants.md) |

Earlier findings that apply, each resolved in the stage shown ([foundation-review.md](../../audits/foundation-review.md), [portfolio-review.md](../../audits/portfolio-review.md)):

| Finding | Stage |
|---|---|
| VAL-01 | Decided here: unknown fields are refused. Implemented and verified in Implement and Verify |
| VAL-02 | Defined here: the root marker `body`. Implemented and verified in Implement and Verify |
| PF-01 | Plan (a migration that excludes `NaN`, the update of ADR 0006), Implement. The `marketdata.close` part stays in Phase 3 |
| TEST-02 | Implement, before the first new migration |
| PERS-02 | Plan: pool and idle-transaction timeouts, and whether waiting for a connection is a `503` |
| PERS-03 | Plan and Implement: the response includes `datetime`, read only through Drizzle |
| PERS-04 | Plan |
| API-01 | Plan: whether `503` carries `Retry-After`; if adopted, it is added to this contract |
| SEC-01 | Verify (AC-OR-28) |
| ADR 0007 | Plan: final design of the identity storage |

How each was resolved, with its commit: [implementation.md](implementation.md), section 3. The Verify step still reviews SEC-01 (AC-OR-28), VAL-01 and VAL-02.

## 13. Technical evidence (Clarify, 2026-12-09)

Checked on a disposable copy, with Node.js 24.23.0, Express 5.3.0, body-parser 2.4.0, iconv-lite 0.7.3 and zod 4.6.7, against the real application (`createApp`) with a probe route:
- **Charsets:** body-parser accepts any `charset` starting with `utf-` that iconv-lite can decode. Accepted: `utf-8` (any case), an empty `charset`, `utf-16`, `utf-16le`, `utf-16be`, `utf-32`, `utf-32le`, `utf-32be`, `utf-7`, `utf-7-imap`. Refused with `415 unsupported-encoding`: `utf8`, `utf-9`, `latin1`, `us-ascii`.
- **Media types:** `application/json` is parsed in any letter case and with any parameters. `text/plain`, `application/merge-patch+json` and an absent `Content-Type` are not parsed: the body is `undefined`.
- **Empty bodies:** `Content-Length: 0` and an empty chunked body are read as `{}`; a request with no body framing is read as `undefined`.
- **Global parser:** it runs before routing. Malformed JSON is `400 malformed-json` on an unknown path and with `GET`; an 11 KB body is `413`; `charset=latin1` is `415`; only valid JSON reaches `404 route-not-found`.
- **Strict mode:** a top-level `null`, string or whitespace is `malformed-json`; an array reaches the handler.
- **zod `strictObject`:** its default message lists the unknown keys (`Unrecognized keys: "…"`), so the message must be replaced with a static one; with it, `__proto__`, `constructor`, `prototype`, `toString`, `hasOwnProperty`, `valueOf`, `__defineGetter__` and `isPrototypeOf` are all refused as unknown, with `path` empty, and `Object.prototype` is not polluted. `z.number()` refuses `Infinity`, `-Infinity` and `NaN`.
- **`JSON.parse`:** the results of section 6. Duplicate properties keep the last value.
- **Headers:** Node.js joins a repeated `Idempotency-Key` as `aaa, bbb` (`headersDistinct` keeps both), trims surrounding spaces, and keeps quotes.

## 14. Acceptance criteria

AC-OR-01 to AC-OR-12 and AC-NF-01 to AC-NF-06 are in [requirements.md](../../requirements.md); AC-OR-11, AC-OR-12 and AC-NF-03 were refined in this Clarify step. All criteria use test data created by the tests.

- **AC-OR-13** — A persisted order is answered `201` with exactly the fields of section 4, as JSON numbers that pass the check of ADR 0002, and `datetime` in ISO 8601 UTC.
- **AC-OR-14** — A `REJECTED` order is answered `201` with `status` `REJECTED`, the computed quantity and the execution price (the latest price for `MARKET`, the limit price for `LIMIT`), and has no effect on cash, holdings or reservations.
- **AC-OR-15** — A `LIMIT` `BUY` or `SELL` stays `NEW` even when its price crosses the latest market price (INV-M4).
- **AC-OR-16** — A `LIMIT` order on an instrument without a latest price is evaluated normally and, within the available balance, is `NEW` (D43).
- **AC-OR-17** — A `MARKET` order on an instrument with no `marketdata` row, or whose latest `close` is NULL, zero or negative, is `422 price-unavailable`, and nothing is persisted.
- **AC-OR-18** — The quantity from an amount is the exact floor, for `BUY` and `SELL`; the remainder is unused, and a `BUY` is judged on its cost, not on the amount (D7, D44).
- **AC-OR-19** — An amount that yields 0 shares is `422 zero-quantity`, and one that yields more than 2147483647 shares is `422 quantity-out-of-range`. Nothing is persisted, and the identity is not consumed.
- **AC-OR-20** — The numeric limits of D42: the boundaries (0.01, 99999999.99, 1 and 2147483647) are accepted. Values outside them, parsed values with more than 2 decimals, non-integer quantities, `-0`, non-finite values, strings, booleans and `null` are `400`.
- **AC-OR-21** — The body rules: unknown fields, including `__proto__` and `constructor`, produce one static error on `body` that contains no request text; `null` is invalid; both or neither of `quantity` and `amount`; `price` required for `LIMIT` and absent for `MARKET`; exact enums; a body that is an array, empty or missing; malformed JSON. Every error message is static.
- **AC-OR-22** — An absent `Content-Type`, `text/plain` or `application/merge-patch+json` is `415 unsupported-media-type`. `application/json` with `charset=utf-8` in any case, or with no charset, is accepted.
- **AC-OR-23** — Unknown query parameters are ignored.
- **AC-OR-24** — The order of precedence of section 4, with representative pairs: an invalid `userId` with malformed JSON is `400 malformed-json`; an absent `Content-Type` with an invalid `userId` is `415`; path, header and body errors appear together; different content under a used identity with an unknown instrument is `409`.
- **AC-OR-25** — An unknown instrument is `404 instrument-not-found`; the `MONEDA` instrument is `422 cash-instrument-not-tradable`; instruments with a NULL `type` or `moneda` are tradable.
- **AC-OR-26** — Consistency with the portfolio: a `BUY` whose cost equals the reported `availableCash` is accepted, and one 0.01 above is `REJECTED`. After a `201`, the next read reflects the order: `FILLED` moves cash and positions; `NEW` `BUY` changes `reservedCash` and `availableCash` but not `totalValue`; `NEW` `SELL` leaves the response unchanged and makes a following `SELL` above the remaining shares `REJECTED`.
- **AC-OR-27** — Historical inconsistencies (D30): with a negative available cash, a `BUY` is `REJECTED` and a `SELL` within the available shares is accepted. With a negative holding, a `SELL` of it is `REJECTED`, a `MARKET` `BUY` of it increases the holding, and a `LIMIT` `BUY` of it only reserves cash. `financialInconsistency` stays `true` while any historical inconsistency remains, and becomes `false` once an operation corrects all of them.
- **AC-OR-28** — The logs of accepted, rejected and failed submissions contain neither the body, amounts, prices, quantities nor the `Idempotency-Key`.
- **AC-OR-29** — When the user's lock is held beyond the lock timeout, the submission is `503 temporarily-unavailable`, persists nothing and does not consume the identity.
- **AC-OR-30** — A missing, empty, repeated or invalid `Idempotency-Key`, or one longer than 255 characters, is `400 validation-failed` on `Idempotency-Key`. `"k"` and `k` are the same identity.
- **AC-OR-31** — A retry with the same identity and content returns the original status and body for `FILLED`, `NEW` and `REJECTED` orders, with no new order and no new effect. A `REJECTED` order is not evaluated again, even if the cash is now enough (CS-15).
- **AC-OR-32** — The replay returns the original body even after the order's status changed. Until Cancel Order exists, the change is made by the test data.
- **AC-OR-33** — Different content under a used identity is `409 idempotency-key-reused`, with no effect; `quantity` and `amount` that yield the same quantity are different content; a different property order, or `1000` and `1000.00`, are the same content and get the replay.
- **AC-OR-34** — The identity is scoped per user: the same key under two users creates two independent orders.
- **AC-OR-35** — Outcomes that persist nothing (`400`, `404`, `409`, `415`, `422`, `503`) do not consume the identity: a later request with that key is evaluated normally.
- **AC-OR-36** — CS-17: two concurrent submissions with the same identity and different valid contents create exactly one order; the other is `409` and has no effect.
- **AC-OR-37** — A failure injected after the order is written and before its identity is written persists neither of them.
- **AC-OR-38** — When the response is lost after the commit, or the commit outcome is uncertain, a retry with the same identity and content never creates a second order: it returns the replay if the order was committed.
- **AC-OR-39** — The replay of a `MARKET` order keeps its original price after the instrument's `marketdata` changes.
