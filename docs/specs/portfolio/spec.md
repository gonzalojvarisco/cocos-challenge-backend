# Portfolio — Specification

- **Status:** Approved (2026-12-08). Specify and Clarify completed; Q7 to Q14 resolved (section 8). Implemented (`09ebbfd`); Verify completed ([portfolio-review.md](../../audits/portfolio-review.md)).
- **Feature:** read a user's portfolio.
- **Requirements:** FR-1.1 to FR-1.9, NFR-4, NFR-9 ([requirements.md](../../requirements.md)).
- **Invariants:** INV-P1, INV-P3 to INV-P6, INV-B3, INV-B4, INV-N1, INV-N4 ([domain/invariants.md](../../domain/invariants.md)).

This document states **what** the portfolio returns and how it behaves. How it is built is decided in the plan. Rules are referenced by id and not restated; their rationale lives in [assumptions.md](../../assumptions.md).

## 1. Purpose

> "La respuesta deberá devolver el valor total de la cuenta de un usuario, sus pesos disponibles para operar y el listado de activos que posee (incluyendo cantidad de acciones, el valor total monetario de la posición ($) y el rendimiento total (%))." ([challenge.md](../../challenge.md))

## 2. Scope

**In scope**
- Reading the portfolio of one user, identified by id.
- Total account value, cash balance, reserved and available cash, and the list of positions, with the two indicators of D31.

**Out of scope**
- Writes of any kind. The portfolio only reads.
- Authentication: any client can read any user's portfolio `[C]`. Documented limitation.
- Daily return (`close` versus `previousClose`): not requested (D1, I2).
- Valuation at past dates, pagination, and average cost or available quantity per position (Q8).
- Short selling: a negative holding is a historical inconsistency, not a short position (D37).

## 3. Rules

Each value comes from the user's orders and the latest prices only (INV-P1).

| Value | Rule | Refs |
|---|---|---|
| Cash balance, holdings, reservations | Derived from all the user's orders, in the order `datetime ASC, id ASC` | A6, D3, D35 |
| Average cost | Weighted average of the current position; a holding ≤ 0 has none, and the BUY that turns it positive sets it | D2, D37 |
| Latest price | `close` of the instrument's most recent `marketdata` row by `date`. A NULL, zero or negative `close` in that row means no price; older rows are not used | A1, D33, D38 |
| Listed positions | Instruments other than the cash instrument with holding > 0 | D5, D39, INV-P5 |
| Quantity | The holding: `FILLED` orders only. Reserved shares do not reduce it | FR-1.4, A6 |
| Market value | quantity × latest price; unknown when there is no latest price | FR-1.2, D6 |
| Total return (%) | (market value − cost basis) / cost basis × 100, with cost basis = quantity × average cost; unknown when there is no latest price | D1, D6 |
| Reserved cash | Σ size × price of the `NEW` BUY orders | D3 |
| Available cash | Cash balance − reserved cash | D3, FR-1.1 |
| Total account value | Cash balance + Σ market value of the listed positions that have a latest price. Reserved cash is not subtracted | D4, FR-1.6 |
| Partial valuation | Set if and only if a listed position has no latest price | D6, INV-P6 |
| Financial inconsistency | Set if and only if available cash < 0 or the available shares of any instrument < 0, including the cash instrument, which is never listed | D31, D39, INV-P6 |
| Precision | Exact arithmetic. Balances and market values are exact in cents; only the return needs rounding: once, HALF_UP to 2 decimals, ties away from zero | D16, D27, D28, D34, ADR 0002 |
| Read consistency | All the data of one response comes from one consistent snapshot (section 6) | D24, INV-P4, ADR 0005 §4 |

Values from inconsistent historical data are reported as they are, never clamped to zero or hidden: for example, a negative available cash (D31).

**Average cost after a negative holding (D37).** Common history: `FILLED` BUY 20 @ 10, then `FILLED` SELL 30 @ 12. The holding is −10, so the instrument is not listed and there is no average cost. "Literal" applies the D2 formula to the negative holding and is shown only to justify D37.

