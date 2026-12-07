# ADR 0004 — Derived account state

- **Status:** Accepted (2026-12-07)
- **Date:** 2026-12-07
- **Related:** A6, D2, D3, D22, D29, D31, INV-P1, INV-P2, INV-B3

## Context

The cash balance, reservations, holdings and the weighted average cost are defined as functions of the user's orders (A6, D2, D3). D22 says that, if any of them is stored precomputed, it must always match that derivation.

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. Derive on demand in the domain.** Load the user's orders and fold them with pure functions. | One source of truth, so D22 does not apply. The business logic stays in the domain and is unit-testable. Historical inconsistencies (D29, D31) are visible because nothing hides them. | O(n) in the number of orders per user, for every operation and portfolio read. |
| B. Aggregate in SQL (`SUM … GROUP BY`) | Less data transferred, and fast. | Splits the business logic between SQL and the domain. The weighted average with resets (D2) does not fit simple aggregates. |
| C. Materialized balances and positions tables, updated in the same transaction as each order | O(1) reads and checks. | D22 becomes active: reconciliation, backfill of historical data and a second source of truth to keep correct. A `CHECK (available >= 0)` would break D30 for inconsistent historical balances. |

## Decision

Option A. The domain exposes pure functions, for example `deriveAccountState(orders)` and `valuePortfolio(state, prices)`. Repositories return the user's orders in chronological order (`datetime`, then `id`).

No materialized tables of balances, positions or reservations are introduced.

## Consequences

- **Index:** the user's chronological order history must be retrievable efficiently (ADR 0006).
- **Trade-off: rebuild cost grows with history.**
  - Every operation and every portfolio read rebuilds the account state from the user's full order history. The cost is O(n) in the user's orders: rows read, transferred and folded.
  - In submissions and cancellations, this rebuild runs **while the per-user lock is held** (ADR 0005). As the history grows, the lock is held longer and one user's concurrent operations wait longer. Other users are not affected.
  - If ADR 0002 adopts exact fractions, the size of the average-cost fraction also grows with the number of purchases since the position was last closed.
- **Revisiting:** if measurements show the rebuild becoming significant, a precomputed state (Option C) can be proposed in a new ADR. D22 would then apply. No threshold is set now, and no such change is made without measurements.
