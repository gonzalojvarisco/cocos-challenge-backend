# ADR 0007 — Idempotency storage

- **Status:** Accepted conceptually (2026-12-07): the identity is kept in a separate table. The final design depends on Q1, which is resolved in the Clarify step of the order-submission feature.
- **Date:** 2026-12-07
- **Related:** D17, D32, Q1, INV-I1–INV-I4, CS-06, CS-14, CS-15, ADR 0005

## Context

- **D17 and D32:** at most one order exists per submission identity, and the identity is independent of the order's content.
- **Concurrent retries** must still produce a single order (CS-06).
- **A retry of a `REJECTED` order** never creates a new order (CS-15).
- **Reuse with different content** must be detectable; how to respond is decided in Q1.
- The order and its identity record must be atomic (D18).

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. A separate table, `order_submissions`.** Columns: user, identity key, request fingerprint, order id and creation time. `UNIQUE (userid, idempotency_key)` and an FK to `orders`. | `orders` stays a pure ledger. The fingerprint detects reuse with different content. It can store whatever Q1 decides a retry returns. | One more table and one more insert in the transaction. |
| B. Columns on `orders` (`idempotency_key`, `request_fingerprint`), with a unique constraint per user | Single insert, no join. | Mixes the transport concern into the ledger. Historical orders get NULL keys. |
| C. Store it outside the database (for example in memory or Redis) | Fast. | Not atomic with the order, so it breaks D18. Lost on restart. A new dependency. |

## Decision

Option A. It is written in the same transaction as the order, under the per-user lock of ADR 0005.

- **Serialization:** the lock serializes concurrent retries of the same user.
- **Safety net:** the unique constraint backs up the lock.
- **Scope:** keys are scoped per user (D26).

## Consequences

- The exact columns and the fingerprint definition are finalized in the order-submission plan, after Q1 is resolved.
- **No expiration or cleanup:** identity records are not expired or cleaned up unless a justified need arises, which would get its own decision.
- If Q1 decides that clients do not supply identities, this ADR is revisited.