| Example | Then | Literal D2 | D37 |
|---|---|---|---|
| E1 | BUY 15 @ 20 → holding 5 | 40 | 20 |
| E2 | BUY 4 @ 20 (−6), BUY 4 @ 30 (−2), BUY 6 @ 40 → holding 4 | 3.33…, then −50, then 85 | none, none, then 40 |
| E3 | BUY 5 @ 20 (−5), BUY 10 @ 30 → holding 5 | 0, then 60 | none, then 30 |
| E4 | BUY 12 @ 20 → holding 2, then BUY 2 @ 30 → holding 4 | 70, then 50 | 20, then 25 (D2: (2 × 20 + 2 × 30) / 4) |
| E5 | BUY 10 @ 20 → holding exactly 0, then BUY 5 @ 30 → holding 5 | Division by zero at the first BUY | none, then 30 |
| E6 | BUY 20 @ 5 → holding 10 | 0, so a cost basis of 0 and a division by zero in the return | 5 |

## 4. API contract

### Request

`GET /users/{userId}/portfolio` (Q7)

| Parameter | Rule |
|---|---|
| `userId` (path) | Canonical decimal: digits only, no leading zero, no sign, exponent, decimal point, hexadecimal prefix or whitespace. Value between 1 and 2147483647 (Q12). Anything else is a validation error |

`01`, `+1`, `1.0`, `1e2`, `0x10`, `" 1"`, `-1`, `0` and `2147483648` are invalid. A percent-encoded path is decoded before validation, so `%31` reads as `1`, as URL equivalence allows.

### Successful response

`200 OK`, `Content-Type: application/json`.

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

The example uses the data of AC-PF-02, not the seed.

| Field | Type | Meaning |
|---|---|---|
| `userId` | integer | The requested user |
| `totalValue` | number | Total account value: `cashBalance` + Σ `marketValue` of the positions that have one (D4) |
| `cashBalance` | number | Cash balance (A6) |
| `reservedCash` | number | Cash reserved by `NEW` BUY orders (D3) |
| `availableCash` | number | `cashBalance` − `reservedCash` |
| `positions` | array | Listed positions, by `instrumentId` ascending (Q10); empty when there are none |
| `positions[].instrumentId` | integer | Instrument id |
| `positions[].ticker`, `positions[].name` | string or `null` | Instrument identification, as stored; `null` if stored as NULL |
| `positions[].quantity` | integer | Holding, > 0 |
| `positions[].marketValue` | number or `null` | `null` when the instrument has no latest price |
| `positions[].totalReturnPercent` | number or `null` | The return as a percentage (`20` means 20%); `null` when the instrument has no latest price |
| `partialValuation` | boolean | D6 |
| `financialInconsistency` | boolean | D31 |

- Amounts are in ARS (NFR-5). Monetary values and returns are JSON numbers with at most 2 decimals (D16), never `-0`.
- `cashBalance`, `availableCash` and `totalValue` can be negative only with inconsistent historical data.
- Every numeric field passes the check of the ADR 0002 implementation note (Q14): monetary values and returns meet both of its conditions, and integers (`userId`, `instrumentId`, `quantity`) are within `Number.MAX_SAFE_INTEGER`. Otherwise the request fails with `500`; nothing is emitted rounded or partially. 15 significant digits is a conservative guarantee, not a limit.

### Errors

All errors are RFC 9457 Problem Details (`application/problem+json`) with a stable `code`.

| Case | Status | `code` | Body |
|---|---|---|---|
| `userId` is not a valid identifier | 400 | `validation-failed` | `errors` names the path parameter; the input is never echoed |
| Unknown user | 404 | `user-not-found` | Static `detail` |
| A value cannot be emitted as an exact JSON number (ADR 0002) | 500 | `internal-error` | Generic body; the error is logged without financial data |
| No database connection within `DB_CONNECTION_TIMEOUT_MS`, or none can be established (PERS-02; ADR 0005 §6, decided in the order-submission plan, T2 and T4) | 503 | `temporarily-unavailable` | Generic body, no `detail`. Nothing was read; a retry is safe |
| Any other unexpected failure | 500 | `internal-error` | Generic body. A portfolio read takes no lock, so it never answers `503` for a lock timeout or a deadlock (ADR 0005) |

