# ADR 0002 — Money and quantity arithmetic

- **Status:** Accepted (2026-12-07): option A. Implementation note on the JSON number check added (2026-12-08, Q14). Implementation note on HTTP inputs added (2026-12-09, Q3, D42). The quantity representation aligned with the implementation of order submission (2026-12-09): no `Quantity` class.
- **Date:** 2026-12-07
- **Related:** D7, D16, D27, D28, D34, D42, INV-N1–INV-N4, DB8, DB9, Q3, Q14

## Context

All monetary calculations must be exact. Every reported value must equal the exact result rounded once, HALF_UP, to 2 decimals (D16, D27, D28).

The values involved:
- **Prices** are stored as `NUMERIC(10, 2)` (DB9). `pg` returns them as strings.
- **Quantities** are integers stored as `INT`.
- **Products** can exceed 2^53: a `size` up to 2^31 multiplied by a price up to 10^10 cents, so JavaScript `number` is unsafe even for integer cents.
- **Non-terminating divisions** appear in two places:
  - The weighted average cost (D2). Each buy recomputes it from the previous average, so the denominators compound.
  - The return (%), which divides by that average cost.

  The quantity from an amount, floor(amount / price), is also a division, but its exact floor is integer arithmetic.

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. Integer minor units (`bigint` cents) plus an exact fraction type for the average cost and the return.** Domain code, no dependency. | Exact by construction. D28 holds with no precision argument. No dependency. `bigint` is native. | Own arithmetic code (small, but it must be tested thoroughly). The 2-decimal scale is tied to the schema (DB9) and to Q3. |
| B. `decimal.js` with high precision (for example 40 significant digits) | A well-known library with HALF_UP built in. Any scale. | A new dependency. The compounded average-cost divisions are approximations, so D28 holds only through a precision argument and not by construction. Discipline is needed to avoid mixing in `number`. |
| C. `big.js` | Smaller than `decimal.js`. | Same exactness limits as B. It needs `@types/big.js`, and its division precision is set in decimal places. |
| D. Compute in SQL (`NUMERIC` is exact) | Exact, and no application code. | Business logic moves into SQL (against the architecture). The ordered weighted-average fold with resets is awkward to express in SQL. |

## Decision

Option A, encapsulated in `src/domain/shared/`. No other layer performs monetary arithmetic.

**Scope rules:**
- Implement only the operations the domain needs: no general-purpose numeric library.
- **Fractions are always canonical:**
  - the denominator is a `bigint` greater than 0;
  - the sign is carried by the numerator;
  - numerator and denominator are reduced by their greatest common divisor at construction;
  - a zero denominator, including division by a zero fraction, throws a domain error. The domain never asks for it: cost bases are > 0 for listed positions (INV-P5, D37).

- **`Money`:** an immutable class holding `bigint` cents. It provides `add`, `subtract`, `multiply(quantity)`, comparisons and parsing from a decimal string with at most 2 decimals.
- **Quantities:** positive integers held as plain `bigint`, with explicit ranges: D42 at the HTTP boundary, `MAX_ORDER_SIZE` before an order is stored. There is no `Quantity` class (order-submission plan, T11).
- **`Fraction`:** `bigint` numerator and denominator, reduced by their gcd. It is used for the average cost and the return.
- **One rounding function:** `roundHalfUp(fraction, 2)`, applied only by the response presenters. HALF_UP rounds half away from zero, so −0.125 becomes −0.13 (D34).
- **floor(amount / price):** integer division of cents, `amountCents / priceCents` in `bigint`. That is exact, so 0.30 / 0.10 gives 3.

**Boundary conversions:**
- From the database: `NUMERIC` strings are parsed straight into cents, never through `number`.
- From HTTP: JSON numbers are converted through their decimal string form (`String(n)`). Inputs with more than 2 decimals or outside the storable range are rejected, following Q3, which bounds them well within 15 significant digits. The check applies to the parsed number (implementation note of 2026-12-09).
- To HTTP: cents and rounded fractions are formatted as decimal strings and then emitted as JSON numbers (D16).
- **JSON number precision:**
  - A JSON number is decoded as an IEEE-754 double.
  - **The effective guarantee is a check, not a threshold.** Before emitting a value, the presenter converts its exact decimal string to `number`, formats it back to 2 decimals, and compares the two. If they differ, the value is **not** emitted. The response fails with an internal error that is logged; nothing is silently rounded.
  - **Conservative reference limit:** any decimal with at most 15 significant digits is guaranteed to survive that conversion, so with 2 decimals every absolute value below 10^13 passes. This is a **conservative** bound used for documentation and test design, not an exact limit of JavaScript. Some larger values also convert exactly, and the check decides each case.
  - With the bounds of Q3 and DB9, realistic values stay far below the conservative limit.