## 5. Scenarios

Each scenario is verified with data created by the test itself; none depends on the seed.

| Id | Situation | Expected |
|---|---|---|
| SC-01 | User with cash only | Cash in `cashBalance`, `availableCash` and `totalValue`; no positions |
| SC-02 | User with priced positions | Each position with quantity, market value and return; the total adds the cash balance and the market values |
| SC-03 | User with pending orders | `NEW` BUYs raise `reservedCash` and lower `availableCash`, not `totalValue`. `NEW` SELLs change neither the listed quantity nor the total |
| SC-04 | User with closed or sold-out positions | Instruments with holding ≤ 0 are not listed and add nothing |
| SC-05 | User with a position whose instrument has no price | The position is listed with `null` value and return; `partialValuation` is true; the total excludes it |
| SC-06 | User whose historical data is inconsistent | Values reported as they are; `financialInconsistency` is true |
| SC-07 | Unknown user, or malformed id | 404 or 400, nothing else |
| SC-08 | User with no orders | Everything zero, no positions, both indicators false |

## 6. Read consistency

**Guaranteed and verified by this feature:**
- **One snapshot.** Every query of a read (the user's existence, the orders, the instruments and the latest prices) sees the same snapshot. In PostgreSQL, a `REPEATABLE READ` transaction takes its snapshot at its first query, not when it begins. Changes committed **after** the snapshot is established are not visible to the rest of that read; changes committed before it are (AC-PF-36).
- **No user lock.** A read neither takes nor waits for the explicit write lock that operations hold on the user's row (ADR 0005 §1). The guarantee covers that lock only: PostgreSQL still takes its ordinary table-level read locks, and a schema change that locks a table exclusively, such as a migration, can still block a read (AC-PF-37).
- **Determinism:** the same data gives the same body (INV-P1, AC-PF-23).

Every operation writes a single `orders` row today, so a concurrent operation alone would not reveal a read that spans several snapshots. AC-PF-36 changes `orders` and `marketdata` in one concurrent transaction for that reason.

**Verified in the order-submission and cancellation features,** because they need order writes:
- read-after-write (D23, INV-P3): AC-OR-01, AC-CN-01, AC-CN-02;
- a read concurrent with an operation shows it entirely or not at all (D24, INV-P4): CS-09.

## 7. Edge cases

| Case | Expected | Refs |
|---|---|---|
| User with no orders | All amounts 0, `positions` empty, both indicators false | FR-1 |
| Cash movements not `FILLED` | No effect on any value | A6 |
| `CASH_OUT` | Lowers the cash balance by its size | A6 |
| `NEW` BUY | Raises `reservedCash` by size × price, lowers `availableCash`; `totalValue` unchanged; no position added | D3, D4 |
| `NEW` SELL | Listed quantity, market value and total unchanged | FR-1.4, D3 |
| `NEW` SELL on an instrument with holding ≤ 0 | Not listed; its available shares are negative, so `financialInconsistency` is true | D31 |
| Partial sale | Quantity drops; average cost unchanged | D2 |
| Sold to zero, then bought again | The average cost restarts from the new purchase | D2 |
| Holding below zero, then BUYs that make it positive, including through exactly zero | Section 3, examples E1 to E6 | D37 |
| Holding ≤ 0 | Not listed, adds nothing; a negative holding sets `financialInconsistency` | D5, D31 |
| Historical SELL on the cash instrument without a holding of it | Never listed; the cash balance follows A6; its negative available shares set `financialInconsistency` | D31, D39 |
| Historical BUY on the cash instrument (positive holding) | Never listed and not flagged; the cash balance follows A6. Documented limitation | D39 |
| Integer above `Number.MAX_SAFE_INTEGER` (for example a quantity) | 500 `internal-error` | ADR 0002 |
| Instrument without `marketdata` rows | No price: `null` value and return, partial valuation | D6, DB3 |
| Most recent row with a NULL, zero or negative `close`, older rows with a price | No price; the older price is not used | D33, D38 |
| Several `marketdata` rows | The most recent `date` decides, whatever the insertion order | A1 |
| Orders with the same `datetime` | Applied by `id`; the result is deterministic | D35 |
| `ticker` or `name` stored as NULL | Emitted as `null`; the order of the positions does not depend on them | Q10 |
| Average cost that does not terminate (for example 30.02 / 3) | The return uses the exact value, never a rounded average | D28 |
| Return exactly halfway between two cents, positive or negative | Rounded away from zero | D27, D34 |
| Tiny negative return that rounds to zero | Emitted as `0`, never `-0` | D34 |
| Negative cash balance | Reported negative; `financialInconsistency` true | D31 |
| Reserved cash larger than the cash balance | `availableCash` negative; `financialInconsistency` true | D31 |
| Both indicators at once | Independent: each is set by its own condition | INV-P6 |
| Orders of other users | No effect | D26 |
| Value whose JSON text would not represent it exactly | 500 `internal-error`; no partial or rounded body | ADR 0002, Q14 |
| `userId` in a non-canonical format or out of range | 400 `validation-failed` | Q12 |
| `userId` 2147483647 for a user that does not exist | 404: the id is valid | Q12 |

## 8. Clarify outcomes

| Id | Decision | Recorded in |
|---|---|---|
| Q7 | `GET /users/{userId}/portfolio` | Section 4 |
| Q8 | Adds `cashBalance` and `reservedCash`; no average cost or available quantity per position | Section 4 |
| Q9 | The cash instrument is never listed; D31 still covers its available shares; a positive holding of it is a documented limitation | D39 |
| Q10 | Positions by `instrumentId` ascending: deterministic, independent of NULL tickers and of the database collation | Section 4 |
| Q11 | Average cost after a non-positive holding | D37; examples in section 3 |
| Q12 | `userId` in canonical decimal, 1 to 2147483647 | Section 4 |
| Q13 | A NULL, zero or negative latest `close` means no price, for the portfolio and for order submission alike | D38 |
| Q14 | Monetary values and returns meet both conditions of the check; integers stay within `Number.MAX_SAFE_INTEGER`; 15 significant digits is a conservative guarantee | ADR 0002, implementation note |

## 9. Acceptance criteria

AC-PF-01 to AC-PF-12 in [requirements.md](../../requirements.md) apply as written. The criteria below add the contract, precision, consistency and edge-case expectations of this spec. All of them use data created by the tests.

**Contract**
- **AC-PF-13** — For an existing user, the response is `200` with exactly the top-level fields of section 4, and each position has exactly its six fields.
- **AC-PF-14** — A `userId` of `abc`, `0`, `-1`, `01`, `+1`, `1.0`, `1e2`, `0x10`, `" 1"`, `2147483648` or a 30-digit number gets `400` `validation-failed`, with `errors` naming the path parameter and without echoing the input.
- **AC-PF-15** — An unknown user gets `404` `user-not-found` as Problem Details. Refines AC-PF-11.
- **AC-PF-16** — Given positions in three instruments created in the order X, Y, Z, they are returned in the order X, Y, Z (`instrumentId` ascending).
- **AC-PF-17** — Given a historical `FILLED` BUY on the cash instrument, that instrument does not appear in `positions`.
- **AC-PF-38** — `userId` 2147483647 is valid: if that user does not exist, the response is `404`, not `400`.

**Values**
- **AC-PF-18** — Given a holding of 10 and a `NEW` SELL of 4, the position shows quantity 10 and market value 10 × latest price, and the total is unchanged.
- **AC-PF-19** — Given `FILLED` `CASH_IN` 1000, `FILLED` `CASH_OUT` 300, and `NEW`, `REJECTED` and `CANCELLED` cash movements, `cashBalance` and `availableCash` are 700.
- **AC-PF-20** — Given `marketdata` rows dated D1 (`close` 100) and D2 > D1 (`close` 120), inserted in either order, the latest price is 120.
- **AC-PF-21** — Given a most recent row with NULL `close` and an older row with `close` 100, the position has `null` value and return, and `partialValuation` is true.
- **AC-PF-33** — The same as AC-PF-21 with a most recent `close` of 0.
- **AC-PF-34** — The same as AC-PF-21 with a most recent `close` of −5.
- **AC-PF-22** — Given orders of another user, the portfolio is identical with and without them.
- **AC-PF-23** — Two consecutive reads with no change in between return identical bodies (INV-P1).

**Precision**
- **AC-PF-24** — Given `FILLED` BUYs of 1 @ 10.00 and 2 @ 10.01 and latest price 10.02, the return is 0.13. Rounding the average cost first would give 0.10.
- **AC-PF-25** — Given a `FILLED` BUY of 1 @ 800, a latest price of 799 gives a return of −0.13 (exact −0.125), and 801 gives 0.13.
- **AC-PF-26** — Given a `FILLED` BUY of 1 @ 800 and latest price 799.99, the return is `0` (exact −0.00125), never `-0`.
- **AC-PF-27** — Given a `FILLED` BUY of 2147483647 @ 99999999.99 and the same latest price, the market value 214748364678525163.53 fails the ADR 0002 check (its JSON text would be `214748364678525150`), so the response is `500` `internal-error` with a generic body.
- **AC-PF-35** — Given a `FILLED` BUY of 2000000000 @ 99999999.99 and the same latest price, the market value 199999999980000000 passes the check and is returned exactly, although it is above 10^13: the limit is a check, not a threshold. The cash balance, −199999999980000000, is returned exactly too, with `financialInconsistency` true.

**Inconsistent historical data**
- **AC-PF-28** — Given a `FILLED` `CASH_IN` 100 and a `NEW` BUY of 5 @ 100, `cashBalance` is 100, `reservedCash` 500, `availableCash` −400, `totalValue` 100, and `financialInconsistency` is true.
- **AC-PF-29** — Given a `FILLED` BUY 20 and a `FILLED` SELL 30 of one instrument, it is not listed, the total does not include it, and `financialInconsistency` is true.
- **AC-PF-30** — Given a position without a price and a negative holding in another instrument, both `partialValuation` and `financialInconsistency` are true.
- **AC-PF-31** — Given `FILLED` `CASH_IN` 1000 and the histories of section 3, the position shows (D37):
  - E2 with latest price 50: quantity 4, market value 200, return 25%, `cashBalance` 720;
  - E5 with latest price 36: quantity 5, market value 180, return 20%, `cashBalance` 810;
  - E6 with latest price 6: quantity 10, market value 60, return 20%, `cashBalance` 1060.

  `financialInconsistency` is false in all three.
- **AC-PF-39** — Given a `FILLED` `CASH_IN` 1000 and a historical `FILLED` SELL of 10 @ 1 on the cash instrument, with no holding of it, the cash instrument is not listed, `cashBalance` is 1010 (A6), and `financialInconsistency` is true (D31, D39).

**Read consistency**
- **AC-PF-36** — Given a read whose snapshot is already established, when another transaction then commits a `FILLED` order for the user and a newer `marketdata` row before the read finishes, the response reflects neither change, and the next read reflects both.
- **AC-PF-37** — Given another transaction holding the write lock on the user's row (as an operation does), a read completes without waiting for it, well within the lock timeout, and returns the state before that transaction.

**Logging**
- **AC-PF-32** — The request's log line contains no financial value (amounts, prices, quantities, balances or returns) and no personal data (ADR 0008).