- **Implementation note (2026-12-08): the JSON number check (Q14).** It makes the check precise; it relaxes nothing.
  - **Monetary values and percentages** (at most 2 decimals): the exact decimal string `s` is emitted only if both hold:
    1. the JSON text produced for `Number(s)` equals the canonical form of `s` (no trailing fractional zeros, no exponent, `0` instead of `-0`): a client reading the text as a decimal receives the exact value;
    2. `Number(s)` formatted to 2 decimals equals `s`: a client reading it as a double and formatting it to 2 decimals also receives it.
  - Neither condition requires an exact binary value: 0.10 passes. Each condition alone accepts a value the other refuses: 1234567890123456.75 passes condition 2 but is serialized as `1234567890123456.8`; 1234567890123456.80 passes condition 1 but not condition 2.
  - **Integers** (quantities and ids): emitted only within ±`Number.MAX_SAFE_INTEGER` (2^53 − 1). Beyond it, neighboring integers decode to the same double.
  - The 15 significant digits remain a conservative guarantee, not a limit: every such value passes both conditions; above it, the check decides each case.
- **Implementation note (2026-12-09): HTTP inputs (Q3, D42).** It states what the conversion from HTTP can check; the decision is unchanged.
  - `JSON.parse` turns each JSON number into a double before any validation. The decimal-place and range checks apply to that parsed number, in its shortest decimal form (`String(n)`), not to the text the client wrote.
  - Within the limits of D42 (at most 10 significant digits), every value with at most 2 decimals is read exactly.
  - Digits beyond the precision of a double are lost before the check, so a written value with more than 2 decimals can be read as a valid one: `100.0000000000000001` is read as `100`. The API therefore rejects parsed values with more than 2 decimals, not every written form that has them. Accepted (D42): detecting the lost digits would need a custom JSON parser or decimal strings.
  - Non-finite values (`1e400` is parsed as `Infinity`) are rejected. `-0` is parsed as `0`.
- **Persistence precision:** values are written to `NUMERIC(10, 2)` already validated to at most 2 decimals and within range (Q3). PostgreSQL silently rounds excess decimals, so validating before persisting is mandatory (ADR 0006).

## Why option A over B (decimal.js)

Worked example:
- `BUY 799 @ 1.00` and `BUY 2 @ 0.50`: the average cost is 800/801.
- `SELL 267`.
- Latest price 1.00.

The exact return is 1/800 = 0.125 %, which must be shown as 0.13 %.
- **With exact fractions,** the result is exactly 1/8 and always rounds to 0.13.
- **With `decimal.js` at 40 digits,** the average cost carries a relative error ε. The computed return is then about 0.125 − 100·ε, which rounds to **0.12** whenever the average was rounded up. Higher precision does not help at an exact tie, and reordering the calculation does not help either: after a partial sale the cost basis is again a non-terminating division.

Option B would have required relaxing D28 to a tolerance.

## Consequences and trade-offs

- **No new dependency.** About 150–200 lines of own arithmetic code (money, fraction, parsing and formatting, rounding), isolated in `domain/shared`.
- **Type safety:** TypeScript rejects mixing `bigint` with `number` at compile time.
- **Growth of numerators and denominators:**
  - Each purchase while a position stays open can multiply the average-cost denominator by the new held quantity. That is up to about 31 bits per purchase in the worst case: around 300 bits after 10 purchases, and around 4 KB after 1,000.
  - Reduction by the greatest common divisor usually keeps them much smaller. The growth resets when the position is closed.
  - The cost grows with the number of purchases since the position was last closed. It is paid while the user lock is held (ADR 0004 and ADR 0005), and is negligible at the expected scale.
  - If measurements ever show otherwise, it is revisited in a new ADR.
- **Unit tests are mandatory** for:
  - canonical form: gcd reduction, positive denominator, sign normalization;
  - zero-denominator rejection;
  - addition, subtraction, multiplication and division with mixed signs;
  - HALF_UP ties away from zero for positive and negative values (D34);
  - very large values;
  - parsing and formatting round trips: inputs with more than 2 decimals are rejected, and so are non-finite numbers and exponent notation;
  - floor(amount / price) with exact multiples (0.30 / 0.10 = 3);
  - the JSON precision check: values below the conservative limit pass; a value that fails either condition of the implementation note is refused (both counterexamples); integers beyond `Number.MAX_SAFE_INTEGER` are refused;
  - the worked example above.
- **Scale:** if Q3 or a schema change ever allows more than 2 decimals, the scale of `Money` must change. That is a localized change, since the type is encapsulated.
